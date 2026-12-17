"use strict";
/**
 * lib/jobs.js — runs the maintenance CLIs (node-copy, triggers, repair,
 * prune-log) for the web UI, one at a time, and keeps their output.
 *
 * Only the actions below can run. Arguments are built here from validated
 * options and passed as an argv array (no shell), so nothing the browser sends
 * becomes a command line.
 */
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { logger } = require("./common");
const CONFIG = require("./config");

const ROOT = path.join(__dirname, "..");
const MAX_OUTPUT = 2 * 1024 * 1024; // per job
const KEEP_JOBS = 20;

/**
 * writes: changes data or triggers (the UI asks for confirmation).
 * args(opts, cfg) returns argv after the script, or throws a user-facing error.
 */
const ACTIONS = {
  ping: { script: "node-copy.js", label: "Ping every node", writes: false, args: () => ["--ping"] },
  verify: {
    script: "node-copy.js",
    label: "Parity check",
    writes: false,
    args: (o, cfg) => ["--verify", ...branchArg("--to", o.branch, cfg), ...tablesArg(o.tables, cfg), ...(o.keysOnly ? ["--no-full"] : [])],
  },
  "verify-fk": { script: "node-copy.js", label: "Compare foreign keys", writes: false, args: () => ["--verify-fk"] },
  "verify-fk-orphans": { script: "node-copy.js", label: "Find FK orphans", writes: false, args: () => ["--verify-fk-orphans"] },
  "triggers-verify": {
    script: "triggers.js",
    label: "Verify triggers",
    writes: false,
    args: (o, cfg) => ["--verify", ...nodeArg(o.node, cfg)],
  },
  "triggers-install": {
    script: "triggers.js",
    label: "Install triggers",
    writes: true,
    args: (o, cfg) => [...nodeArg(o.node, cfg), ...tableArg(o.table, cfg)],
  },
  repair: {
    script: "repair.js",
    label: "Repair",
    writes: (o) => o.apply === true,
    args: (o, cfg) => {
      if (o.prefer && !["hub", "branch"].includes(o.prefer)) throw new Error("prefer must be hub or branch");
      return [
        ...(o.apply === true ? ["--apply"] : []),
        ...branchArg("--branch", o.branch, cfg),
        ...tablesArg(o.tables, cfg),
        ...(o.prefer ? [`--prefer=${o.prefer}`] : []),
        ...(o.resurrect === true ? ["--resurrect"] : []),
      ];
    },
  },
  prune: {
    script: "prune-log.js",
    label: "Prune change log",
    writes: (o) => o.apply === true,
    args: (o) => (o.apply === true ? ["--apply"] : []),
  },
};

function nodeArg(id, cfg) {
  if (!id) return [];
  if (![cfg.hub, ...cfg.branches].some((n) => n?.id === id)) throw new Error(`unknown node ${id}`);
  return [`--node=${id}`];
}
function branchArg(flag, id, cfg) {
  if (!id) return [];
  if (!cfg.branches.some((b) => b.id === id)) throw new Error(`unknown branch ${id}`);
  return [`${flag}=${id}`];
}
function tableArg(name, cfg) {
  if (!name) return [];
  if (!cfg.tables.some((t) => t.name === name)) throw new Error(`${name} is not a synced table`);
  return [`--table=${name}`];
}
function tablesArg(list, cfg) {
  if (!Array.isArray(list) || !list.length) return [];
  for (const t of list) if (!cfg.tables.some((x) => x.name === t)) throw new Error(`${t} is not a synced table`);
  return [`--tables=${list.join(",")}`];
}

const jobs = new Map(); // id -> job, newest last
let running = null;

function publicJob(j, since = 0) {
  return {
    id: j.id,
    action: j.action,
    label: j.label,
    argv: j.argv,
    writes: j.writes,
    status: j.status, // running | ok | attention | failed
    exitCode: j.exitCode,
    startedAt: j.startedAt,
    endedAt: j.endedAt,
    by: j.by,
    output: j.output.slice(since),
    offset: j.output.length,
    truncated: j.truncated,
  };
}

/** Starts a job. Throws { status, message } for the HTTP layer. */
function start(action, opts, by) {
  const def = ACTIONS[action];
  if (!def) throw Object.assign(new Error(`unknown action ${action}`), { status: 400 });
  if (running) throw Object.assign(new Error(`${running.label} is still running`), { status: 409 });
  const { cfg } = CONFIG.load();
  if (!cfg) throw Object.assign(new Error("save a configuration first"), { status: 409 });
  let argv;
  try {
    argv = def.args(opts || {}, cfg);
  } catch (err) {
    throw Object.assign(err, { status: 400 });
  }
  const writes = typeof def.writes === "function" ? def.writes(opts || {}) : def.writes;
  const job = {
    id: crypto.randomBytes(6).toString("hex"),
    action,
    label: def.label,
    argv: [def.script, ...argv],
    writes,
    status: "running",
    exitCode: null,
    startedAt: new Date().toISOString(),
    endedAt: null,
    by,
    output: "",
    truncated: false,
  };
  const append = (chunk) => {
    if (job.output.length >= MAX_OUTPUT) {
      job.truncated = true;
      return;
    }
    job.output += chunk.toString("utf8").slice(0, MAX_OUTPUT - job.output.length);
  };
  logger.warn(`[Jobs] ${by} started ${job.argv.join(" ")}`);
  const child = spawn(process.execPath, [path.join(ROOT, def.script), ...argv], {
    cwd: ROOT,
    env: { ...process.env, REPLICA_CONFIG: CONFIG.CONFIG_PATH },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  child.on("error", (err) => append(`\n[failed to start: ${err.message}]\n`));
  child.on("close", (code) => {
    job.exitCode = code;
    // 0 clean; 1 needs attention (drift, orphans, dry-run work, a failed trigger); 2+ failed to run
    job.status = code === 0 ? "ok" : code === 1 ? "attention" : "failed";
    job.endedAt = new Date().toISOString();
    if (running === job) running = null;
    logger.warn(`[Jobs] ${job.argv.join(" ")} finished: exit ${code}`);
  });
  job.child = child;
  running = job;
  jobs.set(job.id, job);
  while (jobs.size > KEEP_JOBS) {
    const oldest = jobs.keys().next().value;
    if (jobs.get(oldest) === running) break;
    jobs.delete(oldest);
  }
  return publicJob(job);
}

function get(id, since) {
  const j = jobs.get(id);
  return j ? publicJob(j, Math.max(0, Number(since) || 0)) : null;
}

function list() {
  return [...jobs.values()].reverse().map((j) => {
    const { output, ...rest } = publicJob(j);
    return rest;
  });
}

const isRunning = () => Boolean(running);

function actions() {
  return Object.entries(ACTIONS).map(([id, a]) => ({
    id,
    label: a.label,
    writes: typeof a.writes === "function" ? "when applied" : a.writes,
  }));
}

module.exports = { start, get, list, isRunning, actions };
