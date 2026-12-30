import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { AppConfig } from "../config.js";
import { getPool } from "../db.js";
import { decryptPlatformTelegramBotToken } from "../security/telegram-secrets.js";
import { PLATFORM_SCOPE_KEY } from "./platform-settings.js";
import { sendTelegramMessage } from "./telegram.js";
import { accountLockedText } from "./telegram-message.js";

const MAX_FAILED_LOGINS = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;

export type FailedLoginCause = "wrong_password" | "wrong_two_factor_code";

export interface LoginUser {
  id: string;
  public_id: string;
  is_disabled: number;
  failed_login_count: number;
  locked_until: string | null;
}

export interface AccountLock {
  email: string;
  ipAddress: string | null;
  cause: FailedLoginCause;
  lockedUntil: number;
}

/**
 * Records one failed sign-in in audit_events, and counts it toward the lock when the account is open.
 * Caller must hold the user's row lock, so attempts sent at the same moment are each counted.
 * @param {LoginUser|undefined} attempt.user Locked user row, or undefined when no account uses the email.
 * @returns {Promise<AccountLock|null>} The lock when this attempt caused one; pass it to announceAccountLock after the commit.
 */
export async function recordFailedLogin(connection: PoolConnection, attempt: {
  user: LoginUser | undefined; email: string; ipAddress: string | null; cause: FailedLoginCause; now: number;
}): Promise<AccountLock | null> {
  const { user, email, ipAddress, cause, now } = attempt;
  const blocked = !user ? "unknown_email"
    : Number(user.is_disabled) === 1 ? "account_disabled"
    : user.locked_until && Number(user.locked_until) > now ? "account_locked" : null;
  let lockedUntil: number | null = null;
  if (user && !blocked) {
    const failures = Number(user.failed_login_count) + 1;
    lockedUntil = failures >= MAX_FAILED_LOGINS ? now + LOGIN_LOCK_MS : null;
    await connection.execute("UPDATE internal_users SET failed_login_count = ?, locked_until = ?, updated_at = ? WHERE id = ?",
      [lockedUntil ? 0 : failures, lockedUntil, now, user.id]);
  }
  await connection.execute(
    `INSERT INTO audit_events (user_id, project_id, action, entity_type, entity_id, metadata_json, created_at, updated_at, is_delete)
     VALUES (?, NULL, 'auth.login_failed', 'internal_user', ?, ?, ?, ?, 0)`,
    [user?.id ?? null, user?.public_id ?? null,
      JSON.stringify({ email, ip_address: ipAddress, reason: blocked ?? cause, locked_until: lockedUntil }), now, now]);
  return lockedUntil ? { email, ipAddress, cause, lockedUntil } : null;
}

/**
 * Sends the lock to the platform Telegram chat, when one is configured.
 * chisle: one direct attempt, because notification_outbox rows need an agent incident; audit_events keeps the durable record.
 */
export async function announceAccountLock(config: AppConfig, lock: AccountLock): Promise<void> {
  const [rows] = await getPool(config).execute<RowDataPacket[]>(
    "SELECT telegram_bot_token_encrypted, telegram_chat_id FROM platform_telegram_settings WHERE scope_key = ? AND is_delete = 0 LIMIT 1", [PLATFORM_SCOPE_KEY]);
  const settings = rows[0];
  if (!settings?.telegram_bot_token_encrypted || !settings.telegram_chat_id) return;
  await sendTelegramMessage({
    botToken: decryptPlatformTelegramBotToken(config.jwt.secret, settings.telegram_bot_token_encrypted),
    chatId: settings.telegram_chat_id,
    text: accountLockedText(lock)
  });
}
