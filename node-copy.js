#!/usr/bin/env node
"use strict";
/**
 * node-copy.js — READ-ONLY parity checks between the hub and its branches.
 *
 *   node node-copy.js --ping
 *   node node-copy.js --verify [--to=BRANCH_ID|all] [--tables=a,b] [--no-full] [--max-report=50]
 *   node node-copy.js --verify-fk
 *   node node-copy.js --verify-fk-orphans
 *
 * --verify compares EVERY row (SHA-256 of all columns) of every ALLOWED_TABLE and
 * also prints the sync lag in each direction: while events are still pending,
 * differences are expected and are not drift.
 *
 * The destructive modes (--reseed, --new-branch, --reconcile, --fix-logs) are
 * gone. Reseed truncated sym_change_log without resetting the other nodes'
 * checkpoints, which made the engine skip events. Fixing data is repair.js.
 *
 * Exit: 0 ok / 1 mismatch found / 2 fatal.
 */
const C = require("./lib/common");
const F = require("./lib/fingerprint");
const { logger, ALLOWED_TABLES } = C;

const opts = { mode: null, to: null, tables: null, full: true, maxReport: 50 };
for (const a of process.argv.slice(2)) {
  if (["--ping", "--verify", "--verify-fk", "--verify-fk-orphans"].includes(a))
    opts.mode = a.slice(2);
  else if (a.startsWith("--to=")) opts.to = a.slice(5);
  else if (a.startsWith("--tables="))
    opts.tables = a
      .slice(9)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  else if (a === "--no-full") opts.full = false;
  else if (a === "--full") opts.full = true;
  else if (a.startsWith("--max-report="))
    opts.maxReport = parseInt(a.slice(13), 10);
  else {
    logger.error(`Unknown or removed argument: ${a}`);
    process.exit(2);
  }
}
if (!Number.isInteger(opts.maxReport) || opts.maxReport < 0) {
  logger.error("--max-report must be a non-negative integer");
  process.exit(2);
}
if (!opts.mode) {
  logger.error(
    "Mode required: --ping | --verify | --verify-fk | --verify-fk-orphans",
  );
  process.exit(2);
}

const open = (n, o) => ({ ...n, db: C.connect(n, o) });
const close = (...nodes) =>
  Promise.all(nodes.map((n) => n.db.destroy().catch(() => {})));
const rowsOf = (res) =>
  Array.isArray(res) && Array.isArray(res[0]) ? res[0] : res.rows || res;

/* ------------------------------------------------------------------ */

async function ping(nodes) {
  const timeout = C.intSetting("CHECK_TIMEOUT_MS", 3000, { min: 500 });
  logger.info(`Pinging ${nodes.length} node(s) (timeout ${timeout}ms)\n`);
  const results = await Promise.all(
    nodes.map(async (n) => {
      const node = open(n, { acquireTimeoutMillis: timeout });
      const start = Date.now();
      try {
        await Promise.race([
          node.db.raw("SELECT 1"),
          new Promise((_, rej) =>
            setTimeout(
              () => rej(new Error(`timeout after ${timeout}ms`)),
              timeout,
            ),
          ),
        ]);
        return {
          node: n.id,
          type: n.isHub ? "hub" : "branch",
          status: "🟢 ONLINE",
          latency: `${Date.now() - start} ms`,
          detail: "",
        };
      } catch (err) {
        return {
          node: n.id,
          type: n.isHub ? "hub" : "branch",
          status: "🔴 OFFLINE",
          latency: "-",
          detail: String(err.message).slice(0, 80),
        };
      } finally {
        await close(node);
      }
    }),
  );
  console.table(results);
  const online = results.filter((r) => r.status.includes("ONLINE")).length;
  logger.info(`Summary: ${online}/${results.length} online`);
  return online === results.length ? 0 : 1;
}

/* ------------------------------------------------------------------ */

async function syncLag(hub, br) {
  const cp = async (n, src) =>
    BigInt(
      (await n.db("sym_checkpoint").where("node_id", src).first())
        ?.last_processed_change_id ?? 0,
    );
  const max = async (n) =>
    BigInt(
      (await n.db("sym_change_log").max("change_id as m").first())?.m ?? 0,
    );
  try {
    const [hubMax, brMax, brCp, hubCp] = await Promise.all([
      max(hub),
      max(br),
      cp(br, hub.id),
      cp(hub, br.id),
    ]);
    return { h2b: hubMax - brCp, b2h: brMax - hubCp };
  } catch (err) {
    return { error: err.message };
  }
}

