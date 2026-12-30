# Server Monitor

### Central Healthcheck

Unauthenticated `GET /healthcheck` returns `{ uptime, message: "OK", timestamp, db }` with HTTP 200. The `db` object always contains `status` (`alive` or `fail`), `message`, `connection_count`, `connection_max`, `threads_running`, `peak_connections`, `long_queries`, `db_size_mb`, and `fragmented_mb`; unavailable metrics are `null`. The database probe has a two-second deadline, queries running longer than five seconds are counted, and database-size metrics are cached for one minute. A failed database probe appears in `db.status` rather than the HTTP status, so consumers must inspect the JSON body. Existing `/api/v1/health/live` and `/api/v1/health/ready` keep their separate liveness/readiness semantics. No migration or agent-script change is needed. The backend currently requires a database connection at startup, so it cannot serve this endpoint if MySQL was already unavailable before launch. The endpoint exposes database capacity counters publicly; restrict it at the reverse proxy if that is not appropriate for a deployment.

### Notification Group Link

Apply pending migrations with `npm run migrate` after building the server. Under **Alert Destination**, enter and save an HTTPS `t.me` group/channel or invite link, then enable **Show on Notification Bar** to share it with signed-in team members on Projects and Agent Detail. The URL is entered manually, independently of the Bot Token and delivery Chat ID. Visibility defaults to off, and open pages refresh within 30 seconds. Only accounts with global-settings permission can edit the URL or visibility. Clearing the URL turns visibility off. Bot credentials are never exposed to team members.

## Admin Controls

### Recurring Telegram Alerts

Alert collection is independent of delivery timing. Each observed non-healthy condition queues a Telegram alert: resource thresholds, unhealthy middleware, inactive/unknown monitored services, invalid/missing telemetry, and awaiting the first heartbeat. The five-second heartbeat evaluator collects awaiting/overdue conditions; normal telemetry conditions are collected when reports arrive. Disabled checks do not create errors.

At most one pending message is kept per agent and issue type. A repeat, even with a different error, puts the newest details in that message without resetting its retry count or next-attempt timing. When several servers have messages waiting, the one that has waited longest since its last message goes first, so one server with many alerts cannot hold up the others. After a message is sent, failed, or cancelled, a subsequent observation can collect another. Manual Clear Pending Messages therefore clears the current queue, not future observations of an ongoing error.

Delivery obeys the agent's Telegram Send Interval across all its errors and recoveries, measured from the last successful send. Agent row locking serializes collection, recovery, cancellation, and delivery, and delivery rechecks the current interval under that lock. Individual worker tasks do not overlap in one process. Delivery failures retain the existing retry/backoff policy; a continuing observed condition can enqueue a new record after the previous record exhausts its attempts. An uncertain network response can still result in an at-least-once duplicate delivery; queue deduplication cannot provide Telegram-side exactly-once delivery.

Recovery cancels unsent alerts for that incident, retains their Cancelled logs, and queues a recovery message. Invalid/missing telemetry cannot prove recovery of earlier resource or service incidents; a valid report is needed. Awaiting-first-heartbeat alerts are superseded without a false recovery message when the initial heartbeat becomes overdue.

**Deployment:** stop all backend instances, build, run `npm run migrate` to apply `009_pending_alert_identity.sql`, and restart. (The `alert_key` column it adds is no longer used.) Back up production before migration. Do not run the new collector against the old schema or mix old/new worker versions during rollout. Existing agent scripts remain compatible. Dedicated local MySQL integration (including concurrent collection) is in `tests/integration/retention.test.ts`; use the documented isolated `.env.test` command below, never production data.

The sidebar gear opens the Settings workspace. Its individual pages are Telegram Management (`/settings/telegram`), Agent Setup (`/settings/agent-setup`, how long a one-time install link works), Teams (`/settings/admins`), Change Password (`/settings/password`), and Two-Factor Sign-In (`/settings/two-factor`). Teams displays member email, full-access role, and joined date; Add Admin opens the creation modal. Telegram Management and Agent Setup require Manage Global Settings, and Teams requires admin access; other signed-in operators can access only Change Password and Two-Factor Sign-In. `/settings` redirects to the first permitted settings page, and the old `/account` URL redirects to Change Password. Each page includes Back To Projects.

- **Agent Detail → Telegram Delivery Log → Clear Pending Messages:** two confirmation steps cancel pending Telegram items for that agent only. Records remain visible as Cancelled; future alerts and other agents are unaffected. Messages already being sent may still arrive. The worker locks/rechecks a queued row before sending, so cancellation cannot be overwritten by a stale queue selection. Delivery is still at-least-once: an upstream timeout or a process/database failure after Telegram accepted a message can result in an uncertain delivery. Cancelled logs expire after 90 days under the retention policy.
- **All Projects → Sort Projects:** drag the list or use its move buttons, then Save Order. Cancel discards the draft. The saved order is global for all users, up to 2000 projects. A stale list is rejected with a conflict; cancel and refresh before retrying. Existing projects initially retain alphabetical order; newly created projects appear ahead of manually ordered projects until the next save.
- **Settings → Teams:** admins can create full admins or permission-scoped sub-admins and edit sub-admin permissions. Creation requires the acting admin's current password and a new 8–128 character password with confirmation. Emails are unique and normalized; passwords are hashed with scrypt and never returned or audited. Account creation is limited to five requests per admin per 15 minutes. See Teams And Sub-Admin Permissions below.

