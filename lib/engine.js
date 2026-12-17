"use strict";
/**
 * lib/engine.js — the hub-and-spoke sync engine (started by server.js once the
 * configuration is complete).
 *
 * Each branch has two workers:  branch -> hub  (relays to the other branches)
 *                               hub    -> branch
 * A worker reads sym_change_log on its source after its checkpoint, applies the
 * events to the target inside one transaction (triggers bypassed), verifies the
 * rows landed, and advances the checkpoint in the same transaction. Anything it
 * cannot apply safely HALTS that worker (see the dashboard / GET /health, and
 * resume) instead of skipping events.
 */
const C = require("./common");
const { logger, intSetting, boolSetting, ALLOWED_TABLES, isPg, isMysql } = C;
const { setupNodeTriggers, verifyNodeTriggers } = require("../triggers");

/* ------------------------------------------------------------------ */
/* Config                                                             */
/* ------------------------------------------------------------------ */

const CONFIG = {
  pollIntervalMs: intSetting("POLL_INTERVAL_MS", 2000, { min: 250 }),
  maxBackoffMs: intSetting("MAX_BACKOFF_MS", 30000, { min: 1000 }),
  batchSize: intSetting("BATCH_SIZE", 500, { min: 1, max: 5000 }),
  upsertChunkSize: intSetting("UPSERT_CHUNK_SIZE", 200, { min: 1, max: 2000 }),
  // Only read events older than this, so a long transaction that commits after
  // a newer one cannot be stepped over by the checkpoint. 0 disables.
  settleMs: intSetting("SYNC_SETTLE_MS", 3000, { min: 0 }),
  // An older snapshot never overwrites a row with a newer updated_at.
  lwwByUpdatedAt: boolSetting("LWW_BY_UPDATED_AT", true),
  verifyAfterApply: boolSetting("VERIFY_AFTER_APPLY", true),
  relayEnabled: boolSetting("RELAY_ENABLED", true),
  setupTriggersOnStartup: boolSetting("SETUP_TRIGGERS_ON_STARTUP", false),
  failOnMissingTriggers: boolSetting("FAIL_ON_MISSING_TRIGGERS", true),
  expectedTriggersPerTable: intSetting("EXPECTED_TRIGGERS_PER_TABLE", 3, { min: 1, max: 10 }),
  dependencyOrderTtlMs: intSetting("DEPENDENCY_ORDER_TTL_MS", 60000, { min: 1000 }),
  healthCacheTtlMs: intSetting("HEALTH_CACHE_TTL_MS", 30000, { min: 1000 }),
  logFidelityIntervalMs: intSetting("LOG_FIDELITY_INTERVAL_MS", 120000, { min: 30000 }),
  logFidelityAlertLagMs: intSetting("LOG_FIDELITY_ALERT_LAG_MS", 300000, { min: 60000 }),
  logFidelityWebhookUrl: C.setting("LOG_FIDELITY_WEBHOOK_URL") || null,
};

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

// Built by start() from the config; null until then.
let HUB = null;
let BRANCHES = [];
let ALL_NODES = [];

function buildNodes() {
  const cluster = C.loadCluster();
  const pool = (kind, min) => ({
    min: C.intSetting(`${kind}_POOL_MIN`, min, { min: 0, max: 200 }),
    max: C.intSetting(`${kind}_POOL_MAX`, kind === "HUB" ? 50 : 10, { min: 1, max: 200 }),
    acquireTimeoutMillis: C.intSetting(`${kind}_POOL_ACQUIRE_TIMEOUT_MS`, 10000, { min: 1000 }),
    idleTimeoutMillis: C.intSetting(`${kind}_POOL_IDLE_TIMEOUT_MS`, 30000, { min: 5000 }),
  });
  HUB = { ...cluster.hub, mutex: new Mutex(), db: C.connect(cluster.hub, pool("HUB", 4)) };
  BRANCHES = cluster.branches.map((b) => ({ ...b, mutex: new Mutex(), db: C.connect(b, pool("BRANCH", 0)) }));
  ALL_NODES = [HUB, ...BRANCHES];
  for (const t of ALLOWED_TABLES)
    if (!C.allowedColumns(t))
      logger.warn(`[Config] no column list for "${t}" — all columns accepted.`);
}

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

