"use strict";
/**
 * lib/config.js — the replica's configuration, kept in config/replica.json
 * and edited from the web UI. Replaces .env.
 *
 * The file is structured (hub, branches, tables, settings); values() flattens
 * it to the setting names the code has always read (LOCAL_URL, BRANCHES_JSON,
 * BATCH_SIZE, ...), so the engine and the CLI tools did not have to change.
 *
 * The only environment variable left is REPLICA_CONFIG: another path for the
 * file (tests, or a second engine on one machine).
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = path.join(__dirname, "..");
const CONFIG_PATH = path.resolve(
  process.env.REPLICA_CONFIG || path.join(ROOT, "config", "replica.json"),
);

/* ------------------------------------------------------------------ */
/* Engine settings: one list drives validation, defaults and the UI   */
/* ------------------------------------------------------------------ */

const SETTINGS = [
  // group, key, type, default, limits, label, help
  { group: "Sync", key: "POLL_INTERVAL_MS", type: "int", def: 2000, min: 250, unit: "ms", label: "Poll interval", help: "How often each worker checks for new events when idle." },
  { group: "Sync", key: "MAX_BACKOFF_MS", type: "int", def: 30000, min: 1000, unit: "ms", label: "Max backoff", help: "Longest wait between retries after errors." },
  { group: "Sync", key: "BATCH_SIZE", type: "int", def: 500, min: 1, max: 5000, unit: "events", label: "Batch size", help: "Events applied per transaction." },
  { group: "Sync", key: "UPSERT_CHUNK_SIZE", type: "int", def: 200, min: 1, max: 2000, unit: "rows", label: "Upsert chunk", help: "Rows per INSERT statement." },
  { group: "Sync", key: "SYNC_SETTLE_MS", type: "int", def: 3000, min: 0, unit: "ms", label: "Settle time", help: "Only read events older than this, so a slow transaction cannot be stepped over. 0 disables." },
  { group: "Sync", key: "RELAY_ENABLED", type: "bool", def: true, label: "Relay branch changes", help: "Forward each branch's changes to the other branches through the hub." },
  { group: "Sync", key: "DEPENDENCY_ORDER_TTL_MS", type: "int", def: 60000, min: 1000, unit: "ms", label: "FK order cache", help: "How long the foreign-key apply order is cached." },

  { group: "Safety", key: "LWW_BY_UPDATED_AT", type: "bool", def: true, label: "Last writer wins", help: "An older snapshot never overwrites a row with a newer updated_at." },
  { group: "Safety", key: "VERIFY_AFTER_APPLY", type: "bool", def: true, label: "Verify after apply", help: "Check every row landed before the checkpoint moves." },
  { group: "Safety", key: "FAIL_ON_MISSING_TRIGGERS", type: "bool", def: true, label: "Halt on missing triggers", help: "A node with missing or stale triggers is halted instead of syncing blind." },
  { group: "Safety", key: "SETUP_TRIGGERS_ON_STARTUP", type: "bool", def: false, label: "Recreate triggers on start", help: "Reinstall every trigger when the engine starts. Writes during the reinstall are not logged on MySQL." },
  { group: "Safety", key: "EXPECTED_TRIGGERS_PER_TABLE", type: "int", def: 3, min: 1, max: 10, unit: "triggers", label: "Triggers per table (MySQL)", help: "Insert, update and delete: 3." },

  { group: "Monitoring", key: "LOG_FIDELITY_INTERVAL_MS", type: "int", def: 120000, min: 30000, unit: "ms", label: "Log-fidelity check every", help: "How often tables are checked for writes that bypassed the triggers." },
  { group: "Monitoring", key: "LOG_FIDELITY_ALERT_LAG_MS", type: "int", def: 300000, min: 60000, unit: "ms", label: "Log-fidelity alert after", help: "How long an unlogged write may stand before it is reported." },
  { group: "Monitoring", key: "LOG_FIDELITY_WEBHOOK_URL", type: "url", def: "", label: "Alert webhook", help: "Optional. Receives a JSON POST for each log-fidelity alert." },
  { group: "Monitoring", key: "HEALTH_CACHE_TTL_MS", type: "int", def: 30000, min: 1000, unit: "ms", label: "Row-count cache", help: "How long approximate row counts are cached for /health." },

  { group: "Connection pools", key: "HUB_POOL_MIN", type: "int", def: 4, min: 0, max: 200, unit: "conns", label: "Hub pool min" },
  { group: "Connection pools", key: "HUB_POOL_MAX", type: "int", def: 50, min: 1, max: 200, unit: "conns", label: "Hub pool max" },
  { group: "Connection pools", key: "HUB_POOL_ACQUIRE_TIMEOUT_MS", type: "int", def: 10000, min: 1000, unit: "ms", label: "Hub acquire timeout" },
  { group: "Connection pools", key: "HUB_POOL_IDLE_TIMEOUT_MS", type: "int", def: 30000, min: 5000, unit: "ms", label: "Hub idle timeout" },
  { group: "Connection pools", key: "BRANCH_POOL_MIN", type: "int", def: 0, min: 0, max: 200, unit: "conns", label: "Branch pool min" },
  { group: "Connection pools", key: "BRANCH_POOL_MAX", type: "int", def: 10, min: 1, max: 200, unit: "conns", label: "Branch pool max" },
  { group: "Connection pools", key: "BRANCH_POOL_ACQUIRE_TIMEOUT_MS", type: "int", def: 10000, min: 1000, unit: "ms", label: "Branch acquire timeout" },
  { group: "Connection pools", key: "BRANCH_POOL_IDLE_TIMEOUT_MS", type: "int", def: 30000, min: 5000, unit: "ms", label: "Branch idle timeout" },

  { group: "Web and API", key: "PORT", type: "int", def: 3000, min: 1, max: 65535, label: "Port", help: "Port for this UI and /health." },
  { group: "Web and API", key: "RATE_LIMIT_MAX", type: "int", def: 60, min: 1, unit: "per min", label: "API rate limit", help: "Requests per minute per address on /health and /resume." },
  { group: "Web and API", key: "TRUST_PROXY", type: "bool", def: false, label: "Behind a reverse proxy", help: "Trust X-Forwarded-* from one proxy hop (needed for rate limits and secure cookies behind nginx)." },
  { group: "Web and API", key: "ALLOWED_ORIGINS", type: "string", def: "", label: "CORS origins", help: "Comma-separated origins allowed to call /health from a browser. Empty: none." },
  { group: "Web and API", key: "SHUTDOWN_TIMEOUT_MS", type: "int", def: 10000, min: 2000, unit: "ms", label: "Shutdown timeout" },

  { group: "Maintenance", key: "PRUNE_DAYS", type: "int", def: 90, min: 1, unit: "days", label: "Prune events older than", help: "prune-log never deletes an event a node has not consumed, whatever its age." },
  { group: "Maintenance", key: "CHECK_TIMEOUT_MS", type: "int", def: 3000, min: 500, unit: "ms", label: "Ping timeout" },
  { group: "Maintenance", key: "LOG_LEVEL", type: "enum", def: "info", options: ["error", "warn", "info", "debug"], label: "Log level" },
];
const SETTING = new Map(SETTINGS.map((s) => [s.key, s]));

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

const ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,49}$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const randomHex = (bytes = 32) => crypto.randomBytes(bytes).toString("hex");
const tokenKey = (id) => `SYNC_TOKEN_${String(id).replace(/^NODE_/, "")}`;

function normClient(c) {
  const x = String(c || "mysql").toLowerCase().trim();
  if (x === "pg" || x === "postgres" || x === "postgresql") return "pg";
  return "mysql";
}

/** mysql://user:pass@host:port/db  <->  { host, port, user, password, database } */
function parseUrl(urlStr, client) {
  const u = new URL(urlStr);
  return {
    host: u.hostname.replace(/^\[|\]$/g, "") || "127.0.0.1",
    port: u.port ? parseInt(u.port, 10) : client === "pg" ? 5432 : 3306,
    user: u.username ? decodeURIComponent(u.username) : "",
    password: u.password ? decodeURIComponent(u.password) : "",
    database: decodeURIComponent(u.pathname.slice(1)),
  };
}

function nodeUrl(n) {
  const scheme = n.client === "pg" ? "postgres" : "mysql";
  const auth = n.user
    ? `${encodeURIComponent(n.user)}${n.password ? `:${encodeURIComponent(n.password)}` : ""}@`
    : "";
  const host = n.host.includes(":") ? `[${n.host}]` : n.host;
  return `${scheme}://${auth}${host}:${n.port}/${encodeURIComponent(n.database)}`;
}

