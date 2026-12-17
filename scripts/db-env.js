#!/usr/bin/env node
"use strict";
/**
 * Prints a node's MySQL connection as shell assignments, read from config/replica.json, so
 * shell scripts never hard-code passwords:
 *   eval "$(node scripts/db-env.js)"                 # the hub
 *   eval "$(node scripts/db-env.js NODE_BRANCH_02)"
 *   node scripts/db-env.js --ids                     # list node ids
 * Sets DB_HOST DB_PORT DB_USER DB_NAME and MYSQL_PWD (which mysql/mysqldump read).
 */
const C = require("../lib/common");
const arg = process.argv[2];
const { all, hub } = C.loadCluster();
if (arg === "--ids") {
  console.log(all.map((n) => n.id).join(" "));
  process.exit(0);
}
const node = arg ? all.find((n) => n.id === arg) : hub;
if (!node) {
  console.error(`unknown node ${arg}; known: ${all.map((n) => n.id).join(", ")}`);
  process.exit(2);
}
if (!C.isMysql(node.client)) {
  console.error(`${node.id} is not MySQL (${node.client})`);
  process.exit(2);
}
const c = C.parseConnectionString(node.url, 3306);
const q = (v) => `'${String(v ?? "").replace(/'/g, `'\\''`)}'`;
console.log(
  [
    `DB_HOST=${q(c.host)}`,
    `DB_PORT=${q(c.port || 3306)}`,
    `DB_USER=${q(c.user)}`,
    `DB_NAME=${q(c.database)}`,
    `export MYSQL_PWD=${q(c.password)}`,
  ].join("\n"),
);
