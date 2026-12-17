# replica — refactor notes

## New layout
    lib/common.js        shared: settings, connections, PK/column cache, FK order, sync-bypass, upsert
    lib/config.js        config/replica.json: schema, load/save, validation, password hashing
    lib/engine.js        the sync engine (+ log-fidelity watchdog, replaces watch-dog.js)
    lib/web.js           HTTP: /health, /resume (API key) and the web console's /api (admin session)
    lib/jobs.js          runs the maintenance tools below as child processes for the console
    lib/fingerprint.js   all-rows SHA-256 comparison used by node-copy.js and repair.js
    server.js            entry point: web console + engine, save-and-restart
    web/                 the web console (static HTML/CSS/JS, no build step)
    scripts/config.js    path | get NAME | check | import-env [FILE] [--overwrite] | reset-admin
    scripts/setup-hub.sh one-shot hub setup: connect, pick tables, save, sym_ tables + triggers, start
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

## Configuration: config/replica.json replaces .env
  Every setting now lives in config/replica.json (mode 600, git-ignored), edited from the
  web console. The only environment variable left is REPLICA_CONFIG, an alternative path
  to that file. The engine, the CLI tools and scripts/ all read it; .env is no longer read.

  First run on an existing install (the server starts the console even with no config):
      node scripts/config.js import-env          # .env -> config/replica.json (or: Import .env in the console)
      node scripts/config.js check               # validates; exit 1 lists what is wrong
      pm2 restart replica-engine                 # or: pm2 start server.js --name replica-engine
  Or, for a new hub, one command does all of it (asks for what is not given; --help):
      scripts/setup-hub.sh
  Open http://<hub>:<PORT>/ (PORT default 3000). The first visit asks for a one-time setup
  code printed in the server log (pm2 logs replica-engine), then sets the admin password.
  Forgot it: node scripts/config.js reset-admin, restart, and set it again with a new code.
  Once the console shows the engine running, delete .env (it holds the old passwords).

  The console: Overview (lag, halts, Resume), Cluster (hub + branches, Test connection),
  Tables (allowed tables/columns from the hub), Settings (engine settings, API key,
  password), Maintenance (ping, verify, triggers, repair, prune, with live output).
  Saving writes the file (previous copy kept as replica.json.bak); "Save and restart"
  restarts the process: under pm2 it exits and pm2 starts it again, under systemd it exits
  75 (use Restart=on-failure), otherwise it starts a detached copy of itself.
  If the engine cannot start (bad config, unreachable hub, missing triggers) the console
  stays up and says why; /health returns 503 until the engine runs.
  Scripts still use the API key (X-API-Key) for GET /health and POST /resume/<branchId>.
  The file holds database passwords in plain text, as .env did: keep it at mode 600.

## Do these once
1. Cron: the old root-level scripts are replaced by scripts/ (no passwords in them;
   connection details come from config/replica.json via scripts/db-env.js). On the hub server:
       sudo apt install -y jq curl mysql-client        # if missing
       bash scripts/install-automation.sh              # replaces every old replica cron entry
       scripts/healthcheck.sh; scripts/backup-daily.sh; scripts/morning-report.sh   # run once by hand
   Jobs: healthcheck */15 · verify 03:00 · backup 03:05 (gzip, schema+data, 30 kept)
         · prune 04:00 on the 1st (prune-log.js --apply) · morning report 07:00.
   Alerts are written to the *.log files; set MAILTO in the crontab to also get mail.
   Then delete the old root-level healthcheck.sh.
2. MySQL nodes only, if sym_change_log.row_data is TEXT (64 KB) — the engine warns at startup:
       ALTER TABLE sym_change_log MODIFY row_data MEDIUMTEXT NOT NULL;
3. Restart the engine. If it halts a branch, the console's Overview (or GET /health) says
   why; fix, then Resume there (or POST /resume/<branchId>).
4. Run `node repair.js` (dry run), read it, then `node repair.js --apply`
   (changes are logged to repair-logs/), then `node node-copy.js --verify`.

## Settings (the old env names, still the names in the console and `config.js get`)
    removed: DEFER_MAX_ATTEMPTS, DEFER_MAX_QUEUE_SIZE, COMPOSITE_DELETE_CHUNK_SIZE,
             CHECKPOINT_VALIDATION_EVERY                    (ignored if set)
             PAYLOAD_ENCRYPTION_KEY                         (ignored; server logs a warning if set)
    new:     SYNC_SETTLE_MS=3000                only read events older than this (0 disables)
             LWW_BY_UPDATED_AT=true             an older snapshot never overwrites a newer row
             REPAIR_RULES_JSON                  {"identity":{table:[cols]},"ignore":{table:[cols]}}
             PRUNE_DAYS=90                      minimum age before prune-log.js may delete
    unchanged, now read by server.js instead of watch-dog.js:
             LOG_FIDELITY_INTERVAL_MS, LOG_FIDELITY_ALERT_LAG_MS, LOG_FIDELITY_WEBHOOK_URL
