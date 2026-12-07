"use strict";
/**
 * server.js — hub-and-spoke sync engine.
 *
 * Each branch has two workers:  branch -> hub  (relays to the other branches)
 *                               hub    -> branch
 * A worker reads sym_change_log on its source after its checkpoint, applies the
 * events to the target inside one transaction (triggers bypassed), verifies the
 * rows landed, and advances the checkpoint in the same transaction. Anything it
 * cannot apply safely HALTS that worker (see /health, POST /resume/:branchId)
 * instead of skipping events.
 */
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");

const C = require("./lib/common");
const { logger, intEnv, boolEnv, ALLOWED_TABLES, isPg, isMysql } = C;
const { setupNodeTriggers, verifyNodeTriggers } = require("./triggers");

/* ------------------------------------------------------------------ */
/* Config                                                             */
/* ------------------------------------------------------------------ */

const API_SECRET_KEY_HASH = crypto
  .createHash("sha256")
  .update(C.requireEnv("API_SECRET_KEY"))
  .digest();

const CONFIG = {
  port: intEnv("PORT", 3000, { min: 1, max: 65535 }),
  pollIntervalMs: intEnv("POLL_INTERVAL_MS", 2000, { min: 250 }),
  maxBackoffMs: intEnv("MAX_BACKOFF_MS", 30000, { min: 1000 }),
  batchSize: intEnv("BATCH_SIZE", 500, { min: 1, max: 5000 }),
  upsertChunkSize: intEnv("UPSERT_CHUNK_SIZE", 200, { min: 1, max: 2000 }),
  // Only read events older than this, so a long transaction that commits after
  // a newer one cannot be stepped over by the checkpoint. 0 disables.
  settleMs: intEnv("SYNC_SETTLE_MS", 3000, { min: 0 }),
  // An older snapshot never overwrites a row with a newer updated_at.
  lwwByUpdatedAt: boolEnv("LWW_BY_UPDATED_AT", true),
  verifyAfterApply: boolEnv("VERIFY_AFTER_APPLY", true),
  relayEnabled: boolEnv("RELAY_ENABLED", true),
  setupTriggersOnStartup: boolEnv("SETUP_TRIGGERS_ON_STARTUP", false),
  failOnMissingTriggers: boolEnv("FAIL_ON_MISSING_TRIGGERS", true),
  expectedTriggersPerTable: intEnv("EXPECTED_TRIGGERS_PER_TABLE", 3, { min: 1, max: 10 }),
  dependencyOrderTtlMs: intEnv("DEPENDENCY_ORDER_TTL_MS", 60000, { min: 1000 }),
  healthCacheTtlMs: intEnv("HEALTH_CACHE_TTL_MS", 30000, { min: 1000 }),
  shutdownTimeoutMs: intEnv("SHUTDOWN_TIMEOUT_MS", 10000, { min: 2000 }),
  logFidelityIntervalMs: intEnv("LOG_FIDELITY_INTERVAL_MS", 120000, { min: 30000 }),
  logFidelityAlertLagMs: intEnv("LOG_FIDELITY_ALERT_LAG_MS", 300000, { min: 60000 }),
  logFidelityWebhookUrl: process.env.LOG_FIDELITY_WEBHOOK_URL || null,
};

if (process.env.PAYLOAD_ENCRYPTION_KEY)
  logger.warn(
    "PAYLOAD_ENCRYPTION_KEY is set but ignored: nothing ever wrote encrypted payloads, so decryption was removed.",
  );

class Mutex {
  constructor() {
    this.tail = Promise.resolve();
  }
  run(fn) {
    const r = this.tail.then(fn, fn);
    this.tail = r.catch(() => {});
    return r;
  }
}