These actions are enforced as admin-only on the backend; writes also require CSRF protection and create audit records. New API contracts are `GET/POST /api/v1/admins`, `PUT /api/v1/projects/order` (`ordered_ids`, `expected_ids`), and `POST /api/v1/agents/:agent_id/telegram-deliveries/cancel-pending` (`confirm: true`). Admin creation accepts only `email`, `password`, and `current_password`; callers cannot select a role. All new endpoints reject extra query/body inputs as documented in their route JSDoc.

Before deploying, back up the database, stop the backend, rebuild, apply pending migrations with `npm run migrate` (including `008_project_order.sql`), and restart the backend. Do not run the new project-list API against the old schema. If the retention amendment is also pending, review its irreversible retention policy and index migration before restarting. No agent-script reinstall is needed.

The focused real-database test requires an **empty, dedicated local MySQL 8+ test schema**, with `.env.test` configured; it refuses existing project/admin records:

```bash
node --env-file=.env.test node_modules/vitest/vitest.mjs run --config vitest.integration.config.ts tests/integration/admin-controls.test.ts
```

This test verifies persistence and scope using synthetic fixtures and an injected test identity, not the live sign-in flow. Test authentication/CSRF enforcement separately through the focused unit tests and perform site acceptance before production use. Never run it against development or production data.

## Database Retention And Capacity

The backend runs cleanup on startup and every ten minutes. Retention is based on server timestamps:

| Records | Retention |
| --- | --- |
| Heartbeats and metrics, including linked filesystem/service samples | 7 days |
| Sent Telegram deliveries | 30 days after sending |
| Failed or cancelled Telegram deliveries | 90 days after their last update |
| Resolved incidents | 90 days after resolution, and only after all linked deliveries are removed |
| Audit events | 180 days |
| One-time install links | Unused: until they expire. Used: 1 hour after expiry. The stored script is removed as soon as the link is used or replaced |
| Open incidents and pending deliveries | Preserved; operator action may be required |

Cleanup uses 500-row autocommitted batches, cycling between categories, with up to 100 rounds and a 30-second scheduling budget. An in-progress database statement may finish after the budget; it is not forcibly cancelled. Row-lock waits are limited to two seconds on the dedicated cleanup connection and restored afterward. A database-scoped advisory lock prevents concurrent cleanup across backend instances connected to the same MySQL server. No automatic OPTIMIZE, TRUNCATE, or deletion of recent data is performed.

Structured backend logs under `worker: history-retention` record deleted parent-row counts (cascaded child deletions are not included), duration, remaining expired-record timestamps, estimated database allocation, and oldest pending delivery. Warnings flag any remaining eligible backlog, estimated allocation of at least 1 GiB (an advisory threshold, not a quota), and pending deliveries older than seven days. Errors record partial progress; successful batches stay committed and the next run retries remaining work. Monitor these logs for failures or an absent completion heartbeat across two cleanup intervals; these warnings are not Telegram messages.

### Deploying The Retention Amendment

Back up the production database before enabling the new retention policy. Stop the backend, build the updated source, run `npm run migrate` to apply `007_retention_indexes.sql`, then restart the backend. Index creation on large existing tables requires a maintenance window and temporary disk headroom. If migration fails partway, do not blindly rerun or edit a recorded migration: inspect the existing indexes and resolve the partial application first. Verify cleanup completion and backlog warnings after restart. Expired records are permanently deleted; recovery requires your backup.

For guarded integration validation, configure `.env.test` for a dedicated local MySQL 8+ instance, then run only:

```bash
node --env-file=.env.test node_modules/vitest/vitest.mjs run --config vitest.integration.config.ts tests/integration/retention.test.ts
```

Never point that test at development, shared, or production data. It exercises real cleanup and cascading foreign keys in the disposable test database.

Retention limits record age, not total disk usage. Capacity still depends on agent count, report frequency, filesystems, and protected unresolved records. InnoDB generally reuses deleted space internally rather than shrinking its files automatically. Track free space on the actual MySQL data volume separately (for example, warn below 20% free, critical below 10%); database allocation estimates do not include MySQL binary logs, backups, or PM2/application logs. Configure their rotation/expiry separately with the database/backup operator, respecting replication and recovery requirements. Investigate persistent backlog or rising allocation rather than deleting protected or recent data to meet an arbitrary size cap. Any physical table rebuild requires a planned maintenance window, backup, and enough free disk space.

