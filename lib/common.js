"use strict";
/**
 * lib/common.js — everything the engine and the CLI tools share.
 *
 * Replaces the copies of env parsing, connection building, PK lookup,
 * FK ordering and sync-bypass logic that used to live separately in
 * server.js, triggers.js, node-copy.js, fix-drift.js, reconcile.js,
 * restore-from-log.js and watch-dog.js.
 */
// Settings come from config/replica.json (edited in the web UI), flattened to
// the names the code has always used. See lib/config.js.
const CONFIG = require("./config");
const CONFIG_STATE = CONFIG.load();
const VALUES = CONFIG.values(CONFIG_STATE.cfg);
const knex = require("knex");
const winston = require("winston");
const { decodeCompositeKey } = require("../pk-codec");

/* ------------------------------------------------------------------ */
/* Logger                                                             */
/* ------------------------------------------------------------------ */

const logger = winston.createLogger({
  level: VALUES.LOG_LEVEL || "info",
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.printf(
      ({ timestamp, level, message, stack }) =>
        `[${timestamp}] [pid:${process.pid}] [${level.toUpperCase()}]: ${stack || message}`,
    ),
  ),
  transports: [new winston.transports.Console()],
});

function fail(msg) {
  logger.error(`CRITICAL: ${msg}`);
  process.exit(1);
}

/* ------------------------------------------------------------------ */
/* Settings                                                           */
/* ------------------------------------------------------------------ */

const setting = (name) => VALUES[name];

function requireSetting(name) {
  const v = VALUES[name];
  if (!v)
    fail(
      CONFIG_STATE.error
        ? CONFIG_STATE.error
        : `${name} is not configured. Finish setup in the web UI (node server.js), ` +
            `or import an old .env with: node scripts/config.js import-env`,
    );
  return v;
}

function intSetting(name, dv, { min, max } = {}) {
  const raw = VALUES[name];
  let v = raw !== undefined && raw !== "" ? parseInt(raw, 10) : dv;
  if (Number.isNaN(v)) {
    logger.warn(`Invalid integer ${name}="${raw}", using ${dv}`);
    v = dv;
  }
  if (min !== undefined) v = Math.max(min, v);
  if (max !== undefined) v = Math.min(max, v);
  return v;
}

function boolSetting(name, dv = false) {
  const raw = VALUES[name];
  if (raw === undefined || raw === "") return dv;
  return raw === "true" || raw === "1";
}

function jsonSetting(name, fallback) {
  const raw = VALUES[name];
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    return fail(`Invalid JSON in ${name}: ${err.message}`);
  }
}

/* ------------------------------------------------------------------ */
/* Identifiers / dialect                                              */
/* ------------------------------------------------------------------ */

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function assertSafeIdentifier(name, kind = "identifier") {
  if (typeof name !== "string" || !IDENT_RE.test(name))
    throw new Error(
      `Unsafe ${kind} identifier ${JSON.stringify(name)}: must match ${IDENT_RE}`,
    );
  return name;
}

function normalizeClient(c) {
  if (!c) return "mysql2";
  const x = c.toLowerCase().trim();
  if (x === "mysql") return "mysql2";
  if (x === "postgresql") return "pg";
  return x;
}
const isPg = (c) => c === "pg" || c === "postgres";
const isMysql = (c) => c === "mysql2" || c === "mysql";

function quoteIdent(client, name) {
  assertSafeIdentifier(name, "SQL");
  return isPg(client) ? `"${name}"` : `\`${name}\``;
}

/* ------------------------------------------------------------------ */
/* Allow-lists                                                        */
/* ------------------------------------------------------------------ */

const ALLOWED_TABLES = new Set(
  (VALUES.ALLOWED_TABLES || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean),
);
for (const t of ALLOWED_TABLES) assertSafeIdentifier(t, "table");

const ALLOWED_COLUMNS = jsonSetting("ALLOWED_COLUMNS_JSON", {});
function allowedColumns(table) {
  const l = ALLOWED_COLUMNS[table];
  return Array.isArray(l) && l.length ? l : null;
}