const cluster = C.loadCluster();
const HUB = {
  ...cluster.hub,
  mutex: new Mutex(),
  db: C.connect(cluster.hub, {
    min: intEnv("HUB_POOL_MIN", 4, { min: 0, max: 200 }),
    max: intEnv("HUB_POOL_MAX", 50, { min: 1, max: 200 }),
    acquireTimeoutMillis: intEnv("HUB_POOL_ACQUIRE_TIMEOUT_MS", 10000, { min: 1000 }),
    idleTimeoutMillis: intEnv("HUB_POOL_IDLE_TIMEOUT_MS", 30000, { min: 5000 }),
  }),
};
const BRANCHES = cluster.branches.map((b) => ({
  ...b,
  mutex: new Mutex(),
  db: C.connect(b, {
    min: intEnv("BRANCH_POOL_MIN", 0, { min: 0, max: 200 }),
    max: intEnv("BRANCH_POOL_MAX", 10, { min: 1, max: 200 }),
    acquireTimeoutMillis: intEnv("BRANCH_POOL_ACQUIRE_TIMEOUT_MS", 10000, { min: 1000 }),
    idleTimeoutMillis: intEnv("BRANCH_POOL_IDLE_TIMEOUT_MS", 30000, { min: 5000 }),
  }),
}));
const ALL_NODES = [HUB, ...BRANCHES];

for (const t of ALLOWED_TABLES)
  if (!C.allowedColumns(t))
    logger.warn(`[Config] ALLOWED_COLUMNS missing for "${t}" — all columns accepted.`);

/* ------------------------------------------------------------------ */
/* Provisioning                                                       */
/* ------------------------------------------------------------------ */

async function provisionNode(node) {
  const { db, client } = node;
  if (isMysql(client)) {
    try {
      await db.raw("SET GLOBAL log_bin_trust_function_creators = 1");
    } catch (err) {
      logger.debug(`[Provision] log_bin_trust on ${node.id}: ${err.message}`);
    }
  }
  if (!(await db.schema.hasTable("sym_change_log"))) {
    await db.schema.createTable("sym_change_log", (t) => {
      t.bigIncrements("change_id").primary();
      t.string("table_name", 100).notNullable();
      t.string("operation", 10).notNullable();
      t.string("primary_key_val", 255).notNullable();
      t.text("row_data", "mediumtext").notNullable();
      t.string("node_source_id", 50).notNullable();
      t.timestamp("created_at").defaultTo(db.fn.now());
    });
    logger.info(`[Provision] Created sym_change_log on [${node.id}]`);
  } else if (isMysql(client)) {
    const r = await db.raw(
      `SELECT DATA_TYPE AS t FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sym_change_log' AND COLUMN_NAME = 'row_data'`,
    );
    const type = String((r[0] || r)[0]?.t || r[0]?.[0]?.T || "").toLowerCase();
    if (type === "text")
      logger.warn(
        `[Provision] ${node.id}: sym_change_log.row_data is TEXT (64 KB). A wide row would be truncated or fail its trigger. ` +
          `Run: ALTER TABLE sym_change_log MODIFY row_data MEDIUMTEXT NOT NULL;`,
      );
  }
  if (!(await db.schema.hasTable("sym_checkpoint"))) {
    await db.schema.createTable("sym_checkpoint", (t) => {
      t.string("node_id", 50).primary();
      t.bigInteger("last_processed_change_id").notNullable();
      t.timestamp("updated_at").defaultTo(db.fn.now());
    });
    logger.info(`[Provision] Created sym_checkpoint on [${node.id}]`);
  }
  if (CONFIG.setupTriggersOnStartup) {
    logger.warn(`[Provision] SETUP_TRIGGERS_ON_STARTUP=true — recreating triggers on ${node.id}.`);
    await setupNodeTriggers(node);
  }
}

const expectedTriggers = (node) => (isPg(node.client) ? 1 : CONFIG.expectedTriggersPerTable);

/* ------------------------------------------------------------------ */
/* Sync worker                                                        */
/* ------------------------------------------------------------------ */

class HaltError extends Error {}

class SyncWorker {
  constructor(source, target) {
    this.source = source;
    this.target = target;
    this.relay = target.id === HUB.id && CONFIG.relayEnabled;
    this.busy = false;
    this.halted = false;
    this.haltReason = null;
    this.haltedAt = null;
    this.stats = {
      appliedEvents: 0,
      skippedEvents: 0,
      relayedEvents: 0,
      batches: 0,
      verifiedOk: 0,
      lastAppliedAt: null,
    };
  }

  get label() {
    return `${this.source.id}->${this.target.id}`;
  }

  /** Marks the worker halted and returns the error to throw. */
  halt(reason) {
    this.halted = true;
    this.haltReason = reason;
    this.haltedAt = new Date();
    logger.error(`[HALT] ${this.label}: ${reason}`);
    return new HaltError(`Sync halted: ${reason}`);
  }