function settingValue(cfg, key) {
  const s = SETTING.get(key);
  const v = cfg?.settings?.[key];
  return v === undefined || v === null ? s.def : v;
}

/* ------------------------------------------------------------------ */
/* Load / save                                                        */
/* ------------------------------------------------------------------ */

/** { cfg, error }: cfg is null when the file is missing or unreadable. */
function load() {
  let text;
  try {
    text = fs.readFileSync(CONFIG_PATH, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { cfg: null, error: null };
    return { cfg: null, error: `cannot read ${CONFIG_PATH}: ${err.message}` };
  }
  try {
    return { cfg: normalize(JSON.parse(text)), error: null };
  } catch (err) {
    return { cfg: null, error: `${CONFIG_PATH} is not valid JSON: ${err.message}` };
  }
}

/** Fills in anything a saved file may lack, so readers never see undefined. */
function normalize(cfg) {
  const node = (n, isHub) => ({
    id: String(n?.id || (isHub ? "NODE_MAIN_HUB" : "")),
    client: normClient(n?.client),
    host: String(n?.host || ""),
    port: Number(n?.port) || (normClient(n?.client) === "pg" ? 5432 : 3306),
    user: String(n?.user || ""),
    password: String(n?.password || ""),
    database: String(n?.database || ""),
    ssl: n?.ssl === true,
    sslInsecure: n?.sslInsecure === true,
    syncToken: String(n?.syncToken || ""),
  });
  return {
    version: 1,
    hub: cfg?.hub ? node(cfg.hub, true) : null,
    branches: Array.isArray(cfg?.branches) ? cfg.branches.map((b) => node(b, false)) : [],
    tables: Array.isArray(cfg?.tables)
      ? cfg.tables.map((t) => ({
          name: String(t?.name || ""),
          columns: Array.isArray(t?.columns) && t.columns.length ? t.columns.map(String) : null,
        }))
      : [],
    settings: cfg?.settings && typeof cfg.settings === "object" ? { ...cfg.settings } : {},
    repairRules: cfg?.repairRules && typeof cfg.repairRules === "object" ? cfg.repairRules : null,
    apiKey: String(cfg?.apiKey || ""),
    admin: {
      passwordHash: String(cfg?.admin?.passwordHash || ""),
      sessionSecret: String(cfg?.admin?.sessionSecret || ""),
    },
  };
}

/**
 * Atomic write, owner-only (the file holds database passwords). The previous
 * version is kept as replica.json.bak; an unreadable file is set aside, never
 * silently overwritten.
 */
function save(cfg) {
  const dir = path.dirname(CONFIG_PATH);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const full = fillSecrets(normalize(cfg));
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(full, null, 2) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (fs.existsSync(CONFIG_PATH)) {
    if (load().error) fs.renameSync(CONFIG_PATH, `${CONFIG_PATH}.unreadable-${Date.now()}`);
    else fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.bak`);
    try {
      fs.chmodSync(`${CONFIG_PATH}.bak`, 0o600);
    } catch {
      /* no .bak written */
    }
  }
  fs.renameSync(tmp, CONFIG_PATH);
  return full;
}

/** Generates whatever secret is still missing: sync tokens, API key, session secret. */
function fillSecrets(cfg) {
  for (const n of [cfg.hub, ...cfg.branches].filter(Boolean))
    if (!n.syncToken || n.syncToken.length < 32) n.syncToken = randomHex(32);
  if (!cfg.apiKey) cfg.apiKey = randomHex(24);
  if (!cfg.admin.sessionSecret) cfg.admin.sessionSecret = randomHex(32);
  return cfg;
}

/* ------------------------------------------------------------------ */
/* Validation                                                         */
/* ------------------------------------------------------------------ */

/** [{ path, message }] — empty when the config can be saved. */
function validate(cfg) {
  const errors = [];
  const err = (p, m) => errors.push({ path: p, message: m });
  const ids = new Set();
  const checkNode = (n, p) => {
    if (!ID_RE.test(n.id)) err(`${p}.id`, "Letters, digits and _ only, starting with a letter, at most 50.");
    else if (ids.has(n.id)) err(`${p}.id`, `Another node already uses ${n.id}.`);
    else if ([...ids].some((i) => tokenKey(i) === tokenKey(n.id)))
      err(`${p}.id`, `${n.id} and another node differ only by the NODE_ prefix.`);
    ids.add(n.id);
    if (!n.host.trim()) err(`${p}.host`, "Enter the database host.");
    if (!Number.isInteger(n.port) || n.port < 1 || n.port > 65535) err(`${p}.port`, "Port must be 1 to 65535.");
    if (!n.database.trim()) err(`${p}.database`, "Enter the database name.");
  };
  if (!cfg.hub) err("hub", "The hub is not set up.");
  else checkNode(cfg.hub, "hub");
  cfg.branches.forEach((b, i) => checkNode(b, `branches.${i}`));

  const names = new Set();
  cfg.tables.forEach((t, i) => {
    if (!IDENT_RE.test(t.name)) err(`tables.${i}.name`, `"${t.name}" is not a plain table name.`);
    else if (names.has(t.name)) err(`tables.${i}.name`, `${t.name} is listed twice.`);
    else if (/^sym_/.test(t.name)) err(`tables.${i}.name`, "sym_* tables belong to the engine and cannot be synced.");
    names.add(t.name);
    for (const c of t.columns || [])
      if (!IDENT_RE.test(c)) err(`tables.${i}.columns`, `"${c}" is not a plain column name.`);
  });

  for (const [key, v] of Object.entries(cfg.settings)) {
    const s = SETTING.get(key);
    const p = `settings.${key}`;
    if (!s) err(p, `Unknown setting ${key}.`);
    else if (s.type === "int") {
      if (!Number.isInteger(v)) err(p, `${s.label} must be a whole number.`);
      else if (s.min !== undefined && v < s.min) err(p, `${s.label} must be at least ${s.min}.`);
      else if (s.max !== undefined && v > s.max) err(p, `${s.label} must be at most ${s.max}.`);
    } else if (s.type === "bool") {
      if (typeof v !== "boolean") err(p, `${s.label} must be on or off.`);
    } else if (s.type === "enum") {
      if (!s.options.includes(v)) err(p, `${s.label} must be one of ${s.options.join(", ")}.`);
    } else if (typeof v !== "string") err(p, `${s.label} must be text.`);
    else if (s.type === "url" && v && !/^https?:\/\/\S+$/.test(v)) err(p, `${s.label} must be an http(s) URL.`);
  }
  if (cfg.repairRules !== null) {
    const r = cfg.repairRules;
    const okMap = (m) =>
      m === undefined ||
      (m && typeof m === "object" && Object.values(m).every((a) => Array.isArray(a) && a.every((c) => IDENT_RE.test(c))));
    if (typeof r !== "object" || !okMap(r.identity) || !okMap(r.ignore))
      err("repairRules", 'Repair rules must look like {"identity": {"table": ["col"]}, "ignore": {"table": ["col"]}}.');
  }
  return errors;
}

/** What the sync engine still needs before it can start (empty = ready). */
function missingForEngine(cfg) {
  if (!cfg) return ["No configuration saved yet."];
  const m = [];
  if (!cfg.hub) m.push("Set up the hub database.");
  if (!cfg.tables.length) m.push("Choose at least one table to sync.");
  if (!cfg.apiKey) m.push("API key missing (saving the configuration creates one).");
  for (const n of [cfg.hub, ...cfg.branches].filter(Boolean))
    if (!n.syncToken) m.push(`Sync token missing for ${n.id} (saving creates one).`);
  return m;
}

/* ------------------------------------------------------------------ */
/* Flat values (the names the code reads)                             */
/* ------------------------------------------------------------------ */

function values(cfg) {
  const v = {};
  for (const s of SETTINGS) v[s.key] = String(settingValue(cfg, s.key));
  if (!cfg) return v;
  if (cfg.hub) {
    v.LOCAL_ID = cfg.hub.id;
    v.LOCAL_CLIENT = cfg.hub.client;
    v.LOCAL_URL = nodeUrl(cfg.hub);
    v.LOCAL_SSL = String(cfg.hub.ssl);
    v.LOCAL_SSL_STRICT = String(!cfg.hub.sslInsecure);
  }
  v.BRANCHES_JSON = JSON.stringify(
    cfg.branches.map((b) => ({ id: b.id, client: b.client, url: nodeUrl(b), ssl: b.ssl, sslInsecure: b.sslInsecure })),
  );
  for (const n of [cfg.hub, ...cfg.branches].filter(Boolean)) if (n.syncToken) v[tokenKey(n.id)] = n.syncToken;
  v.ALLOWED_TABLES = cfg.tables.map((t) => t.name).join(",");
  v.ALLOWED_COLUMNS_JSON = JSON.stringify(
    Object.fromEntries(cfg.tables.filter((t) => t.columns).map((t) => [t.name, t.columns])),
  );
  if (cfg.apiKey) v.API_SECRET_KEY = cfg.apiKey;
  if (cfg.repairRules) v.REPAIR_RULES_JSON = JSON.stringify(cfg.repairRules);
  return v;
}

/** Fingerprint of everything the engine reads (not the admin login). */
function runtimeFingerprint(cfg) {
  if (!cfg) return null;
  const { admin, ...rest } = cfg;
  return crypto.createHash("sha256").update(JSON.stringify(rest)).digest("hex");
}

/* ------------------------------------------------------------------ */
/* What the browser may see                                           */
/* ------------------------------------------------------------------ */

/** Passwords, tokens and the admin hash never leave the server. */
function toPublic(cfg) {
  if (!cfg) return null;
  const node = (n) => {
    const { password, syncToken, ...rest } = n;
    return { ...rest, password: "", hasPassword: Boolean(password), hasSyncToken: Boolean(syncToken) };
  };
  return {
    hub: cfg.hub ? node(cfg.hub) : null,
    branches: cfg.branches.map(node),
    tables: cfg.tables,
    settings: Object.fromEntries(SETTINGS.map((s) => [s.key, settingValue(cfg, s.key)])),
    repairRules: cfg.repairRules,
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyHint: cfg.apiKey ? `…${cfg.apiKey.slice(-4)}` : null,
  };
}

/**
 * Rebuilds a full config from what the browser sent. A node's password is
 * kept when the field comes back empty with keepPassword set; its sync token
 * is always kept (matched by id), so saving never breaks installed triggers.
 */
function fromPublic(incoming, current) {
  const cur = current || normalize({});
  const byId = new Map([cur.hub, ...cur.branches].filter(Boolean).map((n) => [n.id, n]));
  const node = (n) => {
    const prev = byId.get(String(n?.id || ""));
    const password = n?.password ? String(n.password) : n?.keepPassword && prev ? prev.password : "";
    return {
      id: String(n?.id || "").trim(),
      client: normClient(n?.client),
      host: String(n?.host || "").trim(),
      port: parseInt(n?.port, 10),
      user: String(n?.user || "").trim(),
      password,
      database: String(n?.database || "").trim(),
      ssl: n?.ssl === true,
      sslInsecure: n?.sslInsecure === true,
      syncToken: prev?.syncToken || "",
    };
  };
  const settings = {};
  for (const [k, v] of Object.entries(incoming?.settings || {})) {
    const s = SETTING.get(k);
    if (!s) {
      settings[k] = v; // validate() reports it
      continue;
    }
    if (s.type === "int") settings[k] = typeof v === "number" ? v : Number(String(v).trim());
    else if (s.type === "bool") settings[k] = v === true || v === "true";
    else settings[k] = String(v ?? "").trim();
    if (settings[k] === s.def) delete settings[k]; // store only what differs
  }
  return {
    version: 1,
    hub: incoming?.hub ? node(incoming.hub) : null,
    branches: Array.isArray(incoming?.branches) ? incoming.branches.map(node) : [],
    tables: Array.isArray(incoming?.tables)
      ? incoming.tables.map((t) => ({
          name: String(t?.name || "").trim(),
          columns: Array.isArray(t?.columns) && t.columns.length ? t.columns.map((c) => String(c).trim()) : null,
        }))
      : [],
    settings,
    repairRules: incoming?.repairRules === undefined ? cur.repairRules : incoming.repairRules,
    apiKey: cur.apiKey,
    admin: cur.admin,
  };
}

/* ------------------------------------------------------------------ */
/* Import from a legacy .env                                          */
/* ------------------------------------------------------------------ */

function importEnvFile(envPath = path.join(ROOT, ".env")) {
  const env = require("dotenv").parse(fs.readFileSync(envPath));
  const json = (k, fb) => {
    if (!env[k]) return fb;
    try {
      return JSON.parse(env[k]);
    } catch (e) {
      throw new Error(`${k} in ${envPath} is not valid JSON: ${e.message}`);
    }
  };
  const node = (id, client, url, ssl, sslInsecure) => {
    const c = normClient(client);
    return { id, client: c, ...parseUrl(url, c), ssl, sslInsecure, syncToken: env[tokenKey(id)] || "" };
  };
  const cols = json("ALLOWED_COLUMNS_JSON", {});
  const settings = {};
  for (const s of SETTINGS) {
    const raw = env[s.key];
    if (raw === undefined || raw === "") continue;
    if (s.type === "int") {
      const n = parseInt(raw, 10);
      if (!Number.isNaN(n)) settings[s.key] = n;
    } else if (s.type === "bool") settings[s.key] = raw === "true" || raw === "1";
    else settings[s.key] = raw;
  }
  return normalize({
    hub: env.LOCAL_URL
      ? node(env.LOCAL_ID || "NODE_MAIN_HUB", env.LOCAL_CLIENT, env.LOCAL_URL, env.LOCAL_SSL === "true" || env.LOCAL_SSL === "1", env.LOCAL_SSL_STRICT === "false")
      : null,
    branches: json("BRANCHES_JSON", []).map((b) => node(b.id, b.client, b.url, b.ssl === true, b.sslInsecure === true)),
    tables: (env.ALLOWED_TABLES || "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean)
      .map((name) => ({ name, columns: Array.isArray(cols[name]) && cols[name].length ? cols[name] : null })),
    settings,
    repairRules: json("REPAIR_RULES_JSON", null),
    apiKey: env.API_SECRET_KEY || "",
  });
}

/* ------------------------------------------------------------------ */
/* Admin password + sessions                                          */
/* ------------------------------------------------------------------ */

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function checkPassword(pw, stored) {
  const [alg, N, r, p, salt, hash] = String(stored).split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64");
  const got = crypto.scryptSync(String(pw), Buffer.from(salt, "base64"), want.length, {
    N: Number(N), r: Number(r), p: Number(p),
  });
  return crypto.timingSafeEqual(got, want);
}

module.exports = {
  CONFIG_PATH,
  SETTINGS,
  load,
  save,
  normalize,
  validate,
  missingForEngine,
  values,
  runtimeFingerprint,
  toPublic,
  fromPublic,
  importEnvFile,
  hashPassword,
  checkPassword,
  nodeUrl,
  randomHex,
};
