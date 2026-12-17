"use strict";
/**
 * lib/fingerprint.js — row-level comparison between two nodes.
 *
 * Every row is reduced to SHA-256(all columns) on the database side and the
 * (key -> hash) maps are compared, so ALL rows are checked, not a sample.
 * Used by node-copy.js (read-only parity check) and repair.js.
 *
 * Open the nodes with connect(node, { utc: true, raw: true }) so TIMESTAMP
 * columns and big numbers render identically on both sides.
 */
const C = require("./common");

const NULL_TOKEN = "~~NULL~~";

// SHA-256, not MD5: MySQL 9 removed MD5(). SHA2() exists in MySQL 5.5+ and
// MariaDB, sha256() in PostgreSQL 11+, and both give the same hex digest.
function hashExpr(client, cols) {
  const q = (c) => C.quoteIdent(client, c);
  if (C.isPg(client))
    return `encode(sha256(convert_to(concat_ws('#', ${cols.map((c) => `coalesce(${q(c)}::text, '${NULL_TOKEN}')`).join(", ")}), 'UTF8')), 'hex')`;
  return `SHA2(CONCAT_WS('#', ${cols.map((c) => `IFNULL(CAST(${q(c)} AS CHAR), '${NULL_TOKEN}')`).join(", ")}), 256)`;
}

/** Map<keyString, hash> for the whole table, read in PK order in chunks. */
async function fingerprint(node, table, pkCols, cols, { chunk = 20000 } = {}) {
  const q = (c) => C.quoteIdent(node.client, c);
  const pkSel = pkCols.map(q).join(", ");
  const tuple = `(${pkSel})`;
  const hash = hashExpr(node.client, cols);
  const out = new Map();
  let last = null;
  for (;;) {
    const where = last
      ? `WHERE ${tuple} > (${pkCols.map(() => "?").join(", ")})`
      : "";
    const res = await node.db.raw(
      `SELECT ${pkSel}, ${hash} AS _h FROM ${q(table)} ${where} ORDER BY ${pkSel} LIMIT ${chunk}`,
      last || [],
    );
    const rows = C.isPg(node.client) ? res.rows : res[0];
    for (const r of rows) out.set(C.keyString(pkCols.map((c) => r[c])), r._h);
    if (rows.length < chunk) break;
    const tail = rows[rows.length - 1];
    last = pkCols.map((c) => tail[c]);
  }
  return out;
}

function diffMaps(a, b) {
  const onlyA = [];
  const onlyB = [];
  const differ = [];
  for (const [k, h] of a) {
    const o = b.get(k);
    if (o === undefined) onlyA.push(k);
    else if (o !== h) differ.push(k);
  }
  for (const k of b.keys()) if (!a.has(k)) onlyB.push(k);
  return { onlyA, onlyB, differ };
}

/** Map<keyString, row> for the given keys. */
async function fetchRows(node, table, pkCols, cols, keys, chunk = 500) {
  const out = new Map();
  for (let i = 0; i < keys.length; i += chunk) {
    const tuples = keys
      .slice(i, i + chunk)
      .map((k) => C.keyTuple(k, pkCols, table));
    const qb = node.db(table).select(cols);
    const rows = await (pkCols.length === 1
      ? qb.whereIn(
          pkCols[0],
          tuples.map((t) => t[0]),
        )
      : qb.whereIn(pkCols, tuples));
    for (const r of rows) out.set(C.keyString(pkCols.map((c) => r[c])), r);
  }
  return out;
}

const sameValue = (a, b) =>
  (a == null ? NULL_TOKEN : String(a)) === (b == null ? NULL_TOKEN : String(b));

module.exports = { fingerprint, diffMaps, fetchRows, sameValue };
