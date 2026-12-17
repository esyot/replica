#!/usr/bin/env bash
# setup-hub.sh — set up (or change) the hub in one go:
#   1. checks node and installs the npm packages if they are missing
#   2. connects to the hub database and lists its tables
#   3. saves the hub and the tables to sync in config/replica.json
#   4. creates the engine's sym_ tables and the change triggers on the hub
#   5. starts or restarts the server (pm2 when installed) and waits for the engine
#
# Asks for anything not given. Safe to re-run: it keeps branches, settings,
# sync tokens, the API key and the admin password.
#
#   scripts/setup-hub.sh
#   scripts/setup-hub.sh --client mysql --host 10.0.0.5 --user replica --database shop --tables all -y
#   REPLICA_HUB_PASSWORD=... scripts/setup-hub.sh --url postgres://replica@db1/shop --tables orders,customer -y
#
# Hub:      --url URL            mysql://USER@HOST[:PORT]/DB or postgres://USER@HOST[:PORT]/DB
#           --client mysql|pg  --host HOST  --port N  --user USER  --database DB
#           --ssl  --ssl-insecure (ssl without certificate checks)
#           --id ID              hub node id (default: the current one, else NODE_MAIN_HUB)
#           --keep-hub           reuse the hub already configured (e.g. to change tables)
#           Password: asked for, or taken from $REPLICA_HUB_PASSWORD. Avoid putting it
#           in --url: command lines are visible to other users of the machine.
# Tables:   --tables all|a,b,c   all = every table with a primary key
# Server:   --console-port N     port for the web console and /health (default: current)
#           --no-triggers        skip step 4
#           --no-start           skip step 5
#           --cron               also install the cron jobs (scripts/install-automation.sh)
#           -y, --yes            never ask; fail if something is missing
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
ROOT="$(pwd)"
PM2_NAME="replica-engine"
LOG_FILE="$ROOT/logs/server.log"

# ---------------------------------------------------------------- output
if [ -t 1 ]; then B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'; else B= G= Y= R= N=; fi
step() { printf '\n%s[%s/5] %s%s\n' "$B" "$1" "$2" "$N"; }
ok()   { printf '  %sok%s    %s\n' "$G" "$N" "$*"; }
warn() { printf '  %snote%s  %s\n' "$Y" "$N" "$*"; }
die()  { printf '\n  %serror%s %s\n' "$R" "$N" "$*" >&2; exit 1; }
usage() { sed -n '2,/^set -uo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit "${1:-0}"; }

# ---------------------------------------------------------------- arguments
URL= CLIENT= HOST= PORT_DB= USER_DB= DATABASE= HUB_ID= SSL=0 SSL_INSECURE=0 KEEP=0
TABLES= CONSOLE_PORT= DO_TRIGGERS=1 DO_START=1 DO_CRON=0 YES=0
need() { [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --url)          need "$@"; URL="$2"; shift ;;
    --client)       need "$@"; CLIENT="$2"; shift ;;
    --host)         need "$@"; HOST="$2"; shift ;;
    --port)         need "$@"; PORT_DB="$2"; shift ;;
    --user)         need "$@"; USER_DB="$2"; shift ;;
    --database)     need "$@"; DATABASE="$2"; shift ;;
    --id)           need "$@"; HUB_ID="$2"; shift ;;
    --ssl)          SSL=1 ;;
    --ssl-insecure) SSL=1; SSL_INSECURE=1 ;;
    --keep-hub)     KEEP=1 ;;
    --tables)       need "$@"; TABLES="$2"; shift ;;
    --console-port) need "$@"; CONSOLE_PORT="$2"; shift ;;
    --no-triggers)  DO_TRIGGERS=0 ;;
    --no-start)     DO_START=0 ;;
    --cron)         DO_CRON=1 ;;
    -y|--yes)       YES=1 ;;
    -h|--help)      usage 0 ;;
    *)              printf 'unknown option: %s\n\n' "$1" >&2; usage 2 ;;
  esac
  shift
