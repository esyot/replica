#!/usr/bin/env bash
# morning-report.sh — 07:00: one-page summary in morning-report.txt.
source "$(dirname "$0")/common.sh"
REPORT="morning-report.txt"
URL="http://localhost:$(cfgval PORT || echo 3000)/health"

{
  echo "════════════════════════════════════════════════════"
  echo "Replica morning report — $(date)"
  echo "════════════════════════════════════════════════════"
  echo
  echo "▸ ENGINE"
  pm2 jlist 2>/dev/null | jq -r '.[] | select(.name=="replica-engine")
    | "  status=\(.pm2_env.status) restarts=\(.pm2_env.restart_time) uptime_since=\(.pm2_env.pm_uptime/1000|floor|todate)"' \
    || echo "  pm2 not available"
  echo
  echo "▸ HEALTH"
  RESP="$(curl -s -m 10 -H "x-api-key: $(cfgval API_SECRET_KEY)" "$URL" 2>&1)"
  if echo "$RESP" | jq -e '.branches' >/dev/null 2>&1; then
    echo "$RESP" | jq -r '
      "  healthy=\(.healthy)  anyHalted=\(.anyHalted)  relay=\(.relayEnabled)",
      (.branches[] | "  \(.branchId): healthy=\(.healthy) status=\(.status) lag hub→branch=\(.hubToBranchLag // "?") branch→hub=\(.branchToHubLag // "?")"
        + (if .halted.reason then "\n    HALTED: \(.halted.reason)" else "" end)
        + (if .lastError then "\n    lastError: \(.lastError)" else "" end))'
  else
    echo "  ⚠️  /health unreachable or unauthorized: ${RESP:0:200}"
  fi
  echo
  echo "▸ LOG FIDELITY (last 24h, writes that bypassed the triggers)"
  N="$(pm2 logs replica-engine --lines 2000 --nostream 2>/dev/null | grep -c '\[LogFidelity\].*outside the log')"
  echo "  $N alert line(s) in the recent engine log"
  echo
  for f in healthcheck verify-daily backup-daily prune-log; do
    echo "▸ ${f^^} (last 3)"
    if [ -f "$f.log" ]; then tail -3 "$f.log" | sed 's/^/  /'; else echo "  (no log yet)"; fi
    echo
  done
  echo "▸ POS_SESSION rows"
  for id in $(node scripts/db-env.js --ids 2>/dev/null); do
    N="$( (eval "$(node scripts/db-env.js "$id")" &&
      mysql -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER" "$DB_NAME" -N -e 'SELECT COUNT(*) FROM pos_session' ) 2>/dev/null)"
    echo "  $id: ${N:-unreachable}"
  done
} > "$REPORT"

cat "$REPORT"