  resume() {
    if (!this.halted) return false;
    logger.warn(`[${this.label}] Resuming from halt: ${this.haltReason}`);
    this.halted = false;
    this.haltReason = null;
    this.haltedAt = null;
    return true;
  }

  async setCheckpoint(id, db = this.target.db) {
    await db("sym_checkpoint")
      .insert({
        node_id: this.source.id,
        last_processed_change_id: id.toString(),
        updated_at: new Date(),
      })
      .onConflict("node_id")
      .merge();
  }

  /**
   * The checkpoint can only be > the source's newest change_id if the source
   * log was truncated / restored. Clamping it down (the old behaviour) skips
   * every event created since, so we stop instead — unless the log is empty,
   * where there is nothing to lose.
   */
  async getCheckpoint() {
    const rec = await this.target.db("sym_checkpoint").where("node_id", this.source.id).first();
    const cp = rec ? BigInt(rec.last_processed_change_id) : 0n;
    const r = await this.source.db("sym_change_log").max("change_id as max_id").first();
    const maxSrc = r?.max_id != null ? BigInt(r.max_id) : 0n;
    if (cp > maxSrc) {
      if (maxSrc === 0n) {
        logger.warn(`[Checkpoint] ${this.label}: source log is empty, resetting ${cp} -> 0`);
        await this.setCheckpoint(0n);
        return 0n;
      }
      throw this.halt(
        `checkpoint ${cp} is ahead of ${this.source.id}'s newest change_id ${maxSrc}: its sym_change_log was truncated or restored. ` +
          `Run node node-copy.js --verify and node repair.js, then DELETE FROM sym_checkpoint WHERE node_id='${this.source.id}' on ${this.target.id} and POST /resume.`,
      );
    }
    return cp;
  }

  /** Restricts a sym_change_log query to events old enough to be settled. */
  settled(q) {
    if (CONFIG.settleMs <= 0) return q;
    const db = this.source.db;
    const secs = Math.ceil(CONFIG.settleMs / 1000);
    return q.where(
      "created_at",
      "<=",
      isPg(this.source.client)
        ? db.raw("now() - (? * interval '1 second')", [secs])
        : db.raw("NOW() - INTERVAL ? SECOND", [secs]),
    );
  }

  fetchChanges(lastId) {
    return this.settled(
      this.source
        .db("sym_change_log")
        .select("change_id", "table_name", "operation", "primary_key_val", "row_data", "node_source_id")
        .where("change_id", ">", lastId.toString())
        .whereNot("node_source_id", this.target.id),
    )
      .orderBy("change_id", "asc")
      .limit(CONFIG.batchSize);
  }

  /**
   * Nothing left for this target after lastId. Anything newer that is already
   * settled can only be the target's own events (relayed back through the hub
   * log), so move the checkpoint past them instead of rescanning them forever.
   */
  async skipOwnEvents(lastId) {
    const row = await this.settled(
      this.source.db("sym_change_log").where("change_id", ">", lastId.toString()),
    )
      .orderBy("change_id", "desc")
      .first("change_id");
    if (row && BigInt(row.change_id) > lastId) await this.setCheckpoint(BigInt(row.change_id));
  }

  decodePayload(change) {
    let p;
    try {
      p = typeof change.row_data === "string" ? JSON.parse(change.row_data) : change.row_data;
    } catch {
      throw new Error(`change_id=${change.change_id}: row_data is not valid JSON`);
    }
    if (!p || typeof p !== "object")
      throw new Error(`change_id=${change.change_id}: row_data is not an object`);
    const allow = C.allowedColumns(change.table_name);
    const out = {};
    for (const k of allow || Object.keys(p)) {
      if (!Object.prototype.hasOwnProperty.call(p, k)) continue;
      let v = p[k];
      if (typeof v === "string" && /^0000-00-00(?: 00:00:00)?$/.test(v)) v = null;
      out[k] = v;
    }
    return out;
  }