Server Monitor is an internal, multi-project server-monitoring service. A generated one-file Linux agent probes a server-local health API, collects host metrics, and reports to a central Node.js API. The central service retains seven days of raw history, evaluates agent-specific thresholds, records incidents, sends Telegram notifications, and serves a React/TypeScript backoffice.

## Current verification status

- Implemented: Node.js API, React backoffice, MySQL migrations, JWT-cookie login, agent-scoped monitoring settings, one-file agent generation, heartbeat/telemetry ingestion, incident transitions, retention, and Telegram delivery with per-agent cooldowns and delivery logs.
- Verified: TypeScript, production builds, unit tests, a real POSIX shell syntax check, synthetic shell-to-HTTP execution, and browser review at 320, 375, 414, 768, 1280, and 1440 px.
- Pending site acceptance: migrations and workflows against a dedicated local MySQL 8 test database, then the intended production MySQL instance, TLS endpoint, Telegram channel, and Linux hosts.

Do not describe this build as production-ready until the pending MySQL and deployment acceptance gates pass.

## Requirements

- Node.js 24 or newer
- MySQL 8 or newer
- A TLS-capable reverse proxy for production
- Linux monitored servers with `/bin/sh`, `curl`, and standard procps/core utilities

MariaDB is not used as a test substitute for MySQL. The XAMPP installation visible in the development environment provides MariaDB 10.4, so database-integrated tests require a separate local MySQL 8 test instance.

## Central installation

### Consecutive Middleware Failures

Agent creation and editing include **Consecutive Failures Before Alert** (`middleware_failure_threshold`, integer 1–10, default 2). This affects only the Middleware API: every unique valid report is stored, but its outage incident and Telegram alert are opened only when the persistent `middleware_failure_count` reaches the saved threshold. Before that, the agent shows a warning with the current count. A successful or disabled middleware check resets the streak; missing/invalid telemetry neither advances nor resets it. Duplicate sequence retries do not count again. Different middleware error types still count as consecutive failed checks.

### Database Alerts

A validated agent report containing a non-`alive` `database_health.status` opens or refreshes a critical `database_not_alive` incident on the first failure, even when the Middleware API returns HTTP 200. It uses the normal pending-message deduplication and per-agent Telegram sending interval. Telegram includes the reported DB status and message. An explicit `alive` report resolves the incident; an absent/malformed optional DB snapshot is not evidence of recovery. Disabling Middleware API monitoring ends the DB incident without fabricating a recovery notification. Existing agents that do not report DB telemetry remain compatible but cannot produce DB alerts until a current script is installed. This monitors each agent's Middleware API database, not an outage of the central server's own database; use an external check of `/healthcheck` for the latter.

### Maintenance Mode

Project Overview and Agent Detail offer **Schedule Maintenance** to users with the matching project/agent edit permission; viewers see active/scheduled windows but cannot modify them. Start immediately or within the next 90 days, supply a reason, and choose a required end; there is no maximum duration. One current/upcoming window is allowed per scope. Project maintenance covers all its agents, including newly registered ones; separate agent windows may overlap it. Times are stored as Unix milliseconds and displayed in the browser's timezone.

Monitoring, status evaluation, metric storage, and incident history continue during `starts_at <= now < ends_at`. Telegram alert/recovery collection and delivery are muted. Already-pending scoped messages become cancelled delivery logs with a maintenance reason; alerts already sent or in flight before activation cannot be retracted. **End Maintenance Now** ends an active window, while **Cancel Maintenance** cancels a future window. Both are audited and preserve window history.

The five-second persisted transition worker applies scheduled starts and ends, including after backend restart. At expiry/early end, old queued notifications are not replayed: recovered conditions stay quiet, and each still-open condition queues one fresh current alert after all applicable project/agent windows have ended. Normal Telegram cadence then resumes. Delivery waits for this transition to complete, preventing a stale-message race at the end boundary. Apply `017_maintenance_windows.sql` before starting the new backend; the additive migration creates an initially empty table and does not alter existing projects, agents, credentials, or telemetry. Dedicated local MySQL 8 transaction/concurrency acceptance remains required before production rollout.

Maintenance APIs accept only canonical fields: authenticated viewers use `GET /api/v1/projects/:project_id/maintenance` or `GET /api/v1/projects/:project_id/agents/:agent_id/maintenance`; matching managers use CSRF-protected `POST` with `{ starts_at: number|null, ends_at: number, reason: string }` (`null` starts now), and `DELETE` the same path plus `/:maintenance_id` to end the exact scoped window. GET/DELETE bodies and queries, and POST queries, must be empty.

Once the incident is open, existing deduplication/reminder/send-interval behavior continues until recovery. A transient failure below the threshold produces no recovery message because no incident was opened. Changing the threshold resets a pending count, but does not close an already-open outage. Heartbeat, RAM, storage, and Apache/Nginx rules are unchanged. No script reinstall is needed. Apply migration `012_middleware_failure_threshold.sql` before starting this backend; existing agents receive threshold 2 and count 0. Local migration is applied. Dedicated MySQL integration remains a separate acceptance gate; this amendment was verified with focused unit/route/UI tests and build checks, not production database mutations.

