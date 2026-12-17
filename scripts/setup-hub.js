"use strict";
/**
 * scripts/setup-hub.js — the Node half of scripts/setup-hub.sh. Run that
 * script, not this one. Hub details arrive in environment variables
 * (HUB_URL or HUB_CLIENT/HOST/PORT/USER/DATABASE, HUB_PASSWORD, HUB_SSL,
 * HUB_SSL_INSECURE, HUB_ID; HUB_KEEP=1 reuses the configured hub), so the
 * password never appears in a command line.
 *
 *   current     one line describing the configured hub (exit 1: none)
 *   probe       connects; prints "OK <version>", "T <table> <pk,cols|->",
 *               "CUR <table>" for each table configured today (exit 2: failed)
 *   write       TABLES=a,b [CONSOLE_PORT=n]: saves hub + tables to the config
 *   provision   creates sym_change_log / sym_checkpoint on the hub
 *   wait        [SECONDS]: waits for the running server's engine
 */
const CONFIG = require("../lib/config");

const env = process.env;
const die = (msg, code = 1) => {
  console.error(msg);
  process.exit(code);
};
const current = () => CONFIG.load().cfg;
const describe = (n) =>
  `${n.id}  ${n.client === "pg" ? "postgres" : "mysql"}://${n.user ? `${n.user}@` : ""}${n.host}:${n.port}/${n.database}${n.ssl ? " (ssl)" : ""}`;

/** The hub as the environment describes it, falling back to the configured one. */
function hubFromEnv() {
  const prev = current()?.hub || null;
  if (env.HUB_KEEP === "1") {
    if (!prev) die("There is no hub in the configuration to keep.");
    return { ...prev };
  }
  const client = /^(pg|postgres|postgresql)$/i.test(env.HUB_CLIENT || "") ? "pg" : "mysql";
  let n = {
    client,
    host: env.HUB_HOST || "",
    port: parseInt(env.HUB_PORT, 10) || (client === "pg" ? 5432 : 3306),
    user: env.HUB_USER || "",
    password: "",
    database: env.HUB_DATABASE || "",
  };
  if (env.HUB_URL) {
    let u;
    try {
      u = new URL(env.HUB_URL);
    } catch {
      die("The hub URL is not valid. Example: mysql://replica@10.0.0.5:3306/shop");
    }
    const c = /^postgres(ql)?:$/.test(u.protocol) ? "pg" : u.protocol === "mysql:" ? "mysql" : null;
    if (!c) die("The hub URL must start with mysql:// or postgres://");
    n = {
      client: c,
      host: u.hostname.replace(/^\[|\]$/g, ""),
      port: u.port ? parseInt(u.port, 10) : c === "pg" ? 5432 : 3306,
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: decodeURIComponent(u.pathname.slice(1)),
    };
  }
  if (env.HUB_PASSWORD) n.password = env.HUB_PASSWORD;
  n.id = env.HUB_ID || prev?.id || "NODE_MAIN_HUB";
  n.ssl = env.HUB_SSL === "1";
  n.sslInsecure = env.HUB_SSL_INSECURE === "1";
  // Same database as today and no password given: keep the stored one.
  const same =
    prev && prev.client === n.client && prev.host === n.host && prev.port === n.port &&
    prev.user === n.user && prev.database === n.database;
  if (!n.password && same) n.password = prev.password;
  if (prev && prev.id === n.id) n.syncToken = prev.syncToken;
  if (!n.host || !n.database) die("The hub needs at least a host and a database.");
  return n;
}

async function probe() {
  const { probeNode } = require("../lib/web");
  const n = hubFromEnv();
  const r = await probeNode(n);
  if (!r.ok) die(`Cannot connect to ${describe(n)}: ${r.error}`, 2);
  console.log(`OK ${r.version} (${r.latencyMs} ms)`);
  for (const t of r.tables) console.log(`T ${t.name} ${t.pk.length ? t.pk.join(",") : "-"}`);
  for (const t of current()?.tables || []) console.log(`CUR ${t.name}`);
}

function write() {
  const hub = hubFromEnv();
  const cfg = current() || CONFIG.normalize({});
  const names = String(env.TABLES || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!names.length) die("No tables chosen.");
  const before = new Map(cfg.tables.map((t) => [t.name, t]));
  const changed = names.join(",") !== cfg.tables.map((t) => t.name).join(",");
  cfg.hub = hub;
  cfg.branches = cfg.branches.filter((b) => b.id !== hub.id);
  // keep a column selection made earlier in the console for tables still chosen
  cfg.tables = names.map((name) => before.get(name) || { name, columns: null });
  if (env.CONSOLE_PORT) {
    const port = parseInt(env.CONSOLE_PORT, 10);
    if (port === 3000) delete cfg.settings.PORT;
    else cfg.settings.PORT = port;
  }
  const errors = CONFIG.validate(CONFIG.normalize(cfg));
  if (errors.length) die(errors.map((e) => `  ${e.path}: ${e.message}`).join("\n"));
  CONFIG.save(cfg);
  console.log(`Saved ${CONFIG.CONFIG_PATH}`);
  if (changed && cfg.branches.length)
    console.log(
      `NOTE The table list changed: ${cfg.branches.map((b) => b.id).join(", ")} need their triggers ` +
        "reinstalled (console: Maintenance > Install triggers).",
    );
}

async function provision() {
  const C = require("../lib/common");
  const { provisionNode } = require("../lib/engine");
  const hub = C.loadCluster().hub;
  const node = { ...hub, db: C.connect(hub, { max: 2 }) };
  try {
    await provisionNode(node);
  } finally {
    await node.db.destroy();
  }
}

async function wait(seconds) {
  const v = CONFIG.values(current());
  const base = `http://127.0.0.1:${v.PORT}`;
  const until = Date.now() + seconds * 1000;
  let last = null;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${base}/health`, { headers: { "x-api-key": v.API_SECRET_KEY } });
      last = { status: r.status, body: await r.json().catch(() => ({})) };
      if (r.ok || last.body.mode === "error" || last.body.mode === "setup") break;
    } catch {
      last = null; // not listening yet
    }
    await new Promise((res) => setTimeout(res, 1000));
  }
  let admin = "unknown";
  try {
    admin = (await (await fetch(`${base}/api/session`)).json()).needsAdmin ? "needed" : "set";
  } catch {
    /* reported below */
  }
  if (!last) die(`The server did not answer on ${base} within ${seconds}s.`, 3);
  console.log(`ADMIN ${admin}`);
  if (last.status === 200) {
    const b = last.body;
    console.log(`RUNNING healthy=${b.healthy} branches=${(b.branches || []).length}`);
    return;
  }
  const b = last.body;
  console.log(`MODE ${b.mode || last.status}`);
  if (b.error) console.log(`ERROR ${b.error}`);
  for (const m of b.missing || []) console.log(`MISSING ${m}`);
  process.exit(1);
}

const [cmd, arg] = process.argv.slice(2);
const run = {
  current: () => {
    const hub = current()?.hub;
    if (!hub) process.exit(1);
    console.log(describe(hub));
  },
  probe,
  write,
  provision,
  wait: () => wait(parseInt(arg, 10) || 60),
}[cmd];
if (!run) die("Run scripts/setup-hub.sh instead.", 2);
Promise.resolve(run())
  .then(() => process.exit(0))
  .catch((err) => die(err.message, 1));
