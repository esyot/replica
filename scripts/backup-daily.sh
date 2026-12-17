#!/usr/bin/env bash
# backup-daily.sh — 03:05: gzipped mysqldump (schema + data) of every
# ALLOWED_TABLE on the hub. Keeps the newest 30. Triggers are left out:
# after a restore, reinstall them with `node triggers.js`.
source "$(dirname "$0")/common.sh"
LOG="backup-daily.log"
mkdir -p backups
OUT="backups/hub-$(date +%Y%m%d-%H%M%S).sql.gz"

# (eval "$(cmd)" alone would succeed even when cmd fails)
DB_ENV="$(node scripts/db-env.js)" || { echo "[$(ts)] FAILED: cannot read hub connection from config/replica.json" >> "$LOG"; alert "Replica backup FAILED" "cannot read hub connection from config/replica.json"; exit 2; }
eval "$DB_ENV"
read -r -a TABLES <<< "$(cfgval ALLOWED_TABLES | tr ',' ' ')"

ERR="$(mktemp)"
mysqldump -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER" \
  --single-transaction --quick --skip-triggers --no-tablespaces \
  "$DB_NAME" "${TABLES[@]}" 2>"$ERR" | gzip > "$OUT"
RC=$?
if [ "$RC" -ne 0 ] || [ "$(gzip -dc "$OUT" 2>/dev/null | head -c 1 | wc -c)" -eq 0 ]; then
  echo "[$(ts)] FAILED (exit $RC): $(grep -v 'Using a password' "$ERR" | head -3 | tr '\n' ' ')" >> "$LOG"
  alert "Replica backup FAILED" "$(cat "$ERR")"
  rm -f "$OUT" "$ERR"
  exit 1
fi
rm -f "$ERR"
echo "[$(ts)] OK: $OUT ($(du -h "$OUT" | cut -f1))" >> "$LOG"

ls -t backups/hub-*.sql* 2>/dev/null | tail -n +31 | xargs -r rm -f
trim_log "$LOG"
