"use strict";
/**
 * triggers.js — installs / verifies the change-capture triggers.
 *
 *   node triggers.js [--node=ID] [--table=NAME] [--verify]
 *
 * Every trigger writes to sym_change_log unless the session carries this
 * node's sync token (@sym_sync_token / sym.sync_token), which is how the
 * engine and repair.js write without echoing changes back out.
 */
const C = require("./lib/common");
const { logger, ALLOWED_TABLES, isPg, quoteIdent } = C;

const EXPECTED_TRIGGERS_PER_TABLE = 3; // MySQL: ins/upd/del. PostgreSQL: 1.

const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

/* ------------------------------------------------------------------ */
/* Verify                                                             */
/* ------------------------------------------------------------------ */

/**
 * Checks the trigger count per table and, on MySQL, that every trigger body
 * carries this node's current token and node id (a rotated SYNC_TOKEN_* or a
 * trigger copied from another node would otherwise go unnoticed).
 */
async function verifyNodeTriggers(node, expectedPerTable) {
  const tables = [...ALLOWED_TABLES];
  const pg = isPg(node.client);
  const need = pg ? 1 : expectedPerTable || EXPECTED_TRIGGERS_PER_TABLE;
  try {
    if (pg) {
      const res = await node.db.raw(
        `SELECT event_object_table AS t, COUNT(*) AS n
         FROM information_schema.triggers
         WHERE trigger_schema = current_schema() AND event_object_table = ANY(?)
         GROUP BY event_object_table`,
        [tables],
      );
      const have = new Map(res.rows.map((r) => [r.t, Number(r.n)]));
      const missing = tables
        .filter((t) => (have.get(t) || 0) < need)
        .map((t) => ({ table: t, have: have.get(t) || 0, need }));
      return { ok: !missing.length, missing, extra: [], stale: [], expected: need };
    }
    const token = C.getSyncToken(node.id);
    const res = await node.db.raw(
      `SELECT EVENT_OBJECT_TABLE AS t, TRIGGER_NAME AS n, ACTION_STATEMENT AS s
       FROM information_schema.TRIGGERS
       WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME LIKE 'sym\\_trig\\_%'`,
    );
    const have = new Map();
    const stale = [];
    for (const r of res[0] || res) {
      const t = r.t || r.T;
      const name = r.n || r.N;
      const body = String(r.s || r.S || "");
      have.set(t, (have.get(t) || 0) + 1);
      if (!body.includes(lit(token)) || !body.includes(lit(node.id)))
        stale.push({ table: t, trigger: name });
    }
    const missing = tables
      .filter((t) => (have.get(t) || 0) < need)
      .map((t) => ({ table: t, have: have.get(t) || 0, need }));
    const extra = tables
      .filter((t) => (have.get(t) || 0) > need)
      .map((t) => ({ table: t, have: have.get(t), need }));
    return {
      ok: !missing.length && !stale.length,
      missing,
      extra,
      stale,
      expected: need,
    };
  } catch (err) {
    return { ok: false, error: err.message, missing: [], extra: [], stale: [] };
  }
}

/* ------------------------------------------------------------------ */
/* Install                                                            */
/* ------------------------------------------------------------------ */

