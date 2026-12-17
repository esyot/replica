#!/usr/bin/env node
"use strict";
/**
 * repair.js — brings hub and branches back into parity after rows failed to
 * load during sync (e.g. the hub was down for weeks). Replaces fix-drift.js,
 * reconcile.js and restore-from-log.js.
 *
 *   node repair.js                          dry-run: report what it would do
 *   node repair.js --apply                  do it
 *   node repair.js --tables=a,b --branch=NODE_BRANCH_02
 *
 * For every table and branch it compares ALL rows (SHA-256 per row) with the hub:
 *   • row missing on one side  -> copied to that side
 *       (skipped if either node's log holds a DELETE for it: a deletion that
 *        never propagated must not be undone — see --resurrect)
 *   • row differs              -> the newer updated_at wins
 *       (tie / no updated_at: reported; --prefer=hub|branch decides)
 *       (an identity column differing = same key, different record: reported)
 *   • nothing is ever deleted.
 * Branch->hub copies run first for every branch, then hub->branch, so a row
 * that exists only on one branch reaches all of them.
 *
 * Writes use the node's sync token (triggers stay silent, nothing is echoed)
 * and every change is recorded in repair-logs/repair-<time>.jsonl.
 *
 *   --resurrect      copy rows even when a DELETE for them is in a log
 *   --prefer=hub|branch  resolve ties / tables without updated_at
 *   --max-report=N   rows listed per category (default 10)
 *
 * Exit: 0 clean (or applied) / 1 findings in dry-run or unresolved conflicts / 2 fatal.
 */
const fs = require("fs");
const path = require("path");
const C = require("./lib/common");
const F = require("./lib/fingerprint");
const { logger, ALLOWED_TABLES } = C;

// Same-key-different-record guard and columns to leave alone, per table.
// (Carried over from fix-drift.js; override with REPAIR_RULES_JSON.)
const RULES = C.jsonSetting("REPAIR_RULES_JSON", {
  identity: { customer: ["name"], sales_order: ["customer"] },
  ignore: { customer: ["address"], sales_order: ["customer", "date_ordered"] },
});

const ARGS = { apply: false, tables: null, branch: null, resurrect: false, prefer: null, maxReport: 10 };
for (const a of process.argv.slice(2)) {
  if (a === "--apply") ARGS.apply = true;
  else if (a === "--dry-run") ARGS.apply = false;
  else if (a === "--resurrect") ARGS.resurrect = true;
  else if (a.startsWith("--tables=")) ARGS.tables = a.slice(9).split(",").map((s) => s.trim()).filter(Boolean);
  else if (a.startsWith("--branch=")) ARGS.branch = a.slice(9);
  else if (a.startsWith("--prefer=")) ARGS.prefer = a.slice(9);
  else if (a.startsWith("--max-report=")) ARGS.maxReport = parseInt(a.slice(13), 10);
  else {
    logger.error(`Unknown argument: ${a}`);
    process.exit(2);
  }
}
if (!Number.isInteger(ARGS.maxReport) || ARGS.maxReport < 0) {
  logger.error("--max-report must be a non-negative integer");
  process.exit(2);
}
if (ARGS.prefer && !["hub", "branch"].includes(ARGS.prefer)) {
  logger.error("--prefer must be hub or branch");
  process.exit(2);
}

/* ------------------------------------------------------------------ */
/* Audit trail                                                        */
/* ------------------------------------------------------------------ */

