#!/usr/bin/env bash
# healthcheck.sh — every 15 min: hits /health, logs and alerts when unhealthy.
source "$(dirname "$0")/common.sh"
LOG="healthcheck.log"
URL="${HEALTH_URL:-http://localhost:$(cfgval PORT || echo 3000)/health}"

RESP="$(curl -s -m 10 -H "x-api-key: $(cfgval API_SECRET_KEY)" "$URL" 2>&1)"
if [ -z "$RESP" ] || ! echo "$RESP" | jq -e . >/dev/null 2>&1; then
  echo "[$(ts)] ALERT: /health unreachable: ${RESP:-no response}" | tee -a "$LOG"
  alert "Replica health ALERT" "/health unreachable: ${RESP:-no response}"
  exit 1
fi

if [ "$(echo "$RESP" | jq -r '.healthy // false')" = "true" ]; then
  [ "$(date +%M)" -lt 15 ] && echo "[$(ts)] OK" >> "$LOG"   # one OK line per hour
  trim_log "$LOG"
  exit 0
fi

SUMMARY="$(echo "$RESP" | jq -r '
  "healthy=\(.healthy) anyHalted=\(.anyHalted)",
  (.branches[]? | "  \(.branchId): healthy=\(.healthy) status=\(.status // "?") errors=\(.consecutiveErrors // 0) halted=\(.halted.reason // "no") lastError=\(.lastError // "-")")')"
{ echo "[$(ts)] ALERT: unhealthy"; echo "$SUMMARY"; } | tee -a "$LOG"
alert "Replica health ALERT" "$SUMMARY"
trim_log "$LOG"
exit 1
