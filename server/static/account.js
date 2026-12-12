// The Mosaipy dashboard: screens, mini apps, AI (MCP) and account. No libraries: elements
// built by hand, text always through textContent (never HTML from outside).
"use strict";
(function () {
  const DATA = JSON.parse(document.getElementById("data").textContent);
  const T = DATA.texts;
  const root = document.getElementById("root");
  const LANG_NAMES = { en: "English", it: "Italiano", es: "Español", fr: "Français", de: "Deutsch" };

  // ---------------------------------------------------------------- helpers

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "class") el.className = v;
      else if (k === "value") el.value = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return el;
  }
  const fmt = (s, v) => String(s).replace(/\{(\w+)\}/g, (_, k) => (v && v[k] != null ? v[k] : ""));

  // The store buttons for the phone app (links from the server's app-link.json): drawn with
  // currentColor, so they follow the light or dark theme.
  const STORE_ICONS = {
    ios: "M16.37 12.6c-.02-2.4 1.96-3.56 2.05-3.62-1.12-1.64-2.86-1.86-3.48-1.89-1.48-.15-2.89.87-3.64.87-.75 0-1.9-.85-3.13-.83-1.61.02-3.09.94-3.92 2.38-1.67 2.9-.43 7.2 1.2 9.55.8 1.15 1.75 2.44 2.99 2.4 1.2-.05 1.65-.78 3.1-.78 1.45 0 1.86.78 3.12.75 1.29-.02 2.11-1.17 2.9-2.33.91-1.34 1.29-2.63 1.31-2.7-.03-.01-2.51-.96-2.5-3.8zM14 5.55c.66-.8 1.1-1.91.98-3.02-.95.04-2.1.63-2.78 1.43-.61.7-1.15 1.83-1 2.91 1.06.08 2.14-.54 2.8-1.32z",
    android: "M5 3.4v17.2c0 .8.9 1.3 1.6.9l14.6-8.6c.7-.4.7-1.4 0-1.8L6.6 2.5C5.9 2.1 5 2.6 5 3.4z",
  };
  function storeIcon(kind) {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "store-icon");
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", STORE_ICONS[kind]);
    path.setAttribute("fill", "currentColor");
    svg.append(path);
    return svg;
  }
  function storeButtons() {
    const st = DATA.stores || {};
    const links = [st.ios ? ["ios", st.ios, "App Store"] : null, st.android ? ["android", st.android, "Google Play"] : null].filter(Boolean);
    if (!links.length) return null;
    return h("div", { class: "stores" }, links.map(([k, url, label]) => h("a", { class: "store-btn", href: url, target: "_blank", rel: "noopener" }, storeIcon(k), label)));
  }
  function ago(t) {
    if (!t) return "";
    const s = Math.max(0, Date.now() / 1000 - t);
    if (s < 60) return T.justNow;
    if (s < 3600) return fmt(T.minutesAgo, { n: Math.floor(s / 60) });
    if (s < 86400) return fmt(T.hoursAgo, { n: Math.floor(s / 3600) });
    return fmt(T.daysAgo, { n: Math.floor(s / 86400) });
  }
  function duration(s) {
    const a = Math.abs(s);
    if (a < 120) return `${Math.round(s)} s`;
    if (a < 7200) return `${Math.round(s / 60)} min`;
    if (a < 172800) return `${Math.round(s / 3600)} h`;
    return `${Math.round(s / 86400)} d`;
  }

  class ApiError extends Error {
    constructor(status, message, data) {
      super(message);
      this.status = status;
      this.data = data || {};
    }
  }
  async function api(method, path, body) {
    let r;
    try {
      r = await fetch(path, {
        method,
        credentials: "same-origin",
        headers: { "x-requested-with": "mosaipy", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new ApiError(0, T.offlineRetry);
    }
    const data = await r.json().catch(() => ({}));
    if (r.status === 401 && path.startsWith("/api/")) {
      state.user = null;
      render();
    }
    if (!r.ok) throw new ApiError(r.status, data.error || T.error, data);
    return data;
  }

  /** Runs `fn`; if the server asks for confirmation, sends a code, asks for it and retries. */
  async function withReauth(fn) {
    try {
      return await fn();
    } catch (e) {
      if (!(e.status === 403 && e.data.reauth)) throw e;
      const r = await api("POST", "/api/reauth/code", { lang: DATA.lang });
      for (;;) {
        const v = await ask({ title: T.confirmTitle, text: fmt(T.confirmText, { email: r.email }), fields: [{ name: "code", label: T.codeLabel, inputmode: "numeric", max: 9 }], confirm: T.enter });
        if (!v) return null;
        try {
          await api("POST", "/api/reauth", { code: v.code });
          break;
        } catch (err) {
          if (err.status !== 401) throw err;
          toast(T.wrongCode);
        }
      }
      return await fn();
    }
  }

  let toastTimer = 0;
  function toast(text) {
    document.querySelectorAll(".toast").forEach((x) => x.remove());
    const t = h("div", { class: "toast", role: "status" }, text);
    document.body.append(t);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.remove(), 3500);
  }

  /** A dialog with optional fields; resolves to the values (object) or null if cancelled. */
  function ask({ title, text, fields = [], confirm = T.save, danger = false }) {
    return new Promise((done) => {
      const inputs = {};
      const close = (v) => {
        backdrop.remove();
        document.removeEventListener("keydown", onKey);
        done(v);
      };
      const onKey = (e) => e.key === "Escape" && close(null);
      const form = h(
        "form",
        {
          onsubmit: (e) => {
            e.preventDefault();
            const v = {};
            for (const [k, el] of Object.entries(inputs)) v[k] = el.value;
            close(v);
          },
        },
        h("h3", {}, title),
        text ? h("p", { class: "note" }, text) : null,
        fields.map((f) => {
          inputs[f.name] = h("input", { value: f.value || "", type: f.type || "text", inputmode: f.inputmode, maxlength: f.max, autocomplete: "off", placeholder: f.placeholder || "" });
          return [f.label ? h("label", {}, f.label) : null, inputs[f.name]];
        }),
        h(
          "div",
          { class: "actions" },
          h("button", { type: "button", onclick: () => close(null) }, T.cancel),
          h("button", { type: "submit", class: danger ? "primary danger-filled" : "primary" }, confirm),
        ),
      );
      const backdrop = h("div", { class: "dialog-backdrop", onclick: (e) => e.target === backdrop && close(null) }, h("div", { class: "dialog", role: "dialog", "aria-modal": "true" }, form));
      document.body.append(backdrop);
      document.addEventListener("keydown", onKey);
      setTimeout(() => (Object.values(inputs)[0] || form.querySelector("button[type=submit]")).focus(), 0);
    });
  }

  function changeLang(l) {
    try {
      localStorage.setItem("mosaipy.lang", l);
    } catch (e) {}
    const u = new URL(location.href);
    u.searchParams.set("lang", l);
    location.href = u.toString();
  }
  function langSelect() {
    return h(
      "select",
      { class: "lang-select", "aria-label": T.language, onchange: (e) => changeLang(e.target.value) },
      DATA.langs.map((l) => h("option", { value: l, selected: l === DATA.lang }, LANG_NAMES[l] || l)),
    );
  }
  // The language chosen last time, if the address does not say one.
  try {
    const saved = localStorage.getItem("mosaipy.lang");
    if (saved && saved !== DATA.lang && !new URL(location.href).searchParams.get("lang") && DATA.langs.includes(saved)) changeLang(saved);
  } catch (e) {}

  // ---------------------------------------------------------------- state

  const hashTab = (location.hash.match(/^#(screens|miniapps|ai|account)$/) || [])[1];
  const state = {
    user: undefined, // undefined = don't know yet; null = signed out
    tab: hashTab || "screens",
    screens: null,
    miniapps: null,
    studio: null,
    signIn: { step: "email", email: "", error: "" },
    newKey: null,
    invite: null,
  };
  const pairFromLink = (location.hash.match(/^#pair=([0-9A-Za-z-]{8,9})$/) || [])[1] || null;
  // "Add to my account" on studio.mosaipy.com links here with #studio=<id>.
  const studioFromLink = (location.hash.match(/^#studio=([a-z0-9-]{1,60})$/) || [])[1] || null;
  if (studioFromLink) state.tab = "miniapps";

  async function loadUser() {
    try {
      state.user = await api("GET", "/api/me");
    } catch (e) {
      if (e.status === 401 || e.status === 0) state.user = e.status === 401 ? null : state.user || null;
    }
  }
  async function loadData() {
    if (!state.user) return;
    try {
      const [s, m] = await Promise.all([api("GET", "/api/screens"), api("GET", "/api/miniapps")]);
      state.screens = s.screens;
      state.miniapps = m.miniapps;
      // The library is optional: a server without the Studio catalog answers with none.
      if (!state.studio) state.studio = await api("GET", "/api/studio").then((x) => x.apps || [], () => []);
      document.querySelectorAll(".offline-banner").forEach((x) => x.remove());
    } catch (e) {
      if (e.status === 0 && !document.querySelector(".offline-banner")) document.body.append(h("div", { class: "offline-banner" }, T.offlineRetry));
    }
  }

  // ---------------------------------------------------------------- sign-in

  function signInView() {
    const a = state.signIn;
    const error = h("div", { class: "error", role: "alert" }, a.error || "");
    let input;
    const submit = async (e) => {
      e.preventDefault();
      const button = e.target.querySelector("button[type=submit]");
      button.disabled = true;
      a.error = "";
      try {
        if (a.step === "email") {
          a.email = input.value.trim();
          await api("POST", "/auth/code", { email: a.email, lang: DATA.lang });
          a.step = "code";
        } else {
          await api("POST", "/auth/verify", { email: a.email, code: input.value, client: "web", lang: DATA.lang });
          a.step = "email";
          await start();
          return;
        }
      } catch (err) {
        a.error = err.status === 401 ? T.wrongCode : err.status === 403 && /signups closed/.test(err.message) ? T.signupsClosed : err.message;
      }
      render();
    };
    const form =
      a.step === "email"
        ? h(
            "form",
            { onsubmit: submit },
            h("label", { for: "email" }, T.emailLabel),
            (input = h("input", { id: "email", type: "email", required: true, autocomplete: "email", placeholder: T.emailPlaceholder, value: a.email })),
            error,
            h("button", { type: "submit", class: "primary" }, T.sendCode),
          )
        : h(
            "form",
            { onsubmit: submit },
            h("p", { class: "note" }, fmt(T.codeSent, { email: a.email })),
            h("label", { for: "code" }, T.codeLabel),
            (input = h("input", { id: "code", class: "code-input", inputmode: "numeric", autocomplete: "one-time-code", pattern: "[0-9 ]{8,9}", maxlength: 9, required: true })),
            error,
            h("button", { type: "submit", class: "primary" }, T.enter),
            h(
              "div",
              { class: "row", style: "justify-content:space-between;margin-top:8px" },
              h("button", { type: "button", class: "flat", onclick: () => ((a.step = "email"), (a.error = ""), render()) }, T.changeEmail),
              h(
                "button",
                {
                  type: "button",
                  class: "flat",
                  onclick: async () => {
                    try {
                      await api("POST", "/auth/code", { email: a.email, lang: DATA.lang });
                      toast(fmt(T.codeSent, { email: a.email }));
                    } catch (err) {
                      a.error = err.message;
                      render();
                    }
                  },
                },
                T.resendCode,
              ),
            ),
          );
    setTimeout(() => input.focus(), 0);
    return h(
      "div",
      {},
      h("div", { class: "topbar" }, h("a", { class: "brand", href: "/" }, h("img", { src: "/icon-192.png", alt: "" }), "Mosaipy"), h("span", { class: "spacer" }), langSelect()),
      h("main", { class: "center-card" }, h("h1", {}, T.signIn), h("p", { class: "note" }, T.signInText), form,
        storeButtons() ? h("div", { class: "phone-app" }, h("p", { class: "note" }, T.phoneApp), storeButtons()) : null),
    );
  }

  // ---------------------------------------------------------------- screens

  async function action(fn, message) {
    try {
      await fn();
      if (message) toast(message);
      await loadData();
      render();
    } catch (e) {
      toast(e.message);
    }
  }
  const updateScreen = (s, body, message) => action(() => api("POST", `/api/screens/${s.id}`, body), message);

  // fromLink: the code came in a link (a QR, or a link someone sent). Whoever sends a link with
  // the code of THEIR tablet would get it into this account, and see the mini apps it gets.
  async function addScreen(code, fromLink = false) {
    const v = await ask({
      title: T.addScreen,
      text: fromLink ? T.addScreenFromLink : T.addScreenText,
      confirm: T.add,
      fields: [
        { name: "code", label: T.screenCode, value: code || "", placeholder: "ABCD-EFGH", max: 9 },
        { name: "name", label: T.name, max: 60 },
      ],
    });
    if (!v) return;
    try {
      await api("POST", "/api/screens/pair", { code: v.code, name: v.name || undefined });
    } catch (e) {
      if (!(e.status === 409 && e.data.pending)) return toast(e.message);
      // From another network the tablet asks first: the screen shows up once Accept is tapped.
      toast(fmt(T.confirmOnScreen, { check: e.data.check || "" }));
      const until = Date.now() + 125000;
      const before = state.screens ? state.screens.length : 0;
      const poll = async () => {
        await loadData().catch(() => {});
        render();
        if ((state.screens ? state.screens.length : 0) === before && Date.now() < until) setTimeout(poll, 4000);
      };
      setTimeout(poll, 4000);
      return;
    }
    await loadData();
    render();
  }

  function screenCard(s) {
    const i = s.info || {};
    const device = [i.brand, i.model].filter(Boolean).join(" ");
    const meta = [device, i.android ? `Android ${i.android}` : null, i.appVersion ? `Mosaipy ${i.appVersion}` : null, i.signedOnly ? T.signedOnly : null].filter(Boolean).join(" · ");
    const status = [
      s.online ? T.online : `${T.offline} · ${fmt(T.lastSeen, { t: ago(s.lastSeen) })}`,
      i.battery != null ? `${fmt(T.battery, { n: Math.round(i.battery * 100) })}${i.charging ? ` (${T.charging})` : ""}` : null,
      i.freeStorageMb != null && i.freeStorageMb < 500 ? fmt(T.freeStorage, { n: i.freeStorageMb }) : null,
    ].filter(Boolean).join(" · ");
    const choice = h(
      "select",
      { "aria-label": T.shows, onchange: (e) => updateScreen(s, { miniapp: e.target.value || null }, T.sent) },
      h("option", { value: "" }, `— ${T.nothing} —`),
      (state.miniapps || []).map((m) => h("option", { value: m.id, selected: s.miniapp && s.miniapp.id === m.id }, `${m.name} (${fmt(T.version, { n: m.version })})`)),
    );
    return h(
      "article",
      { class: "card" },
      h("div", { class: "row" }, h("span", { class: `dot${s.online ? " on" : ""}`, title: s.online ? T.online : T.offline }), h("h3", {}, s.name)),
      h("div", { class: "meta" }, status),
      meta ? h("div", { class: "meta" }, meta) : null,
      i.safeMode ? h("div", { class: "alert warn" }, T.safeMode) : null,
      i.error ? h("div", { class: "alert" }, i.error) : null,
      i.clockOffset && Math.abs(i.clockOffset) > 300 ? h("div", { class: "alert warn" }, fmt(T.clockOffset, { n: duration(i.clockOffset) })) : null,
      h("div", { class: "field-row" }, h("span", { class: "note" }, T.shows), choice),
      h(
        "div",
        { class: "actions" },
        h("button", { onclick: () => updateScreen(s, { command: "reload" }, T.sent) }, T.reload),
        h("button", { onclick: () => updateScreen(s, { command: "restart" }, T.sent) }, T.restart),
        h("button", { onclick: () => updateScreen(s, { command: "update" }, T.sent) }, T.updateApp),
        h(
          "button",
          {
            onclick: async () => {
              const v = await ask({ title: T.rename, fields: [{ name: "name", label: T.name, value: s.name, max: 60 }] });
              if (v) updateScreen(s, { name: v.name });
            },
          },
          T.rename,
        ),
        h(
          "button",
          {
            onclick: async () => {
              const v = await ask({ title: T.pin, text: T.pinText, fields: [{ name: "pin", type: "password", inputmode: "numeric", max: 8 }] });
              if (v) updateScreen(s, { pin: v.pin || null });
            },
          },
          T.pin,
        ),
        h(
          "button",
          {
            class: "danger",
            onclick: async () => {
              const v = await ask({ title: T.unpair, text: fmt(T.confirmUnpair, { name: s.name }), confirm: T.unpair, danger: true });
              if (v) action(() => api("DELETE", `/api/screens/${s.id}`));
            },
          },
          T.unpair,
        ),
      ),
    );
  }

  function screensView() {
    const list = state.screens;
    return h(
      "section",
      {},
      h("div", { class: "section-head" }, h("h2", {}, T.screens), h("button", { class: "primary", onclick: () => addScreen() }, `+ ${T.addScreen}`)),
      list === null ? h("p", { class: "empty" }, "…") : !list.length ? h("p", { class: "empty" }, T.noScreens) : h("div", { class: "grid" }, list.map(screenCard)),
    );
  }

  // ---------------------------------------------------------------- mini apps

  function addStudio(app) {
    action(() => api("POST", `/api/studio/${app.id}/add`), T.studioAddedLong);
  }

  function studioView() {
    const apps = state.studio || [];
    if (!apps.length) return null;
    const mine = new Set((state.miniapps || []).map((m) => m.name));
    return h(
      "section",
      { class: "studio" },
      h("div", { class: "section-head" }, h("h2", {}, T.studio), DATA.studio ? h("a", { href: DATA.studio, target: "_blank", rel: "noopener" }, `${T.studioAll} ↗`) : null),
      h("p", { class: "meta" }, T.studioIntro),
      h(
        "div",
        { class: "studio-grid" },
        apps.map((a) =>
          h(
            "div",
            { class: "studio-card" },
            a.screenshots && a.screenshots[0] ? h("img", { src: a.screenshots[0], alt: "", loading: "lazy" }) : h("div", { class: "studio-noshot" }),
            h(
              "div",
              { class: "studio-body" },
              h("strong", {}, a.name),
              h("p", {}, a.description),
              mine.has(a.name) ? h("span", { class: "studio-added" }, `✓ ${T.studioAdded}`) : h("button", { class: "primary", onclick: () => addStudio(a) }, T.studioAdd),
            ),
          ),
        ),
      ),
    );
  }

  function miniappsView() {
    const list = state.miniapps;
    return h(
      "div",
      {},
      miniappsList(list),
      studioView(),
    );
  }

  function miniappsList(list) {
    return h(
      "section",
      {},
      h("div", { class: "section-head" }, h("h2", {}, T.miniapps)),
      list === null
        ? h("p", { class: "empty" }, "…")
        : !list.length
          ? h("p", { class: "empty" }, T.noMiniapps)
          : h(
              "div",
              { class: "card" },
              h(
                "ul",
                { class: "list" },
                list.map((m) =>
                  h(
                    "li",
                    {},
                    h("div", { class: "grow" }, h("strong", {}, m.name), h("div", { class: "meta" }, [fmt(T.version, { n: m.version }), `${(m.size / 1024).toFixed(1)} KB`, ago(m.updatedAt), m.screens === 1 ? T.usedBy1 : fmt(T.usedBy, { n: m.screens })].join(" · "))),
                    h(
                      "button",
                      {
                        class: "danger",
                        onclick: async () => {
                          const v = await ask({ title: T.delete, text: fmt(T.confirmDelete, { name: m.name }), confirm: T.delete, danger: true });
                          if (v) action(() => api("DELETE", `/api/miniapps/${m.id}`));
                        },
                      },
                      T.delete,
                    ),
                  ),
                ),
              ),
            ),
    );
  }

  // ---------------------------------------------------------------- AI

  function copyBlock(text) {
    return h(
      "div",
      { class: "code-block" },
      h("span", {}, text),
      h(
        "button",
        {
          onclick: async (e) => {
            try {
              await navigator.clipboard.writeText(text);
              e.target.textContent = T.copied;
            } catch (err) {}
          },
        },
        T.copy,
      ),
    );
  }

  function aiView() {
    const u = state.user;
    const keys = (u.sessions || []).filter((s) => s.type === "api");
    return h(
      "section",
      {},
      h(
        "div",
        { class: "card section-card" },
        h("h3", {}, T.aiTitle),
        h("p", {}, T.aiText),
        copyBlock(`${location.origin}/mcp`),
        h("p", { class: "note" }, T.aiClaude),
        h("p", { class: "note" }, T.aiOthers),
        h("p", { class: "note" }, T.aiTry),
      ),
      h(
        "div",
        { class: "card section-card" },
        h("div", { class: "section-head" }, h("h3", {}, T.apiKeys), h(
          "button",
          {
            onclick: async () => {
              const v = await ask({ title: T.newApiKey, fields: [{ name: "name", label: T.keyName, value: "API key", max: 60 }], confirm: T.newApiKey });
              if (!v) return;
              try {
                const k = await withReauth(() => api("POST", "/api/tokens", { name: v.name }));
                if (!k) return;
                state.newKey = k.token;
                await loadUser();
                render();
              } catch (e) {
                toast(e.message);
              }
            },
          },
          T.newApiKey,
        )),
        h("p", { class: "note" }, T.apiKeysText),
        state.newKey ? h("div", {}, h("div", { class: "alert warn" }, T.keyCreated), copyBlock(state.newKey)) : null,
        keys.length ? h("ul", { class: "list" }, keys.map(sessionRow)) : null,
      ),
    );
  }

  // ---------------------------------------------------------------- account

  function sessionRow(s) {
    const isThis = s.id === state.user.session;
    return h(
      "li",
      {},
      h("div", { class: "grow" }, h("strong", {}, s.name || (T.sessionTypes[s.type] || s.type)), isThis ? ` (${T.thisDevice})` : "", h("div", { class: "meta" }, [T.sessionTypes[s.type] || s.type, s.lastUsed ? fmt(T.lastUsed, { t: ago(s.lastUsed) }) : null].filter(Boolean).join(" · "))),
      isThis
        ? null
        : h(
            "button",
            {
              onclick: () =>
                action(async () => {
                  await api("DELETE", `/api/sessions/${s.id}`);
                  await loadUser();
                }),
            },
            T.revoke,
          ),
    );
  }

  async function signOut() {
    try {
      await api("POST", "/auth/logout");
    } catch (e) {}
    state.user = null;
    state.screens = state.miniapps = null;
    render();
  }

  function accountView() {
    const u = state.user;
    return h(
      "section",
      {},
      h("div", { class: "card section-card" }, h("h3", {}, T.email), h("p", {}, u.email || "—"), h("button", { onclick: signOut }, T.signOut)),
      h("div", { class: "card section-card" }, h("h3", {}, T.sessions), h("ul", { class: "list" }, (u.sessions || []).filter((s) => s.type !== "api").map(sessionRow))),
      storeButtons() ? h("div", { class: "card section-card" }, h("h3", {}, T.phoneApp), h("p", { class: "note" }, T.phoneAppText), storeButtons()) : null,
      h(
        "div",
        { class: "card section-card" },
        h("h3", {}, T.cli),
        h("p", { class: "note" }, T.cliText),
        state.invite ? [copyBlock(`node tools/mosaipy.mjs join ${state.invite}`), h("p", { class: "note" }, T.inviteExpires)] : null,
        h(
          "button",
          {
            onclick: async () => {
              try {
                const r = await withReauth(() => api("POST", "/api/account/invite"));
                if (!r) return;
                state.invite = r.code;
                render();
              } catch (e) {
                toast(e.message);
              }
            },
          },
          T.generateInvite,
        ),
      ),
      h(
        "div",
        { class: "card section-card" },
        h("h3", {}, T.deleteAccount),
        h("p", { class: "note" }, T.deleteAccountText),
        h(
          "button",
          {
            class: "danger",
            onclick: async () => {
              const v = await ask({ title: T.deleteAccount, text: T.confirmDeleteAccount, fields: [{ name: "confirm", max: 10 }], confirm: T.deleteAccount, danger: true });
              if (!v || v.confirm.trim().toUpperCase() !== "DELETE") return;
              try {
                if (!(await withReauth(() => api("DELETE", "/api/account")))) return;
                state.user = null;
                render();
              } catch (e) {
                toast(e.message);
              }
            },
          },
          T.deleteAccount,
        ),
      ),
    );
  }

  // ---------------------------------------------------------------- render

  const TABS = [
    ["screens", () => T.screens],
    ["miniapps", () => T.miniapps],
    ["ai", () => T.ai],
    ["account", () => T.account],
  ];

  function render() {
    const focused = document.activeElement && document.activeElement.id;
    if (document.querySelector(".dialog-backdrop")) return; // never re-render under a dialog
    root.replaceChildren();
    if (state.user === undefined) return;
    if (!state.user) {
      root.append(signInView());
      return;
    }
    const view = { screens: screensView, miniapps: miniappsView, ai: aiView, account: accountView }[state.tab];
    root.append(
      h(
        "div",
        { class: "topbar" },
        h("a", { class: "brand", href: "/" }, h("img", { src: "/icon-192.png", alt: "" }), "Mosaipy"),
        h("span", { class: "spacer" }),
        langSelect(),
      ),
      h(
        "nav",
        { class: "tabs", role: "tablist" },
        TABS.map(([id, name]) =>
          h(
            "button",
            {
              role: "tab",
              "aria-selected": String(state.tab === id),
              class: state.tab === id ? "active" : "",
              onclick: () => {
                state.tab = id;
                history.replaceState(null, "", `#${id}`);
                render();
              },
            },
            name(),
          ),
        ),
      ),
      view(),
    );
    if (focused) document.getElementById(focused)?.focus();
  }

  async function start() {
    await loadUser();
    render();
    if (state.user) {
      await loadData();
      render();
      if (pairFromLink) {
        history.replaceState(null, "", "#screens");
        addScreen(pairFromLink, true);
      }
      if (studioFromLink) {
        history.replaceState(null, "", "#miniapps");
        const app = (state.studio || []).find((a) => a.id === studioFromLink);
        if (app && (await ask({ title: T.studio, text: fmt(T.studioConfirm, { name: app.name }), confirm: T.studioAdd }))) addStudio(app);
      }
    }
  }

  // Every 15 seconds, only while the page is visible.
  setInterval(async () => {
    if (document.hidden || !state.user || state.tab === "account") return;
    // While choosing from a dropdown or typing, don't re-render.
    const active = document.activeElement;
    if (active && (active.tagName === "SELECT" || active.tagName === "INPUT")) return;
    await loadData();
    render();
  }, 15000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.user) loadData().then(render);
  });

  start();
})();
