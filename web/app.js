"use strict";
/* Replica console. Vanilla JS, no build step. Every string from the server goes
   through textContent (never innerHTML): halt reasons and DB errors are data. */
(() => {
  /* ---------------------------------------------------------------- */
  /* Tiny DOM + fetch helpers                                          */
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
    if (s < 60) return `${s} s ago`;
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return fmtTime(iso);
  }
  function fmtDuration(a, b) {
    const ms = new Date(b || Date.now()) - new Date(a);
    return ms < 1000 ? `${ms} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`;
  }
  const clone = (x) => JSON.parse(JSON.stringify(x));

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
    notice: null, // { kind, text }
    newApiKey: null,
  };
  const TABS = ["overview", "cluster", "tables", "settings", "maintenance"];
  const route = () => {
    const r = (location.hash || "").replace(/^#\/?/, "").split("?")[0];
    return TABS.includes(r) ? r : "overview";
  };

  /* ---------------------------------------------------------------- */
  /* Boot, auth                                                        */
  /* ---------------------------------------------------------------- */

  async function boot() {
    clearInterval(S.pollTimer);
    try {
      S.session = await api("GET", "/api/session");
    } catch (err) {
      renderFatal(err.message);
      return;
    }
    if (!S.session.authenticated) {
      $("#tabs").hidden = true;
      $("#topbar-end").replaceChildren();
      $("#banners").replaceChildren();
      $("#savebar").hidden = true;
      renderAuth();
      return;
    }
    $("#tabs").hidden = false;
    await Promise.all([loadStatus(), loadConfig()]);
    render();
    S.pollTimer = setInterval(() => {
      if (!document.hidden && !S.restarting) loadStatus().then(renderLive);
    }, 5000);
  }

  function renderFatal(msg) {
    $("#main").replaceChildren(
      h("section", { class: "panel narrow stack-sm" }, h("h1", { text: "Console unavailable" }), h("p", { class: "muted", text: msg }), h("button", { type: "button", class: "btn", onclick: boot, text: "Try again" })),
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
    const submit = h("button", { type: "submit", class: "btn btn--primary", text: first ? "Create admin password" : "Sign in" });
    if (first)
      form.append(
        field({ id: "setupCode", label: "Setup code", help: "Printed in the server log when it started.", attrs: { autocomplete: "off", spellcheck: "false", required: true, "aria-required": "true" } }),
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
        { class: "auth panel" },
        h("h1", { text: first ? "Set up the console" : "Sign in" }),
        h("p", { class: "muted", text: first ? "Enter the setup code from the server log and choose the admin password." : "Replica console for this hub." }),
        form,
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
  /* Chrome: engine chip, banners, save bar                            */
  /* ---------------------------------------------------------------- */

  function engineChip() {
    const st = S.status;
    if (S.restarting) return h("span", { class: "chip chip--cool", text: "Restarting" });
    if (!st) return h("span", { class: "chip", text: S.statusError ? "No contact" : "Loading" });
    if (st.mode === "setup") return h("span", { class: "chip chip--person", text: "Setup needed" });
    if (st.mode === "error") return h("span", { class: "chip chip--bad", text: "Not running" });
    if (st.mode === "starting") return h("span", { class: "chip chip--cool", text: "Starting" });
    if (st.health?.anyHalted) return h("span", { class: "chip chip--bad", text: "Halted" });
    if (st.health && !st.health.healthy) return h("span", { class: "chip chip--bad", text: "Needs attention" });
    return h("span", { class: "chip chip--ok", text: "Syncing" });
  }

  function renderTopbar() {
    $("#topbar-end").replaceChildren(
      engineChip(),
      h("button", {
        type: "button",
        class: "btn btn--quiet",
        text: "Sign out",
        onclick: async () => {
          if (S.dirty && !window.confirm("Discard unsaved changes and sign out?")) return;
          S.dirty = false;
          await api("POST", "/api/logout", {}).catch(() => {});
          boot();
        },
      }),
    );
    for (const a of document.querySelectorAll("#tabs a")) {
      if (a.dataset.tab === route()) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    }
  }

  function renderBanners() {
    const out = [];
    const st = S.status;
    if (S.restarting)
      out.push(h("div", { class: "banner" }, h("p", { text: "Restarting with the saved configuration. This page reconnects by itself." })));
    if (S.restartError) out.push(h("div", { class: "banner banner--bad" }, h("p", { text: S.restartError })));
    if (S.statusError && !S.restarting)
      out.push(h("div", { class: "banner banner--bad" }, h("p", { text: `Cannot reach the console API: ${S.statusError} Retrying every 5 seconds.` })));
    if (S.cfgError) out.push(h("div", { class: "banner banner--bad" }, h("p", { text: S.cfgError })));
    if (st && !S.restarting) {
      if (st.mode === "error")
        out.push(
          h(
            "div",
            { class: "banner banner--bad" },
            h("p", {}, h("strong", { text: "The sync engine is not running. " }), st.error || ""),
            h("button", { type: "button", class: "btn", text: "Restart", onclick: () => restartServer() }),
          ),
        );
      else if (st.pendingRestart && st.mode === "running")
        out.push(
          h(
            "div",
            { class: "banner banner--person" },
            h("p", { text: "Saved changes are not running yet. The engine reads its configuration when it starts." }),
            h("button", { type: "button", class: "btn", text: "Restart now", disabled: st.jobRunning, onclick: () => restartServer() }),
          ),
        );
    }
    if (S.notice)
      out.push(
        h(
          "div",
          { class: `banner${S.notice.kind === "bad" ? " banner--bad" : ""}`, role: S.notice.kind === "bad" ? "alert" : null },
          h("p", { text: S.notice.text }),
          h("button", { type: "button", class: "btn btn--quiet", text: "Dismiss", onclick: () => ((S.notice = null), renderBanners()) }),
        ),
      );
    $("#banners").replaceChildren(...out);
  }

  function renderSavebar() {
    const bar = $("#savebar");
    bar.hidden = !S.dirty;
    const errs = Object.keys(S.errors).length;
    $("#savebar-text").textContent = errs ? `${errs} field${errs > 1 ? "s" : ""} to fix before saving` : "Unsaved changes";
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
      S.notice = { kind: "ok", text: r.restarting ? "Saved. Restarting." : "Saved. Restart to apply it to the running engine." };
      if (r.restarting) waitForRestart();
      else await loadStatus();
    } catch (err) {
      if (err.data?.errors) {
        S.errors = Object.fromEntries(err.data.errors.map((e) => [e.path, e.message]));
        const first = err.data.errors[0].path;
        location.hash = `#/${tabOf(first)}`;
        S.notice = { kind: "bad", text: err.message };
        render();
        const el = document.querySelector(`[data-path="${CSS.escape(first)}"]`);
        if (el) {
          const det = el.closest("details");
          if (det) det.open = true;
          el.focus();
        }
        return;
      }
      S.notice = { kind: "bad", text: `Not saved: ${err.message}` };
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
      S.notice = { kind: "bad", text: err.message };
      renderBanners();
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
          S.notice = null;
          await boot();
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
  /* Overview                                                          */
  /* ---------------------------------------------------------------- */

  function branchState(b) {
    if (b.halted?.hubToBranch || b.halted?.branchToHub) return h("span", { class: "chip chip--bad", text: "Halted" });
    if (b.status !== "CONNECTED") return h("span", { class: "chip chip--bad", text: "Unreachable" });
    if (!b.ready) return h("span", { class: "chip chip--cool", text: "Waiting to connect" });
    if (b.consecutiveErrors > 0) return h("span", { class: "chip chip--bad", text: `Retrying (${b.consecutiveErrors})` });
    const lag = BigInt(b.hubToBranchLag || 0) + BigInt(b.branchToHubLag || 0);
    return lag > 0n ? h("span", { class: "chip chip--cool", text: "Catching up" }) : h("span", { class: "chip chip--ok", text: "In sync" });
  }

  function lagCell(v, label) {
    const n = v === null || v === undefined ? null : BigInt(v);
    return h("td", { class: `num lag${n && n > 0n ? " lag--waiting" : ""}`, "data-label": label, text: n === null ? "n/a" : fmtNum(n) });
  }

  function ledgerRows(health) {
    return health.branches.map((b) => {
      const halted = b.halted?.hubToBranch || b.halted?.branchToHub;
      const applied = b.stats ? (b.stats.hubToBranch?.appliedEvents || 0) + (b.stats.branchToHub?.appliedEvents || 0) : null;
      const note = halted
        ? h("p", { class: "halt-note" }, b.halted.reason, " ", h("span", { class: "time", text: `Halted ${fmtTime(b.halted.at)}.` }))
        : b.status !== "CONNECTED"
          ? h("p", { class: "halt-note", text: b.error || "" })
          : b.lastError
            ? h("p", { class: "halt-note", text: b.lastError })
            : null;
      const resumeBtn = halted
        ? h("button", {
            type: "button",
            class: "btn btn--primary",
            text: "Resume",
            onclick: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.setAttribute("aria-busy", "true");
              try {
                await api("POST", `/api/resume/${encodeURIComponent(b.branchId)}`, {});
                S.notice = { kind: "ok", text: `${b.branchId} resumed. It continues from its checkpoint; nothing was skipped.` };
              } catch (err) {
                const d = err.data?.detail;
                const extra = d?.missing ? ` Missing: ${d.missing.map((m) => m.table).join(", ") || "none"}. Stale: ${d.stale.map((s) => s.trigger).join(", ") || "none"}.` : d ? ` ${d}` : "";
                S.notice = { kind: "bad", text: `${err.message}.${extra} Install them from Maintenance first.` };
              }
              await loadStatus();
              render();
            },
          })
        : null;
      return h(
        "tr",
        { class: halted ? "is-halted" : null },
        h("td", { class: "ledger__name" }, h("span", { class: "branch-name measured", text: b.branchId }), note),
        h("td", { "data-label": "State" }, branchState(b)),
        lagCell(b.hubToBranchLag, "Hub to branch"),
        lagCell(b.branchToHubLag, "Branch to hub"),
        h("td", { class: "num measured", "data-label": "Applied since start", text: applied === null ? "n/a" : fmtNum(applied) }),
        h("td", { class: "time", "data-label": "Last run", text: fmtAgo(b.lastRunAt) }),
        h("td", { "data-label": "" }, resumeBtn),
      );
    });
  }

  function ledger() {
    const head = h(
      "thead",
      {},
      h("tr", {}, h("th", { scope: "col", text: "Branch" }), h("th", { scope: "col", text: "State" }), h("th", { scope: "col", class: "num", text: "Hub to branch" }), h("th", { scope: "col", class: "num", text: "Branch to hub" }), h("th", { scope: "col", class: "num", text: "Applied since start" }), h("th", { scope: "col", text: "Last run" }), h("th", { scope: "col" }, h("span", { class: "visually-hidden", text: "Action" }))),
    );
    const health = S.status?.health;
    let body;
    if (!S.status && !S.statusError) {
      body = [0, 1, 2].map(() => h("tr", {}, ...[80, 40, 40, 40, 40, 60, 40].map((w) => h("td", {}, h("span", { class: `skeleton skeleton--w${w}` })))));
    } else if (!health) {
      return h("div", { class: "empty" }, h("p", { text: "No readings." }), h("p", { class: "muted", text: S.statusError || "The engine has not reported yet." }));
    } else if (!health.branches.length) {
      return h(
        "div",
        { class: "empty" },
        h("p", { text: "No branches yet." }),
        h("p", { class: "muted", text: "A hub alone has nothing to sync with. Add the branch databases that should follow it." }),
        h("a", { class: "btn", href: "#/cluster", text: "Add a branch" }),
      );
    } else body = ledgerRows(health);
    return h("div", { class: "table-wrap" }, h("table", { class: "ledger" }, head, h("tbody", {}, body)));
  }

  function setupChecklist() {
    const c = S.cfg;
    const item = (done, text, href, linkText) =>
      h("li", {}, h("span", { class: `chip ${done ? "chip--ok" : "chip--person"}`, text: done ? "Done" : "To do" }), " ", text, " ", !done && href ? h("a", { href, text: linkText }) : null);
    const importPanel =
      S.envFile && !c?.hub
        ? h(
            "section",
            { class: "panel stack-sm" },
            h("h2", { text: "Coming from .env?" }),
            h("p", { class: "muted" }, "This server still has ", h("code", { text: S.envFile }), ". Import it to copy the hub, branches, tables, sync tokens and settings into the configuration."),
            h("button", { type: "button", class: "btn", text: "Import from .env", onclick: (e) => importEnv(e.currentTarget) }),
          )
        : null;
    return [
      importPanel,
      h(
        "section",
        { class: "panel stack" },
        h("h2", { text: "Before the engine can start" }),
        h(
          "ol",
          { class: "checklist" },
          item(Boolean(c?.hub), "Connect the hub database.", "#/cluster", "Cluster"),
          item(Boolean(c?.tables?.length), "Choose the tables to sync.", "#/tables", "Tables"),
          item(Boolean(c?.branches?.length), "Add the branch databases (you can add them later).", "#/cluster", "Cluster"),
          item(false, "Save and restart. Then install the triggers from Maintenance.", null, null),
        ),
        S.status?.missing?.length ? h("p", { class: "muted small", text: `Still missing: ${S.status.missing.join(" ")}` }) : null,
      ),
    ];
  }

  async function importEnv(btn) {
    const ok = await confirmDialog("Import from .env", [
      h("p", { text: "Copies the hub, branches, tables, sync tokens, API key and settings from .env into the configuration file, then you can review them here." }),
      h("p", { class: "muted", text: "The .env file is not changed and no longer read afterwards." }),
    ], "Import");
    if (!ok) return;
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    try {
      const r = await api("POST", "/api/import-env", {});
      S.dirty = false;
      S.cfg = r.config;
      S.draft = draftFrom(S.cfg);
      S.errors = Object.fromEntries((r.errors || []).map((e) => [e.path, e.message]));
      S.notice = { kind: r.errors?.length ? "bad" : "ok", text: `Imported ${r.summary.branches} branch(es), ${r.summary.tables} table(s), ${r.summary.settings} setting(s).${r.errors?.length ? " Some fields need fixing; see Cluster." : " Review it, then restart."}` };
      await loadStatus();
    } catch (err) {
      S.notice = { kind: "bad", text: err.message };
    }
    render();
  }

  function renderOverview() {
    const st = S.status;
    const health = st?.health;
    const head = h("div", { class: "page-head" }, h("div", {}, h("h1", { text: "Overview" }), h("p", { text: health ? `Hub ${health.hub}. Updated ${fmtTime(S.statusAt)}, every 5 seconds.` : "The sync engine at a glance." })));
    if (st && st.mode === "setup") return [head, ...setupChecklist()];
    if (st && st.mode !== "running")
      return [
        head,
        h(
          "section",
          { class: "panel stack-sm" },
          h("h2", { text: st.mode === "starting" ? "The engine is starting" : "The engine is not syncing" }),
          h("p", { class: "muted", text: st.mode === "starting" ? "It is connecting to the hub and checking triggers." : "The reason is above. Usual fixes: check the hub connection on Cluster, or install the hub's triggers from Maintenance, then restart." }),
        ),
      ];

    let total = null;
    if (health) total = health.branches.reduce((n, b) => n + BigInt(b.hubToBranchLag || 0) + BigInt(b.branchToHubLag || 0), 0n);
    const reading = h(
      "div",
      {},
      h("h2", { text: "Events waiting" }),
      h("p", { class: "reading", text: total === null ? "n/a" : fmtNum(total) }),
      h("p", { class: "reading-caption", text: health ? `Both directions, across ${health.branches.length} branch${health.branches.length === 1 ? "" : "es"}.` : "Waiting for the first reading." }),
    );
    const fact = (k, v, cls) => h("div", {}, h("dt", { text: k }), h("dd", { class: cls || null, text: v }));
    const facts = health
      ? h(
          "dl",
          { class: "facts" },
          fact("Hub", health.hub, "measured"),
          fact("Newest hub event", fmtNum(health.hubMaxChangeId), "measured"),
          fact("Engine started", fmtTime(health.startedAt), "time"),
          fact("Tables synced", fmtNum(health.engine?.tables), "measured"),
          fact("Settle time", `${fmtNum(health.engine?.settleMs)} ms`, "measured"),
          fact("Last writer wins", health.engine?.lwwByUpdatedAt ? "On" : "Off"),
          fact("Verify after apply", health.engine?.verifyAfterApply ? "On" : "Off"),
          fact("Relay between branches", health.relayEnabled ? "On" : "Off"),
        )
      : h("p", { class: "muted", text: "Loading." });
    return [
      head,
      h("section", { class: "panels overview-top" }, reading, h("div", {}, facts)),
      h(
        "section",
        { class: "panel" },
        h("div", { class: "panel__head" }, h("h2", { text: "Branches" }), h("p", { class: "muted small", text: "Lag is the number of logged events the other side has not applied yet." })),
        ledger(),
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

  function checkbox({ id, label, obj, key, disabled, onchange }) {
    return h(
      "label",
      { class: "check", for: id },
      h("input", {
        id,
        type: "checkbox",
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

  function nodeForm(n, path, key, { removable }) {
    const fixedId = n._saved === true;
    const probe = S.probes[key];
    const probeLine = probe?.result
      ? probe.result.ok
        ? h("p", { class: "probe probe--ok", role: "status" }, "Connected: ", h("span", { class: "measured", text: probe.result.version }), ` in `, h("span", { class: "measured", text: `${probe.result.latencyMs} ms` }), `, ${probe.result.tables.length} tables.`)
        : h("p", { class: "probe probe--bad", role: "alert", text: `Could not connect: ${probe.result.error}` })
      : null;
    const testBtn = h("button", {
      type: "button",
      class: "btn",
      text: "Test connection",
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
    });
    const sslInsecureId = `${key}-sslInsecure`;
    return h(
      "div",
      { class: "stack" },
      h(
        "div",
        { class: "grid-form" },
        bound({ id: `${key}-id`, label: "Node id", obj: n, key: "id", path: `${path}.id`, help: fixedId ? "Fixed once saved: checkpoints and triggers carry it." : "Letters, digits and _, e.g. NODE_BRANCH_03.", attrs: { readOnly: fixedId, spellcheck: "false", autocomplete: "off" } }),
        h(
          "div",
          { class: "field" },
          h("label", { for: `${key}-client`, text: "Database" }),
          h(
            "select",
            {
              id: `${key}-client`,
              class: "input",
              "aria-describedby": `${key}-client-help`,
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
          h("p", { id: `${key}-client-help`, class: "field__help" }),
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
        { class: "row" },
        checkbox({ id: `${key}-ssl`, label: "Use TLS", obj: n, key: "ssl", onchange: () => render() }),
        checkbox({ id: sslInsecureId, label: "Skip certificate check", obj: n, key: "sslInsecure", disabled: !n.ssl }),
      ),
      h("div", { class: "row" }, testBtn, removable ? h("button", { type: "button", class: "btn btn--danger", text: "Remove branch", onclick: removable }) : null),
      probeLine,
    );
  }

  let branchSeq = 0;
  function renderCluster() {
    const d = S.draft;
    const head = h("div", { class: "page-head" }, h("div", {}, h("h1", { text: "Cluster" }), h("p", {}, "The hub and the branches that follow it. Saved to ", h("code", { text: S.configPath }), ".")));
    const hubSection = d.hub
      ? h("section", { class: "panel" }, h("fieldset", { class: "stack" }, h("legend", { text: "Hub" }), nodeForm(d.hub, "hub", "hub", {})))
      : h(
          "section",
          { class: "panel empty" },
          h("p", { text: "No hub yet." }),
          h("p", { class: "muted", text: "The hub is the database every branch syncs through." }),
          h("button", {
            type: "button",
            class: "btn",
            text: "Set up the hub",
            onclick: () => {
              d.hub = { id: "NODE_MAIN_HUB", client: "mysql", host: "", port: 3306, user: "", password: "", keepPassword: false, database: "", ssl: false, sslInsecure: false };
              markDirty();
              render();
            },
          }),
          S.envFile ? h("button", { type: "button", class: "btn", text: "Import from .env", onclick: (e) => importEnv(e.currentTarget) }) : null,
        );

    const branchItems = d.branches.map((b, i) => {
      b._key = b._key || `b${++branchSeq}`;
      const det = h(
        "details",
        { class: "node", open: S.openNodes.has(b._key) || Object.keys(S.errors).some((p) => p.startsWith(`branches.${i}.`)) },
        h("summary", {}, h("span", { class: "measured", text: b.id || "New branch" }), h("span", { class: "muted small", text: b.host ? `${b.host}:${b.port}/${b.database}` : "not set up" })),
        h(
          "div",
          { class: "node__body" },
          nodeForm(b, `branches.${i}`, b._key, {
            removable: async () => {
              if (b._saved) {
                const ok = await confirmDialog(`Remove ${b.id}?`, [
                  h("p", { text: "The engine stops syncing it after the next restart. Its database, triggers and change log are left as they are." }),
                ], "Remove");
                if (!ok) return;
              }
              d.branches.splice(i, 1);
              S.errors = {};
              markDirty();
              render();
            },
          }),
        ),
      );
      det.addEventListener("toggle", () => (det.open ? S.openNodes.add(b._key) : S.openNodes.delete(b._key)));
      return det;
    });
    const branchesSection = h(
      "section",
      { class: "panel" },
      h(
        "div",
        { class: "panel__head" },
        h("h2", { text: `Branches (${d.branches.length})` }),
        h("button", {
          type: "button",
          class: "btn",
          text: "Add branch",
          onclick: () => {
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
          },
        }),
      ),
      d.branches.length
        ? h("div", {}, branchItems)
        : h("div", { class: "empty" }, h("p", { text: "No branches." }), h("p", { class: "muted", text: "Each branch gets its own pair of workers: hub to branch, and branch to hub." })),
    );
    return [head, hubSection, branchesSection];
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

  function renderTables() {
    const d = S.draft;
    const head = h(
      "div",
      { class: "page-head" },
      h("div", {}, h("h1", { text: "Tables" }), h("p", { text: "Only these tables are synced. Each needs a primary key; a column named updated_at lets the newer row win." })),
      d.hub ? h("button", { type: "button", class: "btn", text: "Reload from hub", "aria-busy": S.hubTables?.busy ? "true" : null, disabled: S.hubTables?.busy, onclick: loadHubTables }) : null,
    );
    if (!d.hub)
      return [head, h("section", { class: "panel empty" }, h("p", { text: "No hub yet." }), h("p", { class: "muted", text: "Tables are picked from the hub database." }), h("a", { class: "btn", href: "#/cluster", text: "Set up the hub" }))];
    if (!S.hubTables) {
      queueMicrotask(loadHubTables);
      return [head, h("section", { class: "panel" }, h("span", { class: "skeleton skeleton--w60" }))];
    }
    const res = S.hubTables.result;
    const chosen = new Map(d.tables.map((t) => [t.name, t]));
    const tablesErr = Object.entries(S.errors).filter(([p]) => p.startsWith("tables"));

    let picker;
    if (S.hubTables.busy || !res) picker = h("section", { class: "panel" }, ...[60, 80, 40].map((w) => h("p", {}, h("span", { class: `skeleton skeleton--w${w}` }))));
    else if (!res.ok)
      picker = h(
        "section",
        { class: "panel stack-sm" },
        h("h2", { text: "Cannot read the hub's tables" }),
        h("p", { class: "probe probe--bad", text: res.error }),
        h("p", { class: "muted", text: "Fix the hub connection on Cluster. The tables already chosen stay as they are." }),
      );
    else if (!res.tables.length)
      picker = h("section", { class: "panel empty" }, h("p", { text: "The hub database has no tables." }), h("p", { class: "muted", text: "Create the application's tables on the hub first, then reload." }));
    else {
      const rows = res.tables.map((t) => {
        const sel = chosen.get(t.name);
        const noPk = !t.pk.length;
        const id = `t-${t.name}`;
        const colsDetail = sel
          ? h(
              "details",
              {},
              h("summary", { class: "small muted", text: sel.columns ? `${sel.columns.length} of ${t.columns.length} columns` : `All ${t.columns.length} columns` }),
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
                    h("span", { class: "measured", text: c }),
                  );
                }),
              ),
            )
          : null;
        return h(
          "tr",
          {},
          h(
            "td",
            {},
            h("label", { class: "check", for: id }, h("input", {
              id,
              type: "checkbox",
              checked: Boolean(sel),
              disabled: noPk && !sel,
              onchange: (e) => {
                if (e.target.checked) d.tables.push({ name: t.name, columns: null });
                else d.tables = d.tables.filter((x) => x.name !== t.name);
                S.errors = Object.fromEntries(Object.entries(S.errors).filter(([p]) => !p.startsWith("tables")));
                markDirty();
                render();
              },
            }), h("span", { class: "visually-hidden", text: `Sync ${t.name}` })),
          ),
          h("td", {}, h("span", { class: "measured", text: t.name }), colsDetail),
          h("td", {}, noPk ? h("span", { class: "chip chip--bad", text: "No primary key" }) : h("span", { class: "measured", text: t.pk.join(", ") })),
          h("td", { class: "num measured", text: String(t.columns.length) }),
          h("td", {}, t.columns.includes("updated_at") ? h("span", { class: "chip chip--cool", text: "updated_at" }) : h("span", { class: "muted small", text: "none" })),
        );
      });
      const missing = d.tables.filter((t) => !res.tables.some((x) => x.name === t.name));
      picker = [
        h(
          "section",
          { class: "panel" },
          h("div", { class: "panel__head" }, h("h2", { text: `${d.tables.length} of ${res.tables.length} tables synced` })),
          h(
            "div",
            { class: "table-wrap picker" },
            h(
              "table",
              {},
              h("thead", {}, h("tr", {}, h("th", { scope: "col", text: "Sync" }), h("th", { scope: "col", text: "Table" }), h("th", { scope: "col", text: "Primary key" }), h("th", { scope: "col", class: "num", text: "Columns" }), h("th", { scope: "col", text: "Newer row wins by" }))),
              h("tbody", {}, rows),
            ),
          ),
        ),
        missing.length
          ? h(
              "section",
              { class: "panel stack-sm" },
              h("h2", { text: "Chosen but not on the hub" }),
              h("p", { class: "muted", text: "These names are in the configuration but the hub has no such table. Remove them or create the table." }),
              missing.map((t) =>
                h("div", { class: "row" }, h("span", { class: "measured", text: t.name }), h("button", { type: "button", class: "btn btn--danger", text: "Remove", onclick: () => ((d.tables = d.tables.filter((x) => x !== t)), markDirty(), render()) })),
              ),
            )
          : null,
      ];
    }
    return [
      head,
      tablesErr.length ? h("div", { class: "banner banner--bad", role: "alert" }, h("p", { text: tablesErr.map(([, m]) => m).join(" ") })) : null,
      picker,
    ];
  }

  /* ---------------------------------------------------------------- */
  /* Settings                                                          */
  /* ---------------------------------------------------------------- */

  function settingField(s) {
    const d = S.draft.settings;
    const id = `s-${s.key}`;
    const path = `settings.${s.key}`;
    const err = errFor(path);
    const help = [s.help, `Default ${s.type === "bool" ? (s.def ? "on" : "off") : s.def === "" ? "empty" : s.def}${s.unit ? ` ${s.unit}` : ""}.`].filter(Boolean).join(" ");
    if (s.type === "bool")
      return h(
        "div",
        { class: "field" },
        h("span", { class: "field__label", text: s.label }),
        checkbox({ id, label: d[s.key] ? "On" : "Off", obj: d, key: s.key, onchange: (e) => (e.target.nextSibling.textContent = e.target.checked ? "On" : "Off") }),
        h("p", { class: "field__help", text: help }),
      );
    if (s.type === "enum")
      return h(
        "div",
        { class: "field" },
        h("label", { for: id, text: s.label }),
        h("select", { id, class: "input", "data-path": path, onchange: (e) => ((d[s.key] = e.target.value), markDirty()) }, s.options.map((o) => h("option", { value: o, selected: d[s.key] === o, text: o }))),
        h("p", { class: `field__help${err ? " is-error" : ""}`, text: err || help }),
      );
    const f = bound({
      id,
      label: s.label,
      obj: d,
      key: s.key,
      path,
      type: s.type === "int" ? "number" : s.type === "url" ? "url" : "text",
      help,
      attrs: s.type === "int" ? { inputmode: "numeric", min: s.min, max: s.max, step: 1 } : { spellcheck: "false", autocomplete: "off" },
    });
    if (s.unit) {
      const input = f.querySelector("input");
      const wrap = h("div", { class: "with-unit" });
      input.before(wrap);
      wrap.append(input, h("span", { class: "unit", text: s.unit }));
    }
    return f;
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
      rows: 6,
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

    return [
      h("div", { class: "page-head" }, h("div", {}, h("h1", { text: "Settings" }), h("p", { text: "Engine settings take effect after a restart. Sign-in and the API key change at once." }))),
      ...groups.map((g) => h("section", { class: "panel" }, h("fieldset", { class: "stack" }, h("legend", { text: g.name }), h("div", { class: "grid-form" }, g.items.map(settingField))))),
      h("section", { class: "panel" }, h("fieldset", { class: "stack" }, h("legend", { text: "Repair rules" }), h("div", { class: "field" }, h("label", { for: "rules", text: "Rules (JSON)" }), rules, rulesHelp))),
      apiKeyPanel(),
      passwordPanel(),
    ];
  }

  function apiKeyPanel() {
    const shown = S.newApiKey
      ? h("div", { class: "stack-sm" }, h("p", { text: "New key. Copy it now if anything outside this server uses it; it is not shown again." }), h("pre", { class: "log", text: S.newApiKey }))
      : null;
    return h(
      "section",
      { class: "panel stack-sm" },
      h("h2", { text: "API key" }),
      h("p", { class: "muted" }, "Scripts send it as ", h("code", { text: "x-api-key" }), " to ", h("code", { text: "GET /health" }), ". The scripts in scripts/ read it from the config file. ", S.cfg?.hasApiKey ? ["Current key ends ", h("span", { class: "measured", text: S.cfg.apiKeyHint }), "."] : "No key yet: saving the configuration creates one."),
      h("div", { class: "row" }, h("button", {
        type: "button",
        class: "btn",
        text: "Generate a new key",
        disabled: !S.cfg,
        onclick: async (e) => {
          const ok = await confirmDialog("Generate a new API key?", [h("p", { text: "The old key stops working at once. Anything outside this server that calls /health needs the new one." })], "Generate");
          if (!ok) return;
          const btn = e.currentTarget;
          btn.disabled = true;
          try {
            const r = await api("POST", "/api/api-key", {});
            S.newApiKey = r.apiKey;
            await loadConfig();
          } catch (err) {
            S.notice = { kind: "bad", text: err.message };
          }
          render();
        },
      })),
      shown,
    );
  }

  function passwordPanel() {
    const form = h("form", { class: "stack", novalidate: true });
    const msg = h("p", { class: "field__help", role: "status" });
    const btn = h("button", { type: "submit", class: "btn", text: "Change password" });
    form.append(
      h(
        "div",
        { class: "grid-form" },
        field({ id: "pw-current", label: "Current password", type: "password", attrs: { autocomplete: "current-password" } }),
        field({ id: "pw-next", label: "New password", type: "password", help: `At least ${S.session.minPassword} characters.`, attrs: { autocomplete: "new-password" } }),
        field({ id: "pw-confirm", label: "Repeat the new password", type: "password", attrs: { autocomplete: "new-password" } }),
      ),
      h("div", { class: "row" }, btn),
      msg,
    );
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const v = (id) => form.querySelector(`#${id}`).value;
      msg.classList.add("is-error");
      if (v("pw-next") !== v("pw-confirm")) return void (msg.textContent = "The new passwords differ.");
      btn.disabled = true;
      btn.setAttribute("aria-busy", "true");
      try {
        await api("POST", "/api/password", { current: v("pw-current"), next: v("pw-next") });
        form.reset();
        msg.classList.remove("is-error");
        msg.textContent = "Password changed. Other browsers are signed out.";
      } catch (err) {
        msg.textContent = err.message;
        form.querySelector(err.data?.field === "current" ? "#pw-current" : "#pw-next").focus();
      } finally {
        btn.disabled = false;
        btn.removeAttribute("aria-busy");
      }
    });
    return h("section", { class: "panel stack-sm" }, h("h2", { text: "Admin password" }), form);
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
    { id: "ping", title: "Ping every node", text: "Opens a connection to the hub and each branch and reports the round trip." },
    { id: "verify", title: "Parity check", text: "Compares every row of every synced table between the hub and each branch. Read-only.", opts: () => [optSelect("verify", "branch", "Branch", branchChoices("All branches")), optCheck("verify", "keysOnly", "Compare keys only (faster)")] },
    { id: "triggers-verify", title: "Verify triggers", text: "Checks each synced table has its change-capture triggers, with this node's current token.", opts: () => [optSelect("triggers-verify", "node", "Node", nodeChoices())] },
    {
      id: "triggers-install",
      title: "Install triggers",
      text: "Creates or replaces the change-capture triggers. On MySQL, writes made while a table's triggers are replaced are not logged: run it while the application is quiet.",
      writes: true,
      opts: () => [optSelect("triggers-install", "node", "Node", nodeChoices()), optSelect("triggers-install", "table", "Table", [["", "All synced tables"], ...(S.cfg?.tables || []).map((t) => [t.name, t.name])])],
    },
    {
      id: "repair",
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
    { id: "prune", title: "Prune change log", text: "Deletes old log events every node has already applied. A dry run counts them.", writes: "apply", opts: () => [optCheck("prune", "apply", "Apply (not a dry run)")] },
    { id: "verify-fk", title: "Compare foreign keys", text: "Checks every node has the same foreign keys. MySQL only." },
    { id: "verify-fk-orphans", title: "Find FK orphans", text: "Counts rows whose parent row is missing, on every node. MySQL only." },
  ];
  const branchChoices = (all) => [["", all], ...(S.cfg?.branches || []).map((b) => [b.id, b.id])];
  const nodeChoices = () => [["", "All nodes"], ...[S.cfg?.hub, ...(S.cfg?.branches || [])].filter(Boolean).map((n) => [n.id, n.id])];

  async function runAction(a, btn) {
    const opts = { ...(OPT[a.id] || {}) };
    const writes = a.writes === true || (a.writes === "apply" && opts.apply === true);
    if (writes) {
      const ok = await confirmDialog(`${a.title}?`, [h("p", { text: a.text }), S.dirty ? h("p", { class: "muted", text: "It uses the saved configuration, not your unsaved changes." }) : null], "Run");
      if (!ok) return;
    }
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    try {
      S.job = await api("POST", "/api/jobs", { action: a.id, options: opts });
      pollJob();
    } catch (err) {
      S.notice = { kind: "bad", text: err.message };
    }
    await loadJobs();
    render();
    $("#job-panel")?.scrollIntoView({ block: "nearest" });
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
      }
    };
    S.jobTimer = setTimeout(tick, 500);
  }

  const JOB_CHIP = { running: ["chip--cool", "Running"], ok: ["chip--ok", "Clean"], attention: ["chip--person", "Needs attention"], failed: ["chip--bad", "Failed"] };
  const jobChip = (s) => h("span", { class: `chip ${JOB_CHIP[s]?.[0] || ""}`, text: JOB_CHIP[s]?.[1] || s });

  function renderJobPanel() {
    const panel = $("#job-panel");
    if (!panel) return;
    const j = S.job;
    if (!j) {
      panel.replaceChildren(h("h2", { text: "Output" }), h("p", { class: "muted", text: "Run an action to see its output here." }));
      return;
    }
    const log = $("#job-log");
    const stick = log && log.scrollTop + log.clientHeight >= log.scrollHeight - 24;
    const newLog = h("pre", { class: "log", id: "job-log", tabindex: 0, "aria-label": "Job output", text: j.output });
    panel.replaceChildren(
      h("div", { class: "panel__head" }, h("h2", { text: j.label }), jobChip(j.status)),
      h("p", { class: "small muted" }, h("code", { text: `node ${j.argv.join(" ")}` }), " started ", h("span", { class: "time", text: fmtTime(j.startedAt) }), `, ${j.status === "running" ? "running for" : "took"} ${fmtDuration(j.startedAt, j.endedAt)}${j.exitCode !== null ? `, exit ${j.exitCode}` : ""}.`),
      newLog,
      ...(j.truncated ? [h("p", { class: "small muted", text: "Output was cut at 2 MB." })] : []),
    );
    if (stick || !log) newLog.scrollTop = newLog.scrollHeight;
    document.querySelectorAll("[data-run]").forEach((b) => {
      b.disabled = j.status === "running";
    });
  }

  function renderMaintenance() {
    if (!S.jobsLoaded) {
      S.jobsLoaded = true;
      loadJobs().then(() => route() === "maintenance" && render());
    }
    const running = S.job?.status === "running";
    const list = h(
      "section",
      { class: "panels actions-list" },
      ACTION_INFO.map((a) => {
        const btn = h("button", { type: "button", class: "btn", "data-run": a.id, text: "Run", disabled: running || !S.cfg?.hub, onclick: (e) => runAction(a, e.currentTarget) });
        return h("div", {}, h("div", { class: "stack-sm" }, h("h3", { text: a.title }), h("p", { class: "muted small", text: a.text })), btn, a.opts ? h("div", { class: "action__opts" }, a.opts()) : null);
      }),
    );
    const history = S.jobs.length
      ? h(
          "section",
          { class: "panel" },
          h("h2", { text: "Recent runs" }),
          h(
            "div",
            { class: "table-wrap" },
            h(
              "table",
              {},
              h("thead", {}, h("tr", {}, h("th", { scope: "col", text: "Started" }), h("th", { scope: "col", text: "Command" }), h("th", { scope: "col", text: "Result" }), h("th", { scope: "col" }, h("span", { class: "visually-hidden", text: "Open" })))),
              h(
                "tbody",
                {},
                S.jobs.map((j) =>
                  h(
                    "tr",
                    {},
                    h("td", { class: "time", text: fmtTime(j.startedAt) }),
                    h("td", {}, h("code", { text: j.argv.join(" ") })),
                    h("td", {}, jobChip(j.status)),
                    h("td", {}, h("button", {
                      type: "button",
                      class: "btn btn--quiet",
                      text: "Show output",
                      onclick: async () => {
                        S.job = await api("GET", `/api/jobs/${j.id}`);
                        if (S.job.status === "running") pollJob();
                        render();
                      },
                    })),
                  ),
                ),
              ),
            ),
          ),
        )
      : null;
    const out = [
      h("div", { class: "page-head" }, h("div", {}, h("h1", { text: "Maintenance" }), h("p", { text: "Runs the command-line tools on this server, one at a time, with the saved configuration." }))),
      !S.cfg?.hub ? h("div", { class: "banner" }, h("p", { text: "Set up the hub on Cluster before running anything." })) : null,
      list,
      h("section", { class: "panel stack-sm", id: "job-panel" }),
      history,
    ];
    queueMicrotask(renderJobPanel);
    return out;
  }

  /* ---------------------------------------------------------------- */
  /* Dialog                                                            */
  /* ---------------------------------------------------------------- */

  function confirmDialog(title, body, okText) {
    const dlg = $("#confirm");
    $("#confirm-title").textContent = title;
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
    renderTopbar();
    renderBanners();
    renderSavebar();
    if (!S.draft) S.draft = draftFrom(S.cfg);
    const active = document.activeElement?.id;
    $("#main").replaceChildren(...PAGES[route()]().flat().filter(Boolean));
    if (active && document.getElementById(active) && active !== "main") document.getElementById(active).focus();
  }

  /** Status poll: refresh only what changes by itself, never the forms. */
  function renderLive() {
    renderTopbar();
    renderBanners();
    if (route() === "overview") {
      const scrollY = window.scrollY;
      render();
      window.scrollTo(0, scrollY);
    }
  }

  window.addEventListener("hashchange", () => {
    window.scrollTo(0, 0);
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

  boot();
})();