### Teams And Sub-Admin Permissions

Admins can **Disable** or **Enable** sub-admins from the Teams list after confirmation. Disabling preserves account data/grants/passwords but revokes all current sessions and blocks sign-in. Re-enabling requires a fresh sign-in; old sessions stay revoked. Full admins cannot be targeted by the status endpoint. Status changes are admin-only, CSRF-protected, rate-limited, and audited. Deployment requires migration `011_sub_admin_status.sql` after `010`; both are applied locally. The isolated MySQL integration test includes disable/re-enable checks but remains unrun without `.env.test`.

New passwords must contain 8–128 characters with at least one uppercase letter, one lowercase letter, one number, and one non-whitespace symbol. This applies to Teams account creation, the initial admin CLI, and password changes. Existing passwords remain valid for sign-in. Selecting Admin in the creation form explicitly explains its full access.

The initial administrator script still creates an **Admin**. All existing admins retain full access. In **Teams → Add Member**, an admin can create another Admin or a **Sub-Admin**. Sub-admins start with no grants; admins can later use **Edit Permissions** to replace their grants. Team creation/permission changes require the acting admin's current password, CSRF protection, and are audited. Sub-admins cannot access Teams or grant permissions, even when all checkboxes are selected. Everyone can change their own password.

| Permission | Allowed Features |
|---|---|
| View All Projects & Agents | All project/agent details, metrics, incidents, and delivery logs |
| Manage Global Settings | Telegram settings, manual group link, chat lookup, test sending, and the install link lifetime |
| Create & Edit Projects | Create, rename, update settings, and sort projects |
| Register & Edit Agents | Register agents with their first script, edit settings, and cancel pending Telegram items |
| Delete Projects | Delete projects, including their contained agents through the existing confirmed workflow |
| Delete Agents | Delete individual agents |
| Rotate Agent Secrets | Replace an existing agent secret and generate its replacement script |

Project/agent action grants require **View All Projects & Agents**, which the checkbox form selects automatically. Edit grants never imply delete or secret rotation. Backend permissions are loaded from the database on every authenticated request rather than trusting JWT role claims. The UI refreshes session permissions on focus and every minute, hides unavailable controls, and redirects unauthorized pages. A sub-admin with no view grant can access only their password page and any explicitly granted global settings. Legacy operator accounts retain read-only project access.

Deployment requires `010_sub_admin_permissions.sql` before running the new backend. It adds nullable permission JSON and the sub_admin role without changing existing admins. The local development migration was applied. Dedicated MySQL 8 integration is provided in `tests/integration/team-permissions.test.ts`; run it only with the documented isolated `.env.test` configuration. This test was not run in the current environment because that configuration is absent. Focused authorization/UI tests use synthetic mocks and do not mutate real user accounts.

### Two-Factor Sign-In And Failed Logins

Two-factor sign-in is optional for each account. Turn it on under **Settings → Two-Factor Sign-In** by scanning the QR code with any authenticator app. After that, signing in needs the password and a 6-digit code. Each code works once, and turning it on signs out your other sessions.

- **Lost phone:** use one of the ten one-time recovery codes shown at setup. If those are gone too, an admin can open Teams and choose **Reset Two-Factor Sign-In** for that member. Keep at least two admins, because nobody can reset their own account.
- **Failed logins:** every refused sign-in is saved in `audit_events` as `auth.login_failed`, with the email, IP address, and reason. There is no screen for these records yet.
- **Lockout alert:** five wrong passwords or codes lock the account for 15 minutes and send one Telegram message to the chat in Telegram Management. The alert is tried once and is not queued.
- **`JWT_SECRET`:** authenticator secrets are encrypted with a key made from it. If you change it, authenticator codes stop working; sign in with a recovery code, then turn two-factor sign-in off and on again.

Deployment requires `031_two_factor.sql` before running the new backend. It adds three columns to `internal_users` and a `user_recovery_codes` table; existing accounts keep signing in with a password only.

### Monitoring Charts

All four agent-detail graphs use TradingView Lightweight Charts (self-hosted npm package) with our existing authenticated history API. They retain independent 1m/5m/30m/1h controls and latest readings. Native mouse/horizontal-touch dragging is enabled; wheel, pinch, and axis zoom are disabled. Each chart initially displays about 60 samples and pans through its loaded seven-day history without fetching on pointer release. Non-default intervals refresh once per minute; the default 30m series reuses the page history. Historical viewing position is preserved during updates, and updates arriving during a pointer drag are deferred until release. Hover details appear in a bounded floating tooltip; the bottom caption shows only the visible date range. The TradingView attribution remains visible; see THIRD_PARTY_NOTICES.md. No agent-script or database migration is required.

### Telegram Issue And Recovery Intervals