done
[ -t 0 ] || YES=1 # no terminal to ask on
case "$CLIENT" in ""|mysql|pg|postgres|postgresql) ;; *) die "--client must be mysql or pg" ;; esac
for v in "$PORT_DB" "$CONSOLE_PORT"; do
  case "$v" in ""|[0-9]*) ;; *) die "ports are numbers" ;; esac
done

# ask VAR "Question" [default]
ask() {
  local _v
  [ "$YES" = 1 ] && { [ -n "${3:-}" ] && { printf -v "$1" '%s' "$3"; return; }; die "missing: $2 (pass it as an option)"; }
  read -r -p "  $2${3:+ [$3]}: " _v
  printf -v "$1" '%s' "${_v:-${3:-}}"
}
confirm() { [ "$YES" = 1 ] && return 0; local a; read -r -p "  $1 [Y/n] " a; case "$a" in [nN]*) return 1 ;; esac; }
helper() { node scripts/setup-hub.js "$@"; }
# the replica server (this folder's server.js) listening on PORT, if any
replica_pid() {
  local pid cwd
  for pid in $(lsof -nP -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null); do
    cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')"
    [ "$cwd" = "$ROOT" ] && ps -o command= -p "$pid" | grep -q 'server\.js' && { echo "$pid"; return 0; }
  done
  return 1
}
port_owner() { lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR==2 {print $1" (pid "$2")"}'; }

# ---------------------------------------------------------------- 1. prerequisites
step 1 "Checking prerequisites"
command -v node >/dev/null || die "node is not installed (version 18 or newer is needed)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 18 ] || die "node $(node -v) is too old: version 18 or newer is needed"
ok "node $(node -v)"
if [ ! -d node_modules/knex ] || [ ! -d node_modules/express ]; then
  warn "installing npm packages"
  if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund; else npm install --omit=dev --no-audit --no-fund; fi \
    || die "npm install failed"
fi
ok "npm packages"
command -v lsof >/dev/null || warn "lsof is not installed: cannot check whether the console port is free"
ok "config file: $(node scripts/config.js path)"

# ---------------------------------------------------------------- 2. hub connection
step 2 "Connecting to the hub database"
CURRENT="$(helper current 2>/dev/null || true)"
if [ -z "$URL$HOST" ] && [ "$KEEP" = 0 ] && [ -n "$CURRENT" ]; then
  echo "  current hub: $CURRENT"
  if [ "$YES" = 1 ] || confirm "Keep this hub?"; then KEEP=1; fi
fi
PASSWORD="${REPLICA_HUB_PASSWORD:-}"
if [ "$KEEP" = 0 ] && [ -z "$URL" ]; then
  ask CLIENT   "Database type, mysql or pg" "${CLIENT:-mysql}"
  case "$CLIENT" in mysql|pg|postgres|postgresql) ;; *) die "type must be mysql or pg" ;; esac
  case "$CLIENT" in mysql) DEF_PORT=3306 ;; *) DEF_PORT=5432 ;; esac
  ask HOST     "Host" "${HOST:-127.0.0.1}"
  ask PORT_DB  "Port" "${PORT_DB:-$DEF_PORT}"
  ask USER_DB  "User" "$USER_DB"
  ask DATABASE "Database" "$DATABASE"
fi
if [ "$KEEP" = 0 ] && [ -z "$PASSWORD" ] && [ "$YES" = 0 ]; then
  read -r -s -p "  Password (blank keeps the saved one for this database): " PASSWORD; echo
fi
export HUB_URL="$URL" HUB_CLIENT="$CLIENT" HUB_HOST="$HOST" HUB_PORT="$PORT_DB" HUB_USER="$USER_DB" \
  HUB_DATABASE="$DATABASE" HUB_PASSWORD="$PASSWORD" HUB_ID="$HUB_ID" HUB_SSL="$SSL" \
  HUB_SSL_INSECURE="$SSL_INSECURE" HUB_KEEP="$KEEP"

PROBE="$(helper probe)" || die "fix the connection details and run this again"
ok "connected: $(printf '%s\n' "$PROBE" | sed -n 's/^OK //p')"

