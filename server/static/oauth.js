// The "Connect to Mosaipy" page for MCP clients: email sign-in (if needed), then Allow /
// Deny. The consent is sent with fetch and the dashboard header, not with a form: another
// site cannot submit it on your behalf.
"use strict";
(function () {
  const D = JSON.parse(document.getElementById("data").textContent);
  const T = D.texts;
  const root = document.getElementById("root");
  const fmt = (s, v) => String(s).replace(/\{(\w+)\}/g, (_, k) => (v && v[k] != null ? v[k] : ""));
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
  async function call(method, path, body) {
    const r = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: { "x-requested-with": "mosaipy", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(d.error || T.error), { status: r.status });
    return d;
  }

  // step: "?" (loading), "email", "code", "consent", "confirm" (reauth before consenting)
  const state = { step: "?", email: "", error: "", user: null, allowAfterConfirm: false };

  function consentView() {
    const decide = async (allow) => {
      root.querySelectorAll("button").forEach((b) => (b.disabled = true));
      try {
        const r = await call("POST", "/oauth/approve", { ...D.p, allow });
        location.href = r.redirect;
      } catch (e) {
        // Old session: first a new code by email, then try again.
        if (e.status === 403) {
          try {
            const r = await call("POST", "/api/reauth/code", { lang: D.lang });
            state.email = r.email;
            state.step = "confirm";
            state.allowAfterConfirm = allow;
          } catch (e2) {
            state.error = e2.message;
          }
        } else state.error = e.message;
        render();
      }
    };
    return [
      h("p", {}, fmt(T.connectText, { client: D.client })),
      h("p", { class: "note" }, h("span", { class: "badge" }, T.unverifiedApp)),
      D.impostor ? h("div", { class: "alert warn", role: "alert" }, fmt(D.impostor === "Mosaipy" ? T.impostorSelf : D.impostor === "letters" ? T.impostorLetters : T.impostor, { client: D.client, brand: D.impostor, host: D.host })) : null,
      state.user && state.user.email ? h("p", { class: "note" }, state.user.email) : null,
      h("p", {}, h("strong", {}, fmt(T.connectRedirect, { host: D.host }))),
      state.error ? h("div", { class: "error", role: "alert" }, state.error) : null,
      h("div", { class: "actions" }, h("button", { onclick: () => decide(false) }, T.deny), h("button", { class: "primary", onclick: () => decide(true) }, T.allow)),
    ];
  }

  function signInView() {
    let input;
    const submit = async (e) => {
      e.preventDefault();
      state.error = "";
      try {
        if (state.step === "email") {
          state.email = input.value.trim();
          await call("POST", "/auth/code", { email: state.email, lang: D.lang });
          state.step = "code";
        } else {
          await call("POST", "/auth/verify", { email: state.email, code: input.value, client: "web" });
          state.user = await call("GET", "/api/me");
          state.step = "consent";
        }
      } catch (err) {
        state.error = err.status === 401 ? T.wrongCode : err.message;
      }
      render();
    };
    setTimeout(() => input && input.focus(), 0);
    return h(
      "form",
      { onsubmit: submit, class: "left" },
      h("p", { class: "note" }, state.step === "email" ? T.signInText : fmt(T.codeSent, { email: state.email })),
      h("label", { for: "field" }, state.step === "email" ? T.emailLabel : T.codeLabel),
      (input =
        state.step === "email"
          ? h("input", { id: "field", type: "email", required: true, autocomplete: "email", placeholder: T.emailPlaceholder, value: state.email })
          : h("input", { id: "field", class: "code-input", inputmode: "numeric", autocomplete: "one-time-code", maxlength: 9, required: true })),
      state.error ? h("div", { class: "error", role: "alert" }, state.error) : null,
      h("button", { type: "submit", class: "primary" }, state.step === "email" ? T.sendCode : T.enter),
    );
  }

  function confirmView() {
    let input;
    setTimeout(() => input && input.focus(), 0);
    return h(
      "form",
      {
        class: "left",
        onsubmit: async (e) => {
          e.preventDefault();
          state.error = "";
          try {
            await call("POST", "/api/reauth", { code: input.value });
            state.step = "consent";
            const r = await call("POST", "/oauth/approve", { ...D.p, allow: state.allowAfterConfirm });
            location.href = r.redirect;
            return;
          } catch (err) {
            state.error = err.status === 401 ? T.wrongCode : err.message;
          }
          render();
        },
      },
      h("p", { class: "note" }, fmt(T.confirmText, { email: state.email })),
      h("label", { for: "field" }, T.codeLabel),
      (input = h("input", { id: "field", class: "code-input", inputmode: "numeric", autocomplete: "one-time-code", maxlength: 9, required: true })),
      state.error ? h("div", { class: "error", role: "alert" }, state.error) : null,
      h("button", { type: "submit", class: "primary" }, T.allow),
    );
  }

  function render() {
    root.replaceChildren();
    if (state.step === "?") return;
    if (state.step === "consent") root.append(...consentView().filter(Boolean));
    else if (state.step === "confirm") root.append(confirmView());
    else root.append(signInView());
  }

  call("GET", "/api/me")
    .then((u) => {
      state.user = u;
      state.step = "consent";
    })
    .catch(() => {
      state.step = "email";
    })
    .then(render);
})();