Agent management separates **Issue Alert Interval** from **Recovery Interval**. Existing issue intervals are preserved; recovery defaults to 30 seconds and supports 10-300 seconds. Recovery waits for this short stability period after resolution and uses its own per-agent successful-send clock. A recovery never resets the issue-alert clock. Transport congestion, network failures and Telegram flood control can delay delivery beyond the selected interval.

Only incidents with a successfully delivered issue alert can generate a recovery. Pending issue messages are cancelled on resolution; pending recovery messages are cancelled when the same condition fails again. Delivery rechecks incident state, prior issue delivery and duplicate recovery delivery under the agent lock. Recovery text identifies the recovered check and reports other open issues instead of declaring the whole server healthy. Incident history remains recorded even when a notification is skipped. Active maintenance continues suppressing both message types, including the existing maintenance-resume barrier.

All agents share a persistent transport limiter with a minimum 3.1-second gap between attempts, serialized across worker processes. Eligible issue alerts take priority over recovery messages. Telegram `429` responses preserve the message and apply `parameters.retry_after` to the shared limiter; other failures retain bounded exponential retries. Queue deduplication does not promise exactly-once Telegram delivery if an acknowledgement or database commit is lost after Telegram accepts a message.

Apply `019_telegram_recovery_interval.sql` before deploying the updated backend. It adds the recovery setting, the transport-state table and a delivery index without deleting history or changing existing issue intervals. Number 018 remains reserved for the separate PM2 feature branch. No agent-script update is required. The canonical optional API field is `telegram_recovery_cooldown_seconds`: installations default to 30 when omitted; updates preserve the saved recovery interval when omitted by older clients. Existing `edit_agent_settings` permissions protect both interval controls.

Dedicated local MySQL 8+ verification still requires the documented isolated `.env.test` configuration. Local development migration and mocked unit/browser checks do not replace cross-worker database concurrency acceptance testing.

### Telegram Notification Group Link

Global-settings managers save `telegram_group_url` through `PATCH /api/v1/settings/telegram` with the canonical `telegram_chat_id` field. The API accepts a valid HTTPS `t.me` group or invite URL, or `null` to clear it; omitting the URL preserves the saved value. Manager-only `GET /api/v1/settings/telegram` returns the saved URL alongside delivery configuration. `PATCH /api/v1/settings/telegram/group-link` controls visibility and refuses to enable it without a saved valid link. Authenticated team members receive the URL from `GET /api/v1/settings/telegram/group-link` only while visibility is enabled. Neither endpoint contacts Telegram to detect a bot or group link. Migration `016_telegram_group_url.sql` adds a nullable column and resets previous auto-link visibility to off; existing token, Chat ID, and alert delivery are unchanged. Existing installations need to enter the group link and explicitly enable visibility once after migration. No agent-script change is required.

### 1. Select Node.js 24 with nvm

