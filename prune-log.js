#!/usr/bin/env node
"use strict";
/**
 * prune-log.js — trims sym_change_log WITHOUT dropping events a node has not
 * consumed yet. Replaces prune-log.sh, which deleted by age only: a node that
 * was down longer than the cutoff silently lost events.
 *
 *   node prune-log.js            show what would be pruned
 *   node prune-log.js --apply    prune
 *
 * A row is deleted only if ALL are true:
 *   • it is older than PRUNE_DAYS (default 90)
 *   • change_id <= the slowest consumer's checkpoint
 *       (hub log: every branch's checkpoint; a branch log: the hub's)
 *   • it is not the newest row (the AUTO_INCREMENT counter must survive restarts)
 * A consumer with no checkpoint row counts as 0, so nothing is pruned.
 * An unreachable consumer aborts pruning of that log.
 */
const C = require("./lib/common");
const { logger } = C;

const DAYS = C.intSetting("PRUNE_DAYS", 90, { min: 1 });
const CHUNK = 5000;
const APPLY = process.argv.includes("--apply");

async function safeWatermark(owner, nodes) {
  const consumers = owner.isHub
    ? nodes.filter((n) => !n.isHub)
    : nodes.filter((n) => n.isHub);
  let wm = null;
  for (const c of consumers) {
    const r = await c.db("sym_checkpoint").where("node_id", owner.id).first();
    const v = r ? BigInt(r.last_processed_change_id) : 0n;
    if (wm === null || v < wm) wm = v;
  }
  return wm ?? 0n;
}

async function main() {
  const nodes = C.loadCluster().all.map((n) => ({
    ...n,
    db: C.connect(n, { max: 2 }),
  }));
  const cutoff = new Date(Date.now() - DAYS * 86400000);
  let exit = 0;
  try {
    for (const n of nodes) {
      try {
        const max = (await n.db("sym_change_log").max("change_id as m").first())
          .m;
        if (max == null) {
          logger.info(`[${n.id}] log empty`);
          continue;
        }
        let wm = await safeWatermark(n, nodes);
        if (wm > BigInt(max) - 1n) wm = BigInt(max) - 1n;
        const eligible = () =>
          n
            .db("sym_change_log")
            .where("change_id", "<=", wm.toString())
            .where("created_at", "<", cutoff);
        const count = Number((await eligible().count("* as c").first()).c);
        logger.info(
          `[${n.id}] newest=${max} slowest-consumer-safe<=${wm} older-than-${DAYS}d eligible=${count}`,
        );
        if (!APPLY || !count) continue;
        // PostgreSQL has no DELETE ... LIMIT (knex refuses to build it).
        const deleteChunk = () =>
          C.isPg(n.client)
            ? n
                .db("sym_change_log")
                .whereIn("change_id", eligible().select("change_id").limit(CHUNK))
                .del()
            : eligible().limit(CHUNK).del();
        let total = 0;
        let d;
        do {
          d = await deleteChunk();
          total += d;
        } while (d === CHUNK);
        logger.info(`[${n.id}] pruned ${total} row(s)`);
      } catch (err) {
        logger.error(`[${n.id}] skipped: ${err.message}`);
        exit = 1;
      }
    }
  } finally {
    await Promise.all(nodes.map((n) => n.db.destroy().catch(() => {})));
  }
  if (!APPLY) logger.info("(dry-run — pass --apply to delete)");
  return exit;
}

main()
  .then((c) => process.exit(c))
  .catch((err) => {
    logger.error(err.stack || err.message);
    process.exit(2);
  });