  /** One DB statement group; on failure find the offending row and HALT. */
  async runPhase(trx, table, changes, apply) {
    const attempt = (fn) => (isPg(this.target.client) ? trx.transaction(fn) : fn(trx));
    try {
      await attempt((h) => apply(h, changes));
    } catch (err) {
      if (C.isTxAbort(err) || err instanceof HaltError) throw err;
      for (const c of changes) {
        try {
          await attempt((h) => apply(h, [c]));
        } catch (rowErr) {
          if (C.isTxAbort(rowErr)) throw rowErr;
          throw this.halt(`change_id=${c.change_id} table=${table}: ${rowErr.message}`);
        }
      }
      throw this.halt(`table=${table}: ${err.message}`);
    }
  }

  async applyDeletes(trx, table, changes) {
    const pk = await C.requirePk(this.target, table);
    await C.deleteByKeys(trx, table, pk, changes.map((c) => c.primary_key_val), CONFIG.upsertChunkSize);
  }

  async applyUpserts(trx, table, changes) {
    const pk = await C.requirePk(this.target, table);
    await C.upsertRows(
      trx,
      this.target.client,
      table,
      pk,
      changes.map((c) => this.decodePayload(c)),
      { guard: CONFIG.lwwByUpdatedAt, chunkSize: CONFIG.upsertChunkSize },
    );
  }

  /**
   * After the applies, before the checkpoint moves: every key we meant to
   * write must exist, every key we meant to delete must be gone. Runs on the
   * batch's own transaction, so it sees uncommitted writes.
   */
  async verifyTable(trx, table, changes) {
    const pk = await C.requirePk(this.target, table);
    const wantPresent = changes.filter((c) => c.operation !== "DELETE").map((c) => c.primary_key_val);
    const wantAbsent = changes.filter((c) => c.operation === "DELETE").map((c) => c.primary_key_val);
    const norm = (k) => C.keyString(C.keyTuple(k, pk, table));
    const bad = [];
    if (wantPresent.length) {
      const have = await C.existingKeys(trx, table, pk, wantPresent);
      for (const k of wantPresent) if (!have.has(norm(k))) bad.push(`INSERT:${k}`);
    }
    if (wantAbsent.length) {
      const have = await C.existingKeys(trx, table, pk, wantAbsent);
      for (const k of wantAbsent) if (have.has(norm(k))) bad.push(`DELETE:${k}`);
    }
    if (bad.length)
      throw this.halt(
        `post-apply verify failed for ${table}: ${bad.length} row(s) did not land (${bad.slice(0, 5).join(", ")}). Checkpoint NOT advanced.`,
      );
    this.stats.verifiedOk += changes.length;
  }

  async relayChanges(trx, changes) {
    if (!this.relay || !changes.length) return 0;
    // Keep the ORIGINAL node_source_id: the origin's own worker filters on it,
    // so a branch never receives its own change back.
    const rows = changes.map((c) => ({
      table_name: c.table_name,
      operation: c.operation,
      primary_key_val: c.primary_key_val,
      row_data: c.row_data,
      node_source_id: c.node_source_id,
    }));
    for (let i = 0; i < rows.length; i += CONFIG.upsertChunkSize)
      await trx("sym_change_log").insert(rows.slice(i, i + CONFIG.upsertChunkSize));
    return rows.length;
  }

  async processBatch() {
    if (this.halted || this.busy) return false;
    this.busy = true;
    try {
      return await this.runBatch();
    } catch (err) {
      if (err instanceof HaltError) return false; // already logged, state set
      throw err;
    } finally {
      this.busy = false;
    }
  }

