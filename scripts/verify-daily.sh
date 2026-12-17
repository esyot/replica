#!/usr/bin/env bash
# verify-daily.sh — 03:00: full-row parity check (read-only). Alerts on drift.
source "$(dirname "$0")/common.sh"
LOG="verify-daily.log"

echo "[$(ts)] Starting verify..." >> "$LOG"
OUTPUT="$(node node-copy.js --verify 2>&1)"
RC=$?
case "$RC" in
  0) echo "[$(ts)] OK — all tables in parity" >> "$LOG" ;;
  1) { echo "[$(ts)] DRIFT DETECTED — review, then: node repair.js (dry run)"; echo "$OUTPUT"; } >> "$LOG"
     alert "Replica DRIFT" "$OUTPUT" ;;
  *) { echo "[$(ts)] VERIFY FAILED (exit $RC)"; echo "$OUTPUT"; } >> "$LOG"
     alert "Replica verify FAILED" "$OUTPUT" ;;
esac
trim_log "$LOG"
exit "$RC"