On Linux, install nvm if needed using its [official installation guide](https://github.com/nvm-sh/nvm#installing-and-updating). Open a new shell after installation, then run these commands as the deployment user before installing project dependencies:

```bash
nvm install 24
nvm use 24
node -v
npm -v
```

Confirm that `node -v` reports `v24.x.x`. Run `nvm use 24` again in new deployment shells. nvm selects Node for the current shell; other applications can retain their own Node versions.

Node.js 16 is incompatible with this project. `EBADENGINE` warnings and the TypeScript `ERR_UNKNOWN_FILE_EXTENSION` error during installation indicate that an unsupported runtime is being used. Switch to Node 24 and reinstall dependencies; do not rename files inside `node_modules` or bypass engine checks.

### 2. Configure the database and environment

Create a MySQL database and least-privilege application user. Copy `.env.example` to `.env` and replace every placeholder. Do not overwrite an existing deployment's `.env`.

### 3. Install, set up, and start

From the project directory, use the committed lockfile for a reproducible installation:

```bash
npm ci --include=dev
npm run setup
npm run create-admin
npm start
```

`npm ci --include=dev` installs the locked dependencies and runs `postinstall`, which compiles the server and prebuilt backoffice assets. Build dependencies are required even when `NODE_ENV=production`; do not omit them before building. For an ordinary non-locked installation, `npm install --include=dev` also runs the build. `npm run setup` verifies the configured database and applies explicit migrations. On a fresh deployment, `npm run create-admin` prompts for the administrator email and a masked password, hashes the password with scrypt, and inserts an audited administrator record. Skip administrator creation if the account already exists. Administrator credentials are never read from or retained in `.env`. Database mutation never runs from `postinstall`.

The central process listens on `HOST` and `PORT`. `npm start` runs in the foreground. Put it behind HTTPS and a process supervisor before production use. An example systemd unit is available at `deploy/server-check.service.example`.

### PM2 Setup And One-Command Updates

Use the same Linux deployment user for every PM2 command. Select Node 24 and install PM2 once:

```bash
nvm use 24
npm install --global pm2
```

The tracked `ecosystem.config.cjs` manages the `server-check` process. To customize its name, logging, or restart settings without creating Git conflicts, copy it once (do not overwrite an existing local file):

```bash
cp -n ecosystem.config.cjs ecosystem.local.config.cjs
```

Edit `ecosystem.local.config.cjs` as needed. Keep one fork-mode instance, `watch: false`, the existing `cwd`/`script`, and `env: { NODE_ENV: "production" }`. Keep HOST, PORT, and credentials in `.env`, not ecosystem environment overrides. The updater automatically prefers the local ecosystem file. One instance avoids duplicate background workers. The 15-second PM2 kill timeout allows the application's 10-second shutdown deadline. The interpreter follows the Node executable used to invoke PM2.

For an already installed/built/migrated deployment, start under the ecosystem file:

```bash
pm2 startOrRestart ecosystem.local.config.cjs --only server-check --update-env
pm2 save
pm2 startup
# Run the privileged startup command printed by PM2, then pm2 save again.
```

If an existing PM2 process wraps `npm start` rather than the compiled entry point, replace that old process once during a maintenance window before starting the ecosystem configuration. Stop/remove only this application's old PM2 entry, never other apps. If changing the app name, remove the old named instance first to avoid two monitoring workers. Regenerate PM2 startup integration after changing the nvm Node installation.

For subsequent updates, from the repository:

```bash
npm run update:production
```

This runs `scripts/update-production.sh`. Use `bash scripts/update-production.sh` directly when `npm` is not on the shell's `PATH`, or for the first update from a checkout whose `package.json` does not have this command yet.

The script loads nvm and runs `nvm use 24` automatically before checking npm/PM2 or changing the deployment. Install Node 24 once with `nvm install 24`; the updater does not install runtimes automatically. It respects `NVM_DIR`, otherwise uses the standard `$XDG_CONFIG_HOME/nvm` or `$HOME/.nvm` location. PM2 must be installed under the selected Node 24 environment. See the [official nvm loading instructions](https://github.com/nvm-sh/nvm#installing-and-updating).

The command is **`npm ci`**, not `npm run ci`. The updater checks Node/PM2/flock, requires a clean worktree and an upstream branch, obtains a repository update lock, pulls with `git pull --ff-only`, stops only the configured app, runs `npm ci --include=dev` (including the postinstall server/client build), runs `npm run migrate`, starts/restarts from the ecosystem file, checks local API/database readiness, and saves the PM2 process list. `pm2 save` persists the current user's entire PM2 list, not only this app. Existing `.env` is preserved. The reverse proxy remains unchanged.

When GitHub Actions starts the update over SSH, the script first records that login in `deploy_logins`, so the SSH Logins check does not alert on the new IP GitHub uses for every deploy. Only the login in the minute before the record is ignored, and only when GitHub publishes the address as an Actions runner; every other login still alerts.

This is a maintenance-window deployment, not zero downtime. The script runs directly without a backup prompt or confirmation flag. Migration/build failures stop the workflow; the app may remain stopped and no automatic code/database rollback is attempted. A readiness failure after startup leaves the app available for PM2 inspection. Use `pm2 logs server-check --lines 100` (or your configured name) to diagnose it. Do not blindly retry partially applied MySQL DDL migrations. Ensure no other supervisor or PM2 user is running this application.

References: [PM2 ecosystem options](https://doc.pm2.io/en/runtime/reference/ecosystem-file/), [PM2 environment updates](https://pm2.io/docs/runtime/best-practices/environment-variables/), and [npm ci](https://docs.npmjs.com/cli/commands/npm-ci/).

The supervisor must also use Node 24; it does not automatically inherit an interactive `nvm use` command. `nvm which 24` shows the selected executable. The example systemd unit uses `/usr/bin/node` and `ProtectHome=true`, so a runtime inside a user's nvm home directory is not accessible through that unit as written. Use a service-accessible Node 24 installation outside home directories and set `ExecStart` to its absolute executable path, retaining the service's hardening.

PUBLIC_BASE_URL must be the central monitor address that every monitored server can reach. Do not leave it as 127.0.0.1 when agents run on other servers because loopback points the agent back to itself.

Telegram does not use environment configuration. Open the global **Setting** page and enter the platform Bot Token and Chat ID for the channel or group that receives every project alert. The token is encrypted before MySQL storage, is never returned to the browser, and must be re-entered only when replacing it.

After saving Platform Sender, use **Select Telegram Chat** to discover available group/channel names and IDs. Send `/start@YourBotUsername` in your Telegram group first, then click **Refresh List** in the modal. The guide uses the saved bot's actual username once identified. Selecting a chat fills the Chat ID field; **Save Alert Destination** remains required. Manual Chat ID entry is still available.

Discovery reads at most 100 pending updates, not the bot's complete membership list. It does not acknowledge updates, change update subscriptions, disable webhooks, or send a message. An existing webhook or competing update consumer may prevent discovery; the modal explains the conflict instead of changing the bot integration. See [Telegram's getUpdates contract](https://core.telegram.org/bots/api#getupdates).

## Agent installation

1. Sign in to the backoffice.
2. Create or select a project.
3. Open the project **Overview** and choose **Register agent**.
4. Enter the server name, server-local health API URL, RAM utilization threshold, storage utilization threshold, CPU-load threshold, heartbeat interval, and Telegram send interval. Health requests always use the fixed 30-second timeout.
5. Generate the script, then choose its path on the server and one of two methods:
   - **One-Line Install (recommended):** press **Generate Link** and paste the one command on the server. It downloads the script, replaces an old script at the same path, adds the cron job, and sends the first report. The link works once and expires after 10 minutes by default (Settings → Agent Setup, 1 to 1440 minutes).
   - **Manual Setup:** download the `.sh` file, upload it yourself, and run the listed commands in order.

Root is recommended. Another user works too, but some security checks then see less.

Apply `030_agent_install_links.sql` with `npm run migrate` before starting this backend; it adds two empty tables, `agent_install_links` and `platform_settings`. The reverse proxy must forward `/install/<token>` to the backend, and `PUBLIC_BASE_URL` should use HTTPS because the downloaded script contains the agent's credential.

The agent is one persistent shell file. Core monitoring requires no Node.js, npm, Python, container, daemon, `.env`, or companion module. It may use temporary lock/error files during a run, and removes them when it exits.

### Optional Database Health Telemetry

Agent `1.4.0` reads the optional top-level `db` object from a successful Middleware API JSON response when either `node` or `python3` is available on the monitored server. It reports validated connection counts, running threads, peak connections, long queries, database size, status, and message. The size-limited raw `db` object is retained with the same metric sample and is available to authenticated project viewers through **View Raw DB Response**; the modal does not call the middleware again. Missing/malformed DB data is handled as unavailable optional telemetry; a valid non-`alive` status triggers the dedicated database alert described above without changing the HTTP failure threshold. Existing agents remain compatible but must install a newly generated or rotated script to begin reporting database data. Apply `015_database_health_telemetry.sql` with `npm run migrate` before starting the updated backend.

The first lines of every generated script include non-executable `# Project:` and `# Agent:` comments for operator reference. Runtime authentication and ownership continue to use the embedded agent identifier and credential.

Apache monitoring is automatic. The generated agent first looks for LAMPP/XAMPP at `/opt/lampp/lampp`, then detects the `apache2` or `httpd` systemd unit. It reads the LAMPP state from the running `httpd` program and never runs a LAMPP file, because the agent runs as root and other users may be able to change that folder. If none can be identified, it reports the Apache state as `unknown` rather than raising a false inactive-service incident.

Each project owns an agent roster and can register multiple agents. Registering another agent adds it to the selected project without replacing or reconfiguring existing agents.

Agents support create, read, update, explicit credential rotation, and delete from the project roster. Register, Edit, Rotate, and Delete open native popup modals with keyboard focus containment and focus restoration. Agent Register/Edit uses a compact two-row desktop layout that fits standard viewports without internal scrolling while retaining safe scrolling for small screens and browser zoom. Before an action completes, every modal ignores Escape and backdrop dismissal and closes only through its visible close button. The one-time setup window closes with a held **Done Setup** button; closing it any other way requires two confirmations before discarding the secret and generated script because they cannot be reopened. Updating settings preserves the existing credential and monitoring state. Because the Health API URL and heartbeat schedule are embedded in the installed script and crontab, operators must apply those values locally after changing them. Credential rotation is a separate confirmed action that revokes the old script and returns a one-time replacement. It closes open incidents except security alerts, which stay open until someone acknowledges them. Deleting an agent requires modal confirmation, soft-removes it, revokes its credential immediately, closes its open incidents, and retains historical records.

Backoffice project scope is explicit in the URL: `/projects` is the login landing page and presents every active project as a status card with total agents and a health light. A card is green only when every registered agent is healthy, red when any agent is warning, critical, or stale, neutral while agents await their first report, and empty when none are registered. Project creation remains a name-only modal. `/projects/:project_id` is the merged monitoring and agent-management Overview. The former project Settings, Agents, and Incidents routes redirect to Overview. Agent Register/Edit owns monitoring thresholds, heartbeat timing, and the minimum delay between successful Telegram sends for that agent. Agent detail routes present the current agent status summary first, seven-day utilization graphs second, and tabbed Incident history or Telegram delivery history last. Each incident provides a read-only View Raw Log modal with the complete normalized incident record, parsed diagnostic details, and copy support.

The Overview roster combines overall severity and probable cause under **Server state**. **Last heartbeat** compares the latest central receipt time with that agent's configured interval. When the deadline has passed, a red icon-and-text warning shows the interval that was exceeded. Application-probe history remains available on the agent detail page rather than competing with overall state in the roster.

The global `/settings` pages own the single platform Telegram destination and the install link lifetime.

An incident record means the condition was detected and a notification was queued; it does not by itself prove Telegram accepted the message. The agent detail **Telegram delivery log** is the authoritative operator view for pending, sent, and permanently failed deliveries, including attempts, delivery time, next attempt, and the final error. A queued message that falls inside the agent's Telegram send interval is delayed rather than discarded.

Backoffice save and submit actions report success or failure through an accessible global toast. Toasts persist across route changes, auto-dismiss after five seconds, pause while hovered or focused, and can be dismissed manually; form validation and API recovery details remain inline.

History tables render timestamps as a compact two-line `DD Mon YYYY` and local `h:mm:ss AM/PM` value. Telegram delivery timing uses separate `Delivered` or `Next attempt` labels so dates do not wrap unpredictably inside narrow columns.

Heartbeat expiry uses each agent's interval. Every accepted heartbeat resets that agent's central deadline to `received_at + interval`; there is no grace-period setting.

To verify collection before the central API is available, run the replacement agent in dry-run mode:

    ./server-check-agent.sh --dry-run

The command still probes the configured white-label health API, prints the complete telemetry JSON to standard output, and skips the central heartbeat POST. If jq is installed, append a pipe to jq for formatted output.

## Commands

```text
npm run dev          Start the Vite client and TypeScript server watchers
npm run typecheck    Check client and server TypeScript
npm test             Run non-database unit and synthetic integration tests
npm run build        Build the server and backoffice
npm run setup        Verify the database and apply migrations
npm run create-admin Interactively create an internal administrator
npm run migrate      Apply pending database migrations
npm run test:db      Run guarded tests against .env.test
npm start            Start the built central service
```

## Database test safety

`npm run test:db` refuses to proceed unless:

- `NODE_ENV=test`
- `DB_HOST` is `127.0.0.1`, `localhost`, or `::1`
- `DB_NAME` ends in `_test`
- The server identifies itself as MySQL 8 or newer, not MariaDB

Create `.env.test` from `.env.test.example` using a dedicated disposable local database and credentials. Never point this file at development, staging, shared, or production data.

## Security model

- Internal login only; no public signup.
- JWT sessions are delivered in HttpOnly, Secure, SameSite=Strict cookies in production.
- Login offers an optional Remember my session control. Unticked logins use a browser-session cookie and the configured short server expiry; ticked logins use a revocable persistent cookie and matching JWT/server expiry fixed at seven days.
- JWTs are never exposed to React or browser storage.
- Server-side session records provide logout and revocation.
- State-changing authenticated backoffice requests require CSRF-token validation.
- Agent credentials are stored centrally only as SHA-256 hashes and shown in clear text once inside the generated script.
- Agent creation and explicit credential-rotation responses use `Cache-Control: no-store`. Settings updates preserve the credential, while rotation and deletion revoke it. Secret-bearing scripts must remain owner-readable only (`chmod 700`).
- A one-time install link serves the script without sign-in at `/install/<token>`. Only the token's hash is stored, and the script is encrypted with a key made from the token. The link works once, expires, and stops working when the secret is rotated or the agent is deleted.
- Script generation validates URLs, never probes them centrally, applies shell-safe quoting, and never uses `eval`.
- Each agent can send 10 reports a minute, counted after its secret is checked. More get status 429 and are not saved, and they open the **Too Many Reports** security alert.
- Text from a monitored server is shown as code in Telegram messages, so a hacked server cannot post a link there.
- Each server keeps at most 1,000 SSH login IPs. The ones seen longest ago make room; IPs that someone reviewed always stay.
- Agent `1.8.0` reads SSH logins from the lines that root's own programs wrote in the system journal, saves at most 10 MB of a Middleware API reply, and never runs LAMPP files. Older agents keep working; rotate the secret and install the new script to update one.

## Main routes

- `GET /api/v1/settings/telegram/chats` — admin-only discovery using the saved bot; empty body/query.

- `GET /api/v1/health/live`
- `GET /api/v1/health/ready`
- `POST /api/v1/auth/login`
- `GET /api/v1/auth/session`
- `POST /api/v1/auth/logout`
- `GET|POST /api/v1/projects`
- `PATCH /api/v1/projects/:project_id/policy`
- `GET /api/v1/projects/:project_id/agents`
- `PUT|DELETE /api/v1/projects/:project_id/agents/:agent_id`
- `POST /api/v1/projects/:project_id/agents/:agent_id/credential-rotation`
- `GET /api/v1/projects/:project_id/incidents`
- `POST /api/v1/projects/:project_id/agent-installations`
- `GET /api/v1/agents/:agent_id/history`
- `GET /api/v1/agents/:agent_id/incidents`
- `POST /api/v1/agents/:agent_id/install-links`
- `GET /api/v1/agents/:agent_id/install-links/:link_id`
- `GET|PATCH /api/v1/settings/agent-setup`
- `GET /install/:token` — one-time script download, no sign-in
- `POST /api/v1/agent/heartbeats`

All backend routes and middleware carry synchronized JSDoc contracts in the source.
