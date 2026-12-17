"use strict";
/**
 * lib/web.js — the admin UI (web/) and its JSON API, plus the two endpoints
 * scripts use with the API key: GET /health and POST /resume/:branchId.
 *
 * Sign-in: one admin password (scrypt), set on first visit with a one-time
 * setup code printed in the server log. Sessions are a signed, HttpOnly,
 * SameSite=Strict cookie, so they survive the restarts a config save causes
 * and die when the password changes. Every state-changing API call must be
 * JSON from this origin (CSRF).
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");

const C = require("./common");
const CONFIG = require("./config");
const JOBS = require("./jobs");
const { logger } = C;

const WEB_DIR = path.join(__dirname, "..", "web");
const ENV_FILE = path.join(__dirname, "..", ".env");
const COOKIE = "replica_session";
const SESSION_MS = 12 * 3600 * 1000;
const MIN_PASSWORD = 10;

/* ------------------------------------------------------------------ */
/* Sessions                                                           */
/* ------------------------------------------------------------------ */

const sign = (secret, data) => crypto.createHmac("sha256", secret).update(data).digest("base64url");

function makeSession(admin) {
  const exp = Date.now() + SESSION_MS;
  // the password hash is part of what is signed: changing it ends every session
  return `${exp}.${sign(admin.sessionSecret, `${exp}.${admin.passwordHash}`)}`;
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function sessionValid(req) {
  const { cfg } = CONFIG.load();
  if (!cfg?.admin.passwordHash || !cfg.admin.sessionSecret) return false;
  const v = readCookie(req, COOKIE);
  if (!v) return false;
  const [exp, mac] = v.split(".");
  if (!exp || !mac || Number(exp) < Date.now()) return false;
  const want = Buffer.from(sign(cfg.admin.sessionSecret, `${exp}.${cfg.admin.passwordHash}`));
  const got = Buffer.from(mac);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

function setSessionCookie(req, res, value, maxAgeMs = SESSION_MS) {
  const parts = [`${COOKIE}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${Math.floor(maxAgeMs / 1000)}`];
  if (req.secure) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

/* ------------------------------------------------------------------ */
/* Database probe for "Test connection" and the table picker          */
/* ------------------------------------------------------------------ */

async function probeNode(n) {
  const node = {
    id: n.id || "probe",
    client: C.normalizeClient(n.client),
    url: CONFIG.nodeUrl(n),
    ssl: n.ssl,
    sslStrict: !n.sslInsecure,
  };
  const db = C.connect(node, { max: 1, acquireTimeoutMillis: 8000 });
  const started = Date.now();
  try {
    const pg = C.isPg(node.client);
    const vr = await db.raw(pg ? "SELECT version() AS v" : "SELECT VERSION() AS v");
    const version = String((pg ? vr.rows : vr[0])[0].v).split(" on ")[0].split(",")[0];
    const latencyMs = Date.now() - started;
    const res = await db.raw(
      pg
        ? `SELECT c.table_name AS t, c.column_name AS c, (pk.column_name IS NOT NULL) AS k
           FROM information_schema.columns c
           JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
           LEFT JOIN (SELECT kcu.table_name, kcu.column_name FROM information_schema.table_constraints tc
                      JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
                      WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = current_schema()) pk
             ON pk.table_name = c.table_name AND pk.column_name = c.column_name
           WHERE c.table_schema = current_schema() ORDER BY c.table_name, c.ordinal_position`
        : `SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS c, (c.COLUMN_KEY = 'PRI') AS k
           FROM information_schema.COLUMNS c
           JOIN information_schema.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME AND tb.TABLE_TYPE = 'BASE TABLE'
           WHERE c.TABLE_SCHEMA = DATABASE() ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
    );
    const tables = new Map();
    for (const r of pg ? res.rows : res[0]) {
      const t = r.t || r.T;
      if (/^sym_/.test(t)) continue;
      if (!tables.has(t)) tables.set(t, { name: t, columns: [], pk: [] });
      const e = tables.get(t);
      e.columns.push(r.c || r.C);
      if (r.k === true || Number(r.k) === 1) e.pk.push(r.c || r.C);
    }
    return { ok: true, version, latencyMs, tables: [...tables.values()].slice(0, 2000) };
  } catch (err) {
    return { ok: false, error: err.message, latencyMs: Date.now() - started };
  } finally {
    await db.destroy().catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* App                                                                */
/* ------------------------------------------------------------------ */

/**
 * state(): { mode: "running"|"setup"|"error", engine, error, missing, fingerprint }
 * restart(): saves nothing, just restarts the process to load the config.
 */
function createApp({ state, restart }) {
  const app = express();
  if (C.boolSetting("TRUST_PROXY", false)) app.set("trust proxy", 1);
  app.disable("x-powered-by");

  // One-time code that must accompany the first admin password, so whoever
  // reaches the port first cannot claim the server.
  let setupCode = null;
  if (!CONFIG.load().cfg?.admin.passwordHash) {
    setupCode = crypto.randomBytes(5).toString("hex").toUpperCase().replace(/(.{5})/, "$1-");
    logger.warn("================================================================");
    logger.warn(` First-run setup code: ${setupCode}`);
    logger.warn(" Open the replica UI in a browser and enter it with a new admin password.");
    logger.warn("================================================================");
  }

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
        "font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    );
    next();
  });

  /* ---------------- scripts: API key ---------------- */

  const ALLOWED_ORIGINS = (C.setting("ALLOWED_ORIGINS") || "").split(",").map((o) => o.trim()).filter(Boolean);
  const keyLimiter = rateLimit({ windowMs: 60000, limit: C.intSetting("RATE_LIMIT_MAX", 60, { min: 1 }), standardHeaders: true, legacyHeaders: false });

  function requireApiKey(req, res, next) {
    const key = CONFIG.load().cfg?.apiKey;
    const got = crypto.createHash("sha256").update(req.get("x-api-key") || "").digest();
    const want = crypto.createHash("sha256").update(key || crypto.randomBytes(16)).digest();
    if (key && crypto.timingSafeEqual(got, want)) return next();
    logger.warn(`[Auth] Rejected ${req.path} from ${req.ip}`);
    return res.status(401).json({ error: "Unauthorized" });
  }

  const scriptRoutes = express.Router();
  if (ALLOWED_ORIGINS.length) scriptRoutes.use(cors({ origin: ALLOWED_ORIGINS }));
  scriptRoutes.use(keyLimiter);
  scriptRoutes.get("/health", requireApiKey, async (req, res) => {
    const s = state();
    if (s.mode !== "running")
      return res.status(503).json({ healthy: false, mode: s.mode, error: s.error, missing: s.missing });
    res.json(await s.engine.health());
  });
  scriptRoutes.post("/resume/:branchId", requireApiKey, async (req, res) => {
    const s = state();
    if (s.mode !== "running") return res.status(503).json({ error: `engine is not running (${s.mode})` });
    const r = await s.engine.resume(req.params.branchId);
    res.status(r.code).json(r.body);
  });
  app.use(scriptRoutes);

  /* ---------------- UI API ---------------- */

  const api = express.Router();
  api.use(rateLimit({ windowMs: 60000, limit: 600, standardHeaders: true, legacyHeaders: false }));
  api.use(express.json({ limit: "1mb" }));
  // CSRF: state changes only as JSON from this origin (plus a SameSite=Strict cookie).
  api.use((req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD") return next();
    if (!req.is("application/json")) return res.status(415).json({ error: "JSON only" });
    const origin = req.get("origin");
    if (origin) {
      let host = null;
      try {
        host = new URL(origin).host;
      } catch {
        /* bad origin */
      }
      if (host !== req.get("host")) return res.status(403).json({ error: "cross-origin request refused" });
    }
    next();
  });
  api.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  const authLimiter = rateLimit({ windowMs: 15 * 60000, limit: 20, standardHeaders: true, legacyHeaders: false, message: { error: "Too many attempts. Wait 15 minutes." } });

  api.get("/session", (req, res) => {
    const { cfg } = CONFIG.load();
    res.json({ authenticated: sessionValid(req), needsAdmin: !cfg?.admin.passwordHash, minPassword: MIN_PASSWORD });
  });

  api.post("/setup-admin", authLimiter, (req, res) => {
    const loaded = CONFIG.load();
    if (loaded.error) return res.status(500).json({ error: loaded.error });
    if (loaded.cfg?.admin.passwordHash || !setupCode) return res.status(409).json({ error: "An admin password is already set. Sign in instead." });
    const code = String(req.body?.setupCode || "").trim().toUpperCase();
    const a = Buffer.from(code);
    const b = Buffer.from(setupCode);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
      return res.status(403).json({ error: "That setup code is not the one in the server log.", field: "setupCode" });
    const pw = String(req.body?.password || "");
    if (pw.length < MIN_PASSWORD) return res.status(400).json({ error: `Use at least ${MIN_PASSWORD} characters.`, field: "password" });
    const cfg = loaded.cfg || CONFIG.normalize({});
    cfg.admin.passwordHash = CONFIG.hashPassword(pw);
    const saved = CONFIG.save(cfg);
    setupCode = null;
    logger.warn(`[Auth] Admin password set from ${req.ip}`);
    setSessionCookie(req, res, makeSession(saved.admin));
    res.json({ ok: true });
  });

  api.post("/login", authLimiter, (req, res) => {
    const { cfg } = CONFIG.load();
    if (!cfg?.admin.passwordHash) return res.status(409).json({ error: "No admin password yet. Finish first-run setup." });
    if (!CONFIG.checkPassword(String(req.body?.password || ""), cfg.admin.passwordHash)) {
      logger.warn(`[Auth] Failed sign-in from ${req.ip}`);
      return res.status(401).json({ error: "Wrong password.", field: "password" });
    }
    setSessionCookie(req, res, makeSession(cfg.admin));
    res.json({ ok: true });
  });

  api.post("/logout", (req, res) => {
    setSessionCookie(req, res, "", 0);
    res.json({ ok: true });
  });

  // everything below needs a session
  api.use((req, res, next) => (sessionValid(req) ? next() : res.status(401).json({ error: "Sign in again." })));

  api.post("/password", (req, res) => {
    const { cfg } = CONFIG.load();
    if (!CONFIG.checkPassword(String(req.body?.current || ""), cfg.admin.passwordHash))
      return res.status(403).json({ error: "Current password is wrong.", field: "current" });
    const next = String(req.body?.next || "");
    if (next.length < MIN_PASSWORD) return res.status(400).json({ error: `Use at least ${MIN_PASSWORD} characters.`, field: "next" });
    cfg.admin.passwordHash = CONFIG.hashPassword(next);
    const saved = CONFIG.save(cfg);
    logger.warn(`[Auth] Admin password changed from ${req.ip}`);
    setSessionCookie(req, res, makeSession(saved.admin));
    res.json({ ok: true });
  });

  api.get("/status", async (req, res) => {
    const s = state();
    const loaded = CONFIG.load();
    const out = {
      mode: s.mode,
      error: s.error || loaded.error,
      missing: loaded.cfg ? CONFIG.missingForEngine(loaded.cfg) : s.missing,
      pendingRestart: CONFIG.runtimeFingerprint(loaded.cfg) !== s.fingerprint,
      configPath: CONFIG.CONFIG_PATH,
      jobRunning: JOBS.isRunning(),
      health: null,
    };
    if (s.mode === "running") {
      try {
        out.health = await s.engine.health();
      } catch (err) {
        out.error = `cannot read health: ${err.message}`;
      }
    }
    res.json(out);
  });

  api.get("/config", (req, res) => {
    const { cfg, error } = CONFIG.load();
    res.json({
      config: CONFIG.toPublic(cfg),
      error,
      settings: CONFIG.SETTINGS,
      configPath: CONFIG.CONFIG_PATH,
      envFile: fs.existsSync(ENV_FILE) ? ENV_FILE : null,
    });
  });

  api.put("/config", (req, res) => {
    const loaded = CONFIG.load();
    const next = CONFIG.fromPublic(req.body?.config, loaded.cfg);
    const errors = CONFIG.validate(next);
    if (errors.length) return res.status(400).json({ error: "Fix the highlighted fields.", errors });
    const saved = CONFIG.save(next);
    logger.warn(`[Config] saved from the UI by ${req.ip}`);
    const wantRestart = req.body?.restart === true;
    res.json({ ok: true, config: CONFIG.toPublic(saved), restarting: wantRestart && !JOBS.isRunning() });
    if (wantRestart && !JOBS.isRunning()) res.on("finish", () => setTimeout(restart, 200));
  });

  api.post("/import-env", (req, res) => {
    if (!fs.existsSync(ENV_FILE)) return res.status(404).json({ error: `No .env file at ${ENV_FILE}.` });
    const loaded = CONFIG.load();
    if (loaded.cfg?.hub && req.body?.overwrite !== true)
      return res.status(409).json({ error: "A hub is already configured. Importing would replace the cluster settings.", needsOverwrite: true });
    let imported;
    try {
      imported = CONFIG.importEnvFile(ENV_FILE);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    imported.admin = (loaded.cfg || CONFIG.normalize({})).admin;
    const errors = CONFIG.validate(imported);
    const saved = CONFIG.save(imported);
    logger.warn(`[Config] imported ${ENV_FILE} from the UI by ${req.ip}`);
    res.json({
      ok: true,
      config: CONFIG.toPublic(saved),
      errors, // saved anyway, so nothing typed into .env is lost; the UI shows what to fix
      summary: { branches: saved.branches.length, tables: saved.tables.length, settings: Object.keys(saved.settings).length },
    });
  });

  api.post("/test-connection", async (req, res) => {
    const n = req.body?.node || {};
    const { cfg } = CONFIG.load();
    const prev = [cfg?.hub, ...(cfg?.branches || [])].find((x) => x && x.id === n.id);
    const node = {
      id: String(n.id || "probe"),
      client: n.client === "pg" ? "pg" : "mysql",
      host: String(n.host || "").trim(),
      port: parseInt(n.port, 10) || (n.client === "pg" ? 5432 : 3306),
      user: String(n.user || "").trim(),
      password: n.password ? String(n.password) : n.keepPassword && prev ? prev.password : "",
      database: String(n.database || "").trim(),
      ssl: n.ssl === true,
      sslInsecure: n.sslInsecure === true,
    };
    if (!node.host || !node.database) return res.status(400).json({ ok: false, error: "Enter a host and a database first." });
    res.json(await probeNode(node));
  });

  api.post("/restart", (req, res) => {
    if (JOBS.isRunning()) return res.status(409).json({ error: "A maintenance job is running. Wait for it to finish." });
    logger.warn(`[Restart] requested from the UI by ${req.ip}`);
    res.json({ ok: true });
    res.on("finish", () => setTimeout(restart, 200));
  });

  api.post("/api-key", (req, res) => {
    const { cfg } = CONFIG.load();
    if (!cfg) return res.status(409).json({ error: "Save a configuration first." });
    cfg.apiKey = CONFIG.randomHex(24);
    CONFIG.save(cfg);
    logger.warn(`[Auth] API key regenerated from ${req.ip}`);
    // shown once; scripts in scripts/ read it from the config file themselves
    res.json({ ok: true, apiKey: cfg.apiKey });
  });

  api.post("/resume/:branchId", async (req, res) => {
    const s = state();
    if (s.mode !== "running") return res.status(503).json({ error: `The engine is not running (${s.mode}).` });
    const r = await s.engine.resume(req.params.branchId);
    res.status(r.code).json(r.body);
  });

  api.get("/jobs", (req, res) => res.json({ jobs: JOBS.list(), actions: JOBS.actions(), running: JOBS.isRunning() }));
  api.post("/jobs", (req, res) => {
    try {
      res.json(JOBS.start(String(req.body?.action || ""), req.body?.options || {}, `ui@${req.ip}`));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });
  api.get("/jobs/:id", (req, res) => {
    const j = JOBS.get(req.params.id, req.query.since);
    return j ? res.json(j) : res.status(404).json({ error: "No such job (jobs are kept until the server restarts)." });
  });

  api.use((err, req, res, next) => {
    if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Malformed JSON." });
    logger.error(`[API] ${req.method} ${req.path}: ${err.stack || err.message}`);
    res.status(500).json({ error: err.message });
  });
  app.use("/api", api);

  /* ---------------- static UI ---------------- */

  app.use(
    express.static(WEB_DIR, {
      index: "index.html",
      setHeaders: (res) => res.setHeader("Cache-Control", "no-cache"),
    }),
  );
  return app;
}

module.exports = { createApp, probeNode };