async function verify(hubDef, branchDefs, tables) {
  logger.info(
    `Verifying hub [${hubDef.id}] vs ${branchDefs.length} branch(es), ${tables.length} table(s) (full=${opts.full})\n`,
  );
  let mismatch = false;
  const hub = open(hubDef, { utc: true, raw: true });
  try {
    for (const bDef of branchDefs) {
      logger.info(`--- [${hub.id}] vs [${bDef.id}] ---`);
      const br = open(bDef, { utc: true, raw: true });
      try {
        const lag = await syncLag(hub, br);
        if (lag.error) logger.warn(`  could not read sync lag: ${lag.error}`);
        else
          logger.info(
            `  sync lag: hub->branch ${lag.h2b} event(s), branch->hub ${lag.b2h} event(s)` +
              (lag.h2b > 0n || lag.b2h > 0n
                ? "  (differences below may just be pending events)"
                : ""),
          );
        for (const table of tables) {
          try {
            const [hp, bp] = await Promise.all([
              C.requirePk(hub, table),
              C.requirePk(br, table),
            ]);
            if (hp.join() !== bp.join()) {
              logger.error(`[${table}] PK mismatch (${hp} vs ${bp})`);
              mismatch = true;
              continue;
            }
            const [hc, bc] = await Promise.all([
              C.tableColumns(hub, table),
              C.tableColumns(br, table),
            ]);
            const shared = hc.filter((c) => bc.includes(c));
            if (shared.length !== hc.length || shared.length !== bc.length) {
              logger.warn(
                `[${table}] column sets differ: hub-only=[${hc.filter((c) => !bc.includes(c))}] branch-only=[${bc.filter((c) => !hc.includes(c))}]`,
              );
              mismatch = true;
            }
            const cols = opts.full ? shared : hp;
            const [fh, fb] = await Promise.all([
              F.fingerprint(hub, table, hp, cols),
              F.fingerprint(br, table, hp, cols),
            ]);
            const { onlyA, onlyB, differ } = F.diffMaps(fh, fb);
            if (onlyA.length || onlyB.length || differ.length) {
              mismatch = true;
              logger.warn(
                `[${table}] hub=${fh.size} branch=${fb.size} missingOnBranch=${onlyA.length} missingOnHub=${onlyB.length} contentDiffs=${differ.length}`,
              );
              if (onlyA.length)
                logger.warn(
                  `  missingOnBranch: ${JSON.stringify(onlyA.slice(0, opts.maxReport))}`,
                );
              if (onlyB.length)
                logger.warn(
                  `  missingOnHub: ${JSON.stringify(onlyB.slice(0, opts.maxReport))}`,
                );
              if (differ.length)
                logger.warn(
                  `  contentDiffs: ${JSON.stringify(differ.slice(0, opts.maxReport))}`,
                );
            } else logger.info(`[${table}] ok (${fh.size} rows)`);
          } catch (err) {
            logger.error(`[${table}] verify error: ${err.message}`);
            mismatch = true;
          }
        }
      } finally {
        await close(br);
      }
    }
  } finally {
    await close(hub);
  }
  logger.info(
    mismatch
      ? "\nResult: MISMATCHES FOUND."
      : "\nResult: all tables in parity ✅",
  );
  return mismatch ? 1 : 0;
}

/* ------------------------------------------------------------------ */

async function fkRows(node) {
  return rowsOf(
    await node.db.raw(
      `SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
       FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`,
    ),
  );
}