let auditFd = null;
function audit(entry) {
  if (!ARGS.apply) return;
  if (auditFd === null) {
    const dir = path.join(__dirname, "repair-logs");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `repair-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
    auditFd = fs.openSync(file, "a");
    logger.info(`Audit trail: ${file}`);
  }
  fs.writeSync(auditFd, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
}

/* ------------------------------------------------------------------ */
/* Planning                                                           */
/* ------------------------------------------------------------------ */

/** DELETE events recorded on a node's log for this table (as canonical keys). */
async function deletedKeys(node, table, pk) {
  const rows = await node.db("sym_change_log").where({ table_name: table, operation: "DELETE" }).distinct("primary_key_val");
  return new Set(rows.map((r) => C.keyString(C.keyTuple(r.primary_key_val, pk, table))));
}

const tsValue = (v) => (v instanceof Date ? v.getTime() : String(v));

const pick = (row, cols) => Object.fromEntries(cols.filter((c) => c in row).map((c) => [c, row[c]]));

/**
 * Compares hub and branch for one table. Returns what must be written to each
 * side, plus everything that was left alone and why.
 */
async function planPair(hub, br, table) {
  const [hp, bp] = await Promise.all([C.requirePk(hub, table), C.requirePk(br, table)]);
  if (hp.join() !== bp.join()) throw new Error(`PK mismatch (${hp} vs ${bp})`);
  const pk = hp;
  const [hc, bc] = await Promise.all([C.tableColumns(hub, table), C.tableColumns(br, table)]);
  const cols = hc.filter((c) => bc.includes(c));
  const [fh, fb] = await Promise.all([F.fingerprint(hub, table, pk, cols), F.fingerprint(br, table, pk, cols)]);
  const { onlyA: onlyHub, onlyB: onlyBr, differ } = F.diffMaps(fh, fb);

  const plan = {
    table, pk, cols,
    toBranch: { inserts: [], updates: [] },
    toHub: { inserts: [], updates: [] },
    suspects: [], // missing on one side + DELETE logged somewhere
    conflicts: [], // could not be decided automatically
    ignored: 0,
  };

  if (onlyHub.length || onlyBr.length) {
    const [dh, db] = await Promise.all([deletedKeys(hub, table, pk), deletedKeys(br, table, pk)]);
    const suspect = (k) => !ARGS.resurrect && (dh.has(k) || db.has(k));
    const copy = async (from, keys, bucket) => {
      const ok = keys.filter((k) => !suspect(k));
      plan.suspects.push(...keys.filter(suspect));
      const rows = await F.fetchRows(from, table, pk, cols, ok);
      bucket.inserts.push(...rows.values());
    };
    await copy(hub, onlyHub, plan.toBranch);
    await copy(br, onlyBr, plan.toHub);
  }

  if (differ.length) {
    const [hr, brr] = await Promise.all([F.fetchRows(hub, table, pk, cols, differ), F.fetchRows(br, table, pk, cols, differ)]);
    const identity = RULES.identity?.[table] || [];
    const ignore = RULES.ignore?.[table] || [];
    const hasTs = cols.includes("updated_at");
    for (const k of differ) {
      const a = hr.get(k);
      const b = brr.get(k);
      if (!a || !b) continue; // changed/deleted while we were reading
      const diffCols = cols.filter((c) => !pk.includes(c) && !F.sameValue(a[c], b[c]));
      if (!diffCols.length) continue;
      if (diffCols.some((c) => identity.includes(c))) {
        plan.conflicts.push({ key: k, why: `identity differs (${diffCols.filter((c) => identity.includes(c))})`, hub: pick(a, diffCols), branch: pick(b, diffCols) });
        continue;
      }
      if (!diffCols.some((c) => !ignore.includes(c))) {
        plan.ignored++;
        continue;
      }
      let winner = null;
      // PostgreSQL returns timestamps as Date objects: compare by value, never
      // by reference (two equal Dates are !==, which made every tie "branch").
      const ta = tsValue(a.updated_at);
      const tb = tsValue(b.updated_at);
      if (hasTs && a.updated_at && b.updated_at && typeof ta === typeof tb && ta !== tb) winner = ta > tb ? "hub" : "branch";
      else if (ARGS.prefer) winner = ARGS.prefer;
      if (!winner) {
        plan.conflicts.push({ key: k, why: hasTs ? "same updated_at" : "no updated_at", cols: diffCols });
        continue;
      }
      // winner's row, but keep the loser's values for ignored columns
      const [w, l] = winner === "hub" ? [a, b] : [b, a];
      const row = { ...w, ...pick(l, ignore) };
      (winner === "hub" ? plan.toBranch : plan.toHub).updates.push({ row, before: l, cols: diffCols });
    }
  }
  return plan;
}

/* ------------------------------------------------------------------ */
/* Apply                                                              */
/* ------------------------------------------------------------------ */

async function write(target, plan, bucket) {
  const { table, pk } = plan;
  if (!bucket.inserts.length && !bucket.updates.length) return { inserted: 0, updated: 0 };
  for (const r of bucket.inserts) audit({ node: target.id, table, action: "insert", key: C.keyString(pk.map((c) => r[c])), after: r });
  for (const u of bucket.updates) audit({ node: target.id, table, action: "update", key: C.keyString(pk.map((c) => u.row[c])), cols: u.cols, before: u.before, after: u.row });
  try {
    await target.db.transaction(async (trx) => {
      const restore = await C.beginBypass(trx, target);
      try {
        await C.upsertRows(trx, target.client, table, pk, bucket.inserts, { ignore: true });
        await C.upsertRows(trx, target.client, table, pk, bucket.updates.map((u) => u.row), { guard: true });
      } finally {
        await restore();
      }
    });
  } catch (err) {
    // the entries above were written before the transaction: mark them void
    audit({ node: target.id, table, action: "rollback", rows: bucket.inserts.length + bucket.updates.length, error: err.message });
    throw err;
  }
  return { inserted: bucket.inserts.length, updated: bucket.updates.length };
}

/* ------------------------------------------------------------------ */
/* Main                                                               */
/* ------------------------------------------------------------------ */

function report(label, plan) {
  const n = (b) => `+${b.inserts.length}/~${b.updates.length}`;
  const parts = [`toBranch ${n(plan.toBranch)}`, `toHub ${n(plan.toHub)}`];
  if (plan.suspects.length) parts.push(`delete-suspects ${plan.suspects.length}`);
  if (plan.conflicts.length) parts.push(`conflicts ${plan.conflicts.length}`);
  if (plan.ignored) parts.push(`ignored-only ${plan.ignored}`);
  const quiet = !plan.toBranch.inserts.length && !plan.toBranch.updates.length && !plan.toHub.inserts.length && !plan.toHub.updates.length && !plan.suspects.length && !plan.conflicts.length;
  if (quiet) return logger.info(`  ${label}: in parity`);
  logger.info(`  ${label}: ${parts.join("  ")}`);
  if (plan.suspects.length) logger.warn(`    delete-suspects (a DELETE is logged, not resurrected): ${JSON.stringify(plan.suspects.slice(0, ARGS.maxReport))}`);
  for (const c of plan.conflicts.slice(0, ARGS.maxReport)) logger.warn(`    CONFLICT ${c.key}: ${c.why} ${JSON.stringify(c.cols || { hub: c.hub, branch: c.branch })}`);
}

async function main() {
  const { hub: hubDef, branches: allBranches } = C.loadCluster();
  const branchDefs = ARGS.branch ? allBranches.filter((b) => b.id === ARGS.branch) : allBranches;
  if (!branchDefs.length) {
    logger.error("No matching branches");
    return 2;
  }
  let tables = ARGS.tables || [...ALLOWED_TABLES];
  const unknown = tables.filter((t) => !ALLOWED_TABLES.has(t));
  if (unknown.length) {
    logger.error(`Not in ALLOWED_TABLES: ${unknown.join(", ")}`);
    return 2;
  }

  const open = (n) => ({ ...n, db: C.connect(n, { utc: true, raw: true }) });
  const hub = open(hubDef);
  const branches = branchDefs.map(open);
  let exit = 0;
  const totals = { inserted: 0, updated: 0 };
  logger.info(`repair.js — ${ARGS.apply ? "APPLY" : "DRY RUN"} | ${tables.length} table(s) x ${branches.length} branch(es)`);

  try {
    try {
      tables = await C.dependencyOrder(hub, tables);
    } catch (err) {
      logger.warn(`FK order unavailable (${err.message}); using configured order`);
    }

    if (!ARGS.apply) {
      for (const br of branches) {
        logger.info(`\n=== [${hub.id}] vs [${br.id}] ===`);
        for (const table of tables) {
          try {
            const plan = await planPair(hub, br, table);
            report(table, plan);
            const t = plan.toBranch.inserts.length + plan.toBranch.updates.length + plan.toHub.inserts.length + plan.toHub.updates.length;
            if (t || plan.conflicts.length || plan.suspects.length) exit = 1;
          } catch (err) {
            logger.error(`  ${table}: ${err.message}`);
            exit = 1;
          }
        }
      }
      logger.info("\n(dry-run — pass --apply to write. Rows that exist on only one branch also reach the others, via the hub, during --apply.)");
      return exit;
    }

    for (const phase of ["branch->hub", "hub->branch"]) {
      logger.info(`\n##### phase: ${phase} #####`);
      for (const br of branches) {
        logger.info(`\n=== [${hub.id}] vs [${br.id}] ===`);
        for (const table of tables) {
          try {
            const plan = await planPair(hub, br, table);
            report(table, plan);
            if (plan.conflicts.length) exit = 1;
            const [target, bucket] = phase === "branch->hub" ? [hub, plan.toHub] : [br, plan.toBranch];
            const r = await write(target, plan, bucket);
            totals.inserted += r.inserted;
            totals.updated += r.updated;
            if (r.inserted || r.updated) logger.info(`    wrote to [${target.id}]: +${r.inserted} ~${r.updated}`);
          } catch (err) {
            logger.error(`  ${table}: ${err.message}`);
            exit = 1;
          }
        }
      }
    }
    logger.info(`\nDone. inserted=${totals.inserted} updated=${totals.updated}. Now run: node node-copy.js --verify`);
    return exit;
  } finally {
    await Promise.all([hub, ...branches].map((n) => n.db.destroy().catch(() => {})));
    if (auditFd !== null) fs.closeSync(auditFd);
  }
}

main()
  .then((c) => process.exit(c || 0))
  .catch((err) => {
    logger.error(`[Fatal] ${err.stack || err.message}`);
    process.exit(2);
  });