  async runBatch() {
    const lastId = await this.getCheckpoint();
    const changes = await this.fetchChanges(lastId);
    if (!changes.length) {
      await this.skipOwnEvents(lastId);
      return false;
    }
    const lastBatchId = changes[changes.length - 1].change_id;
    const more = changes.length === CONFIG.batchSize;

    // Keep only the newest event per (table, pk): rows are full snapshots, and
    // applying "all deletes, then all upserts" must not reorder a delete/insert pair.
    const latest = new Map();
    let skipped = 0;
    for (const c of changes) {
      if (!ALLOWED_TABLES.has(c.table_name)) {
        skipped++;
        continue;
      }
      latest.set(`${c.table_name}\u0000${c.primary_key_val}`, c);
    }
    if (skipped) {
      this.stats.skippedEvents += skipped;
      logger.warn(`[Sync] ${this.label} skipped ${skipped} event(s) for tables not in ALLOWED_TABLES`);
    }
    const byTable = new Map();
    for (const c of latest.values()) {
      if (!byTable.has(c.table_name)) byTable.set(c.table_name, []);
      byTable.get(c.table_name).push(c);
    }
    if (!byTable.size) {
      await this.setCheckpoint(lastBatchId);
      return more;
    }

    const tables = [...byTable.keys()];
    const order = await C.dependencyOrder(this.target, tables, { ttlMs: CONFIG.dependencyOrderTtlMs });
    const lost = tables.filter((t) => !order.includes(t));
    if (lost.length) throw new Error(`BUG: tables missing from apply order: ${lost.join(", ")}`);

    let applied = 0;
    let relayed = 0;
    try {
      await this.target.mutex.run(() =>
        this.target.db.transaction(async (trx) => {
          const restore = await C.beginBypass(trx, this.target);
          try {
            // deletes children-first, then upserts parents-first
            for (const table of [...order].reverse()) {
              const dels = byTable.get(table).filter((c) => c.operation === "DELETE");
              if (!dels.length) continue;
              await this.runPhase(trx, table, dels, (h, cs) => this.applyDeletes(h, table, cs));
              applied += dels.length;
            }
            for (const table of order) {
              const ups = byTable.get(table).filter((c) => c.operation !== "DELETE");
              if (!ups.length) continue;
              await this.runPhase(trx, table, ups, (h, cs) => this.applyUpserts(h, table, cs));
              applied += ups.length;
            }
            relayed = await this.relayChanges(trx, [...latest.values()]);
            if (CONFIG.verifyAfterApply)
              for (const table of order) await this.verifyTable(trx, table, byTable.get(table));
            await this.setCheckpoint(lastBatchId, trx);
          } finally {
            await restore();
          }
        }),
      );
    } catch (err) {
      if (C.isTxAbort(err)) {
        logger.warn(`[Sync] ${this.label} batch abandoned (${err.code || err.errno}), will retry`);
        return false;
      }
      throw err;
    }

    this.stats.appliedEvents += applied;
    this.stats.relayedEvents += relayed;
    this.stats.batches++;
    this.stats.lastAppliedAt = new Date();
    logger.info(`[Sync] ${this.label} | applied ${applied}, relayed ${relayed}, skipped ${skipped}`);
    return more;
  }
}

/* ------------------------------------------------------------------ */
/* Per-branch loop                                                    */
/* ------------------------------------------------------------------ */

class BranchSyncManager {
  constructor(branch) {
    this.branchId = branch.id;
    this.hubToBranch = new SyncWorker(HUB, branch);
    this.branchToHub = new SyncWorker(branch, HUB);
    this.running = true;
    this.consecutiveErrors = 0;
    this.lastRunAt = null;
    this.lastError = null;
    this.lastErrorAt = null;
  }

  async loop() {
    while (this.running) {
      let hadWork = false;
      let hadError = false;
      const results = await Promise.allSettled([
        this.hubToBranch.processBatch(),
        this.branchToHub.processBatch(),
      ]);
      for (const r of results) {
        if (r.status === "fulfilled") hadWork = hadWork || r.value;
        else {
          hadError = true;
          this.lastError = r.reason?.message || String(r.reason);
          this.lastErrorAt = new Date();
        }
      }
      if (hadError) {
        this.consecutiveErrors++;
        logger.error(`[${this.branchId}] sync error #${this.consecutiveErrors}: ${this.lastError}`);
      } else {
        if (this.consecutiveErrors > 0)
          logger.info(`[${this.branchId}] recovered after ${this.consecutiveErrors} errors`);
        this.consecutiveErrors = 0;
        this.lastError = null;
      }
      this.lastRunAt = new Date();
      if (!this.running) break;
      if (hadWork && !hadError) {
        await new Promise((r) => setImmediate(r)); // keep draining a backlog
        continue;
      }
      const base = hadError
        ? Math.min(CONFIG.pollIntervalMs * 2 ** Math.min(this.consecutiveErrors, 6), CONFIG.maxBackoffMs)
        : CONFIG.pollIntervalMs;
      await new Promise((r) => setTimeout(r, hadError ? base * (0.85 + Math.random() * 0.3) : base));
    }
  }

  stop() {
    this.running = false;
  }

