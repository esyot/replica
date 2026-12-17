#!/usr/bin/env bash
# install-automation.sh — (re)installs the replica cron jobs. Safe to re-run:
# removes every previous replica entry (old root-level *.sh scripts included).
set -euo pipefail
cd "$(dirname "$0")/.."
DIR="$(pwd)"

NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || { echo "node not found on PATH" >&2; exit 1; }
for t in jq curl mysqldump mysql gzip; do
  command -v "$t" >/dev/null || echo "WARNING: $t not found — install it (e.g. sudo apt install jq curl mysql-client)" >&2
done
# cron runs with PATH=/usr/bin:/bin; pass where node/pm2 live today.
RP="$(dirname "$NODE_BIN")"
PM2_BIN="$(command -v pm2 || true)"
[ -n "$PM2_BIN" ] && RP="$RP:$(dirname "$PM2_BIN")"

chmod +x scripts/*.sh

TMP="$(mktemp)"
crontab -l 2>/dev/null | grep -v -e "$DIR" -e '^# Replica automation' > "$TMP" || true
cat >> "$TMP" <<CRON
# Replica automation — installed $(date '+%Y-%m-%d %H:%M:%S')
*/15 * * * * REPLICA_PATH=$RP $DIR/scripts/healthcheck.sh >/dev/null 2>&1
0 3 * * *    REPLICA_PATH=$RP $DIR/scripts/verify-daily.sh >/dev/null 2>&1
5 3 * * *    REPLICA_PATH=$RP $DIR/scripts/backup-daily.sh >/dev/null 2>&1
0 4 1 * *    REPLICA_PATH=$RP $DIR/scripts/prune-log.sh >/dev/null 2>&1
0 7 * * *    REPLICA_PATH=$RP $DIR/scripts/morning-report.sh >/dev/null 2>&1
CRON
crontab "$TMP"
rm -f "$TMP"

echo "Installed. Replica cron entries:"
crontab -l | grep -e "$DIR" -e '^# Replica automation'