async function verifyFk(defs) {
  logger.info(`Comparing FK graphs across ${defs.length} nodes\n`);
  const graphs = [];
  for (const d of defs) {
    const n = open(d, {});
    try {
      graphs.push({
        id: d.id,
        edges: new Set(
          (await fkRows(n)).map(
            (r) =>
              `${r.TABLE_NAME}.${r.COLUMN_NAME} -> ${r.REFERENCED_TABLE_NAME}.${r.REFERENCED_COLUMN_NAME}`,
          ),
        ),
      });
    } finally {
      await close(n);
    }
  }
  const union = new Set(graphs.flatMap((g) => [...g.edges]));
  let drift = false;
  for (const { id, edges } of graphs) {
    const missing = [...union].filter((e) => !edges.has(e));
    logger.info(`[${id}] ${edges.size} FK edge(s)`);
    if (missing.length) {
      drift = true;
      logger.warn(`  MISSING: ${missing.length}`);
      missing.slice(0, 10).forEach((e) => logger.warn(`    - ${e}`));
    } else logger.info("  ✅ matches cluster");
  }
  logger.info(
    drift ? "\nResult: FK DRIFT DETECTED" : "\nResult: FK graphs consistent ✅",
  );
  return drift ? 1 : 0;
}

async function verifyFkOrphans(defs) {
  logger.info("Scanning for FK orphans\n");
  let total = 0;
  let errors = 0;
  for (const d of defs) {
    logger.info(`[${d.id}]`);
    const n = open(d, {});
    try {
      let nodeOrphans = 0;
      let nodeErrors = 0;
      for (const fk of await fkRows(n)) {
        try {
          const res = await n.db.raw(
            `SELECT COUNT(*) AS cnt FROM ?? c LEFT JOIN ?? p ON p.?? = c.??
             WHERE c.?? IS NOT NULL AND c.?? != '' AND c.?? != '0' AND p.?? IS NULL`,
            [
              fk.TABLE_NAME,
              fk.REFERENCED_TABLE_NAME,
              fk.REFERENCED_COLUMN_NAME,
              fk.COLUMN_NAME,
              fk.COLUMN_NAME,
              fk.COLUMN_NAME,
              fk.COLUMN_NAME,
              fk.REFERENCED_COLUMN_NAME,
            ],
          );
          const cnt = Number(rowsOf(res)[0]?.cnt || 0);
          if (cnt) {
            logger.warn(
              `  ORPHAN: ${fk.TABLE_NAME}.${fk.COLUMN_NAME} -> ${fk.REFERENCED_TABLE_NAME}.${fk.REFERENCED_COLUMN_NAME} (${cnt} rows)`,
            );
            nodeOrphans += cnt;
          }
        } catch (err) {
          // a check that could not run is not a pass
          nodeErrors++;
          logger.warn(
            `  NOT CHECKED ${fk.TABLE_NAME}.${fk.COLUMN_NAME}: ${err.message}`,
          );
        }
      }
      if (nodeOrphans) logger.warn(`  Total: ${nodeOrphans}`);
      if (nodeErrors) logger.warn(`  ${nodeErrors} FK(s) could not be checked`);
      if (!nodeOrphans && !nodeErrors) logger.info("  ✅ No orphans");
      total += nodeOrphans;
      errors += nodeErrors;
    } finally {
      await close(n);
    }
  }
  if (total) logger.info(`\nResult: ${total} FK orphans`);
  if (errors) logger.info(`\nResult: ${errors} FK check(s) failed to run — incomplete`);
  if (!total && !errors) logger.info("\nResult: no FK orphans ✅");
  return total || errors ? 1 : 0;
}

/* ------------------------------------------------------------------ */

async function main() {
  const { hub, branches, all } = C.loadCluster();
  if (opts.mode === "ping") return ping(all);
  if (opts.mode === "verify-fk") return verifyFk(all);
  if (opts.mode === "verify-fk-orphans") return verifyFkOrphans(all);

  const targets =
    opts.to && opts.to !== "all"
      ? branches.filter((b) => b.id === opts.to)
      : branches;
  if (!targets.length) {
    logger.error("No matching branches");
    return 2;
  }
  const tables = opts.tables
    ? opts.tables.filter((t) => ALLOWED_TABLES.has(t))
    : [...ALLOWED_TABLES];
  if (!tables.length) {
    logger.error("No tables to process (check ALLOWED_TABLES / --tables)");
    return 2;
  }
  return verify(hub, targets, tables);
}

main()
  .then((code) => process.exit(code || 0))
  .catch((err) => {
    logger.error(`[Fatal] ${err.stack || err.message}`);
    process.exit(2);
  });