async function setupMysqlTriggers(db, nodeId, table, pkCols, allColumns, token) {
  const allow = C.allowedColumns(table);
  const columns = allow ? allColumns.filter((c) => allow.includes(c)) : allColumns;
  if (!columns.length) throw new Error(`No columns to serialize for '${table}'`);
  const q = (n) => quoteIdent("mysql2", n);
  const pkVal = (p) =>
    pkCols.length === 1
      ? `CAST(${p}.${q(pkCols[0])} AS CHAR)`
      : `CAST(JSON_ARRAY(${pkCols.map((c) => `CAST(${p}.${q(c)} AS CHAR)`).join(", ")}) AS CHAR)`;
  const jsonRow = (p) =>
    `JSON_OBJECT(${columns
      .map((c) => {
        const v =
          c === "updated_at" || c === "created_at"
            ? `DATE_FORMAT(${p}.${q(c)}, '%Y-%m-%d %H:%i:%s')`
            : `${p}.${q(c)}`;
        return `${lit(c)}, ${v}`;
      })
      .join(", ")})`;
  const logRow = (op, p) =>
    `INSERT INTO sym_change_log (table_name, operation, primary_key_val, row_data, node_source_id)
       VALUES (${lit(table)}, '${op}', ${pkVal(p)}, ${jsonRow(p)}, ${lit(nodeId)});`;
  // A PK change must also remove the old row on the other nodes.
  const pkChanged = pkCols
    .map((c) => `NOT (OLD.${q(c)} <=> NEW.${q(c)})`)
    .join(" OR ");

  const names = ["ins", "upd", "del"].map((s) => `sym_trig_${table}_${s}`);
  for (const n of names) await db.raw(`DROP TRIGGER IF EXISTS ??`, [n]);

  const mk = (name, event, body) => `
    CREATE TRIGGER ${q(name)} AFTER ${event} ON ${q(table)}
    FOR EACH ROW
    BEGIN
      IF @sym_sync_token IS NULL OR @sym_sync_token <> ${lit(token)} THEN
        ${body}
      END IF;
    END;`;
  try {
    await db.raw(mk(names[0], "INSERT", logRow("INSERT", "NEW")));
    await db.raw(
      mk(
        names[1],
        "UPDATE",
        `IF ${pkChanged} THEN ${logRow("DELETE", "OLD")} END IF; ${logRow("UPDATE", "NEW")}`,
      ),
    );
    await db.raw(mk(names[2], "DELETE", logRow("DELETE", "OLD")));
  } catch (err) {
    if (/SUPER privilege|ER_BINLOG_CREATE_ROUTINE_NEED_SUPER/i.test(err.message + err.code))
      throw new Error(
        `${err.message}\nHint: SET GLOBAL log_bin_trust_function_creators = 1; or grant SUPER.`,
      );
    throw err;
  }
}

async function setupPostgresTriggers(db, nodeId, table, pkCols, allColumns, token) {
  const allow = C.allowedColumns(table);
  const columns = allow ? allColumns.filter((c) => allow.includes(c)) : allColumns;
  if (!columns.length) throw new Error(`No columns to serialize for '${table}'`);
  const q = (n) => quoteIdent("pg", n);
  const fn = q(`sym_fn_${table}_change`);
  const trg = q(`sym_trig_${table}`);
  const pkBuild =
    pkCols.length === 1
      ? `CAST(target_record.${q(pkCols[0])} AS TEXT)`
      : `json_build_array(${pkCols.map((c) => `CAST(target_record.${q(c)} AS TEXT)`).join(", ")})::text`;
  const rowJson = C.allowedColumns(table)
    ? `json_build_object(${columns.map((c) => `${lit(c)}, target_record.${q(c)}`).join(", ")})::text`
    : `row_to_json(target_record)::text`;
  const pkDiffers = `ROW(${pkCols.map((c) => `OLD.${q(c)}`).join(", ")}) IS DISTINCT FROM ROW(${pkCols.map((c) => `NEW.${q(c)}`).join(", ")})`;
  const log = (op) =>
    `pk_val := ${pkBuild}; row_json := ${rowJson};
     INSERT INTO sym_change_log (table_name, operation, primary_key_val, row_data, node_source_id)
     VALUES (${lit(table)}, ${op}, pk_val, row_json, ${lit(nodeId)});`;

  // One transaction (PostgreSQL DDL is transactional): writes made while the
  // trigger is being replaced are never left unlogged.
  await db.transaction(async (trx) => {
    await trx.raw(`DROP TRIGGER IF EXISTS ${trg} ON ${q(table)};`);
    await trx.raw(`DROP FUNCTION IF EXISTS ${fn}();`);
    await trx.raw(`
      CREATE OR REPLACE FUNCTION ${fn}() RETURNS TRIGGER AS $$
      DECLARE current_token TEXT; target_record RECORD; pk_val TEXT; row_json TEXT;
      BEGIN
        BEGIN current_token := current_setting('sym.sync_token', true);
        EXCEPTION WHEN OTHERS THEN current_token := NULL; END;
        IF current_token IS NULL OR current_token != ${lit(token)} THEN
          IF TG_OP = 'UPDATE' AND ${pkDiffers} THEN
            target_record := OLD; ${log("'DELETE'")}
          END IF;
          IF TG_OP = 'DELETE' THEN target_record := OLD; ELSE target_record := NEW; END IF;
          ${log("TG_OP")}
        END IF;
        RETURN NULL;
      END; $$ LANGUAGE plpgsql;`);
    await trx.raw(
      `CREATE TRIGGER ${trg} AFTER INSERT OR UPDATE OR DELETE ON ${q(table)} FOR EACH ROW EXECUTE FUNCTION ${fn}();`,
    );
  });
}