WITH_PK="$(printf '%s\n' "$PROBE" | awk '$1=="T" && $3!="-" {print $2}')"
NO_PK="$(printf '%s\n' "$PROBE" | awk '$1=="T" && $3=="-" {print $2}' | paste -sd, - | sed 's/,/, /g')"
CUR_TABLES="$(printf '%s\n' "$PROBE" | awk '$1=="CUR" {print $2}')"
[ -n "$WITH_PK" ] || die "the hub database has no tables with a primary key to sync"
[ -n "$NO_PK" ] && warn "no primary key, cannot sync: $NO_PK"

# ---------------------------------------------------------------- 3. tables + config
step 3 "Choosing tables and saving the configuration"
# default: the tables configured today that still exist, else all of them
DEFAULT="all"
if [ -n "$CUR_TABLES" ]; then
  KEPT="$(printf '%s\n' "$CUR_TABLES" | grep -Fxf <(printf '%s\n' "$WITH_PK") | paste -sd, -)"
  [ -n "$KEPT" ] && DEFAULT="$KEPT"
fi
if [ -z "$TABLES" ]; then
  if [ "$YES" = 0 ]; then
    echo "  tables on the hub:"
    printf '%s\n' "$WITH_PK" | awk '{printf "    %3d  %s\n", NR, $0}'
    echo "  Enter 'all', or names or numbers separated by commas."
  fi
  ask TABLES "Tables to sync" "$DEFAULT"
fi
CHOSEN=""
if [ "$TABLES" = "all" ]; then
  CHOSEN="$(printf '%s\n' "$WITH_PK" | paste -sd, -)"
else
  IFS=', ' read -r -a PICKS <<<"$TABLES"
  for p in ${PICKS[@]+"${PICKS[@]}"}; do
    [ -n "$p" ] || continue
    case "$p" in
      *[!0-9]*) t="$p" ;;
      *) t="$(printf '%s\n' "$WITH_PK" | sed -n "${p}p")"; [ -n "$t" ] || die "no table number $p" ;;
    esac
    printf '%s\n' "$WITH_PK" | grep -Fxq -- "$t" || die "\"$t\" is not a table with a primary key on the hub"
    case ",$CHOSEN," in *",$t,"*) ;; *) CHOSEN="${CHOSEN:+$CHOSEN,}$t" ;; esac
  done
fi
[ -n "$CHOSEN" ] || die "no tables chosen"
COUNT="$(printf '%s\n' "$CHOSEN" | awk -F, '{print NF}')"
ok "$COUNT table(s): $(printf '%s' "$CHOSEN" | sed 's/,/, /g')"

PORT="${CONSOLE_PORT:-$(node scripts/config.js get PORT)}"
if [ "$DO_START" = 1 ] && ! replica_pid >/dev/null; then
  owner="$(port_owner)"
  [ -z "$owner" ] || die "port $PORT is used by $owner: choose another with --console-port"
fi
if [ "$DO_TRIGGERS" = 1 ]; then
  echo "  This writes to the hub database: it creates sym_change_log and sym_checkpoint"
  echo "  (if missing) and (re)installs change triggers on the $COUNT table(s) above."
  confirm "Continue?" || die "stopped; nothing was changed"
fi
TABLES="$CHOSEN" CONSOLE_PORT="$CONSOLE_PORT" helper write | while IFS= read -r line; do
  case "$line" in NOTE\ *) warn "${line#NOTE }" ;; *) ok "$line" ;; esac
done
[ "${PIPESTATUS[0]}" = 0 ] || die "the configuration was not saved"
unset HUB_PASSWORD PASSWORD
HUB_NODE_ID="$(helper current | awk '{print $1}')"
PORT="$(node scripts/config.js get PORT)"

