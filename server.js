"use strict";
/**
 * server.js — starts the admin UI and, once the configuration is complete,
 * the sync engine (lib/engine.js).
 *
 *   node server.js            (in production: pm2 start server.js --name replica-engine)
 *
 * Configuration lives in config/replica.json and is edited in the UI. Without
 * it the server runs in setup mode: UI only, no syncing. If the engine cannot
 * start (hub down, hub triggers missing) the UI stays up and shows why, and
 * GET /health answers 503 so the cron health check still alerts.
 *
 * Saving the configuration restarts the process: under pm2 by exiting (pm2
 * starts it again), under systemd by exiting non-zero (Restart=on-failure),
 * otherwise by re-launching itself.
 */
const { spawn } = require("child_process");
const C = require("./lib/common");
const CONFIG = require("./lib/config");
const { createApp } = require("./lib/web");
const { logger } = C;

const PORT = C.intSetting("PORT", 3000, { min: 1, max: 65535 });
const SHUTDOWN_TIMEOUT_MS = C.intSetting("SHUTDOWN_TIMEOUT_MS", 10000, { min: 2000 });

const loaded = C.CONFIG_STATE;
const STATE = {
  mode: "setup", // setup | starting | running | error
  engine: null,
  error: loaded.error,
  missing: loaded.cfg ? CONFIG.missingForEngine(loaded.cfg) : ["No configuration saved yet."],
  fingerprint: CONFIG.runtimeFingerprint(loaded.cfg),
};

let server = null;
let isShuttingDown = false;

async function startEngine() {
  if (loaded.error || STATE.missing.length) {
    logger.warn(
      `[Setup] Sync engine not started: ${loaded.error || STATE.missing.join(" ")} Open http://localhost:${PORT}/ to finish setup.`,
    );
    return;
  }
  const errors = CONFIG.validate(loaded.cfg);
  if (errors.length) {
    STATE.mode = "error";
    STATE.error = `Configuration has problems: ${errors.map((e) => e.message).join(" ")}`;
    logger.error(`[Setup] ${STATE.error}`);
    return;
  }
  STATE.mode = "starting";
  const engine = require("./lib/engine");
  try {
    await engine.start();
    STATE.engine = engine;
    STATE.mode = "running";
  } catch (err) {
    STATE.mode = "error";
    STATE.error = err.message;
    logger.error(`[Engine] did not start: ${err.stack || err.message}`);
    await engine.stop().catch(() => {});
  }
}

/** Stops everything; resolves when the pools are closed. */
async function stopAll() {
  if (server) {
    server.close();
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  }
  if (STATE.engine) await STATE.engine.stop();
}

async function shutdown(signal, exitCode = 0) {
  if (isShuttingDown) {
    logger.info("Forced shutdown.");
    process.exit(1);
  }
  isShuttingDown = true;
  logger.info(`Received ${signal}, shutting down...`);
  const t = setTimeout(() => {
    logger.error("Shutdown timeout.");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  t.unref();
  await stopAll();
  clearTimeout(t);
  logger.info("Shutdown complete.");
  process.exit(exitCode);
}

async function restart() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.warn("Restarting to load the saved configuration...");
  const t = setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS);
  t.unref();
  await stopAll().catch((err) => logger.error(`[Restart] ${err.message}`));
  if (process.env.pm_id !== undefined) process.exit(0); // pm2 starts us again
  if (process.env.INVOCATION_ID) process.exit(75); // systemd: Restart=on-failure
  const child = spawn(process.execPath, process.argv.slice(1), {
    cwd: process.cwd(),
    detached: true,
    stdio: "inherit",
  });
  child.unref();
  process.exit(0);
}

async function main() {
  const app = createApp({ state: () => STATE, restart });
  // Express 5 hands listen errors (EADDRINUSE, EACCES) to this callback
  // instead of throwing: without the check the process ran with no UI.
  await new Promise((resolve) => {
    server = app.listen(PORT, (err) => {
      if (err) {
        logger.error(`[Fatal] Cannot listen on port ${PORT}: ${err.message}`);
        shutdown("listen error", 1);
        return;
      }
      logger.info(`Replica UI and API on http://localhost:${PORT}/  (config: ${CONFIG.CONFIG_PATH})`);
      resolve();
    });
  });
  await startEngine();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (r) => logger.error(`[Unhandled Rejection]: ${r?.stack || r}`));
process.on("uncaughtException", (err) => {
  logger.error(`[Uncaught Exception]: ${err.stack || err.message}`);
  shutdown("uncaughtException", 1);
});

main().catch((err) => {
  logger.error(`[Fatal] ${err.stack || err.message}`);
  process.exit(1);
});
