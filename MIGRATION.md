# replica — refactor notes

## New layout
    lib/common.js        shared: env, connections, PK/column cache, FK order, sync-bypass, upsert
    lib/fingerprint.js   all-rows MD5 comparison used by node-copy.js and repair.js
    server.js            engine (+ log-fidelity watchdog, replaces watch-dog.js)
    triggers.js          install / verify triggers
    node-copy.js         READ-ONLY: --ping | --verify [--to=ID|all] [--tables=a,b] [--no-full] | --verify-fk | --verify-fk-orphans
    repair.js            the one repair tool (dry-run by default; --apply, --tables, --branch, --prefer, --resurrect)
    prune-log.js         checkpoint-aware pruning (dry-run by default; --apply)
    pk-codec.js          unchanged

## Removed
    fix-drift.js  reconcile.js  restore-from-log.js  watch-dog.js  prune-log.sh
    (node-copy.js is replaced in place; its --reseed / --new-branch / --reconcile / --fix-logs modes are gone)
    Originals are kept in v1/.

  Also deleted from the root in the same change, NOT replaced by anything here
  (copies in v1/; restore the ones still in use):
    README.md  sanitize.js (never reviewed)
    install-automation.sh  healthcheck.sh  verify-daily.sh  backup-daily.sh  morning-report.sh
    check-env.sh  check-triggers.sh  test-relay.sh  health.html  backups/

## Dependencies
  sqlite3 removed (unused). The "ping" script removed (ping-branches.js never existed;
  use `node node-copy.js --ping`).

## Do these once
1. Cron (install-automation.sh): replace
       0 4 1 * *  $DIR/prune-log.sh
   with
       0 4 1 * *  cd $DIR && node prune-log.js --apply
   healthcheck.sh / verify-daily.sh / backup-daily.sh / morning-report.sh are still
   referenced by cron: restore them from v1/ or remove their cron lines.
2. MySQL nodes only, if sym_change_log.row_data is TEXT (64 KB) — the engine warns at startup:
       ALTER TABLE sym_change_log MODIFY row_data MEDIUMTEXT NOT NULL;
3. Restart the engine. If it halts a branch, GET /health says why; fix, then POST /resume/<branchId>.
4. Run `node repair.js` (dry run), read it, then `node repair.js --apply`
   (changes are logged to repair-logs/), then `node node-copy.js --verify`.

## Env
    removed: DEFER_MAX_ATTEMPTS, DEFER_MAX_QUEUE_SIZE, COMPOSITE_DELETE_CHUNK_SIZE,
             CHECKPOINT_VALIDATION_EVERY                    (ignored if set)
             PAYLOAD_ENCRYPTION_KEY                         (ignored; server logs a warning if set)
    new:     SYNC_SETTLE_MS=3000                only read events older than this (0 disables)
             LWW_BY_UPDATED_AT=true             an older snapshot never overwrites a newer row
             REPAIR_RULES_JSON                  {"identity":{table:[cols]},"ignore":{table:[cols]}}
             PRUNE_DAYS=90                      minimum age before prune-log.js may delete
    unchanged, now read by server.js instead of watch-dog.js:
             LOG_FIDELITY_INTERVAL_MS, LOG_FIDELITY_ALERT_LAG_MS, LOG_FIDELITY_WEBHOOK_URL