  status() {
    const w = (x) => ({ ...x.stats, halted: x.halted, haltReason: x.haltReason, haltAt: x.haltedAt });
    return {
      branchId: this.branchId,
      running: this.running,
      consecutiveErrors: this.consecutiveErrors,
      lastRunAt: this.lastRunAt,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt,
      hubToBranch: w(this.hubToBranch),
      branchToHub: w(this.branchToHub),
    };
  }
}

/* ------------------------------------------------------------------ */
/* Log-fidelity watchdog (replaces watch-dog.js)                      */
/* ------------------------------------------------------------------ */

// Looks for tables written WITHOUT a log entry (triggers missing / bypassed).
// Sync applies also touch tables, so a table is only suspect when it is newer
// than everything this node has applied from others AND has no recent log row.
async function logFidelityCheck(node) {
  if (!isMysql(node.client)) return [];
  const GRACE_MS = 120000;
  const now = Date.now();
  const results = [];
  try {
    await node.db.raw("SET SESSION information_schema_stats_expiry = 0"); // MySQL 8 caches UPDATE_TIME for 24h
  } catch {
    /* MariaDB / 5.7: not needed */
  }
  const cpMax = await node.db("sym_checkpoint").max("updated_at as m").first();
  const lastCpAt = cpMax?.m ? new Date(cpMax.m).getTime() : 0;
  for (const t of ALLOWED_TABLES) {
    try {
      const r = await node.db.raw(
        `SELECT UPDATE_TIME AS u FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
        [t],
      );
      const u = (r[0] || r)[0]?.u ?? (r[0] || r)[0]?.UPDATE_TIME;
      if (!u) continue;
      const updateTime = new Date(u).getTime();
      if (now - updateTime < GRACE_MS || updateTime <= lastCpAt) continue;
      const own = await node
        .db("sym_change_log")
        .where("table_name", t)
        .where("created_at", ">=", new Date(updateTime - GRACE_MS))
        .max("created_at as m")
        .first();
      if (own?.m) continue;
      const lag = now - updateTime;
      if (lag > CONFIG.logFidelityAlertLagMs) results.push({ table: t, updateTime: u, lagMs: lag });
    } catch (err) {
      logger.debug(`[LogFidelity] ${node.id}/${t}: ${err.message}`);
    }
  }
  if (results.length) {
    const msg = `[LogFidelity] ${node.id}: ${results.length} table(s) likely written outside the log: ${results
      .slice(0, 5)
      .map((r) => `${r.table}(lag=${Math.round(r.lagMs / 1000)}s)`)
      .join(", ")}`;
    logger.error(msg);
    if (CONFIG.logFidelityWebhookUrl && typeof fetch === "function")
      fetch(CONFIG.logFidelityWebhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ node: node.id, message: msg, tables: results }),
      }).catch(() => {});
  }
  return results;
}

/* ------------------------------------------------------------------ */
/* HTTP API                                                           */
/* ------------------------------------------------------------------ */

const app = express();
if (boolEnv("TRUST_PROXY", false)) app.set("trust proxy", 1);
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean);
if (ALLOWED_ORIGINS.length) app.use(cors({ origin: ALLOWED_ORIGINS }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});
app.use(rateLimit({ windowMs: 60000, max: intEnv("RATE_LIMIT_MAX", 60, { min: 1 }), standardHeaders: true, legacyHeaders: false }));

function requireApiKey(req, res, next) {
  const hash = crypto.createHash("sha256").update(req.get("x-api-key") || "").digest();
  if (crypto.timingSafeEqual(hash, API_SECRET_KEY_HASH)) return next();
  logger.warn(`[Auth] Rejected ${req.path} from ${req.ip}`);
  return res.status(401).json({ error: "Unauthorized" });
}

const managers = [];
const managerById = new Map();
let rowCountCache = { ts: 0, hub: null, branches: new Map() };

async function approximateRowCount(node) {
  try {
    const r = await node.db.raw(
      `SELECT SUM(TABLE_ROWS) AS total FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`,
      [[...ALLOWED_TABLES]],
    );
    return Number((r[0] || r)[0]?.total || 0);
  } catch {
    return null;
  }
}

async function refreshRowCounts() {
  if (Date.now() - rowCountCache.ts < CONFIG.healthCacheTtlMs) return rowCountCache;
  const hub = await approximateRowCount(HUB);
  const branches = new Map();
  await Promise.all(BRANCHES.map(async (b) => branches.set(b.id, await approximateRowCount(b))));
  rowCountCache = { ts: Date.now(), hub, branches };
  return rowCountCache;
}

const maxChangeId = async (node) => {
  const r = await node.db("sym_change_log").max("change_id as m").first();
  return r?.m != null ? BigInt(r.m) : 0n;
};
const checkpointOf = async (node, sourceId) => {
  const r = await node.db("sym_checkpoint").where("node_id", sourceId).first();
  return r ? BigInt(r.last_processed_change_id) : 0n;
};

app.get("/health", requireApiKey, async (req, res) => {
  const counts = await refreshRowCounts();
  let hubMax = null;
  try {
    hubMax = await maxChangeId(HUB);
  } catch (err) {
    logger.error(`[Health] hub max: ${err.message}`);
  }
  const branches = await Promise.all(
    BRANCHES.map(async (b) => {
      const m = managerById.get(b.id);
      const h2b = m?.hubToBranch;
      const b2h = m?.branchToHub;
      try {
        const [hubCpForBranch, branchCpForHub, branchMax] = await Promise.all([
          checkpointOf(HUB, b.id), // how far the hub has read this branch's log
          checkpointOf(b, HUB.id), // how far this branch has read the hub's log
          maxChangeId(b),
        ]);
        const halted = Boolean(h2b?.halted || b2h?.halted);
        return {
          branchId: b.id,
          status: "CONNECTED",
          lastProcessedChangeId: hubCpForBranch.toString(),
          hubToBranchLag: hubMax != null ? (hubMax - branchCpForHub).toString() : null,
          branchToHubLag: (branchMax - hubCpForBranch).toString(),
          rowCounts: { hub: counts.hub, branch: counts.branches.get(b.id) },
          deferredQueueDepth: { hubToBranch: 0, branchToHub: 0 }, // kept for health-check.sh / health.html
          halted: {
            hubToBranch: h2b?.halted ?? false,
            branchToHub: b2h?.halted ?? false,
            reason: h2b?.haltReason || b2h?.haltReason || null,
            at: h2b?.haltedAt || b2h?.haltedAt || null,
          },
          healthy: m ? m.consecutiveErrors === 0 && !halted : false,
          consecutiveErrors: m?.consecutiveErrors ?? null,
          lastError: m?.lastError ?? null,
          lastErrorAt: m?.lastErrorAt ?? null,
          lastRunAt: m?.lastRunAt ?? null,
          stats: m?.status() ?? null,
        };
      } catch (err) {
        return { branchId: b.id, status: "OFFLINE/UNREACHABLE", error: err.message, healthy: false };
      }
    }),
  );
  const anyHalted = branches.some((b) => b.halted?.hubToBranch || b.halted?.branchToHub);
  res.json({
    hub: HUB.id,
    healthy: branches.every((b) => b.healthy !== false) && !anyHalted,
    anyHalted,
    activeBranches: branches.length,
    totalDeferredRows: 0,
    relayEnabled: CONFIG.relayEnabled,
    branches,
  });
});

app.post("/resume/:branchId", requireApiKey, async (req, res) => {
  const m = managerById.get(req.params.branchId);
  if (!m) return res.status(404).json({ error: "branch not found" });
  const node = BRANCHES.find((b) => b.id === req.params.branchId);
  const v = await verifyNodeTriggers(node, expectedTriggers(node));
  if (!v.ok)
    return res.status(409).json({
      error: "trigger verification failed — fix triggers first",
      detail: v.error || { missing: v.missing.slice(0, 10), stale: v.stale.slice(0, 10) },
    });
  const h = m.hubToBranch.resume();
  const b = m.branchToHub.resume();
  logger.warn(`[Resume] ${node.id} h2b=${h} b2h=${b}`);
  res.json({ branchId: node.id, resumed: { hubToBranch: h, branchToHub: b } });
});

/* ------------------------------------------------------------------ */
/* Startup / shutdown                                                 */
/* ------------------------------------------------------------------ */

let isShuttingDown = false;
let server;
let fidelityTimer = null;

async function main() {
  logger.info(
    `Starting hub [${HUB.id}] port=${CONFIG.port} poll=${CONFIG.pollIntervalMs}ms batch=${CONFIG.batchSize} ` +
      `branches=${BRANCHES.length} relay=${CONFIG.relayEnabled} verify=${CONFIG.verifyAfterApply} ` +
      `settle=${CONFIG.settleMs}ms lww=${CONFIG.lwwByUpdatedAt}`,
  );

  await provisionNode(HUB);
  for (const b of BRANCHES) {
    try {
      await provisionNode(b);
    } catch (err) {
      logger.warn(`[Startup] ${b.id} provision failed (unreachable?): ${err.message}`);
    }
  }

  // The hub must be healthy. A branch that is unreachable (down for weeks) must
  // not stop everyone else: its workers just back off until it returns. A branch
  // whose triggers are missing/stale starts HALTED rather than syncing blind.
  const blocked = new Map();
  for (const node of ALL_NODES) {
    const v = await verifyNodeTriggers(node, expectedTriggers(node));
    if (v.ok) {
      logger.info(`[TriggerVerify] ${node.id}: OK (${ALLOWED_TABLES.size} tables × ${v.expected})`);
      continue;
    }
    if (v.error) {
      if (node.isHub) throw new Error(`hub trigger verification failed: ${v.error}`);
      logger.warn(`[TriggerVerify] ${node.id}: cannot verify (${v.error}) — will retry via sync backoff`);
      continue;
    }
    const sample = [
      ...v.missing.slice(0, 5).map((m) => `${m.table}(${m.have}/${m.need})`),
      ...v.stale.slice(0, 5).map((s) => `${s.trigger}(stale token/node id)`),
    ].join(", ");
    const reason = `trigger problems: ${sample}`;
    logger.error(`[TriggerVerify] ${node.id}: ${reason}`);
    if (!CONFIG.failOnMissingTriggers) continue;
    if (node.isHub) throw new Error(`hub ${reason}`);
    blocked.set(node.id, reason);
  }

  for (const b of BRANCHES) {
    const m = new BranchSyncManager(b);
    if (blocked.has(b.id)) {
      m.hubToBranch.halt(blocked.get(b.id));
      m.branchToHub.halt(blocked.get(b.id));
    }
    managers.push(m);
    managerById.set(b.id, m);
  }

  server = app.listen(CONFIG.port, () => logger.info(`Hub Monitoring API on port ${CONFIG.port}`));
  managers.forEach((m) => m.loop().catch((err) => logger.error(`[Fatal Loop] ${m.branchId}: ${err.stack}`)));
  logger.info(`${managers.length} sync loop(s) running (backlogs drain automatically).`);

  fidelityTimer = setInterval(async () => {
    for (const n of ALL_NODES) {
      try {
        await logFidelityCheck(n);
      } catch (err) {
        logger.debug(`[LogFidelity] ${n.id}: ${err.message}`);
      }
    }
  }, CONFIG.logFidelityIntervalMs);
  fidelityTimer.unref();
}

async function shutdown(signal) {
  if (isShuttingDown) {
    logger.info("Forced shutdown.");
    process.exit(1);
  }
  isShuttingDown = true;
  logger.info(`Received ${signal}, shutting down...`);
  if (fidelityTimer) clearInterval(fidelityTimer);
  managers.forEach((m) => m.stop());
  const t = setTimeout(() => {
    logger.error("Shutdown timeout.");
    process.exit(1);
  }, CONFIG.shutdownTimeoutMs);
  t.unref();
  if (server) {
    server.close();
    if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
  }
  // let in-flight batches commit or roll back before the pools close
  await Promise.all(ALL_NODES.map((n) => n.mutex.run(async () => {}).catch(() => {})));
  const results = await Promise.allSettled(ALL_NODES.map((n) => n.db.destroy()));
  results.forEach((r, i) => {
    if (r.status === "rejected") logger.error(`Close ${ALL_NODES[i].id}: ${r.reason?.message}`);
  });
  clearTimeout(t);
  logger.info("Shutdown complete.");
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (r) => logger.error(`[Unhandled Rejection]: ${r?.stack || r}`));
process.on("uncaughtException", (err) => {
  logger.error(`[Uncaught Exception]: ${err.stack || err.message}`);
  shutdown("uncaughtException");
});

main().catch((err) => {
  logger.error(`[Fatal] ${err.stack || err.message}`);
  process.exit(1);
});
