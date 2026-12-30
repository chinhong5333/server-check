/**
 * Shell fragments for the agent security report (1.6.0, program names since 1.7.0). They are POSIX sh, written without `${` or backticks so they
 * can live in String.raw templates. Every collector is read-only and sends hashes, counts, IDs, IPs, paths and program names only:
 * file contents, script text and command output never leave the server. Nothing is installed or changed on the server
 * apart from the agent's own state folder.
 */

/** Helpers and the persistent state folder. Runs after the lock is taken. */
export const SECURITY_SETUP_SH = String.raw`
# ---- Security monitoring (agent 1.6.0 and newer) ----
SCRIPT_FILE=''
if [ -f "$0" ] && [ -r "$0" ]; then
  case "$0" in /*) SCRIPT_FILE="$0" ;; *) SCRIPT_FILE="$(cd "$(dirname "$0")" 2>/dev/null && pwd)/$(basename "$0")" ;; esac
fi
# The integrity challenge must survive between runs and reboots, so it never lives in the per-run lock folder (deleted on exit) or /tmp.
STATE_DIR="/var/lib/server-check/$AGENT_ID"
if ! mkdir -p "$STATE_DIR" 2>/dev/null; then STATE_DIR="$HOME/.server-check-state/$AGENT_ID"; mkdir -p "$STATE_DIR" 2>/dev/null; fi

json_list() { awk 'BEGIN { ORS = "" } NF { if (n++) printf ","; print }'; }
# Where backdoors live, chosen to rarely change in normal work: SSH access, accounts, privilege, PAM, cron, real systemd
# unit files and drop-ins (not the *.wants links that every enable adds), login scripts and the library loader.
# Cheap to list, so it runs every time and a new cron job or unit shows up within a minute. Folders are skipped.
system_files() {
  { ls -d /root/.ssh/authorized_keys /root/.ssh/authorized_keys2 /home/*/.ssh/authorized_keys /home/*/.ssh/authorized_keys2 \
      /etc/ssh/sshd_config /etc/ssh/sshd_config.d/* /etc/passwd /etc/shadow /etc/group /etc/gshadow /etc/sudoers /etc/sudoers.d/* \
      /etc/pam.d/sshd /etc/pam.d/sudo /etc/pam.d/su /etc/crontab /etc/cron.d/* /var/spool/cron/* /var/spool/cron/crontabs/* \
      /etc/rc.local /etc/profile /etc/profile.d/* /etc/bash.bashrc /etc/environment \
      /root/.bashrc /root/.profile /root/.bash_profile /home/*/.bashrc /home/*/.profile /home/*/.bash_profile \
      /etc/ld.so.preload /etc/ld.so.conf /etc/ld.so.conf.d/* 2>/dev/null | while IFS= read -r f; do [ -d "$f" ] || printf '%s\n' "$f"; done
    find /etc/systemd/system -maxdepth 1 -type f \( -name '*.service' -o -name '*.timer' -o -name '*.socket' -o -name '*.path' \) 2>/dev/null
    find /etc/systemd/system -mindepth 2 -maxdepth 2 -type f -path '*.d/*.conf' 2>/dev/null
  } | grep -v '[[:space:]]' | sort -u | head -n 200
}
# Stat details of each listed file as JSON lines, tagged with group $1. Files are never opened.
stat_json() {
  while IFS= read -r f; do [ -n "$f" ] && stat -c '%i %s %Y %Z %a %u %g %n' "$f" 2>/dev/null; done | awk -v group="$1" '
    NF == 8 && $1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ && $3 ~ /^-?[0-9]+$/ && $4 ~ /^[0-9]+$/ && $5 ~ /^[0-7]+$/ && $6 ~ /^[0-9]+$/ && $7 ~ /^[0-9]+$/ && $8 ~ /^\// && length($8) < 300 && $8 !~ /["\\[:cntrl:]]/ {
      modified = $3 > 0 ? $3 "000" : 0 # A file dated 1970 or earlier: 0, because 0000 is not valid JSON
      printf "{\"path\":\"%s\",\"group\":\"%s\",\"inode\":\"%s\",\"size_bytes\":%s,\"modified_at\":%s,\"changed_at\":%s000,\"mode\":\"%s\",\"uid\":%s,\"gid\":%s}\n", $8, group, $1, $2, modified, $4, $5, $6, $7 }'
}
secret_files() {
  find /root /home /opt /var/www /srv -maxdepth 4 \( -name node_modules -o -name .git -o -name vendor \) -prune -o -type f \
    \( -name '.my.cnf' -o -name '.pgpass' -o -name '.netrc' \
    -o -path '*/.aws/credentials' -o -path '*/.ssh/id_*' \) -print 2>/dev/null \
    | grep -v '[[:space:]]' | grep -v '\.pub$' | head -n 200
  if [ -r /etc/server-check/extra-watch-paths ]; then grep -E '^/[^[:space:]]+$' /etc/server-check/extra-watch-paths | head -n 50; fi
}

`;