const triggerProblems = (v) =>
  [
    ...v.missing.slice(0, 5).map((m) => `${m.table}(${m.have}/${m.need})`),
    ...v.stale.slice(0, 5).map((s) => `${s.trigger}(stale token/node id)`),
  ].join(", ");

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

  /**
   * The next run of events after lastId, in change_id order, cut at the FIRST
   * event that is not settled yet (logged less than SYNC_SETTLE_MS ago).
   *
   * Unsettled events must stop the run, not just be filtered out: a long
   * statement / transaction can log a HIGHER change_id with an OLDER created_at
   * than a short one that committed meanwhile, and a filter would let the
   * checkpoint step over the newer, still-unsettled event for good.
   *
   * Returns { upTo, hasForeign, more }: upTo is how far the checkpoint may move
   * (null = nothing settled yet). The run can contain the target's own events
   * (relayed back through the hub log); they are never applied, only stepped over.
   */
  async settledRun(lastId) {
    const db = this.source.db;
    const cols = ["change_id", "node_source_id"];
    if (CONFIG.settleMs > 0) {
      const secs = Math.ceil(CONFIG.settleMs / 1000);
      cols.push(
        isPg(this.source.client)
          ? db.raw("(created_at IS NULL OR created_at <= now() - (? * interval '1 second')) AS settled", [secs])
          : db.raw("(created_at IS NULL OR created_at <= NOW() - INTERVAL ? SECOND) AS settled", [secs]),
      );
    }
    const head = await db("sym_change_log")
      .select(cols)
      .where("change_id", ">", lastId.toString())
      .orderBy("change_id", "asc")
      .limit(CONFIG.batchSize);
    let n = 0;
    while (n < head.length && (CONFIG.settleMs <= 0 || Number(head[n].settled) === 1)) n++;
    return {
      upTo: n ? BigInt(head[n - 1].change_id) : null,
      hasForeign: head.slice(0, n).some((r) => r.node_source_id !== this.target.id),
      more: n === CONFIG.batchSize,
    };
  }

  fetchChanges(lastId, upTo) {
    return this.source
      .db("sym_change_log")
      .select("change_id", "table_name", "operation", "primary_key_val", "row_data", "node_source_id")
      .where("change_id", ">", lastId.toString())
      .where("change_id", "<=", upTo.toString())
      .whereNot("node_source_id", this.target.id)
      .orderBy("change_id", "asc");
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
    const run = await this.settledRun(lastId);
    if (run.upTo === null) return false;
    const lastBatchId = run.upTo;
    const more = run.more;
    if (!run.hasForeign) {
      // only the target's own events: nothing to apply, just step over them
      await this.setCheckpoint(lastBatchId);
      return more;
    }
    const changes = await this.fetchChanges(lastId, lastBatchId);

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
  /** ready=false: the branch could not be provisioned / verified at startup. */
  constructor(branch, { ready = true } = {}) {
    this.branch = branch;
    this.branchId = branch.id;
    this.ready = ready;
    this.hubToBranch = new SyncWorker(HUB, branch);
    this.branchToHub = new SyncWorker(branch, HUB);
    this.running = true;
    this.consecutiveErrors = 0;
    this.lastRunAt = null;
    this.lastError = null;
    this.lastErrorAt = null;
  }

  /**
   * A branch that was unreachable at startup gets the same provisioning and
   * trigger check as everyone else before its first batch — otherwise it would
   * sync with missing/stale triggers once it came back.
   */
  async ensureReady() {
    if (this.ready) return;
    await provisionNode(this.branch);
    const v = await verifyNodeTriggers(this.branch, expectedTriggers(this.branch));
    if (v.error) throw new Error(`cannot verify triggers: ${v.error}`);
    if (v.ok) logger.info(`[TriggerVerify] ${this.branchId}: OK (reachable again)`);
    else {
      const reason = `trigger problems: ${triggerProblems(v)}`;
      logger.error(`[TriggerVerify] ${this.branchId}: ${reason}`);
      if (CONFIG.failOnMissingTriggers) {
        this.hubToBranch.halt(reason);
        this.branchToHub.halt(reason);
      }
    }
    this.ready = true;
  }

  async loop() {
    while (this.running) {
      let hadWork = false;
      let hadError = false;
      let results;
      try {
        await this.ensureReady();
        results = await Promise.allSettled([
          this.hubToBranch.processBatch(),
          this.branchToHub.processBatch(),
        ]);
      } catch (err) {
        results = [{ status: "rejected", reason: err }];
      }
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
/* Status (dashboard + GET /health)                                   */
/* ------------------------------------------------------------------ */

const managers = [];
const managerById = new Map();
let rowCountCache = { ts: 0, hub: null, branches: new Map() };
let fidelityTimer = null;
let startedAt = null;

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

/**
 * /health answers within a few seconds even when a node is down: an
 * unreachable branch is reported as such instead of stalling the request
 * past the healthcheck's timeout. The abandoned query fails on its own later.
 */
const HEALTH_NODE_TIMEOUT_MS = 3000;
function withinHealthTimeout(promise, nodeId) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${nodeId} did not answer within ${HEALTH_NODE_TIMEOUT_MS} ms`)),
      HEALTH_NODE_TIMEOUT_MS,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function refreshRowCounts() {
  if (Date.now() - rowCountCache.ts < CONFIG.healthCacheTtlMs) return rowCountCache;
  const count = (n) => withinHealthTimeout(approximateRowCount(n), n.id).catch(() => null);
  const hub = await count(HUB);
  const branches = new Map();
  await Promise.all(BRANCHES.map(async (b) => branches.set(b.id, await count(b))));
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

/** The /health document (also what the dashboard shows). */
async function health() {
  const counts = await refreshRowCounts();
  let hubMax = null;
  try {
    hubMax = await withinHealthTimeout(maxChangeId(HUB), HUB.id);
  } catch (err) {
    logger.error(`[Health] hub max: ${err.message}`);
  }
  const branches = await Promise.all(
    BRANCHES.map(async (b) => {
      const m = managerById.get(b.id);
      const h2b = m?.hubToBranch;
      const b2h = m?.branchToHub;
      const base = {
        branchId: b.id,
        client: b.client,
        ready: m?.ready ?? false,
        consecutiveErrors: m?.consecutiveErrors ?? null,
        lastError: m?.lastError ?? null,
        lastErrorAt: m?.lastErrorAt ?? null,
        lastRunAt: m?.lastRunAt ?? null,
      };
      try {
        const [hubCpForBranch, branchCpForHub, branchMax] = await withinHealthTimeout(
          Promise.all([
            checkpointOf(HUB, b.id), // how far the hub has read this branch's log
            checkpointOf(b, HUB.id), // how far this branch has read the hub's log
            maxChangeId(b),
          ]),
          b.id,
        );
        const halted = Boolean(h2b?.halted || b2h?.halted);
        return {
          ...base,
          status: "CONNECTED",
          lastProcessedChangeId: hubCpForBranch.toString(),
          hubToBranchLag: hubMax != null ? (hubMax - branchCpForHub).toString() : null,
          branchToHubLag: (branchMax - hubCpForBranch).toString(),
          rowCounts: { hub: counts.hub, branch: counts.branches.get(b.id) },
          deferredQueueDepth: { hubToBranch: 0, branchToHub: 0 }, // kept for older health checks
          halted: {
            hubToBranch: h2b?.halted ?? false,
            branchToHub: b2h?.halted ?? false,
            reason: h2b?.haltReason || b2h?.haltReason || null,
            at: h2b?.haltedAt || b2h?.haltedAt || null,
          },
          healthy: m ? m.consecutiveErrors === 0 && !halted && m.ready : false,
          stats: m?.status() ?? null,
        };
      } catch (err) {
        return { ...base, status: "OFFLINE/UNREACHABLE", error: err.message, healthy: false };
      }
    }),
  );
  const anyHalted = branches.some((b) => b.halted?.hubToBranch || b.halted?.branchToHub);
  return {
    hub: HUB.id,
    hubClient: HUB.client,
    hubMaxChangeId: hubMax != null ? hubMax.toString() : null,
    healthy: hubMax != null && branches.every((b) => b.healthy !== false) && !anyHalted,
    anyHalted,
    activeBranches: branches.length,
    totalDeferredRows: 0,
    relayEnabled: CONFIG.relayEnabled,
    startedAt,
    engine: {
      pollIntervalMs: CONFIG.pollIntervalMs,
      batchSize: CONFIG.batchSize,
      settleMs: CONFIG.settleMs,
      lwwByUpdatedAt: CONFIG.lwwByUpdatedAt,
      verifyAfterApply: CONFIG.verifyAfterApply,
      tables: ALLOWED_TABLES.size,
    },
    branches,
  };
}

/** Lifts a branch's halt once its triggers verify. { code, body } for HTTP. */
async function resume(branchId) {
  const m = managerById.get(branchId);
  if (!m) return { code: 404, body: { error: "branch not found" } };
  const node = BRANCHES.find((b) => b.id === branchId);
  const v = await verifyNodeTriggers(node, expectedTriggers(node));
  if (!v.ok)
    return {
      code: 409,
      body: {
        error: "trigger verification failed — fix triggers first",
        detail: v.error || { missing: v.missing.slice(0, 10), stale: v.stale.slice(0, 10) },
      },
    };
  const h = m.hubToBranch.resume();
  const b = m.branchToHub.resume();
  logger.warn(`[Resume] ${node.id} h2b=${h} b2h=${b}`);
  return { code: 200, body: { branchId: node.id, resumed: { hubToBranch: h, branchToHub: b } } };
}

/* ------------------------------------------------------------------ */
/* Start / stop                                                       */
/* ------------------------------------------------------------------ */

/** Throws when the hub is not usable; branches that are down are retried by their loops. */
async function start() {
  buildNodes();
  logger.info(
    `Starting hub [${HUB.id}] poll=${CONFIG.pollIntervalMs}ms batch=${CONFIG.batchSize} ` +
      `branches=${BRANCHES.length} relay=${CONFIG.relayEnabled} verify=${CONFIG.verifyAfterApply} ` +
      `settle=${CONFIG.settleMs}ms lww=${CONFIG.lwwByUpdatedAt}`,
  );

  await provisionNode(HUB);
  // Branches that could not be provisioned or verified now are retried by
  // their own loop (BranchSyncManager.ensureReady) before they sync anything.
  const notReady = new Set();
  for (const b of BRANCHES) {
    try {
      await provisionNode(b);
    } catch (err) {
      notReady.add(b.id);
      logger.warn(`[Startup] ${b.id} provision failed (unreachable?): ${err.message} — will retry before syncing`);
    }
  }

  // The hub must be healthy. A branch that is unreachable (down for weeks) must
  // not stop everyone else: its workers just back off until it returns. A branch
  // whose triggers are missing/stale starts HALTED rather than syncing blind.
  const blocked = new Map();
  for (const node of ALL_NODES) {
    if (notReady.has(node.id)) continue;
    const v = await verifyNodeTriggers(node, expectedTriggers(node));
    if (v.ok) {
      logger.info(`[TriggerVerify] ${node.id}: OK (${ALLOWED_TABLES.size} tables × ${v.expected})`);
      continue;
    }
    if (v.error) {
      if (node.isHub) throw new Error(`hub trigger verification failed: ${v.error}`);
      notReady.add(node.id);
      logger.warn(`[TriggerVerify] ${node.id}: cannot verify (${v.error}) — will retry before syncing`);
      continue;
    }
    const reason = `trigger problems: ${triggerProblems(v)}`;
    logger.error(`[TriggerVerify] ${node.id}: ${reason}`);
    if (!CONFIG.failOnMissingTriggers) continue;
    if (node.isHub)
      throw new Error(`hub ${reason}. Install them from Maintenance (Install triggers), then restart.`);
    blocked.set(node.id, reason);
  }

  for (const b of BRANCHES) {
    const m = new BranchSyncManager(b, { ready: !notReady.has(b.id) });
    if (blocked.has(b.id)) {
      m.hubToBranch.halt(blocked.get(b.id));
      m.branchToHub.halt(blocked.get(b.id));
    }
    managers.push(m);
    managerById.set(b.id, m);
  }
  managers.forEach((m) => m.loop().catch((err) => logger.error(`[Fatal Loop] ${m.branchId}: ${err.stack}`)));
  logger.info(`${managers.length} sync loop(s) running (backlogs drain automatically).`);

  let fidelityRunning = false; // a slow/unreachable node must not stack up runs
  fidelityTimer = setInterval(async () => {
    if (fidelityRunning) return;
    fidelityRunning = true;
    try {
      for (const n of ALL_NODES) {
        try {
          await logFidelityCheck(n);
        } catch (err) {
          logger.debug(`[LogFidelity] ${n.id}: ${err.message}`);
        }
      }
    } finally {
      fidelityRunning = false;
    }
  }, CONFIG.logFidelityIntervalMs);
  fidelityTimer.unref();
  startedAt = new Date();
}

/** Stops the loops, lets in-flight batches commit or roll back, closes the pools. */
async function stop() {
  if (fidelityTimer) clearInterval(fidelityTimer);
  managers.forEach((m) => m.stop());
  await Promise.all(ALL_NODES.map((n) => n.mutex.run(async () => {}).catch(() => {})));
  const results = await Promise.allSettled(ALL_NODES.map((n) => n.db.destroy()));
  results.forEach((r, i) => {
    if (r.status === "rejected") logger.error(`Close ${ALL_NODES[i].id}: ${r.reason?.message}`);
  });
}

module.exports = { start, stop, health, resume, provisionNode };
