"use strict";
/* Replica console. Vanilla JS, no build step. Every string from the server goes
   through textContent (never innerHTML): halt reasons and DB errors are data. */
(() => {
  /* ---------------------------------------------------------------- */
  /* DOM helpers, icons                                                */
  /* ---------------------------------------------------------------- */

  const $ = (sel, root = document) => root.querySelector(sel);

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "value") el.value = v;
      else if (k === "checked" || k === "disabled" || k === "readOnly" || k === "selected") el[k] = Boolean(v);
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  // 24×24 stroke icons: [shape, ...numbers] or ["path", d]; a trailing "f" fills.
  const ICONS = {
    logo: [["path", "M12 12 6 7M12 12l6-5M12 12v6.5"], ["circle", 12, 12, 3, "f"], ["circle", 5.5, 6.5, 2, "f"], ["circle", 18.5, 6.5, 2, "f"], ["circle", 12, 19, 2, "f"]],
    overview: [["rect", 3, 3, 7, 8, 1.5], ["rect", 14, 3, 7, 5, 1.5], ["rect", 14, 12, 7, 9, 1.5], ["rect", 3, 15, 7, 6, 1.5]],
    cluster: [["circle", 12, 5, 2.5], ["circle", 5, 19, 2.5], ["circle", 19, 19, 2.5], ["path", "M12 7.5v4M12 11.5 6.6 17M12 11.5l5.4 5.5"]],
    tables: [["rect", 3, 4, 18, 16, 2], ["path", "M3 10h18M9 10v10"]],
    settings: [["path", "M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"], ["circle", 15, 6, 2], ["circle", 9, 12, 2], ["circle", 17, 18, 2]],
    maintenance: [["path", "M14.5 6.5a4 4 0 0 0-5.3 5.3L3.5 17.5v3h3l5.7-5.7a4 4 0 0 0 5.3-5.3l-2.4 2.4-2.3-.6-.6-2.3z"]],
    logout: [["path", "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"]],
    sun: [["circle", 12, 12, 4], ["path", "M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"]],
    moon: [["path", "M20.5 13.2A8.5 8.5 0 1 1 10.8 3.5a6.6 6.6 0 0 0 9.7 9.7z"]],
    monitor: [["rect", 3, 4, 18, 12, 2], ["path", "M8 20h8M12 16v4"]],
    menu: [["path", "M4 6h16M4 12h16M4 18h16"]],
    x: [["path", "M6 6l12 12M18 6 6 18"]],
    check: [["path", "M5 12.5l4.5 4.5L19 7"]],
    checkCircle: [["circle", 12, 12, 9], ["path", "M8 12.5l2.7 2.7L16 9.6"]],
    alert: [["path", "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01"]],
    alertCircle: [["circle", 12, 12, 9], ["path", "M12 7.5v5M12 16h.01"]],
    info: [["circle", 12, 12, 9], ["path", "M12 11v5M12 8h.01"]],
    pause: [["circle", 12, 12, 9], ["path", "M10 9v6M14 9v6"]],
    play: [["path", "M7 4.5v15l12-7.5z"]],
    refresh: [["path", "M20 11a8 8 0 0 0-14.9-4M4 3v4h4M4 13a8 8 0 0 0 14.9 4M20 21v-4h-4"]],
    arrowDown: [["path", "M12 5v14M6 13l6 6 6-6"]],
    arrowUp: [["path", "M12 19V5M6 11l6-6 6 6"]],
    database: [["ellipse", 12, 5, 8, 3], ["path", "M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"]],
    server: [["rect", 3, 4, 18, 7, 2], ["rect", 3, 13, 18, 7, 2], ["path", "M7 7.5h.01M7 16.5h.01"]],
    search: [["circle", 11, 11, 7], ["path", "M20 20l-3.5-3.5"]],
    plus: [["path", "M12 5v14M5 12h14"]],
    trash: [["path", "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"]],
    clock: [["circle", 12, 12, 9], ["path", "M12 7v5l3 2"]],
    activity: [["path", "M3 12h4l3 8 4-16 3 8h4"]],
    layers: [["path", "M12 3 2 8l10 5 10-5zM2 16l10 5 10-5M2 12l10 5 10-5"]],
    key: [["circle", 8, 15, 4], ["path", "M11 12l9-9M16 7l3 3"]],
    lock: [["rect", 5, 11, 14, 10, 2], ["path", "M8 11V7a4 4 0 0 1 8 0v4"]],
    terminal: [["rect", 3, 4, 18, 16, 2], ["path", "M7 9l3 3-3 3M13 15h4"]],
    zap: [["path", "M13 2 4 14h7l-1 8 9-12h-7z"]],
    shield: [["path", "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"], ["path", "M9 12l2 2 4-4"]],
    link: [["path", "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"]],
    scissors: [["circle", 6, 6, 3], ["circle", 6, 18, 3], ["path", "M8.6 7.6 20 18M8.6 16.4 20 6"]],
    download: [["path", "M12 4v11M7 10l5 5 5-5M5 20h14"]],
    chevronDown: [["path", "M6 9l6 6 6-6"]],
    copy: [["rect", 9, 9, 11, 11, 2], ["path", "M5 15V5a2 2 0 0 1 2-2h10"]],
    plug: [["path", "M9 2v5M15 2v5M6 7h12v4a6 6 0 0 1-12 0zM12 17v5"]],
    hash: [["path", "M5 9h14M5 15h14M10 4 8 20M16 4l-2 16"]],
  };
  const SVG_NS = "http://www.w3.org/2000/svg";
  function icon(name, cls) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    if (cls) svg.setAttribute("class", cls);
    for (const spec of ICONS[name] || []) {
      const [shape, ...a] = spec;
      const fill = a[a.length - 1] === "f";
      const el = document.createElementNS(SVG_NS, shape);
      const set = (k, v) => el.setAttribute(k, String(v));
      if (shape === "path") set("d", a[0]);
      else if (shape === "circle") (set("cx", a[0]), set("cy", a[1]), set("r", a[2]));
      else if (shape === "ellipse") (set("cx", a[0]), set("cy", a[1]), set("rx", a[2]), set("ry", a[3]));
      else if (shape === "rect") (set("x", a[0]), set("y", a[1]), set("width", a[2]), set("height", a[3]), a[4] && set("rx", a[4]));
      if (fill) (set("fill", "currentColor"), set("stroke", "none"));
      svg.append(el);
    }
    return svg;
  }
  function fillIcons(root = document) {
    root.querySelectorAll("[data-icon]").forEach((el) => {
      if (!el.firstElementChild) el.append(icon(el.dataset.icon));
    });
  }

  async function api(method, url, body) {
    let res;
    try {
      res = await fetch(url, {
        method,
        credentials: "same-origin",
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw Object.assign(new Error("The console server did not answer."), { status: 0 });
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* not JSON */
    }
    if (res.status === 401 && !url.startsWith("/api/login") && !url.startsWith("/api/session")) {
      S.session = { authenticated: false };
      boot();
    }
    if (!res.ok) throw Object.assign(new Error(data?.error || `${res.status} ${res.statusText}`), { status: res.status, data });
    return data;
  }

  /* ---------------------------------------------------------------- */
  /* Formatting                                                        */
  /* ---------------------------------------------------------------- */

  const NUM = new Intl.NumberFormat("en-US");
  const fmtNum = (v) => {
    if (v === null || v === undefined || v === "") return "n/a";
    try {
      return NUM.format(BigInt(v));
    } catch {
      return String(v);
    }
  };
  function fmtTime(iso) {
    if (!iso) return "never";
    const d = new Date(iso);
    const sameDay = d.toDateString() === new Date().toDateString();
    return sameDay
      ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
      : d.toLocaleString([], { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }
  function fmtAgo(iso) {
    if (!iso) return "never";
    const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (s < 5) return "just now";
    if (s < 60) return `${s} s ago`;
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return fmtTime(iso);
  }
  function fmtDuration(a, b) {
    const ms = new Date(b || Date.now()) - new Date(a);
    return ms < 1000 ? `${ms} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`;
  }
  function fmtUptime(iso) {
    if (!iso) return "n/a";
    const m = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
    if (m < 60) return `${m} min`;
    if (m < 1440) return `${Math.floor(m / 60)} h ${m % 60} min`;
    return `${Math.floor(m / 1440)} d ${Math.floor((m % 1440) / 60)} h`;
  }
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const clientName = (c) => (c === "pg" ? "PostgreSQL" : "MySQL");
  const connString = (n) => (n.host ? `${n.user ? `${n.user}@` : ""}${n.host}:${n.port}/${n.database}` : "Not set up yet");

  /* ---------------------------------------------------------------- */
  /* State                                                             */
  /* ---------------------------------------------------------------- */

  const S = {
    session: null,
    status: null,
    statusError: null,
    statusAt: null,
    cfg: null, // public config as saved
    cfgError: null,
    draft: null, // what the forms edit
    dirty: false,
    errors: {}, // path -> message
    schema: [],
    configPath: "",
    envFile: null,
    probes: {}, // node key -> { busy, result }
    hubTables: null, // { busy, result }
    openNodes: new Set(),
    jobs: [],
    job: null,
    jobTimer: null,
    pollTimer: null,
    restarting: false,
    restartError: null,
    newApiKey: null,
    tableQuery: "",
    tableFilter: "all",
  };
  const TABS = ["overview", "cluster", "tables", "settings", "maintenance"];
  const route = () => {
    const r = (location.hash || "").replace(/^#\/?/, "").split("?")[0];
    return TABS.includes(r) ? r : "overview";
  };

  /* ---------------------------------------------------------------- */
  /* Theme, drawer, toasts                                             */
  /* ---------------------------------------------------------------- */

  const THEMES = ["system", "light", "dark"];
  const THEME_ICON = { system: "monitor", light: "sun", dark: "moon" };
  const THEME_LABEL = { system: "System", light: "Light", dark: "Dark" };
  function currentTheme() {
    const t = document.documentElement.dataset.theme;
    return t === "light" || t === "dark" ? t : "system";
  }
  function renderThemeToggle() {
    const t = currentTheme();
    const next = THEMES[(THEMES.indexOf(t) + 1) % THEMES.length];
    const btn = $("#theme-toggle");
    btn.replaceChildren(icon(THEME_ICON[t]));
    btn.setAttribute("aria-label", `Theme: ${THEME_LABEL[t]}. Switch to ${THEME_LABEL[next]}.`);
    btn.title = `Theme: ${THEME_LABEL[t]}`;
  }
  $("#theme-toggle").addEventListener("click", () => {
    const next = THEMES[(THEMES.indexOf(currentTheme()) + 1) % THEMES.length];
    if (next === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = next;
    try {
      if (next === "system") localStorage.removeItem("replica-theme");
      else localStorage.setItem("replica-theme", next);
    } catch {
      /* storage blocked */
    }
    renderThemeToggle();
  });

  function setDrawer(open) {
    $("#sidebar").classList.toggle("is-open", open);
    $("#scrim").hidden = !open;
    $("#drawer-open").setAttribute("aria-expanded", String(open));
    if (open) $("#tabs a[aria-current]")?.focus();
  }
  $("#drawer-open").addEventListener("click", () => setDrawer(true));
  $("#drawer-close").addEventListener("click", () => setDrawer(false));
  $("#scrim").addEventListener("click", () => setDrawer(false));
  $("#tabs").addEventListener("click", (e) => e.target.closest("a") && setDrawer(false));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("#sidebar").classList.contains("is-open")) setDrawer(false);
  });

  function toast(kind, text) {
    const close = () => el.remove();
    const el = h(
      "div",
      { class: `toast${kind === "bad" ? " toast--bad" : ""}`, role: kind === "bad" ? "alert" : "status" },
      icon(kind === "bad" ? "alertCircle" : "checkCircle"),
      h("p", { text }),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Dismiss", onclick: close }, icon("x")),
    );
    $("#toasts").append(el);
    setTimeout(close, kind === "bad" ? 12000 : 5000);
  }

  /* ---------------------------------------------------------------- */
  /* Boot, auth                                                        */
  /* ---------------------------------------------------------------- */

  function setShell(signedIn) {
    $("#sidebar").hidden = !signedIn;
    $("#mobilebar").hidden = !signedIn;
    $("#tabs").hidden = !signedIn;
    $("#main").className = signedIn ? "page" : "auth-wrap";
    if (!signedIn) {
      $("#banners").replaceChildren();
      $("#savebar").hidden = true;
      setDrawer(false);
    }
  }

  async function boot() {
    clearInterval(S.pollTimer);
    try {
      S.session = await api("GET", "/api/session");
    } catch (err) {
      setShell(false);
      renderFatal(err.message);
      return;
    }
    if (!S.session.authenticated) {
      setShell(false);
      renderAuth();
      return;
    }
    setShell(true);
    await Promise.all([loadStatus(), loadConfig()]);
    render();
    S.pollTimer = setInterval(() => {
      if (!document.hidden && !S.restarting) loadStatus().then(renderLive);
    }, 5000);
  }

  function renderFatal(msg) {
    $("#main").replaceChildren(
      h(
        "section",
        { class: "card auth-card" },
        h("span", { class: "brand__mark" }, icon("logo")),
        h("h1", { text: "Console unavailable" }),
        h("p", { text: msg }),
        h("form", {}, h("button", { type: "button", class: "btn btn--primary", onclick: boot }, icon("refresh"), h("span", { text: "Try again" }))),
      ),
    );
  }

  function field({ id, label, type = "text", value = "", help = "", error = "", attrs = {} }) {
    const helpId = `${id}-help`;
    return h(
      "div",
      { class: "field" },
      h("label", { for: id, text: label }),
      h("input", { id, name: id, type, class: "input", value, "aria-describedby": helpId, "aria-invalid": error ? "true" : null, ...attrs }),
      h("p", { id: helpId, class: `field__help${error ? " is-error" : ""}`, text: error || help }),
    );
  }

  function renderAuth() {
    const first = S.session.needsAdmin;
    const min = S.session.minPassword || 10;
    const form = h("form", { novalidate: true });
    const errorLine = h("p", { class: "field__help is-error", role: "alert" });
    const submit = h("button", { type: "submit", class: "btn btn--primary" }, h("span", { text: first ? "Create admin password" : "Sign in" }));
    if (first)
      form.append(
        field({ id: "setupCode", label: "Setup code", help: "Printed in the server log when it started (pm2 logs replica-engine).", attrs: { autocomplete: "off", spellcheck: "false", required: true, "aria-required": "true", placeholder: "XXXXX-XXXXX" } }),
        field({ id: "password", label: "New admin password", type: "password", help: `At least ${min} characters.`, attrs: { autocomplete: "new-password", required: true, "aria-required": "true", minlength: min } }),
        field({ id: "confirm", label: "Repeat the password", type: "password", attrs: { autocomplete: "new-password", required: true, "aria-required": "true" } }),
      );
    else form.append(field({ id: "password", label: "Admin password", type: "password", attrs: { autocomplete: "current-password", required: true, "aria-required": "true" } }));
    form.append(submit, errorLine);

    const setErr = (fieldId, msg) => {
      form.querySelectorAll(".input").forEach((i) => i.removeAttribute("aria-invalid"));
      errorLine.textContent = "";
      const input = fieldId && form.querySelector(`#${fieldId}`);
      if (input) {
        input.setAttribute("aria-invalid", "true");
        const help = form.querySelector(`#${fieldId}-help`);
        help.textContent = msg;
        help.classList.add("is-error");
        input.focus();
      } else errorLine.textContent = msg;
    };
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const v = (id) => form.querySelector(`#${id}`)?.value || "";
      if (first && v("password") !== v("confirm")) return setErr("confirm", "The two passwords differ.");
      if (first && v("password").length < min) return setErr("password", `Use at least ${min} characters.`);
      submit.disabled = true;
      submit.setAttribute("aria-busy", "true");
      try {
        if (first) await api("POST", "/api/setup-admin", { setupCode: v("setupCode"), password: v("password") });
        else await api("POST", "/api/login", { password: v("password") });
        await boot();
      } catch (err) {
        setErr(err.data?.field, err.message);
      } finally {
        submit.disabled = false;
        submit.removeAttribute("aria-busy");
      }
    });
    $("#main").replaceChildren(
      h(
        "section",
        { class: "card auth-card" },
        h("span", { class: "brand__mark" }, icon("logo")),
        h("h1", { text: first ? "Set up the console" : "Sign in to Replica" }),
        h("p", { text: first ? "Enter the setup code from the server log, then choose the admin password." : "The sync console for this hub." }),
        form,
        h("p", { class: "auth-foot", text: "Sessions last 12 hours." }),
      ),
    );
    form.querySelector("input").focus();
  }

  /* ---------------------------------------------------------------- */
  /* Data                                                              */
  /* ---------------------------------------------------------------- */

  async function loadStatus() {
    try {
      S.status = await api("GET", "/api/status");
      S.statusError = null;
      S.statusAt = new Date().toISOString();
    } catch (err) {
      if (err.status !== 401) S.statusError = err.message;
    }
  }

  function draftFrom(cfg) {
    const node = (n) => ({ ...n, password: "", keepPassword: n.hasPassword, _saved: true });
    return {
      hub: cfg?.hub ? node(cfg.hub) : null,
      branches: (cfg?.branches || []).map(node),
      tables: clone(cfg?.tables || []),
      settings: clone(cfg?.settings || Object.fromEntries(S.schema.map((s) => [s.key, s.def]))),
      repairRules: cfg?.repairRules ?? null,
    };
  }

  async function loadConfig() {
    try {
      const r = await api("GET", "/api/config");
      S.schema = r.settings;
      S.cfg = r.config;
      S.cfgError = r.error;
      S.configPath = r.configPath;
      S.envFile = r.envFile;
      if (!S.dirty) S.draft = draftFrom(S.cfg);
    } catch (err) {
      if (err.status !== 401) S.cfgError = err.message;
    }
  }

  function markDirty() {
    if (!S.dirty) {
      S.dirty = true;
      renderSavebar();
    }
  }

  /* ---------------------------------------------------------------- */
  /* Engine state (sidebar card, mobile pill, overview headline)       */
  /* ---------------------------------------------------------------- */

  const branchLag = (b) => BigInt(b.hubToBranchLag || 0) + BigInt(b.branchToHubLag || 0);
  const isHalted = (b) => Boolean(b.halted?.hubToBranch || b.halted?.branchToHub);

  /** { tone: ok|warn|bad|info|neutral, label, sub } */
  function engineState() {
    const st = S.status;
    if (S.restarting) return { tone: "info", label: "Restarting", sub: "Loading the saved configuration.", live: true };
    if (!st) return S.statusError ? { tone: "bad", label: "No contact", sub: S.statusError } : { tone: "neutral", label: "Connecting", sub: "Reading the engine status." };
    if (st.mode === "setup") return { tone: "warn", label: "Setup needed", sub: "Finish the setup to start syncing." };
    if (st.mode === "error") return { tone: "bad", label: "Not running", sub: st.error || "The engine stopped." };
    if (st.mode === "starting") return { tone: "info", label: "Starting", sub: "Connecting to the hub.", live: true };
    const hl = st.health;
    if (!hl) return { tone: "bad", label: "No readings", sub: st.error || "The engine did not report." };
    const halted = hl.branches.filter(isHalted);
    const down = hl.branches.filter((b) => !isHalted(b) && b.status !== "CONNECTED");
    const retrying = hl.branches.filter((b) => !isHalted(b) && b.status === "CONNECTED" && (b.consecutiveErrors > 0 || !b.ready));
    if (halted.length) return { tone: "bad", label: "Halted", sub: `${halted.map((b) => b.branchId).join(", ")} stopped syncing.` };
    if (down.length) return { tone: "bad", label: "Needs attention", sub: `${down.map((b) => b.branchId).join(", ")} ${down.length === 1 ? "is" : "are"} unreachable.` };
    if (retrying.length) return { tone: "warn", label: "Retrying", sub: `${retrying.map((b) => b.branchId).join(", ")} had errors.` };
    if (hl.hubMaxChangeId == null) return { tone: "bad", label: "Needs attention", sub: "The hub's change log cannot be read." };
    const lag = hl.branches.reduce((n, b) => n + branchLag(b), 0n);
    if (lag > 0n) return { tone: "info", label: "Catching up", sub: `${fmtNum(lag)} events waiting.`, live: true };
    return { tone: "ok", label: "Syncing", sub: hl.branches.length ? `${plural(hl.branches.length, "branch", "branches")} in sync.` : "No branches yet.", live: true };
  }
  const pill = (tone, text, live) => h("span", { class: `pill${tone && tone !== "neutral" ? ` pill--${tone}` : ""}${live ? " pill--live" : ""}`, text });

  function renderChrome() {
    const e = engineState();
    $("#engine-card").replaceChildren(
      h("div", { class: "engine-card__row" }, pill(e.tone, e.label, e.live)),
      h("p", { class: "engine-card__sub", text: e.sub }),
      S.status?.health ? h("p", { class: "engine-card__sub", text: `Hub ${S.status.health.hub}, updated ${fmtAgo(S.statusAt)}` }) : null,
    );
    $("#mobile-status").replaceChildren(pill(e.tone, e.label, e.live));
    for (const a of document.querySelectorAll("#tabs a")) {
      if (a.dataset.tab === route()) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    }
  }

  $("#signout").addEventListener("click", async () => {
    if (S.dirty && !window.confirm("Discard unsaved changes and sign out?")) return;
    S.dirty = false;
    await api("POST", "/api/logout", {}).catch(() => {});
    boot();
  });

  function banner(kind, iconName, text, action) {
    return h("div", { class: `banner banner--${kind}`, role: kind === "bad" ? "alert" : null }, icon(iconName), h("p", {}, text), action || null);
  }

  function renderBanners() {
    const out = [];
    const st = S.status;
    if (S.restarting) out.push(banner("info", "refresh", "Restarting with the saved configuration. This page reconnects by itself."));
    if (S.restartError) out.push(banner("bad", "alertCircle", S.restartError));
    if (S.statusError && !S.restarting) out.push(banner("bad", "alertCircle", `Cannot reach the console API: ${S.statusError} Retrying every 5 seconds.`));
    if (S.cfgError) out.push(banner("bad", "alertCircle", S.cfgError));
    if (st && !S.restarting) {
      if (st.mode === "error")
        out.push(banner("bad", "alertCircle", [h("strong", { text: "The sync engine is not running. " }), st.error || ""], h("button", { type: "button", class: "btn btn--sm", onclick: () => restartServer() }, icon("refresh"), h("span", { text: "Restart" }))));
      else if (st.pendingRestart && st.mode === "running")
        out.push(banner("warn", "info", "Saved changes are not running yet. The engine reads its configuration when it starts.", h("button", { type: "button", class: "btn btn--sm", disabled: st.jobRunning, onclick: () => restartServer() }, icon("refresh"), h("span", { text: "Restart now" }))));
    }
    $("#banners").replaceChildren(...out);
  }

  function renderSavebar() {
    const bar = $("#savebar");
    bar.hidden = !S.dirty;
    const errs = Object.keys(S.errors).length;
    bar.classList.toggle("has-errors", errs > 0);
    $("#savebar-text").textContent = errs ? `${plural(errs, "field")} to fix before saving` : "You have unsaved changes";
  }

  /* ---------------------------------------------------------------- */
  /* Save, restart                                                     */
  /* ---------------------------------------------------------------- */

  function tabOf(path) {
    if (path.startsWith("hub") || path.startsWith("branches")) return "cluster";
    if (path.startsWith("tables")) return "tables";
    return "settings";
  }

  async function save(restart) {
    if (S.draft.repairRulesInvalid) {
      S.errors = { repairRules: "Repair rules are not valid JSON." };
      location.hash = "#/settings";
      render();
      return;
    }
    const buttons = [$("#save"), $("#save-restart"), $("#discard")];
    buttons.forEach((b) => (b.disabled = true));
    const busy = restart ? $("#save-restart") : $("#save");
    busy.setAttribute("aria-busy", "true");
    try {
      const { repairRulesInvalid, ...config } = S.draft;
      const r = await api("PUT", "/api/config", { config, restart });
      S.errors = {};
      S.dirty = false;
      S.cfg = r.config;
      S.draft = draftFrom(S.cfg);
      S.probes = {};
      toast("ok", r.restarting ? "Saved. Restarting the engine." : "Saved. Restart to apply it to the running engine.");
      if (r.restarting) waitForRestart();
      else await loadStatus();
    } catch (err) {
      if (err.data?.errors) {
        S.errors = Object.fromEntries(err.data.errors.map((e) => [e.path, e.message]));
        const first = err.data.errors[0].path;
        location.hash = `#/${tabOf(first)}`;
        toast("bad", err.message);
        render();
        const el = document.querySelector(`[data-path="${CSS.escape(first)}"]`);
        if (el) {
          const det = el.closest("details");
          if (det) det.open = true;
          el.focus();
        }
        return;
      }
      toast("bad", `Not saved: ${err.message}`);
    } finally {
      buttons.forEach((b) => (b.disabled = false));
      busy.removeAttribute("aria-busy");
    }
    render();
  }

  async function restartServer() {
    try {
      await api("POST", "/api/restart", {});
      waitForRestart();
    } catch (err) {
      toast("bad", err.message);
    }
  }

  function waitForRestart() {
    S.restarting = true;
    S.restartError = null;
    render();
    const started = Date.now();
    let sawDown = false;
    const tick = async () => {
      try {
        const r = await fetch("/api/session", { credentials: "same-origin" });
        if (r.ok && (sawDown || Date.now() - started > 4000)) {
          S.restarting = false;
          await boot();
          toast("ok", "The engine restarted with the saved configuration.");
          return;
        }
      } catch {
        sawDown = true;
      }
      if (Date.now() - started > 60000) {
        S.restarting = false;
        S.restartError = "The server did not come back within a minute. Check its log (pm2 logs replica-engine).";
        render();
        return;
      }
      setTimeout(tick, 1000);
    };
    setTimeout(tick, 1000);
  }

  /* ---------------------------------------------------------------- */
  /* Shared page pieces                                                */
  /* ---------------------------------------------------------------- */

  const pageHead = (title, sub, actions) =>
    h("div", { class: "page-head" }, h("div", {}, h("h1", { text: title }), sub ? h("p", { class: "page-head__sub" }, sub) : null), actions ? h("div", { class: "page-head__actions" }, actions) : null);

  const empty = (iconName, title, text, actions) =>
    h("div", { class: "empty" }, h("span", { class: "empty__icon" }, icon(iconName)), h("h3", { text: title }), text ? h("p", { text }) : null, actions ? h("div", { class: "row" }, actions) : null);

  function btn({ text, iconName, cls = "", onclick, href, attrs = {} }) {
    const kids = [iconName ? icon(iconName) : null, h("span", { text })];
    return href ? h("a", { class: `btn ${cls}`, href, ...attrs }, kids) : h("button", { type: "button", class: `btn ${cls}`, onclick, ...attrs }, kids);
  }

  /* ---------------------------------------------------------------- */
  /* Overview                                                          */
  /* ---------------------------------------------------------------- */

  function branchStatus(b) {
    if (isHalted(b)) return { tone: "bad", label: "Halted" };
    if (b.status !== "CONNECTED") return { tone: "bad", label: "Unreachable" };
    if (!b.ready) return { tone: "info", label: "Connecting" };
    if (b.consecutiveErrors > 0) return { tone: "warn", label: `Retrying (${b.consecutiveErrors})` };
    return branchLag(b) > 0n ? { tone: "info", label: "Catching up" } : { tone: "ok", label: "In sync" };
  }

  function flow(label, iconName, value) {
    const n = value === null || value === undefined ? null : BigInt(value);
    return h(
      "div",
      { class: "flow" },
      h("div", { class: "flow__label" }, icon(iconName), h("span", { text: label })),
      h("div", { class: `flow__value${n === null ? " is-na" : n > 0n ? " is-waiting" : ""}` }, n === null ? "n/a" : fmtNum(n), n === null ? null : h("span", { class: "flow__unit", text: n === 1n ? "event" : "events" })),
    );
  }

  async function resumeBranch(b, button) {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      await api("POST", `/api/resume/${encodeURIComponent(b.branchId)}`, {});
      toast("ok", `${b.branchId} resumed. It continues from its checkpoint; nothing was skipped.`);
    } catch (err) {
      const d = err.data?.detail;
      const extra = d?.missing ? ` Missing: ${d.missing.map((m) => m.table).join(", ") || "none"}. Stale: ${d.stale.map((s) => s.trigger).join(", ") || "none"}.` : d ? ` ${d}` : "";
      toast("bad", `${err.message}.${extra} Install them from Maintenance first.`);
    }
    await loadStatus();
    render();
  }

  function branchCard(b) {
    const st = branchStatus(b);
    const halted = isHalted(b);
    const applied = b.stats ? (b.stats.hubToBranch?.appliedEvents || 0) + (b.stats.branchToHub?.appliedEvents || 0) : null;
    const msg = halted
      ? h("div", { class: "bcard__msg" }, icon("pause"), h("span", {}, b.halted.reason || "Halted.", ` (${fmtTime(b.halted.at)})`))
      : b.status !== "CONNECTED"
        ? h("div", { class: "bcard__msg" }, icon("alertCircle"), h("span", { text: b.error || "The branch database does not answer." }))
        : !b.ready
          ? h("div", { class: "bcard__msg bcard__msg--info" }, icon("info"), h("span", { text: b.lastError ? `Waiting to connect: ${b.lastError}` : "Waiting to connect and verify its triggers." }))
          : b.lastError && b.consecutiveErrors > 0
            ? h("div", { class: "bcard__msg" }, icon("alertCircle"), h("span", { text: b.lastError }))
            : null;
    return h(
      "article",
      { class: `card bcard${st.tone === "bad" ? " is-bad" : ""}` },
      h(
        "div",
        { class: "bcard__head" },
        h("div", { class: "bcard__id" }, h("span", { class: "bcard__icon" }, icon("server")), h("div", {}, h("div", { class: "bcard__name", text: b.branchId }), h("div", { class: "bcard__kind", text: `Branch, ${clientName(b.client)}` }))),
        pill(st.tone, st.label),
      ),
      h("div", { class: "flows" }, flow("Hub to branch", "arrowDown", b.hubToBranchLag), flow("Branch to hub", "arrowUp", b.branchToHubLag)),
      h(
        "div",
        { class: "bcard__meta" },
        h("span", {}, icon("clock"), "Last run ", h("b", { text: fmtAgo(b.lastRunAt) })),
        h("span", {}, icon("activity"), "Applied ", h("b", { text: applied === null ? "n/a" : fmtNum(applied) })),
        b.rowCounts?.branch != null ? h("span", {}, icon("layers"), "About ", h("b", { text: fmtNum(b.rowCounts.branch) }), " rows") : null,
      ),
      msg,
      halted ? h("div", { class: "bcard__actions" }, btn({ text: "Resume syncing", iconName: "play", cls: "btn--primary", onclick: (e) => resumeBranch(b, e.currentTarget) })) : null,
    );
  }

  function hubCard(hl) {
    return h(
      "article",
      { class: "card bcard bcard--hub" },
      h(
        "div",
        { class: "bcard__head" },
        h("div", { class: "bcard__id" }, h("span", { class: "bcard__icon" }, icon("database")), h("div", {}, h("div", { class: "bcard__name", text: hl.hub }), h("div", { class: "bcard__kind", text: `Hub, ${clientName(hl.hubClient)}` }))),
        hl.hubMaxChangeId != null ? pill("ok", "Connected") : pill("bad", "No change log"),
      ),
      h(
        "div",
        { class: "flows" },
        h("div", { class: "flow" }, h("div", { class: "flow__label" }, icon("hash"), h("span", { text: "Newest change" })), h("div", { class: "flow__value", text: fmtNum(hl.hubMaxChangeId) })),
        h("div", { class: "flow" }, h("div", { class: "flow__label" }, icon("tables"), h("span", { text: "Tables synced" })), h("div", { class: "flow__value", text: fmtNum(hl.engine?.tables) })),
      ),
      h(
        "div",
        { class: "bcard__meta" },
        h("span", {}, icon("clock"), "Running for ", h("b", { text: fmtUptime(hl.startedAt) })),
        h("span", {}, icon("cluster"), "Relay ", h("b", { text: hl.relayEnabled ? "on" : "off" })),
        hl.branches[0]?.rowCounts?.hub != null ? h("span", {}, icon("layers"), "About ", h("b", { text: fmtNum(hl.branches[0].rowCounts.hub) }), " rows") : null,
      ),
    );
  }

  function statusHero(e) {
    const iconFor = { ok: "checkCircle", warn: "alert", bad: "alertCircle", info: "activity", neutral: "activity" };
    const titles = {
      Syncing: "Everything is in sync",
      "Catching up": "Catching up",
      Halted: "Syncing is halted",
      "Needs attention": "A branch needs attention",
      Retrying: "Retrying after errors",
    };
    return h(
      "section",
      { class: `status-hero status-hero--${e.tone}` },
      h("span", { class: "status-hero__icon" }, icon(iconFor[e.tone])),
      h("div", { class: "status-hero__text" }, h("h2", { class: "status-hero__title", text: titles[e.label] || e.label }), h("p", { class: "status-hero__sub", text: e.sub })),
      h(
        "div",
        { class: "status-hero__meta" },
        h("span", { text: `Updated ${fmtAgo(S.statusAt)}` }),
        h("button", { type: "button", class: "icon-btn", "aria-label": "Refresh now", title: "Refresh now", onclick: async (ev) => { ev.currentTarget.disabled = true; await loadStatus(); renderLive(); } }, icon("refresh")),
      ),
    );
  }

  function kpi(label, iconName, value, sub, tone) {
    return h("div", { class: `card kpi${tone ? ` kpi--${tone}` : ""}` }, h("div", { class: "kpi__label" }, icon(iconName), h("span", { text: label })), h("div", { class: "kpi__value" }, value), sub ? h("div", { class: "kpi__sub", text: sub }) : null);
  }

  function setupSteps() {
    const c = S.cfg;
    const step = (done, n, title, text, action) =>
      h("div", { class: `step${done ? " is-done" : ""}` }, h("span", { class: "step__num" }, done ? icon("check") : String(n)), h("div", { class: "step__text" }, h("strong", { text: title }), h("span", { text })), !done ? action : null);
    const importCard =
      S.envFile && !c?.hub
        ? h(
            "section",
            { class: "banner banner--info" },
            icon("download"),
            h("p", {}, "Coming from .env? This server still has ", h("code", { text: S.envFile }), ". Import it to copy the hub, branches, tables, sync tokens and settings."),
            btn({ text: "Import from .env", iconName: "download", cls: "btn--sm", onclick: (e) => importEnv(e.currentTarget) }),
          )
        : null;
    return [
      importCard,
      h(
        "section",
        { class: "card" },
        h("div", { class: "card__head" }, h("div", {}, h("h2", { class: "card__title", text: "Finish the setup" }), h("p", { class: "card__desc", text: "The engine starts once the hub and its tables are set." }))),
        h(
          "div",
          { class: "steps" },
          step(Boolean(c?.hub), 1, "Connect the hub database", "The database every branch syncs through.", btn({ text: "Open Cluster", cls: "btn--sm", href: "#/cluster" })),
          step(Boolean(c?.tables?.length), 2, "Choose the tables to sync", "Tables need a primary key.", btn({ text: "Open Tables", cls: "btn--sm", href: "#/tables" })),
          step(Boolean(c?.branches?.length), 3, "Add the branch databases", "You can add them later too.", btn({ text: "Add a branch", cls: "btn--sm", href: "#/cluster" })),
          step(false, 4, "Save, restart and install triggers", "Then run Install triggers from Maintenance.", btn({ text: "Maintenance", cls: "btn--sm", href: "#/maintenance" })),
        ),
      ),
      S.status?.missing?.length ? h("p", { class: "muted small", text: `Still missing: ${S.status.missing.join(" ")}` }) : null,
    ];
  }

  async function importEnv(button) {
    const ok = await confirmDialog("Import from .env?", [
      h("p", { text: "Copies the hub, branches, tables, sync tokens, API key and settings from .env into the configuration file. You can review everything here afterwards." }),
      h("p", { class: "muted", text: "The .env file is not changed and no longer read afterwards." }),
    ], "Import", "download");
    if (!ok) return;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      const r = await api("POST", "/api/import-env", {});
      S.dirty = false;
      S.cfg = r.config;
      S.draft = draftFrom(S.cfg);
      S.errors = Object.fromEntries((r.errors || []).map((e) => [e.path, e.message]));
      toast(r.errors?.length ? "bad" : "ok", `Imported ${plural(r.summary.branches, "branch", "branches")}, ${plural(r.summary.tables, "table")}, ${plural(r.summary.settings, "setting")}.${r.errors?.length ? " Some fields need fixing; see Cluster." : " Review it, then restart."}`);
      await loadStatus();
    } catch (err) {
      toast("bad", err.message);
    }
    render();
  }

  function overviewSkeleton() {
    const sk = (cls) => h("span", { class: `skeleton ${cls || ""}` });
    return [
      h("section", { class: "card skel-card" }, sk("skeleton--w40"), sk("skeleton--w60")),
      h("div", { class: "kpis" }, [0, 1, 2, 3].map(() => h("div", { class: "card skel-card" }, sk("skeleton--w40"), sk("skeleton--lg")))),
      h("div", { class: "node-grid" }, [0, 1].map(() => h("div", { class: "card skel-card" }, sk("skeleton--w60"), sk("skeleton--w80"), sk("skeleton--w40")))),
    ];
  }

  function renderOverview() {
    const st = S.status;
    const hl = st?.health;
    const head = pageHead("Overview", hl ? `Live status of hub ${hl.hub} and its branches. Refreshes every 5 seconds.` : "Live status of the sync engine.");
    if (!st && !S.statusError) return [head, ...overviewSkeleton()];
    if (st && st.mode === "setup") return [head, ...setupSteps()];
    const e = engineState();
    if (!st || st.mode !== "running" || !hl)
      return [
        head,
        statusHero(e),
        h(
          "section",
          { class: "card card--pad stack-sm" },
          h("h2", { class: "card__title", text: st?.mode === "starting" ? "What happens now" : "Usual fixes" }),
          h("p", { class: "muted", text: st?.mode === "starting" ? "The engine is connecting to the hub and verifying triggers. This page updates by itself." : "Check the hub connection on Cluster, or install the hub's triggers from Maintenance, then restart." }),
          h("div", { class: "row" }, btn({ text: "Cluster", iconName: "cluster", href: "#/cluster" }), btn({ text: "Maintenance", iconName: "maintenance", href: "#/maintenance" })),
        ),
      ];

    const total = hl.branches.reduce((n, b) => n + branchLag(b), 0n);
    const inSync = hl.branches.filter((b) => branchStatus(b).tone === "ok").length;
    const badCount = hl.branches.filter((b) => branchStatus(b).tone === "bad").length;
    const fact = (k, v, cls) => h("div", {}, h("dt", { text: k }), h("dd", { class: cls || null, text: v }));
    const onOff = (v) => [v ? "On" : "Off", v ? "on" : "off"];
    return [
      head,
      statusHero(e),
      h(
        "div",
        { class: "kpis" },
        kpi("Events waiting", "activity", fmtNum(total), "Both directions, all branches", total > 0n ? "warn" : null),
        kpi("Branches in sync", "server", [String(inSync), h("small", { text: ` / ${hl.branches.length}` })], badCount ? `${badCount} need attention` : "All healthy", badCount ? "bad" : null),
        kpi("Hub change log", "hash", fmtNum(hl.hubMaxChangeId), "Newest event id"),
        kpi("Uptime", "clock", fmtUptime(hl.startedAt), `Since ${fmtTime(hl.startedAt)}`),
      ),
      h("div", { class: "section-title" }, h("h2", { text: "Nodes" }), h("p", { text: "Lag is the number of logged events the other side has not applied yet." })),
      h(
        "div",
        { class: "node-grid" },
        hubCard(hl),
        hl.branches.map(branchCard),
        hl.branches.length ? null : h("div", { class: "card" }, empty("server", "No branches yet", "A hub alone has nothing to sync with. Add the branch databases that should follow it.", btn({ text: "Add a branch", iconName: "plus", cls: "btn--primary", href: "#/cluster" }))),
      ),
      h(
        "section",
        { class: "card" },
        h("div", { class: "card__head" }, h("h2", { class: "card__title" }, icon("settings"), h("span", { text: "Engine" })), btn({ text: "Settings", cls: "btn--sm btn--ghost", href: "#/settings" })),
        h(
          "dl",
          { class: "facts" },
          fact("Poll interval", `${fmtNum(hl.engine?.pollIntervalMs)} ms`),
          fact("Batch size", `${fmtNum(hl.engine?.batchSize)} events`),
          fact("Settle time", `${fmtNum(hl.engine?.settleMs)} ms`),
          fact("Last writer wins", ...onOff(hl.engine?.lwwByUpdatedAt)),
          fact("Verify after apply", ...onOff(hl.engine?.verifyAfterApply)),
          fact("Relay between branches", ...onOff(hl.relayEnabled)),
        ),
      ),
    ];
  }

  /* ---------------------------------------------------------------- */
  /* Cluster                                                           */
  /* ---------------------------------------------------------------- */

  function errFor(path) {
    return S.errors[path] || "";
  }

  function clearErr(path) {
    if (S.errors[path]) {
      delete S.errors[path];
      renderSavebar();
    }
  }

  /** A text/number input bound to obj[key]. */
  function bound({ id, label, obj, key, path, type = "text", help = "", attrs = {}, onchange }) {
    const err = errFor(path);
    const helpEl = h("p", { id: `${id}-help`, class: `field__help${err ? " is-error" : ""}`, text: err || help });
    const input = h("input", {
      id,
      name: id,
      type,
      class: `input${type === "number" ? " input--num" : ""}`,
      value: obj[key] ?? "",
      "data-path": path,
      "aria-describedby": `${id}-help`,
      "aria-invalid": err ? "true" : null,
      ...attrs,
      oninput: (e) => {
        obj[key] = type === "number" ? (e.target.value === "" ? "" : Number(e.target.value)) : e.target.value;
        if (err) {
          clearErr(path);
          e.target.removeAttribute("aria-invalid");
          helpEl.textContent = help;
          helpEl.classList.remove("is-error");
        }
        markDirty();
        onchange?.(e);
      },
    });
    return h("div", { class: "field" }, h("label", { for: id, text: label }), input, helpEl);
  }

  function switchInput({ id, label, obj, key, disabled, onchange }) {
    return h(
      "label",
      { class: "switch", for: id },
      h("input", {
        id,
        type: "checkbox",
        role: "switch",
        checked: obj[key],
        disabled,
        onchange: (e) => {
          obj[key] = e.target.checked;
          markDirty();
          onchange?.(e);
        },
      }),
      h("span", { text: label }),
    );
  }

  function liveBranch(id) {
    return S.status?.health?.branches?.find((b) => b.branchId === id) || null;
  }

  function nodePill(n, isHub) {
    if (!n._saved) return pill("warn", "Not saved");
    if (isHub) {
      const hl = S.status?.health;
      if (S.status?.mode !== "running" || !hl || hl.hub !== n.id) return pill("neutral", "Unknown");
      return hl.hubMaxChangeId != null ? pill("ok", "Connected") : pill("bad", "No change log");
    }
    const b = liveBranch(n.id);
    if (!b) return pill("neutral", S.status?.mode === "running" ? "Not running yet" : "Unknown");
    const st = branchStatus(b);
    return pill(st.tone, st.label);
  }

  function nodeForm(n, path, key, { removable }) {
    const fixedId = n._saved === true;
    const probe = S.probes[key];
    const probeLine = probe?.result
      ? probe.result.ok
        ? h("p", { class: "probe probe--ok", role: "status" }, icon("checkCircle"), h("span", {}, `Connected to ${probe.result.version} in ${probe.result.latencyMs} ms. ${plural(probe.result.tables.length, "table")} found.`))
        : h("p", { class: "probe probe--bad", role: "alert" }, icon("alertCircle"), h("span", { text: `Could not connect: ${probe.result.error}` }))
      : null;
    const testBtn = h(
      "button",
      {
        type: "button",
        class: "btn",
        "aria-busy": probe?.busy ? "true" : null,
        disabled: probe?.busy,
        onclick: async () => {
          S.probes[key] = { busy: true };
          render();
          try {
            const result = await api("POST", "/api/test-connection", { node: n });
            S.probes[key] = { result };
            if (path === "hub" && result.ok) S.hubTables = { result };
          } catch (err) {
            S.probes[key] = { result: { ok: false, error: err.message } };
          }
          render();
        },
      },
      icon("plug"),
      h("span", { text: "Test connection" }),
    );
    return h(
      "div",
      {},
      h(
        "div",
        { class: "form-grid" },
        bound({ id: `${key}-id`, label: "Node id", obj: n, key: "id", path: `${path}.id`, help: fixedId ? "Fixed once saved: checkpoints and triggers carry it." : "Letters, digits and _, e.g. NODE_BRANCH_03.", attrs: { readOnly: fixedId, spellcheck: "false", autocomplete: "off" } }),
        h(
          "div",
          { class: "field" },
          h("label", { for: `${key}-client`, text: "Database type" }),
          h(
            "select",
            {
              id: `${key}-client`,
              class: "input",
              onchange: (e) => {
                const was = n.client;
                n.client = e.target.value;
                if ((was === "pg" && Number(n.port) === 5432) || (was === "mysql" && Number(n.port) === 3306)) n.port = n.client === "pg" ? 5432 : 3306;
                markDirty();
                render();
              },
            },
            h("option", { value: "mysql", selected: n.client !== "pg", text: "MySQL or MariaDB" }),
            h("option", { value: "pg", selected: n.client === "pg", text: "PostgreSQL" }),
          ),
        ),
        bound({ id: `${key}-host`, label: "Host", obj: n, key: "host", path: `${path}.host`, attrs: { spellcheck: "false", autocomplete: "off", placeholder: "10.0.0.12" } }),
        bound({ id: `${key}-port`, label: "Port", obj: n, key: "port", path: `${path}.port`, type: "number", attrs: { inputmode: "numeric", min: 1, max: 65535 } }),
        bound({ id: `${key}-database`, label: "Database name", obj: n, key: "database", path: `${path}.database`, attrs: { spellcheck: "false", autocomplete: "off" } }),
        bound({ id: `${key}-user`, label: "User", obj: n, key: "user", path: `${path}.user`, attrs: { spellcheck: "false", autocomplete: "off" } }),
        bound({
          id: `${key}-password`,
          label: "Password",
          obj: n,
          key: "password",
          path: `${path}.password`,
          type: "password",
          help: n.keepPassword ? "Leave empty to keep the saved password." : "Stored in the config file, readable only by this server's user.",
          attrs: { autocomplete: "new-password", placeholder: n.keepPassword ? "Unchanged" : null },
        }),
      ),
      h(
        "div",
        { class: "toggles" },
        switchInput({ id: `${key}-ssl`, label: "Use TLS", obj: n, key: "ssl", onchange: () => render() }),
        switchInput({ id: `${key}-sslInsecure`, label: "Skip certificate check", obj: n, key: "sslInsecure", disabled: !n.ssl }),
      ),
      h("div", { class: "ncard__foot" }, testBtn, h("span", { class: "grow" }), removable ? btn({ text: "Remove branch", iconName: "trash", cls: "btn--ghost btn--danger", onclick: removable }) : null),
      probeLine ? h("div", { class: "probe-wrap" }, probeLine) : null,
    );
  }

  function nodeCard(n, { isHub, path, key, open, removable }) {
    const det = h(
      "details",
      { class: "card ncard node", open },
      h(
        "summary",
        {},
        h("span", { class: `bcard__icon${isHub ? " is-hub" : ""}` }, icon(isHub ? "database" : "server")),
        h(
          "div",
          { class: "ncard__main" },
          h("div", { class: "ncard__title" }, h("span", { class: "bcard__name", text: n.id || "New branch" }), isHub ? h("span", { class: "badge badge--accent", text: "Hub" }) : null, h("span", { class: "badge", text: clientName(n.client) })),
          h("div", { class: "ncard__conn", text: connString(n) }),
        ),
        nodePill(n, isHub),
        icon("chevronDown", "ncard__chev"),
      ),
      h("div", { class: "ncard__body" }, nodeForm(n, path, key, { removable })),
    );
    det.addEventListener("toggle", () => (det.open ? S.openNodes.add(key) : S.openNodes.delete(key)));
    return det;
  }

  let branchSeq = 0;
  function addBranch() {
    const d = S.draft;
    const n = d.branches.length + 1;
    let id = `NODE_BRANCH_${String(n).padStart(2, "0")}`;
    const taken = new Set([d.hub?.id, ...d.branches.map((x) => x.id)]);
    for (let k = n; taken.has(id); k++) id = `NODE_BRANCH_${String(k).padStart(2, "0")}`;
    const b = { id, client: d.hub?.client || "mysql", host: "", port: d.hub?.client === "pg" ? 5432 : 3306, user: "", password: "", keepPassword: false, database: "", ssl: false, sslInsecure: false, _key: `b${++branchSeq}` };
    d.branches.push(b);
    S.openNodes.add(b._key);
    markDirty();
    render();
    document.getElementById(`${b._key}-host`)?.focus();
  }

  function renderCluster() {
    const d = S.draft;
    const head = pageHead("Cluster", ["The hub and the branches that follow it. Saved to ", h("code", { text: S.configPath }), "."], d.hub ? btn({ text: "Add branch", iconName: "plus", cls: "btn--primary", onclick: addBranch }) : null);
    const hubErr = Object.keys(S.errors).some((p) => p.startsWith("hub"));
    const hubSection = d.hub
      ? nodeCard(d.hub, { isHub: true, path: "hub", key: "hub", open: !d.hub._saved || hubErr || S.openNodes.has("hub") })
      : h(
          "section",
          { class: "card" },
          empty(
            "database",
            "No hub yet",
            "The hub is the database every branch syncs through.",
            [
              btn({
                text: "Set up the hub",
                iconName: "plus",
                cls: "btn--primary",
                onclick: () => {
                  d.hub = { id: "NODE_MAIN_HUB", client: "mysql", host: "", port: 3306, user: "", password: "", keepPassword: false, database: "", ssl: false, sslInsecure: false };
                  markDirty();
                  render();
                },
              }),
              S.envFile ? btn({ text: "Import from .env", iconName: "download", onclick: (e) => importEnv(e.currentTarget) }) : null,
            ],
          ),
        );

    const branchItems = d.branches.map((b, i) => {
      b._key = b._key || `b${++branchSeq}`;
      return nodeCard(b, {
        isHub: false,
        path: `branches.${i}`,
        key: b._key,
        open: S.openNodes.has(b._key) || Object.keys(S.errors).some((p) => p.startsWith(`branches.${i}.`)),
        removable: async () => {
          if (b._saved) {
            const ok = await confirmDialog(`Remove ${b.id}?`, [h("p", { text: "The engine stops syncing it after the next restart. Its database, triggers and change log are left as they are." })], "Remove", "trash");
            if (!ok) return;
          }
          d.branches.splice(i, 1);
          S.errors = {};
          markDirty();
          render();
        },
      });
    });
    return [
      head,
      h("div", { class: "section-title" }, h("h2", { text: "Hub" })),
      hubSection,
      h("div", { class: "section-title" }, h("h2", { text: `Branches (${d.branches.length})` }), h("p", { text: "Each branch gets two workers: hub to branch, and branch to hub." })),
      d.branches.length
        ? h("div", {}, branchItems)
        : h("section", { class: "card" }, empty("server", "No branches", "Add the branch databases that should follow the hub.", d.hub ? btn({ text: "Add branch", iconName: "plus", cls: "btn--primary", onclick: addBranch }) : null)),
    ];
  }

  /* ---------------------------------------------------------------- */
  /* Tables                                                            */
  /* ---------------------------------------------------------------- */

  async function loadHubTables() {
    if (!S.draft.hub) return;
    S.hubTables = { busy: true };
    render();
    try {
      S.hubTables = { result: await api("POST", "/api/test-connection", { node: S.draft.hub }) };
    } catch (err) {
      S.hubTables = { result: { ok: false, error: err.message } };
    }
    render();
  }

  function columnPicker(t, sel) {
    return h(
      "details",
      {},
      h("summary", { text: sel.columns ? `${sel.columns.length} of ${t.columns.length} columns` : `All ${t.columns.length} columns` }),
      h(
        "div",
        { class: "cols" },
        t.columns.map((c) => {
          const isPk = t.pk.includes(c);
          const on = !sel.columns || sel.columns.includes(c);
          return h(
            "label",
            { class: "check" },
            h("input", {
              type: "checkbox",
              checked: on || isPk,
              disabled: isPk,
              onchange: (e) => {
                let list = sel.columns ? [...sel.columns] : [...t.columns];
                if (e.target.checked) list.push(c);
                else list = list.filter((x) => x !== c);
                list = t.columns.filter((x) => list.includes(x) || t.pk.includes(x));
                sel.columns = list.length === t.columns.length ? null : list;
                markDirty();
                render();
              },
            }),
            h("span", { class: "mono", text: c }),
          );
        }),
      ),
    );
  }

  function renderTables() {
    const d = S.draft;
    const head = pageHead(
      "Tables",
      "Only these tables are synced. Each needs a primary key; a column named updated_at lets the newer row win.",
      d.hub ? btn({ text: "Reload from hub", iconName: "refresh", attrs: { "aria-busy": S.hubTables?.busy ? "true" : null, disabled: S.hubTables?.busy }, onclick: loadHubTables }) : null,
    );
    if (!d.hub) return [head, h("section", { class: "card" }, empty("tables", "No hub yet", "Tables are picked from the hub database.", btn({ text: "Set up the hub", cls: "btn--primary", href: "#/cluster" })))];
    if (!S.hubTables) {
      queueMicrotask(loadHubTables);
      return [head, h("section", { class: "card skel-card" }, h("span", { class: "skeleton skeleton--w40" }), h("span", { class: "skeleton skeleton--w80" }), h("span", { class: "skeleton skeleton--w60" }))];
    }
    const res = S.hubTables.result;
    const tablesErr = Object.entries(S.errors).filter(([p]) => p.startsWith("tables"));
    if (S.hubTables.busy || !res) return [head, h("section", { class: "card skel-card" }, h("span", { class: "skeleton skeleton--w40" }), h("span", { class: "skeleton skeleton--w80" }), h("span", { class: "skeleton skeleton--w60" }))];
    if (!res.ok)
      return [head, h("section", { class: "card" }, empty("alertCircle", "Cannot read the hub's tables", res.error, btn({ text: "Check the hub on Cluster", href: "#/cluster" })))];
    if (!res.tables.length) return [head, h("section", { class: "card" }, empty("tables", "The hub has no tables", "Create the application's tables on the hub first, then reload."))];

    const chosen = new Map(d.tables.map((t) => [t.name, t]));
    const all = res.tables;
    const counts = { all: all.length, synced: all.filter((t) => chosen.has(t.name)).length, off: all.filter((t) => !chosen.has(t.name) && t.pk.length).length, nopk: all.filter((t) => !t.pk.length).length };
    const q = S.tableQuery.trim().toLowerCase();
    const filters = { all: () => true, synced: (t) => chosen.has(t.name), off: (t) => !chosen.has(t.name) && t.pk.length, nopk: (t) => !t.pk.length };
    const shown = all.filter((t) => filters[S.tableFilter](t) && (!q || t.name.toLowerCase().includes(q)));

    const setSel = (t, on) => {
      if (on && !chosen.has(t.name)) d.tables.push({ name: t.name, columns: null });
      if (!on) d.tables = d.tables.filter((x) => x.name !== t.name);
    };
    const changed = () => {
      S.errors = Object.fromEntries(Object.entries(S.errors).filter(([p]) => !p.startsWith("tables")));
      markDirty();
      render();
    };

    const rows = shown.map((t) => {
      const sel = chosen.get(t.name);
      const noPk = !t.pk.length;
      const id = `t-${t.name}`;
      return h(
        "tr",
        { class: sel ? "is-selected" : null },
        h("td", {}, h("label", { class: "check", for: id }, h("input", { id, type: "checkbox", checked: Boolean(sel), disabled: noPk && !sel, onchange: (e) => (setSel(t, e.target.checked), changed()) }), h("span", { class: "visually-hidden", text: `Sync ${t.name}` }))),
        h("td", {}, h("div", { class: "tname", text: t.name }), sel ? columnPicker(t, sel) : null),
        h("td", {}, noPk ? h("span", { class: "badge badge--bad", text: "No primary key" }) : h("span", { class: "mono small", text: t.pk.join(", ") })),
        h("td", { class: "num hide-sm", text: String(t.columns.length) }),
        h("td", { class: "hide-sm" }, t.columns.includes("updated_at") ? h("span", { class: "badge badge--info" }, icon("clock"), h("span", { text: "updated_at" })) : h("span", { class: "muted small", text: "None" })),
      );
    });
    const pct = counts.all ? Math.round((counts.synced / counts.all) * 100) : 0;
    const meterFill = h("span");
    meterFill.style.width = `${pct}%`;
    const seg = (key, label) =>
      h("button", { type: "button", "aria-pressed": String(S.tableFilter === key), onclick: () => ((S.tableFilter = key), render()) }, label, h("span", { class: "count", text: String(counts[key]) }));
    const selectable = shown.filter((t) => t.pk.length);
    const missing = d.tables.filter((t) => !all.some((x) => x.name === t.name));

    return [
      head,
      tablesErr.length ? banner("bad", "alertCircle", tablesErr.map(([, m]) => m).join(" ")) : null,
      h(
        "section",
        { class: "card" },
        h(
          "div",
          { class: "card__body" },
          h(
            "div",
            { class: "tsummary" },
            h("div", { class: "tsummary__count" }, String(counts.synced), h("small", { text: ` of ${counts.all} tables synced` })),
            h("div", { class: "meter", role: "img", "aria-label": `${pct}% of tables synced` }, meterFill),
            counts.nopk ? h("span", { class: "badge badge--warn" }, icon("alert"), h("span", { text: `${counts.nopk} without a primary key` })) : null,
          ),
        ),
        h(
          "div",
          { class: "toolbar" },
          h(
            "div",
            { class: "input-icon" },
            icon("search"),
            h("input", { id: "table-search", type: "search", class: "input", placeholder: "Search tables", "aria-label": "Search tables", value: S.tableQuery, autocomplete: "off", spellcheck: "false", oninput: (e) => ((S.tableQuery = e.target.value), render()) }),
          ),
          h("div", { class: "segmented", role: "group", "aria-label": "Filter" }, seg("all", "All"), seg("synced", "Synced"), seg("off", "Not synced"), counts.nopk ? seg("nopk", "No key") : null),
          h(
            "div",
            { class: "toolbar__end" },
            btn({ text: q || S.tableFilter !== "all" ? "Select shown" : "Select all", cls: "btn--sm", attrs: { disabled: !selectable.some((t) => !chosen.has(t.name)) }, onclick: () => (selectable.forEach((t) => setSel(t, true)), changed()) }),
            btn({ text: q || S.tableFilter !== "all" ? "Clear shown" : "Clear all", cls: "btn--sm btn--ghost", attrs: { disabled: !shown.some((t) => chosen.has(t.name)) }, onclick: () => (shown.forEach((t) => setSel(t, false)), changed()) }),
          ),
        ),
        shown.length
          ? h(
              "div",
              { class: "table-scroll" },
              h(
                "table",
                { class: "dtable" },
                h("thead", {}, h("tr", {}, h("th", { scope: "col" }, h("span", { class: "visually-hidden", text: "Sync" })), h("th", { scope: "col", text: "Table" }), h("th", { scope: "col", text: "Primary key" }), h("th", { scope: "col", class: "num hide-sm", text: "Columns" }), h("th", { scope: "col", class: "hide-sm", text: "Newer row wins by" }))),
                h("tbody", {}, rows),
              ),
            )
          : h("div", { class: "no-match", text: q ? `No table matches "${S.tableQuery}".` : "No tables in this view." }),
      ),
      missing.length
        ? h(
            "section",
            { class: "card" },
            h("div", { class: "card__head" }, h("div", {}, h("h2", { class: "card__title", text: "Chosen but not on the hub" }), h("p", { class: "card__desc", text: "These names are in the configuration, but the hub has no such table. Remove them or create the table." }))),
            h("div", { class: "card__body stack-sm" }, missing.map((t) => h("div", { class: "row" }, h("span", { class: "mono grow", text: t.name }), btn({ text: "Remove", iconName: "trash", cls: "btn--sm btn--ghost btn--danger", onclick: () => ((d.tables = d.tables.filter((x) => x !== t)), markDirty(), render()) })))),
          )
        : null,
    ];
  }

  /* ---------------------------------------------------------------- */
  /* Settings                                                          */
  /* ---------------------------------------------------------------- */

  const slug = (s) => `sec-${s.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  const fmtDefault = (s) => (s.type === "bool" ? (s.def ? "On" : "Off") : s.def === "" ? "Empty" : `${s.def}${s.unit ? ` ${s.unit}` : ""}`);
  const isModified = (s) => {
    const v = S.draft.settings[s.key];
    return v !== undefined && v !== null && v !== "" && v !== s.def;
  };

  /** The control for one setting; changed() refreshes its row in place (no re-render, so the next click is not lost). */
  function settingControl(s, changed) {
    const d = S.draft.settings;
    const id = `s-${s.key}`;
    const path = `settings.${s.key}`;
    const err = errFor(path);
    if (d[s.key] === undefined) d[s.key] = s.def;
    if (s.type === "bool")
      return switchInput({
        id,
        label: d[s.key] ? "On" : "Off",
        obj: d,
        key: s.key,
        onchange: (e) => {
          e.target.nextElementSibling.textContent = e.target.checked ? "On" : "Off";
          changed();
        },
      });
    if (s.type === "enum") return h("select", { id, class: "input", "data-path": path, onchange: (e) => ((d[s.key] = e.target.value), markDirty(), changed()) }, s.options.map((o) => h("option", { value: o, selected: d[s.key] === o, text: o })));
    const type = s.type === "int" ? "number" : s.type === "url" ? "url" : "text";
    const input = h("input", {
      id,
      type,
      class: `input${type === "number" ? " input--num" : ""}`,
      value: d[s.key] ?? "",
      "data-path": path,
      "aria-describedby": `${id}-help`,
      "aria-invalid": err ? "true" : null,
      ...(s.type === "int" ? { inputmode: "numeric", min: s.min, max: s.max, step: 1 } : { spellcheck: "false", autocomplete: "off", placeholder: s.type === "url" ? "https://" : null }),
      oninput: (e) => {
        d[s.key] = type === "number" ? (e.target.value === "" ? "" : Number(e.target.value)) : e.target.value;
        if (S.errors[path]) {
          clearErr(path);
          e.target.removeAttribute("aria-invalid");
          const help = document.getElementById(`${id}-help`);
          if (help) (help.textContent = s.help || ""), help.classList.remove("is-error");
        }
        markDirty();
        changed();
      },
    });
    return s.unit ? h("div", { class: "with-unit" }, input, h("span", { class: "unit", text: s.unit })) : input;
  }

  function settingRow(s) {
    const id = `s-${s.key}`;
    const err = errFor(`settings.${s.key}`);
    const badge = h("span", { class: "badge badge--accent", text: "Changed" });
    const reset = h("button", {
      type: "button",
      class: "link-btn",
      text: "Reset to default",
      onclick: () => {
        S.draft.settings[s.key] = s.def;
        clearErr(`settings.${s.key}`);
        markDirty();
        render();
      },
    });
    const sync = () => {
      const m = isModified(s);
      badge.hidden = !m;
      reset.hidden = !m;
    };
    sync();
    return h(
      "div",
      { class: "setting" },
      h(
        "div",
        {},
        h("div", { class: "setting__label" }, h(s.type === "bool" ? "span" : "label", { for: s.type === "bool" ? null : id, text: s.label }), badge),
        h("p", { id: `${id}-help`, class: `setting__help${err ? " is-error" : ""}`, text: err || s.help || "" }),
        h("p", { class: "setting__default" }, `Default: ${fmtDefault(s)}`, " ", reset),
      ),
      h("div", { class: "setting__control" }, settingControl(s, sync)),
    );
  }

  function renderSettings() {
    const groups = [];
    for (const s of S.schema) {
      let g = groups.find((x) => x.name === s.group);
      if (!g) groups.push((g = { name: s.group, items: [] }));
      g.items.push(s);
    }
    const rulesErr = errFor("repairRules");
    const rulesHelp = h("p", { id: "rules-help", class: `field__help${rulesErr ? " is-error" : ""}`, text: rulesErr || "Empty: repair.js uses its built-in rules. identity: columns that must match for two rows to count as the same record. ignore: columns repair leaves alone." });
    const rules = h("textarea", {
      id: "rules",
      class: "input",
      "data-path": "repairRules",
      rows: 7,
      spellcheck: "false",
      "aria-describedby": "rules-help",
      "aria-invalid": rulesErr ? "true" : null,
      placeholder: '{"identity": {"customer": ["name"]}, "ignore": {"customer": ["address"]}}',
      oninput: (e) => {
        const v = e.target.value.trim();
        try {
          S.draft.repairRules = v ? JSON.parse(v) : null;
          S.draft.repairRulesInvalid = false;
          e.target.removeAttribute("aria-invalid");
          rulesHelp.classList.remove("is-error");
          rulesHelp.textContent = "Valid JSON.";
          clearErr("repairRules");
        } catch (err) {
          S.draft.repairRulesInvalid = true;
          e.target.setAttribute("aria-invalid", "true");
          rulesHelp.classList.add("is-error");
          rulesHelp.textContent = `Not valid JSON yet: ${err.message}`;
        }
        markDirty();
      },
    });
    rules.value = S.draft.repairRules ? JSON.stringify(S.draft.repairRules, null, 2) : "";

    const sections = [
      ...groups.map((g) => ({ id: slug(g.name), name: g.name, changed: g.items.filter(isModified).length })),
      { id: "sec-repair-rules", name: "Repair rules" },
      { id: "sec-api-key", name: "API key" },
      { id: "sec-password", name: "Admin password" },
    ];
    const nav = h(
      "nav",
      { class: "subnav", "aria-label": "Settings sections" },
      sections.map((s, i) =>
        h(
          "a",
          {
            href: `#/settings`,
            class: i === 0 ? "is-active" : null,
            "data-sec": s.id,
            onclick: (e) => {
              e.preventDefault();
              document.getElementById(s.id)?.scrollIntoView({ behavior: "smooth", block: "start" });
            },
          },
          h("span", { text: s.name }),
          s.changed ? h("span", { class: "badge badge--accent", text: String(s.changed) }) : null,
        ),
      ),
    );
    queueMicrotask(() => watchSections(nav));
    return [
      pageHead("Settings", "Engine settings take effect after a restart. The API key and password change at once."),
      h(
        "div",
        { class: "settings-layout" },
        nav,
        h(
          "div",
          { class: "settings-main" },
          groups.map((g) => h("section", { class: "card", id: slug(g.name) }, h("div", { class: "card__head" }, h("h2", { class: "card__title", text: g.name })), h("div", { class: "setting-list" }, g.items.map(settingRow)))),
          h(
            "section",
            { class: "card", id: "sec-repair-rules" },
            h("div", { class: "card__head" }, h("div", {}, h("h2", { class: "card__title", text: "Repair rules" }), h("p", { class: "card__desc", text: "How repair.js matches and compares rows, as JSON." }))),
            h("div", { class: "card__body" }, h("div", { class: "field" }, h("label", { for: "rules", class: "visually-hidden", text: "Repair rules (JSON)" }), rules, rulesHelp)),
          ),
          apiKeyPanel(),
          passwordPanel(),
        ),
      ),
    ];
  }

  let sectionObserver = null;
  function watchSections(nav) {
    sectionObserver?.disconnect();
    if (!("IntersectionObserver" in window)) return;
    sectionObserver = new IntersectionObserver(
      (entries) => {
        const top = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (!top) return;
        nav.querySelectorAll("a").forEach((a) => a.classList.toggle("is-active", a.dataset.sec === top.target.id));
      },
      { rootMargin: "-10% 0px -70% 0px" },
    );
    document.querySelectorAll(".settings-main > section").forEach((s) => sectionObserver.observe(s));
  }

  function apiKeyPanel() {
    const canCopy = Boolean(navigator.clipboard && window.isSecureContext);
    const shown = S.newApiKey
      ? h(
          "div",
          { class: "stack-sm" },
          h("p", { class: "small", text: "New key. Copy it now if anything outside this server uses it; it is not shown again." }),
          h(
            "div",
            { class: "keybox" },
            h("span", { text: S.newApiKey }),
            canCopy ? h("button", { type: "button", class: "icon-btn", "aria-label": "Copy key", title: "Copy", onclick: () => navigator.clipboard.writeText(S.newApiKey).then(() => toast("ok", "API key copied.")) }, icon("copy")) : null,
          ),
        )
      : S.cfg?.hasApiKey
        ? h("div", { class: "keybox" }, icon("key"), h("span", { text: `••••••••••••${S.cfg.apiKeyHint}` }))
        : h("p", { class: "muted small", text: "No key yet: saving the configuration creates one." });
    return h(
      "section",
      { class: "card", id: "sec-api-key" },
      h(
        "div",
        { class: "card__head" },
        h("div", {}, h("h2", { class: "card__title", text: "API key" }), h("p", { class: "card__desc" }, "Scripts send it as ", h("code", { text: "x-api-key" }), " to ", h("code", { text: "GET /health" }), ". The scripts in scripts/ read it from the config file.")),
        btn({
          text: "Generate a new key",
          iconName: "refresh",
          cls: "btn--sm",
          attrs: { disabled: !S.cfg },
          onclick: async (e) => {
            const ok = await confirmDialog("Generate a new API key?", [h("p", { text: "The old key stops working at once. Anything outside this server that calls /health needs the new one." })], "Generate", "key");
            if (!ok) return;
            const b = e.currentTarget;
            b.disabled = true;
            try {
              const r = await api("POST", "/api/api-key", {});
              S.newApiKey = r.apiKey;
              await loadConfig();
            } catch (err) {
              toast("bad", err.message);
            }
            render();
          },
        }),
      ),
      h("div", { class: "card__body" }, shown),
    );
  }

  function passwordPanel() {
    const form = h("form", { novalidate: true });
    const msg = h("p", { class: "field__help", role: "status" });
    const submit = h("button", { type: "submit", class: "btn" }, icon("lock"), h("span", { text: "Change password" }));
    form.append(
      h(
        "div",
        { class: "form-grid" },
        field({ id: "pw-current", label: "Current password", type: "password", attrs: { autocomplete: "current-password" } }),
        field({ id: "pw-next", label: "New password", type: "password", help: `At least ${S.session.minPassword} characters.`, attrs: { autocomplete: "new-password" } }),
        field({ id: "pw-confirm", label: "Repeat the new password", type: "password", attrs: { autocomplete: "new-password" } }),
      ),
      h("div", { class: "ncard__foot" }, h("span", { class: "grow" }, msg), submit),
    );
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const v = (id) => form.querySelector(`#${id}`).value;
      msg.classList.add("is-error");
      if (v("pw-next") !== v("pw-confirm")) return void (msg.textContent = "The new passwords differ.");
      submit.disabled = true;
      submit.setAttribute("aria-busy", "true");
      try {
        await api("POST", "/api/password", { current: v("pw-current"), next: v("pw-next") });
        form.reset();
        msg.textContent = "";
        toast("ok", "Password changed. Other browsers are signed out.");
      } catch (err) {
        msg.textContent = err.message;
        form.querySelector(err.data?.field === "current" ? "#pw-current" : "#pw-next").focus();
      } finally {
        submit.disabled = false;
        submit.removeAttribute("aria-busy");
      }
    });
    return h(
      "section",
      { class: "card", id: "sec-password" },
      h("div", { class: "card__head" }, h("div", {}, h("h2", { class: "card__title", text: "Admin password" }), h("p", { class: "card__desc", text: "Changing it signs out every other browser." }))),
      h("div", { class: "card__body" }, form),
    );
  }

  /* ---------------------------------------------------------------- */
  /* Maintenance                                                       */
  /* ---------------------------------------------------------------- */

  const OPT = {}; // action -> options the forms hold
  const optSelect = (action, key, label, choices) => {
    const id = `opt-${action}-${key}`;
    OPT[action] = OPT[action] || {};
    return h(
      "div",
      { class: "field" },
      h("label", { for: id, text: label }),
      h("select", { id, class: "input", onchange: (e) => (OPT[action][key] = e.target.value || undefined) }, choices.map(([v, t]) => h("option", { value: v, selected: (OPT[action][key] || "") === v, text: t }))),
    );
  };
  const optCheck = (action, key, label) => {
    const id = `opt-${action}-${key}`;
    OPT[action] = OPT[action] || {};
    return h("label", { class: "check", for: id }, h("input", { id, type: "checkbox", checked: OPT[action][key] === true, onchange: (e) => (OPT[action][key] = e.target.checked) }), h("span", { text: label }));
  };

  const ACTION_INFO = [
    { id: "ping", icon: "zap", title: "Ping every node", text: "Opens a connection to the hub and each branch and reports the round trip." },
    { id: "verify", icon: "shield", title: "Parity check", text: "Compares every row of every synced table between the hub and each branch.", opts: () => [optSelect("verify", "branch", "Branch", branchChoices("All branches")), optCheck("verify", "keysOnly", "Compare keys only (faster)")] },
    { id: "triggers-verify", icon: "checkCircle", title: "Verify triggers", text: "Checks each synced table has its change-capture triggers, with this node's current token.", opts: () => [optSelect("triggers-verify", "node", "Node", nodeChoices())] },
    {
      id: "triggers-install",
      icon: "layers",
      title: "Install triggers",
      text: "Creates or replaces the change-capture triggers. On MySQL, writes made while a table's triggers are replaced are not logged: run it while the application is quiet.",
      writes: true,
      opts: () => [optSelect("triggers-install", "node", "Node", nodeChoices()), optSelect("triggers-install", "table", "Table", [["", "All synced tables"], ...(S.cfg?.tables || []).map((t) => [t.name, t.name])])],
    },
    {
      id: "repair",
      icon: "maintenance",
      title: "Repair",
      text: "Copies rows that are missing on one side, and newer rows over older ones. Never deletes. A dry run reports what it would do.",
      writes: "apply",
      opts: () => [
        optSelect("repair", "branch", "Branch", branchChoices("All branches")),
        optSelect("repair", "prefer", "On a tie", [["", "Report it"], ["hub", "Hub wins"], ["branch", "Branch wins"]]),
        optCheck("repair", "resurrect", "Restore rows a DELETE was logged for"),
        optCheck("repair", "apply", "Apply (not a dry run)"),
      ],
    },
    { id: "prune", icon: "scissors", title: "Prune change log", text: "Deletes old log events every node has already applied. A dry run counts them.", writes: "apply", opts: () => [optCheck("prune", "apply", "Apply (not a dry run)")] },
    { id: "verify-fk", icon: "link", title: "Compare foreign keys", text: "Checks every node has the same foreign keys. MySQL only." },
    { id: "verify-fk-orphans", icon: "search", title: "Find FK orphans", text: "Counts rows whose parent row is missing, on every node. MySQL only." },
  ];
  const branchChoices = (all) => [["", all], ...(S.cfg?.branches || []).map((b) => [b.id, b.id])];
  const nodeChoices = () => [["", "All nodes"], ...[S.cfg?.hub, ...(S.cfg?.branches || [])].filter(Boolean).map((n) => [n.id, n.id])];

  async function runAction(a, button) {
    const opts = { ...(OPT[a.id] || {}) };
    const writes = a.writes === true || (a.writes === "apply" && opts.apply === true);
    if (writes) {
      const ok = await confirmDialog(`${a.title}?`, [h("p", { text: a.text }), h("p", { class: "muted", text: "This changes data on the databases." }), S.dirty ? h("p", { class: "muted", text: "It uses the saved configuration, not your unsaved changes." }) : null], "Run", "alert");
      if (!ok) return;
    }
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      S.job = await api("POST", "/api/jobs", { action: a.id, options: opts });
      pollJob();
    } catch (err) {
      toast("bad", err.message);
    }
    await loadJobs();
    render();
    if (window.matchMedia("(max-width: 1100px)").matches) $("#job-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function loadJobs() {
    try {
      const r = await api("GET", "/api/jobs");
      S.jobs = r.jobs;
    } catch {
      /* banner shows API trouble */
    }
  }

  function pollJob() {
    clearTimeout(S.jobTimer);
    const tick = async () => {
      if (!S.job) return;
      try {
        const r = await api("GET", `/api/jobs/${S.job.id}?since=${S.job.offset}`);
        S.job = { ...r, output: S.job.output + r.output };
      } catch (err) {
        S.job = { ...S.job, status: "failed", output: `${S.job.output}\n[${err.message}]` };
      }
      if (S.job.status === "running") {
        S.jobTimer = setTimeout(tick, 1000);
        if (route() === "maintenance") renderJobPanel();
      } else {
        await loadJobs(); // the history row and the Run buttons change too
        if (route() === "maintenance") render();
        toast(S.job.status === "failed" ? "bad" : "ok", `${S.job.label}: ${JOB_STATE[S.job.status]?.[1] || S.job.status}.`);
      }
    };
    S.jobTimer = setTimeout(tick, 500);
  }

  const JOB_STATE = { running: ["info", "Running"], ok: ["ok", "Clean"], attention: ["warn", "Needs attention"], failed: ["bad", "Failed"] };
  const jobPill = (s) => pill(JOB_STATE[s]?.[0], JOB_STATE[s]?.[1] || s, s === "running");

  function renderJobPanel() {
    const panel = $("#job-panel");
    if (!panel) return;
    const j = S.job;
    const bar = (title, right) => h("div", { class: "terminal__bar" }, h("span", { class: "terminal__dots", "aria-hidden": "true" }, h("i"), h("i"), h("i")), h("span", { class: "terminal__title", text: title }), right || null);
    if (!j) {
      panel.replaceChildren(bar("Output"), h("div", { class: "terminal__empty" }, h("div", {}, icon("terminal"), h("p", { text: "Run an action to see its output here." }))));
      return;
    }
    const log = $("#job-log");
    const stick = log && log.scrollTop + log.clientHeight >= log.scrollHeight - 24;
    const newLog = h("pre", { class: "log", id: "job-log", tabindex: 0, "aria-label": "Job output", text: j.output || "Starting…" });
    panel.replaceChildren(
      bar(j.label, jobPill(j.status)),
      h("div", { class: "terminal__meta", text: `$ node ${j.argv.join(" ")}  ·  started ${fmtTime(j.startedAt)}  ·  ${j.status === "running" ? "running for" : "took"} ${fmtDuration(j.startedAt, j.endedAt)}${j.exitCode !== null ? `  ·  exit ${j.exitCode}` : ""}` }),
      newLog,
      ...(j.truncated ? [h("div", { class: "terminal__meta", text: "Output was cut at 2 MB." })] : []),
    );
    if (stick || !log) newLog.scrollTop = newLog.scrollHeight;
    document.querySelectorAll("[data-run]").forEach((b) => {
      b.disabled = j.status === "running" || !S.cfg?.hub;
    });
  }

  function renderMaintenance() {
    if (!S.jobsLoaded) {
      S.jobsLoaded = true;
      loadJobs().then(() => route() === "maintenance" && render());
    }
    const running = S.job?.status === "running";
    const actions = h(
      "section",
      { class: "card actions" },
      ACTION_INFO.map((a) => {
        const run = h("button", { type: "button", class: "btn btn--sm", "data-run": a.id, disabled: running || !S.cfg?.hub, onclick: (e) => runAction(a, e.currentTarget) }, icon("play"), h("span", { text: "Run" }));
        return h(
          "div",
          { class: `action${a.writes ? " action--writes" : ""}` },
          h("span", { class: "action__icon" }, icon(a.icon)),
          h("div", {}, h("h3", { class: "action__title" }, h("span", { text: a.title }), a.writes === true ? h("span", { class: "badge badge--warn", text: "Writes data" }) : a.writes ? h("span", { class: "badge", text: "Dry run by default" }) : h("span", { class: "badge badge--ok", text: "Read-only" })), h("p", { class: "action__text", text: a.text })),
          run,
          a.opts ? h("div", { class: "action__opts" }, a.opts()) : null,
        );
      }),
    );
    const history = S.jobs.length
      ? h(
          "section",
          { class: "card history" },
          h("div", { class: "card__head" }, h("h2", { class: "card__title" }, icon("clock"), h("span", { text: "Recent runs" }))),
          S.jobs.map((j) =>
            h(
              "div",
              { class: "history__item" },
              jobPill(j.status),
              h("code", { text: j.argv.join(" "), title: j.argv.join(" ") }),
              h("span", { class: "history__time", text: fmtAgo(j.startedAt) }),
              h(
                "button",
                {
                  type: "button",
                  class: "btn btn--sm btn--ghost",
                  onclick: async () => {
                    S.job = await api("GET", `/api/jobs/${j.id}`);
                    if (S.job.status === "running") pollJob();
                    render();
                  },
                },
                h("span", { text: "Show" }),
              ),
            ),
          ),
        )
      : null;
    queueMicrotask(renderJobPanel);
    return [
      pageHead("Maintenance", "Runs the command-line tools on this server, one at a time, with the saved configuration."),
      !S.cfg?.hub ? banner("info", "info", "Set up the hub on Cluster before running anything.") : null,
      h("div", { class: "mt-layout" }, actions, h("div", { class: "mt-console" }, h("section", { class: "terminal", id: "job-panel", "aria-live": "polite" }), history)),
    ];
  }

  /* ---------------------------------------------------------------- */
  /* Dialog                                                            */
  /* ---------------------------------------------------------------- */

  function confirmDialog(title, body, okText, iconName = "alert") {
    const dlg = $("#confirm");
    $("#confirm-title").textContent = title;
    $("#confirm-icon").replaceChildren(icon(iconName));
    $("#confirm-text").replaceChildren(...body.filter(Boolean));
    $("#confirm-ok").textContent = okText || "Run";
    dlg.returnValue = "";
    dlg.showModal();
    return new Promise((resolve) => dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true }));
  }

  /* ---------------------------------------------------------------- */
  /* Render                                                            */
  /* ---------------------------------------------------------------- */

  const PAGES = { overview: renderOverview, cluster: renderCluster, tables: renderTables, settings: renderSettings, maintenance: renderMaintenance };

  function render() {
    if (!S.session?.authenticated) return;
    renderChrome();
    renderBanners();
    renderSavebar();
    if (!S.draft) S.draft = draftFrom(S.cfg);
    const active = document.activeElement;
    const activeId = active?.id;
    const caret = active && typeof active.selectionStart === "number" ? active.selectionStart : null;
    $("#main").replaceChildren(...PAGES[route()]().flat().filter(Boolean));
    const again = activeId && activeId !== "main" ? document.getElementById(activeId) : null;
    if (again) {
      again.focus();
      if (caret !== null && typeof again.setSelectionRange === "function" && /^(text|search|url|password)$/.test(again.type)) again.setSelectionRange(caret, caret);
    }
  }

  /** Status poll: refresh only what changes by itself, never the forms. */
  function renderLive() {
    renderChrome();
    renderBanners();
    if (route() === "overview") {
      const scrollY = window.scrollY;
      render();
      window.scrollTo(0, scrollY);
    }
  }

  window.addEventListener("hashchange", () => {
    window.scrollTo(0, 0);
    sectionObserver?.disconnect();
    render();
  });
  window.addEventListener("beforeunload", (e) => {
    if (S.dirty) e.preventDefault();
  });
  $("#save").addEventListener("click", () => save(false));
  $("#save-restart").addEventListener("click", () => save(true));
  $("#discard").addEventListener("click", () => {
    S.dirty = false;
    S.errors = {};
    S.draft = draftFrom(S.cfg);
    S.hubTables = null;
    S.probes = {};
    render();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && S.session?.authenticated && !S.restarting) loadStatus().then(renderLive);
  });

  fillIcons();
  renderThemeToggle();
  boot();
})();
