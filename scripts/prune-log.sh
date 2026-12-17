#!/usr/bin/env bash
# prune-log.sh — monthly: checkpoint-aware sym_change_log pruning (prune-log.js).
# Never drops an event a node has not consumed yet.
source "$(dirname "$0")/common.sh"
LOG="prune-log.log"
echo "[$(ts)] prune-log.js --apply" >> "$LOG"
node prune-log.js --apply >> "$LOG" 2>&1
RC=$?
[ "$RC" -ne 0 ] && { echo "[$(ts)] FAILED (exit $RC)" >> "$LOG"; alert "Replica prune FAILED" "see $ROOT/$LOG"; }
trim_log "$LOG"
exit "$RC"
