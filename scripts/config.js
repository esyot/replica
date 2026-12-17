#!/usr/bin/env node
"use strict";
/**
 * Command-line access to config/replica.json (normally edited in the web UI).
 *
 *   node scripts/config.js path                 where the config file is
 *   node scripts/config.js get PORT             one setting, as the code reads it
 *                                               (used by the cron scripts)
 *   node scripts/config.js check                validate; exit 1 on problems
 *   node scripts/config.js import-env [FILE]    convert an old .env (default ./.env);
 *                                               refuses to replace a configured hub
 *                                               unless --overwrite is given
 *   node scripts/config.js reset-admin          forgot the password: clears it, so the
 *                                               next server start prints a setup code
 */
const path = require("path");
const CONFIG = require("../lib/config");

const [cmd, ...rest] = process.argv.slice(2);
const die = (msg, code = 2) => {
  console.error(msg);
  process.exit(code);
};

function current() {
  const { cfg, error } = CONFIG.load();
  if (error) die(error);
  return cfg;
}

switch (cmd) {
  case "path":
    console.log(CONFIG.CONFIG_PATH);
    break;

  case "get": {
    const name = rest[0];
    if (!name) die("usage: config.js get NAME");
    const v = CONFIG.values(current())[name];
    if (v === undefined) die(`${name} is not set`, 1);
    console.log(v);
    break;
  }

  case "check": {
    const cfg = current();
    if (!cfg) die(`no configuration at ${CONFIG.CONFIG_PATH}`, 1);
    const problems = [...CONFIG.validate(cfg).map((e) => `${e.path}: ${e.message}`), ...CONFIG.missingForEngine(cfg)];
    problems.forEach((p) => console.log(p));
    if (!problems.length) console.log("ok");
    process.exit(problems.length ? 1 : 0);
    break;
  }

  case "import-env": {
    const file = path.resolve(rest.find((a) => !a.startsWith("--")) || path.join(__dirname, "..", ".env"));
    const cfg = current();
    if (cfg?.hub && !rest.includes("--overwrite"))
      die(`${CONFIG.CONFIG_PATH} already has a hub. Add --overwrite to replace its cluster settings.`, 1);
    const imported = CONFIG.importEnvFile(file);
    imported.admin = (cfg || CONFIG.normalize({})).admin;
    const saved = CONFIG.save(imported);
    console.log(`Imported ${file} -> ${CONFIG.CONFIG_PATH}`);
    console.log(`  hub ${saved.hub?.id || "(none)"}, ${saved.branches.length} branch(es), ${saved.tables.length} table(s), ${Object.keys(saved.settings).length} non-default setting(s)`);
    for (const e of CONFIG.validate(saved)) console.log(`  fix: ${e.path}: ${e.message}`);
    console.log("The .env file is no longer read. Delete it once the UI shows the engine running.");
    break;
  }

  case "reset-admin": {
    const cfg = current();
    if (!cfg) die("no configuration yet: nothing to reset", 1);
    cfg.admin.passwordHash = "";
    cfg.admin.sessionSecret = ""; // signs out every browser
    CONFIG.save(cfg);
    console.log("Admin password cleared. Restart the server; it prints a setup code for a new password.");
    break;
  }

  default:
    die("usage: config.js path | get NAME | check | import-env [FILE] [--overwrite] | reset-admin");
}