# ---------------------------------------------------------------- 4. hub tables + triggers
step 4 "Creating the engine tables and triggers on the hub"
if [ "$DO_TRIGGERS" = 1 ]; then
  helper provision >/dev/null || die "could not create the sym_ tables on the hub"
  ok "sym_change_log and sym_checkpoint"
  node triggers.js --node="$HUB_NODE_ID" 2>&1 | grep -E '^\[install\]|FAILED|ERROR|CRITICAL' | sed 's/^/  /'
  [ "${PIPESTATUS[0]}" = 0 ] || die "installing the triggers failed (see above)"
  node triggers.js --node="$HUB_NODE_ID" --verify >/dev/null 2>&1 || die "the triggers did not verify: run node triggers.js --verify"
  ok "triggers installed and verified on $HUB_NODE_ID"
else
  warn "skipped (--no-triggers): the engine will not start until the hub has its triggers"
fi

# ---------------------------------------------------------------- 5. server
step 5 "Starting the server"
USED_PM2=0
if [ "$DO_START" = 0 ]; then
  warn "skipped (--no-start): restart the server yourself to load the new configuration"
else
  if command -v pm2 >/dev/null; then
    USED_PM2=1
    if pm2 describe "$PM2_NAME" >/dev/null 2>&1; then
      pm2 restart "$PM2_NAME" >/dev/null || die "pm2 restart failed"
      ok "restarted with pm2 ($PM2_NAME)"
    else
      if pid="$(replica_pid)"; then kill -TERM "$pid"; warn "stopped the server started outside pm2 (pid $pid)"; sleep 2; fi
      pm2 start server.js --name "$PM2_NAME" >/dev/null || die "pm2 start failed"
      pm2 save >/dev/null 2>&1 || true
      ok "started with pm2 ($PM2_NAME); run 'pm2 startup' once so it survives a reboot"
    fi
  else
    if pid="$(replica_pid)"; then
      kill -TERM "$pid"
      for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
      ok "stopped the running server (pid $pid)"
    fi
    owner="$(port_owner)"
    [ -z "$owner" ] || die "port $PORT is used by $owner: choose another with --console-port"
    mkdir -p "$(dirname "$LOG_FILE")"
    nohup node server.js >>"$LOG_FILE" 2>&1 </dev/null &
    ok "started (pid $!), log: $LOG_FILE"
    warn "pm2 is not installed: the server stops on reboot (npm i -g pm2, then run this again)"
  fi

  WAIT="$(helper wait 60)"; WAIT_RC=$?
  ADMIN="$(printf '%s\n' "$WAIT" | sed -n 's/^ADMIN //p')"
  if [ "$WAIT_RC" = 0 ]; then
    ok "engine running: $(printf '%s\n' "$WAIT" | sed -n 's/^RUNNING //p')"
  elif [ "$WAIT_RC" = 3 ]; then
    die "the server did not come up: see $([ "$USED_PM2" = 1 ] && echo "pm2 logs $PM2_NAME" || echo "$LOG_FILE")"
  else
    warn "the server is up but the engine is not running:"
    printf '%s\n' "$WAIT" | sed -n 's/^ERROR /        /p; s/^MISSING /        /p'
  fi
fi

if [ "$DO_CRON" = 1 ]; then
  bash scripts/install-automation.sh && ok "cron jobs installed" || warn "installing the cron jobs failed"
fi

# ---------------------------------------------------------------- summary
printf '\n%sDone.%s Console: http://localhost:%s/\n' "$B" "$N" "$PORT"
if [ "$DO_START" = 1 ] && [ "${ADMIN:-}" = "needed" ]; then
  sleep 1
  if [ "$USED_PM2" = 1 ]; then CODE="$(pm2 logs "$PM2_NAME" --lines 200 --nostream 2>/dev/null | sed -n 's/.*First-run setup code: \([0-9A-F-]*\).*/\1/p' | tail -1)"
  else CODE="$(sed -n 's/.*First-run setup code: \([0-9A-F-]*\).*/\1/p' "$LOG_FILE" | tail -1)"; fi
  echo "First visit: enter the setup code ${B}${CODE:-(see the server log)}${N} and choose an admin password."
fi
echo "Next: add branches in the console (Cluster), install their triggers (Maintenance), save and restart."
