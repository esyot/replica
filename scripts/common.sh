# Sourced by every cron script. Runs from the repo root, finds node/pm2/mysql
# even under cron's minimal PATH, and reads settings from config/replica.json
# (edited in the web UI) without exporting secrets.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
ROOT="$(pwd)"
export PATH="${REPLICA_PATH:-}:/usr/local/bin:/usr/bin:/bin:$PATH"

ts() { date '+%Y-%m-%d %H:%M:%S'; }

# cfgval NAME  -> a setting from config/replica.json (fails when it is not set)
cfgval() {
  node scripts/config.js get "$1" 2>/dev/null
}

# trim_log FILE [MAX_BYTES]  -> keep the last 1000 lines once a log passes 10 MB
trim_log() {
  local f="$1" max="${2:-10485760}" size
  [ -f "$f" ] || return 0
  size="$(stat -c%s "$f" 2>/dev/null || stat -f%z "$f")"
  if [ "$size" -gt "$max" ]; then tail -1000 "$f" > "$f.tmp" && mv "$f.tmp" "$f"; fi
}

alert() { # alert SUBJECT BODY
  if [ -n "${MAILTO:-}" ] && command -v mail >/dev/null 2>&1; then
    printf '%s\n' "$2" | mail -s "$1 on $(hostname)" "$MAILTO"
  fi
}