/** Collects the security report into SECURITY_JSON. Runs just before the payload is assembled. */
export const SECURITY_COLLECT_SH = String.raw`
# 1. Agent self-check: hash this file without its credential line, plus the server's one-time challenge.
INTEGRITY_JSON='null'
if [ -n "$SCRIPT_FILE" ] && command -v sha256sum >/dev/null 2>&1; then
  SCRIPT_SHA="$(grep -v '^AGENT_CREDENTIAL=' "$SCRIPT_FILE" | tr -d '\r' | sha256sum | cut -c1-64)"
  CHALLENGE="$(head -c 64 "$STATE_DIR/challenge" 2>/dev/null)"
  CHALLENGE_JSON='null'
  if printf '%s' "$CHALLENGE" | grep -Eq '^[0-9a-f]{64}$'; then
    CHALLENGE_JSON="\"$( { printf '%s' "$CHALLENGE"; grep -v '^AGENT_CREDENTIAL=' "$SCRIPT_FILE" | tr -d '\r'; } | sha256sum | cut -c1-64)\""
  fi
  INTEGRITY_JSON="{\"script_sha256\":\"$SCRIPT_SHA\",\"challenge_response\":$CHALLENGE_JSON}"
fi

# 2. Cloud Assistant: task IDs and a count of script lines. Script text is never read past the match.
CA_INSTALLED='false'; CA_TASK_IDS=''; CA_LINES='0'
if [ -d /usr/local/share/aliyun-assist ]; then
  CA_INSTALLED='true'
  CA_FILES="$(find /usr/local/share/aliyun-assist -path '*/log/aliyun_assist_main.log*' -type f -mtime -2 ! -name '*.gz' 2>/dev/null)"
  if [ -n "$CA_FILES" ]; then
    CA_TASK_IDS="$(printf '%s\n' "$CA_FILES" | while IFS= read -r f; do grep -iE 'task ?id|task_id' "$f" 2>/dev/null | grep -v 'script content'; done \
      | grep -oE '\bt-[a-z0-9]{6,40}\b' | awk '!seen[$0]++' | tail -n 50 | awk '{ printf "\"%s\"\n", $0 }' | json_list)"
    CA_LINES="$(printf '%s\n' "$CA_FILES" | while IFS= read -r f; do grep -c 'script content' "$f" 2>/dev/null; done | awk '{ s += $1 } END { print s + 0 }')"
  fi
fi
case "$CA_LINES" in ''|*[!0-9]*) CA_LINES='0' ;; esac

# 3. SSH logins. Both parts below read sshd "Accepted" lines with these helpers, so recent logins and the history agree.
TAB="$(printf '\t')"
NOW_S="$(date +%s)"; NOW_YEAR="$(date +%Y)"
# Time stamp, method, user and IP of each login line, tab-separated. $1 is text (log files) or unix (journal).
# "Accepted" must come right after sshd's own name: a stranger can put any other text in the log by using it as a user name.
# No login is left out for an unusual method, user or IP: unsafe characters are replaced, and the card is cut off fe80::1%eth0.
accepted_fields() {
  awk -v mode="$1" '{ for (i = 1; i <= NF; i++) if ($i ~ /^sshd(-session)?(\[[0-9]+\])?:$/) break
    if ($(i + 1) != "Accepted") next
    for (j = i + 5; j < NF; j++) if ($j == "from") break
    method = $(i + 2); user = $(i + 4); ip = $(j + 1)
    gsub(/[^a-z-]/, "-", method); gsub(/[^A-Za-z0-9._@-]/, "_", user); sub(/%.*/, "", ip)
    if (length(ip) > 45) next
    if (mode == "unix" || $1 ~ /^[0-9][0-9][0-9][0-9]-/) stamp = $1; else stamp = $1 " " $2 " " $3
    printf "%s\t%s\t%s\t%s\n", stamp, substr(method, 1, 40), substr(user, 1, 64), ip }'
}
# Up to 20 of those logins, in the same order. The newest of every IP goes in first, so many logins from one IP cannot hide another.
pick_logins() {
  awk -F "$TAB" '{ line[NR] = $0; ip[NR] = $4; newest[$4] = NR }
    END { for (i = NR; i > 0 && n < 20; i--) if (newest[ip[i]] == i) { keep[i] = 1; n++ }
      for (i = NR; i > 0 && n < 20; i--) if (!(i in keep)) { keep[i] = 1; n++ }
      for (i = 1; i <= NR; i++) if (i in keep) print line[i] }'
}
# Seconds since 1970 for time stamp $2 in mode $1, or nothing when it cannot be read. Classic syslog stamps have no year:
# date reads them as this year, so one more than a day ahead is from last year (a Dec 31 login read on Jan 1).
login_seconds() {
  if [ "$1" = 'unix' ]; then printf '%s' "$2" | cut -d. -f1; return; fi
  s="$(date -d "$2" +%s 2>/dev/null)"
  case "$s" in ''|*[!0-9]*) return ;; esac
  if [ "$s" -gt "$((NOW_S + 86400))" ]; then s="$(date -d "$2 $((NOW_YEAR - 1))" +%s 2>/dev/null)"; fi
  printf '%s' "$s"
}
# Succeeds when the IP and user hold only characters that are safe in JSON as they are.
safe_login() {
  case "$1" in ''|*[!0-9A-Fa-f:.]*) return 1 ;; esac
  case "$2" in ''|*[!A-Za-z0-9._@-]*) return 1 ;; esac
}

# 3a. Recent successful SSH logins: time, IP, user and method only. The journal comes first, and only what root's own programs
# wrote there (_UID=0), because any user can add a line to the text logs. Those are read when the journal has no login.
# The journal is read from 15 minutes before the last delivered report, at most a day back, so an outage hides no login.
LOGIN_ROWS=''; LOGIN_MODE='unix'
LAST_REPORT_S="$(stat -c %Y "$STATE_DIR/challenge" 2>/dev/null || echo 0)"
SINCE_MIN="$(((NOW_S - LAST_REPORT_S) / 60 + 15))"
if [ "$SINCE_MIN" -lt 15 ] || [ "$SINCE_MIN" -gt 1440 ]; then SINCE_MIN='1440'; fi
if command -v journalctl >/dev/null 2>&1; then
  LOGIN_ROWS="$(journalctl _UID=0 -t sshd -t sshd-session --since "-$SINCE_MIN"min -o short-unix --no-pager 2>/dev/null | grep 'Accepted ' | accepted_fields unix | pick_logins)"
fi
if [ -z "$LOGIN_ROWS" ]; then
  LOGIN_MODE='text'
  for LOGIN_FILE in /var/log/auth.log /var/log/secure; do
    if [ -r "$LOGIN_FILE" ]; then LOGIN_ROWS="$(tail -n 5000 "$LOGIN_FILE" 2>/dev/null | grep 'sshd.*Accepted ' | accepted_fields text | pick_logins)"; break; fi
  done
fi
LOGINS_JSON="$(printf '%s\n' "$LOGIN_ROWS" | while IFS="$TAB" read -r stamp method user ip; do
  seconds="$(login_seconds "$LOGIN_MODE" "$stamp")"
  case "$seconds" in ''|*[!0-9]*) continue ;; esac
  # The server goes on from the newest second it has seen, so a second that may still get another login waits for the next run.
  [ "$seconds" -lt "$((NOW_S - 1))" ] || continue
  case "$method" in ''|*[!a-z-]*) continue ;; esac
  safe_login "$ip" "$user" || continue
  printf '{"at":%s000,"ip":"%s","user":"%s","method":"%s"}\n' "$seconds" "$ip" "$user" "$method"
done | json_list)"

# 3b. Existing SSH log history, sent once when the server asks: one row per IP with count, last user and first/last time.
LOGIN_HISTORY_JSON='null'
if [ -f "$STATE_DIR/send_login_history" ]; then
  HISTORY_FILES=''
  # Oldest file first, so the last line seen for an IP is its newest login.
  for f in $(ls -1tr /var/log/auth.log* /var/log/secure* 2>/dev/null); do [ -r "$f" ] && HISTORY_FILES="$HISTORY_FILES $f"; done
  if [ -n "$HISTORY_FILES" ]; then HISTORY_MODE='text'; else HISTORY_MODE='unix'; fi
  history_lines() {
    if [ -n "$HISTORY_FILES" ]; then
      for f in $HISTORY_FILES; do case "$f" in *.gz) gzip -dc "$f" 2>/dev/null ;; *) cat "$f" 2>/dev/null ;; esac; done | grep 'sshd.*Accepted '
    elif command -v journalctl >/dev/null 2>&1; then
      journalctl _UID=0 -t sshd -t sshd-session --since '-90d' -o short-unix --no-pager 2>/dev/null | grep 'Accepted '
    fi
  }
  LOGIN_HISTORY_JSON="[$(history_lines | accepted_fields "$HISTORY_MODE" | awk -F "$TAB" '
    { ip = $4; if (!(ip in n)) first[ip] = $1; n[ip]++; last[ip] = $1; user[ip] = $3 }
    END { for (ip in n) printf "%s\t%s\t%s\t%s\t%s\n", n[ip], ip, user[ip], first[ip], last[ip] }' \
    | sort -t "$TAB" -k1,1nr | head -n 200 | while IFS="$TAB" read -r count ip user first last; do
      case "$count" in ''|*[!0-9]*) continue ;; esac
      safe_login "$ip" "$user" || continue
      first_s="$(login_seconds "$HISTORY_MODE" "$first")"; last_s="$(login_seconds "$HISTORY_MODE" "$last")"
      case "$first_s" in ''|*[!0-9]*) continue ;; esac
      case "$last_s" in ''|*[!0-9]*) continue ;; esac
      printf '{"ip":"%s","user":"%s","count":%s,"first_at":%s000,"last_at":%s000}\n' "$ip" "$user" "$count" "$first_s" "$last_s"
    done | json_list)]"
fi

# 4. Listening ports, read once for both the port list and the programs behind them. Without root, ss and netstat still
# list every port; they only leave out the process part.
LISTEN_LINES=''
if command -v ss >/dev/null 2>&1; then LISTEN_LINES="$(ss -ltnp 2>/dev/null | awk 'NR > 1')"
# netstat -p can add a "(Not all processes could be identified ...)" note, so only its tcp lines are kept.
elif command -v netstat >/dev/null 2>&1; then LISTEN_LINES="$(netstat -ltnp 2>/dev/null | awk 'NR > 2 && $1 ~ /^tcp/')"; fi
# A report holds 64 addresses. The ones other machines can reach (0) come before the local ones (1), which then cannot push them out.
LISTEN_PORTS="$(printf '%s\n' "$LISTEN_LINES" | awk 'NF { print $4 }' | grep -E '^[][0-9A-Za-z.:%*_-]{1,80}$' | awk '{
  host = $0; sub(/(%[^:]*)?:[0-9]+$/, "", host); gsub(/[][]/, "", host)
  own = (host == "::1" || host ~ /^(::ffff:)?127\./) ? 1 : 0; print own " " $0 }' | sort -u | cut -d ' ' -f 2- | head -n 64)"
PORTS_JSON="$(printf '%s\n' "$LISTEN_PORTS" | awk 'NF { printf "\"%s\"\n", $0 }' | json_list)"

# 5. Program behind each listening address (agent 1.7.0): its process name, or the PM2 app name when PM2 runs it.
# Root sees every process; other users see only their own. From a process environment only the pm_id and name lines
# are read, inside this pipe: no other variable is kept or sent.
# Address and process IDs per line: ss writes pid=123 for each process, netstat writes 123/name in column 7.
port_pids() {
  printf '%s\n' "$LISTEN_LINES" | awk 'NF { line = $0; pids = ""
    while (match(line, /pid=[0-9]+/)) { pids = pids " " substr(line, RSTART + 4, RLENGTH - 4); line = substr(line, RSTART + RLENGTH) }
    if (pids == "" && $7 ~ /^[0-9]+\//) { split($7, part, "/"); pids = " " part[1] }
    if (pids != "") print $4 pids }'
}
PROCESSES_JSON="$(port_pids | awk '!seen[$1]++' | while read -r addr pids; do
  printf '%s\n' "$LISTEN_PORTS" | grep -qxF "$addr" || continue
  name=''; app=''
  for pid in $pids; do
    app="$(tr '\0' '\n' 2>/dev/null < "/proc/$pid/environ" | awk -F= '$1 == "pm_id" && $2 ~ /^[0-9]+$/ { pm = 1 } $1 == "name" { n = substr($0, 6) } END { if (pm) print (n == "" ? "-" : n) }')"
    if [ -n "$app" ]; then name='PM2'; break; fi
    [ -n "$name" ] || name="$(head -c 64 "/proc/$pid/comm" 2>/dev/null | tr -d '\n')"
  done
  case "$name" in 'PM2 '*) name='PM2' ;; esac
  printf '%s' "$name" | grep -Eq '^[A-Za-z0-9._:@/+ -]{1,64}$' || continue
  if printf '%s' "$app" | grep -Eq '^[A-Za-z0-9._:@/+-]{1,64}$' && [ "$app" != '-' ]; then APP_JSON="\"$app\""; else APP_JSON='null'; fi
  printf '{"listener":"%s","process":"%s","pm2_app":%s}\n' "$addr" "$name" "$APP_JSON"
done | head -n 64 | json_list)"

# 6. Watched files: stat details only (inode, size, modified and changed times, permissions, owner). Contents are never opened.
# System files are listed every run; the secret file search runs at most once an hour and its list is stat-ed every run.
SECRET_LIST="$STATE_DIR/secret-files"
if [ ! -f "$SECRET_LIST" ] || [ -n "$(find "$SECRET_LIST" -mmin +60 2>/dev/null)" ]; then
  secret_files | sort -u | head -n 100 > "$SECRET_LIST.tmp" 2>/dev/null && mv "$SECRET_LIST.tmp" "$SECRET_LIST" 2>/dev/null
fi
if [ -f "$SECRET_LIST" ]; then SECRET_PATHS="$(cat "$SECRET_LIST" 2>/dev/null)"; else SECRET_PATHS="$(secret_files | sort -u | head -n 100)"; fi
SECRET_SCANNED_AT="$(stat -c '%Y' "$SECRET_LIST" 2>/dev/null)"
case "$SECRET_SCANNED_AT" in ''|*[!0-9]*) SECRET_SCANNED_AT='null' ;; *) SECRET_SCANNED_AT="$SECRET_SCANNED_AT"'000' ;; esac
WATCHED_FILES_JSON="$( { system_files | stat_json system; printf '%s\n' "$SECRET_PATHS" | stat_json secret; } | json_list)"
WATCHED_JSON="{\"scanned_at\":$SECRET_SCANNED_AT,\"files\":[$WATCHED_FILES_JSON]}"

SECURITY_JSON="{\"integrity\":$INTEGRITY_JSON,\"cloud_assist\":{\"installed\":$CA_INSTALLED,\"task_ids\":[$CA_TASK_IDS],\"script_line_count\":$CA_LINES},\"logins\":[$LOGINS_JSON],\"login_history\":$LOGIN_HISTORY_JSON,\"listening_ports\":[$PORTS_JSON],\"port_processes\":[$PROCESSES_JSON],\"watched_files\":$WATCHED_JSON}"
`;

/** Saves the challenge from the heartbeat response for the next run's integrity answer, and whether the server wants the login history. */
export const SECURITY_RESPONSE_SH = String.raw`
if grep -q '"security_login_history":true' "$RESPONSE_FILE" 2>/dev/null; then : > "$STATE_DIR/send_login_history" 2>/dev/null
else rm -f "$STATE_DIR/send_login_history" 2>/dev/null; fi
NEW_CHALLENGE="$(sed -n 's/.*"security_challenge":"\([0-9a-f]\{64\}\)".*/\1/p' "$RESPONSE_FILE" 2>/dev/null | head -n 1)"
if [ -n "$NEW_CHALLENGE" ]; then
  printf '%s' "$NEW_CHALLENGE" > "$STATE_DIR/challenge.tmp" 2>/dev/null && mv "$STATE_DIR/challenge.tmp" "$STATE_DIR/challenge" 2>/dev/null
fi
`;