/* ------------------------------------------------------------------ */
/* Cluster + connections                                              */
/* ------------------------------------------------------------------ */

function parseConnectionString(urlStr, defaultPort = 3306) {
  if (!urlStr) throw new Error("parseConnectionString: empty");
  let u;
  try {
    u = new URL(urlStr);
  } catch (err) {
    throw new Error(`Invalid connection string: ${err.message}`);
  }
  return {
    host: u.hostname || "127.0.0.1",
    port: u.port ? parseInt(u.port, 10) : defaultPort,
    user: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    database: decodeURIComponent(u.pathname.slice(1)),
  };
}

/** Reads LOCAL_* and BRANCHES_JSON once. Nodes carry no connection yet. */
function loadCluster() {
  const hub = {
    id: VALUES.LOCAL_ID || "NODE_MAIN_HUB",
    client: normalizeClient(VALUES.LOCAL_CLIENT),
    url: requireSetting("LOCAL_URL"),
    ssl: boolSetting("LOCAL_SSL", false),
    sslStrict: boolSetting("LOCAL_SSL_STRICT", true),
    isHub: true,
  };
  const raw = jsonSetting("BRANCHES_JSON", []);
  if (!Array.isArray(raw)) fail("BRANCHES_JSON must be an array");
  const branches = raw.map((b) => {
    if (!b.id || !b.url)
      fail(`BRANCHES_JSON entry needs id+url: ${JSON.stringify(b)}`);
    return {
      id: b.id,
      client: normalizeClient(b.client),
      url: b.url,
      ssl: b.ssl === true,
      sslStrict: b.sslInsecure !== true,
      isHub: false,
    };
  });
  return { hub, branches, all: [hub, ...branches] };
}

/**
 * Builds a knex instance for a node.
 *   utc  — pin the session time zone to UTC (use for comparing/copying rows)
 *   raw  — return dates/bigints/decimals as strings so rows round-trip exactly
 */
function connect(
  node,
  {
    min = 0,
    max = 4,
    acquireTimeoutMillis = 10000,
    idleTimeoutMillis = 30000,
    utc = false,
    raw = false,
  } = {},
) {
  let connection;
  if (isPg(node.client)) {
    connection = {
      connectionString: node.url,
      ssl: node.ssl ? { rejectUnauthorized: node.sslStrict !== false } : false,
    };
  } else {
    connection = parseConnectionString(node.url, 3306);
    if (node.ssl)
      connection.ssl = { rejectUnauthorized: node.sslStrict !== false };
    if (raw)
      Object.assign(connection, {
        dateStrings: true,
        supportBigNumbers: true,
        bigNumberStrings: true,
      });
  }
  const pool = { min, max, acquireTimeoutMillis, idleTimeoutMillis };
  if (utc)
    pool.afterCreate = (conn, done) =>
      conn.query(
        isPg(node.client) ? "SET TIME ZONE 'UTC'" : "SET time_zone = '+00:00'",
        (err) => done(err, conn),
      );
  return knex({ client: node.client, connection, pool });
}

function getSyncToken(nodeId) {
  const key = `SYNC_TOKEN_${String(nodeId).replace(/^NODE_/, "")}`;
  const v = VALUES[key];
  if (!v || v.length < 32)
    throw new Error(
      `Missing/short sync token for ${nodeId}. Save the configuration in the web UI to generate one.`,
    );
  return v;
}

/* ------------------------------------------------------------------ */
/* Schema metadata (cached)                                           */
/* ------------------------------------------------------------------ */

const META = new Map();
function cached(key, fn) {
  if (!META.has(key)) {
    const p = fn();
    p.catch(() => META.delete(key));
    META.set(key, p);
  }
  return META.get(key);
}