async function setupNodeTriggers(node) {
  const summary = { ok: [], failed: [], skipped: [], drift: [] };
  let token;
  try {
    token = C.getSyncToken(node.id);
  } catch (err) {
    logger.error(`[Triggers] ${node.id}: ${err.message}`);
    summary.failed.push({ table: "*", error: err.message });
    return summary;
  }
  logger.info(
    `[Triggers] ${node.id} (${node.client}): installing for ${ALLOWED_TABLES.size} tables`,
  );
  for (const table of ALLOWED_TABLES) {
    try {
      const pk = await C.pkColumns(node, table);
      if (!pk.length) {
        summary.skipped.push({ table, reason: "no primary key" });
        continue;
      }
      const cols = await C.tableColumns(node, table);
      if (!cols.length) {
        summary.skipped.push({ table, reason: "table not found" });
        continue;
      }
      await (isPg(node.client) ? setupPostgresTriggers : setupMysqlTriggers)(
        node.db,
        node.id,
        table,
        pk,
        cols,
        token,
      );
      summary.ok.push({ table, pkColumns: pk });
    } catch (err) {
      logger.error(`[Triggers] ${node.id} / ${table}: ${err.message}`);
      summary.failed.push({ table, error: err.message });
    }
  }
  const v = await verifyNodeTriggers(node);
  if (!v.ok) {
    summary.drift.push(v);
    logger.error(
      `[Triggers] ${node.id}: post-install drift: missing=${v.missing.length} stale=${v.stale.length}`,
    );
  } else
    logger.info(`[Triggers] ${node.id}: verify OK (${ALLOWED_TABLES.size} tables × ${v.expected})`);
  return summary;
}

module.exports = {
  setupNodeTriggers,
  verifyNodeTriggers,
  EXPECTED_TRIGGERS_PER_TABLE,
};

/* ------------------------------------------------------------------ */
/* CLI                                                                */
/* ------------------------------------------------------------------ */

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const flag = (n) => {
      const h = args.find((a) => a.startsWith(`--${n}=`));
      return h ? h.slice(n.length + 3) : null;
    };
    if (args.includes("--help") || args.includes("-h")) {
      console.log("Usage: node triggers.js [--node=ID] [--table=NAME] [--verify]");
      return 0;
    }
    const onlyNode = flag("node");
    const onlyTable = flag("table");
    if (onlyTable) {
      for (const t of [...ALLOWED_TABLES]) if (t !== onlyTable) ALLOWED_TABLES.delete(t);
      if (!ALLOWED_TABLES.size) {
        console.error(`--table=${onlyTable} not in ALLOWED_TABLES`);
        return 1;
      }
    }
    let failed = false;
    for (const n of C.loadCluster().all) {
      if (onlyNode && n.id !== onlyNode) continue;
      const node = { ...n, db: C.connect(n, { max: 4 }) };
      try {
        if (args.includes("--verify")) {
          console.log(`[verify] ${node.id} (${node.client})`);
          const v = await verifyNodeTriggers(node);
          if (v.ok) console.log(`  OK: all ${ALLOWED_TABLES.size} tables × ${v.expected}`);
          else {
            failed = true;
            if (v.error) console.error(`  ERROR: ${v.error}`);
            for (const m of v.missing.slice(0, 20))
              console.error(`  MISSING ${m.table} (${m.have}/${m.need})`);
            for (const s of v.stale.slice(0, 20))
              console.error(`  STALE token/node id in ${s.trigger}`);
          }
        } else {
          const s = await setupNodeTriggers(node);
          console.log(`[install] ${node.id}: ok=${s.ok.length} skip=${s.skipped.length} fail=${s.failed.length}`);
          for (const f of s.failed) console.error(`  FAILED ${f.table}: ${f.error}`);
          if (s.failed.length || s.drift.length) failed = true;
        }
      } catch (err) {
        failed = true;
        console.error(`[${node.id}] ${err.message}`);
      } finally {
        await node.db.destroy();
      }
    }
    return failed ? 1 : 0;
  })()
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