function pkColumns(node, table) {
  assertSafeIdentifier(table, "table");
  return cached(`pk:${node.id}:${table}`, async () => {
    if (isPg(node.client)) {
      const res = await node.db.raw(
        `SELECT a.attname FROM pg_index i
         JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
         WHERE i.indrelid = ?::regclass AND i.indisprimary ORDER BY k.ord`,
        [table],
      );
      return res.rows.map((r) => r.attname);
    }
    const res = await node.db.raw(
      `SHOW KEYS FROM ?? WHERE Key_name = 'PRIMARY'`,
      [table],
    );
    return (res[0] || res)
      .slice()
      .sort((a, b) => Number(a.Seq_in_index) - Number(b.Seq_in_index))
      .map((r) => r.Column_name);
  });
}

async function requirePk(node, table) {
  const cols = await pkColumns(node, table);
  if (!cols.length) throw new Error(`No primary key on ${node.id}.${table}`);
  return cols;
}

function tableColumns(node, table) {
  assertSafeIdentifier(table, "table");
  return cached(`cols:${node.id}:${table}`, async () => {
    if (isPg(node.client)) {
      const res = await node.db.raw(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name = ? AND table_schema = current_schema()
         ORDER BY ordinal_position`,
        [table],
      );
      return res.rows.map((r) => r.column_name);
    }
    const res = await node.db.raw(
      `SELECT COLUMN_NAME AS column_name FROM information_schema.columns
       WHERE table_name = ? AND table_schema = DATABASE()
       ORDER BY ORDINAL_POSITION`,
      [table],
    );
    return (res[0] || res).map((r) => r.column_name || r.COLUMN_NAME);
  });
}

function clearMetaCache(nodeId) {
  for (const k of [...META.keys()])
    if (!nodeId || k.split(":")[1] === nodeId) META.delete(k);
}

/* ------------------------------------------------------------------ */
/* FK dependency order                                                */
/* ------------------------------------------------------------------ */

const FK_EDGES = new Map(); // nodeId -> { ts, edges }

async function fkEdges(node, ttlMs) {
  const hit = FK_EDGES.get(node.id);
  if (hit && Date.now() - hit.ts < ttlMs) return hit.edges;
  let edges;
  if (isPg(node.client)) {
    const res = await node.db.raw(
      `SELECT kcu.table_name AS child, ccu.table_name AS parent
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
       WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = current_schema()`,
    );
    edges = res.rows;
  } else {
    const res = await node.db.raw(
      `SELECT TABLE_NAME AS child, REFERENCED_TABLE_NAME AS parent
       FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`,
    );
    edges = (res[0] || res).map((r) => ({
      child: r.child || r.CHILD,
      parent: r.parent || r.PARENT,
    }));
  }
  FK_EDGES.set(node.id, { ts: Date.now(), edges });
  return edges;
}

/**
 * Parents-before-children order for the given tables. Every requested table
 * is always returned (the FK graph is cached, the order is not — caching the
 * order per call dropped tables that were absent from the first call).
 * Throws on a real FK cycle.
 */
async function dependencyOrder(node, tables, { ttlMs = 60000 } = {}) {
  const edges = await fkEdges(node, ttlMs);
  const inSet = new Set(tables);
  const parentsOf = new Map(tables.map((t) => [t, new Set()]));
  for (const e of edges)
    if (inSet.has(e.child) && inSet.has(e.parent) && e.child !== e.parent)
      parentsOf.get(e.child).add(e.parent);

  const done = new Set();
  const visiting = new Set();
  const order = [];
  const cycles = [];
  function visit(t, stack) {
    if (done.has(t)) return;
    if (visiting.has(t)) {
      cycles.push(stack.slice(stack.indexOf(t)).concat(t));
      return;
    }
    visiting.add(t);
    stack.push(t);
    for (const p of parentsOf.get(t)) visit(p, stack);
    stack.pop();
    visiting.delete(t);
    done.add(t);
    order.push(t);
  }
  for (const t of tables) visit(t, []);
  if (cycles.length)
    throw new Error(
      `FK cycle on ${node.id}: ${cycles.map((c) => c.join(" -> ")).join("; ")}`,
    );
  return order;
}

/* ------------------------------------------------------------------ */
/* Keys                                                               */
/* ------------------------------------------------------------------ */

/** Canonical string for a PK tuple (same on every node). */
function keyString(values) {
  return values.length === 1
    ? String(values[0])
    : JSON.stringify(values.map((v) => (v == null ? null : String(v))));
}

/** primary_key_val (log) or keyString() output -> array of PK values. */
function keyTuple(key, pkCols, table) {
  return pkCols.length === 1
    ? [String(key)]
    : decodeCompositeKey(key, pkCols.length, table);
}

function whereKeys(qb, pkCols, tuples) {
  return pkCols.length === 1
    ? qb.whereIn(
        pkCols[0],
        tuples.map((t) => t[0]),
      )
    : qb.whereIn(pkCols, tuples);
}

async function existingKeys(db, table, pkCols, keys, chunk = 500) {
  const found = new Set();
  for (let i = 0; i < keys.length; i += chunk) {
    const tuples = keys
      .slice(i, i + chunk)
      .map((k) => keyTuple(k, pkCols, table));
    const rows = await whereKeys(db(table).select(pkCols), pkCols, tuples);
    for (const r of rows) found.add(keyString(pkCols.map((c) => r[c])));
  }
  return found;
}

async function deleteByKeys(db, table, pkCols, keys, chunk = 200) {
  for (let i = 0; i < keys.length; i += chunk) {
    const tuples = keys
      .slice(i, i + chunk)
      .map((k) => keyTuple(k, pkCols, table));
    await whereKeys(db(table), pkCols, tuples).del();
  }
}

/* ------------------------------------------------------------------ */
/* Sync bypass + upsert                                               */
/* ------------------------------------------------------------------ */

/**
 * Makes this transaction's writes invisible to the node's own triggers
 * (so they are not logged as local edits) and relaxes FK / zero-date checks.
 * Returns an async restore() to call in a finally block.
 */
async function beginBypass(trx, node) {
  const token = getSyncToken(node.id);
  if (isPg(node.client)) {
    await trx.raw("SELECT set_config('sym.sync_token', ?, true)", [token]);
    return async () => {};
  }
  if (!isMysql(node.client)) return async () => {};
  const prev = (await trx.raw("SELECT @@SESSION.sql_mode AS m"))[0][0].m;
  await trx.raw("SET @sym_sync_token = ?", [token]);
  await trx.raw("SET FOREIGN_KEY_CHECKS = 0");
  await trx.raw(
    "SET SESSION sql_mode = REPLACE(REPLACE(@@SESSION.sql_mode, 'NO_ZERO_DATE', ''), 'NO_ZERO_IN_DATE', '')",
  );
  return async () => {
    for (const [sql, args] of [
      ["SET SESSION sql_mode = ?", [prev]],
      ["SET FOREIGN_KEY_CHECKS = 1", []],
      ["SET @sym_sync_token = NULL", []],
    ]) {
      try {
        await trx.raw(sql, args);
      } catch (err) {
        logger.debug(`[Bypass] restore "${sql}": ${err.message}`);
      }
    }
  };
}

function normalizeValue(v) {
  if (v === undefined) return null;
  if (
    v !== null &&
    typeof v === "object" &&
    !(v instanceof Date) &&
    !Buffer.isBuffer(v)
  )
    return JSON.stringify(v);
  return v;
}

function buildUpsert(client, table, pkCols, cols, rows, { guard, ignore }) {
  const q = (n) => quoteIdent(client, n);
  const colList = cols.map(q).join(", ");
  const values = rows
    .map(() => `(${cols.map(() => "?").join(", ")})`)
    .join(", ");
  const params = rows.flatMap((r) => cols.map((c) => normalizeValue(r[c])));
  const updCols = cols.filter((c) => !pkCols.includes(c));
  const pg = isPg(client);

  if (ignore || !updCols.length)
    return {
      sql: pg
        ? `INSERT INTO ${q(table)} (${colList}) VALUES ${values} ON CONFLICT DO NOTHING`
        : `INSERT IGNORE INTO ${q(table)} (${colList}) VALUES ${values}`,
      params,
    };

  // Last-writer-wins by updated_at: an older snapshot never replaces a newer row.
  const lww = guard && cols.includes("updated_at");
  if (pg) {
    const ts = q("updated_at");
    const where = lww
      ? ` WHERE (EXCLUDED.${ts} IS NULL OR ${q(table)}.${ts} IS NULL OR EXCLUDED.${ts} >= ${q(table)}.${ts})`
      : "";
    return {
      sql:
        `INSERT INTO ${q(table)} (${colList}) VALUES ${values} ON CONFLICT (${pkCols.map(q).join(", ")}) ` +
        `DO UPDATE SET ${updCols.map((c) => `${q(c)} = EXCLUDED.${q(c)}`).join(", ")}${where}`,
      params,
    };
  }
  // MySQL evaluates ON DUPLICATE KEY UPDATE assignments left to right and later
  // ones see earlier results, so updated_at must be assigned LAST.
  const ts = q("updated_at");
  const cond = `(VALUES(${ts}) IS NULL OR ${ts} IS NULL OR VALUES(${ts}) >= ${ts})`;
  const ordered = lww
    ? [...updCols.filter((c) => c !== "updated_at"), "updated_at"]
    : updCols;
  const set = ordered
    .map((c) =>
      lww
        ? `${q(c)} = IF(${cond}, VALUES(${q(c)}), ${q(c)})`
        : `${q(c)} = VALUES(${q(c)})`,
    )
    .join(", ");
  return {
    sql: `INSERT INTO ${q(table)} (${colList}) VALUES ${values} ON DUPLICATE KEY UPDATE ${set}`,
    params,
  };
}

/**
 * Inserts rows, updating existing ones.
 *   guard  — don't overwrite a row whose updated_at is newer than the incoming one
 *   ignore — insert only rows that don't exist yet (never update)
 */
async function upsertRows(
  trx,
  client,
  table,
  pkCols,
  rows,
  { guard = false, ignore = false, chunkSize = 200 } = {},
) {
  if (!rows.length) return 0;
  const groups = new Map(); // rows with the same column set go in one statement
  for (const r of rows) {
    const sig = Object.keys(r).sort().join(",");
    if (!groups.has(sig)) groups.set(sig, []);
    groups.get(sig).push(r);
  }
  let n = 0;
  for (const group of groups.values()) {
    const cols = Object.keys(group[0]);
    for (let i = 0; i < group.length; i += chunkSize) {
      const slice = group.slice(i, i + chunkSize);
      const { sql, params } = buildUpsert(
        client,
        table,
        pkCols,
        cols,
        slice,
        { guard, ignore },
      );
      await trx.raw(sql, params);
      n += slice.length;
    }
  }
  return n;
}

/** Deadlocks / lock timeouts roll the whole transaction back: abandon and retry. */
function isTxAbort(err) {
  return (
    err?.errno === 1213 ||
    err?.errno === 1205 ||
    err?.code === "ER_LOCK_DEADLOCK" ||
    err?.code === "ER_LOCK_WAIT_TIMEOUT" ||
    err?.code === "40P01" ||
    err?.code === "40001"
  );
}

module.exports = {
  logger,
  fail,
  CONFIG_STATE,
  setting,
  requireSetting,
  intSetting,
  boolSetting,
  jsonSetting,
  assertSafeIdentifier,
  normalizeClient,
  isPg,
  isMysql,
  quoteIdent,
  ALLOWED_TABLES,
  allowedColumns,
  parseConnectionString,
  loadCluster,
  connect,
  getSyncToken,
  pkColumns,
  requirePk,
  tableColumns,
  clearMetaCache,
  dependencyOrder,
  keyString,
  keyTuple,
  existingKeys,
  deleteByKeys,
  beginBypass,
  upsertRows,
  isTxAbort,
};
