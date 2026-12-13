// Tests of the dashboard, email sign-in, the session APIs, OAuth and MCP, against a local
// server started by the test (see helpers.mjs).
//
//   node --test --test-concurrency=1 'test/server/*.test.mjs'

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { startServer, codeFromLog, client, rawRequest, keyAccount, fakeScreen } from "./helpers.mjs";

let server, request, BASE;
before(async () => {
  server = await startServer();
  BASE = server.base;
  request = client(BASE);
});
after(() => server.stop());

const email = `test-${randomBytes(4).toString("hex")}@example.com`;
let cookie = "";
let appToken = "";
const web = () => ({ cookie, "x-requested-with": "mosaipy" });
/** Makes every session look old: the next sensitive action needs a new code. */
function ageSessions() {
  const db = new DatabaseSync(server.dbFile());
  db.prepare("UPDATE sessions SET created = created - 3600").run();
  db.close();
}

async function signIn(address, clientType) {
  assert.equal((await request("POST", "/auth/code", { body: { email: address, lang: "en" } })).status, 200);
  const code = await codeFromLog(server, address);
  return request("POST", "/auth/verify", { body: { email: address, code, client: clientType, device: "test" } });
}

test("invalid email and wrong code", async () => {
  const bad = await request("POST", "/auth/code", { body: { email: "nope" } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error, "invalid email address");
  await request("POST", "/auth/code", { body: { email } });
  const r = await request("POST", "/auth/verify", { body: { email, code: "00000000", client: "web" } });
  assert.equal(r.status, 401);
});

test("web sign-in: HttpOnly cookie, useless without the dashboard header", async () => {
  const r = await signIn(email, "web");
  assert.equal(r.status, 200);
  assert.equal(r.data.account.email, email);
  const sc = r.headers.get("set-cookie");
  assert.match(sc, /mps=mps_[\w-]+/);
  assert.match(sc, /HttpOnly/);
  assert.match(sc, /SameSite=Lax/);
  cookie = sc.split(";")[0];
  assert.equal((await request("GET", "/api/me", { headers: { cookie } })).status, 401, "CSRF: x-requested-with is required");
  const me = await request("GET", "/api/me", { headers: web() });
  assert.equal(me.status, 200);
  assert.equal(me.data.email, email);
  assert.equal(typeof me.data.created, "number");
  assert.equal(me.data.screens, 0);
  assert.ok(me.data.sessions.every((s) => "lastUsed" in s && "type" in s && "created" in s));
});

test("the dashboard cookie is renewed with use, at most once a day", async () => {
  const r = await signIn(`slide-${randomBytes(3).toString("hex")}@example.com`, "web");
  const c = r.headers.get("set-cookie").split(";")[0];
  const h = { cookie: c, "x-requested-with": "mosaipy" };
  // Used a minute ago: no new cookie on every call.
  const fresh = await request("GET", "/api/me", { headers: h });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get("set-cookie"), null);
  // Last used two days ago: the browser gets the same cookie again, for 30 more days.
  const db = new DatabaseSync(server.dbFile());
  db.prepare("UPDATE sessions SET last_used = last_used - 2 * 86400 WHERE type = 'web'").run();
  db.close();
  const old = await request("GET", "/api/me", { headers: h });
  assert.equal(old.status, 200);
  const sc = old.headers.get("set-cookie");
  assert.equal(sc && sc.split(";")[0], c);
  assert.match(sc, /Max-Age=2592000/);
  assert.match(sc, /HttpOnly/);
});

test("production cookie name is __Host-mps, Secure", async () => {
  // Any non-local Host header gets the hardened cookie.
  await request("POST", "/auth/code", { body: { email } });
  const code = await codeFromLog(server, email);
  const r = await rawRequest(BASE, "POST", "/auth/verify", { body: { email, code, client: "web" }, headers: { host: "hub.example.com", "x-requested-with": "mosaipy" } });
  assert.equal(r.status, 200);
  const sc = r.headers["set-cookie"][0];
  assert.match(sc, /^__Host-mps=mps_/);
  assert.match(sc, /; Secure/);
  assert.match(sc, /Path=\//);
});

test("a code is valid once", async () => {
  await request("POST", "/auth/code", { body: { email } });
  const code = await codeFromLog(server, email);
  assert.equal((await request("POST", "/auth/verify", { body: { email, code, client: "app" } })).status, 200);
  assert.equal((await request("POST", "/auth/verify", { body: { email, code, client: "app" } })).status, 401);
});

test("guessing does not burn the real code; 10 failures from one network stop it", async () => {
  const e2 = `attempts-${randomBytes(3).toString("hex")}@example.com`;
  await request("POST", "/auth/code", { body: { email: e2 } });
  const right = await codeFromLog(server, e2);
  const wrong = right === "11111111" ? "22222222" : "11111111";
  for (let i = 0; i < 5; i++) await request("POST", "/auth/verify", { body: { email: e2, code: wrong, client: "web" } });
  assert.equal((await request("POST", "/auth/verify", { body: { email: e2, code: right, client: "web" } })).status, 200, "the real code still works");
  await request("POST", "/auth/code", { body: { email: e2 } });
  const other = await codeFromLog(server, e2);
  const no = other === "33333333" ? "44444444" : "33333333";
  for (let i = 0; i < 5; i++) await request("POST", "/auth/verify", { body: { email: e2, code: no, client: "web" } });
  assert.equal((await request("POST", "/auth/verify", { body: { email: e2, code: other, client: "web" } })).status, 429, "cap per email and network");
});

test("the per-network failure cap counts an IPv6 /64, not a single address", async () => {
  // Behind a proxy the address comes from X-Forwarded-For: a second server is started
  // with MOSAIPY_BEHIND_PROXY=1.
  const proxied = await startServer({ env: { MOSAIPY_BEHIND_PROXY: "1" } });
  try {
    const req = client(proxied.base);
    const e = `v6-${randomBytes(3).toString("hex")}@example.com`;
    const from = (n) => ({ "x-forwarded-for": `2001:db8:1:2::${n.toString(16)}` });
    await req("POST", "/auth/code", { body: { email: e }, headers: from(1) });
    const right = await codeFromLog(proxied, e);
    const wrong = right === "55555555" ? "66666666" : "55555555";
    for (let i = 0; i < 10; i++) await req("POST", "/auth/verify", { body: { email: e, code: wrong, client: "web" }, headers: from(100 + i) });
    assert.equal((await req("POST", "/auth/verify", { body: { email: e, code: right, client: "web" }, headers: from(999) })).status, 429, "another address in the same /64 is capped");
    assert.equal((await req("POST", "/auth/verify", { body: { email: e, code: right, client: "web" }, headers: { "x-forwarded-for": "2001:db8:9:9::1" } })).status, 200, "another /64 is not");
  } finally {
    await proxied.stop();
  }
});

test("a new code does not delete the previous one (no lockout from outside)", async () => {
  const e4 = `old-${randomBytes(3).toString("hex")}@example.com`;
  await request("POST", "/auth/code", { body: { email: e4 } });
  const first = await codeFromLog(server, e4);
  await request("POST", "/auth/code", { body: { email: e4 } });
  assert.equal((await request("POST", "/auth/verify", { body: { email: e4, code: first, client: "app" } })).status, 200);
});

test("login CSRF: /auth refuses without the header, even as text/plain", async () => {
  const r = await fetch(BASE + "/auth/verify", { method: "POST", headers: { "content-type": "text/plain", origin: "https://evil.example" }, body: JSON.stringify({ email, code: "123456", client: "web" }) });
  assert.equal(r.status, 403);
  assert.equal(r.headers.get("set-cookie"), null);
  assert.equal((await request("POST", "/auth/logout", { noDashboardHeader: true })).status, 403);
});

test("app sign-in: Bearer token, same account", async () => {
  const r = await signIn(email, "app");
  assert.equal(r.status, 200);
  appToken = r.data.token;
  assert.match(appToken, /^mps_/);
  const me = await request("GET", "/api/me", { headers: { authorization: `Bearer ${appToken}` } });
  assert.equal(me.data.email, email);
  assert.ok(me.data.sessions.some((s) => s.type === "app"));
});

let screenId = "";
test("pair a screen from the dashboard, rename it, commands", async () => {
  const s = fakeScreen(BASE);
  const a = await s.announce();
  const r = await request("POST", "/api/screens/pair", { body: { code: a.data.code, name: "Kitchen" }, headers: web() });
  assert.equal(r.status, 200, r.text);
  screenId = r.data.screen.id;
  await s.heartbeat({ battery: 0.5 });
  const list = await request("GET", "/api/screens", { headers: web() });
  const scr = list.data.screens[0];
  assert.equal(scr.name, "Kitchen");
  assert.equal(scr.online, true);
  assert.equal(scr.info.battery, 0.5);
  for (const k of ["id", "name", "code", "online", "lastSeen", "pairedAt", "miniapp", "pinSet", "info"]) assert.ok(k in scr, k);
  const c = await request("POST", `/api/screens/${screenId}`, { body: { command: "reload" }, headers: web() });
  assert.equal(c.status, 200);
  const b = await s.heartbeat();
  assert.equal(b.data.command, "reload");
  const bad = await request("POST", `/api/screens/${screenId}`, { body: { command: "ricarica" }, headers: web() });
  assert.equal(bad.status, 400, "Italian commands are not part of the account API");
  assert.ok(bad.data.error);
  const pin = await request("POST", `/api/screens/${screenId}`, { body: { pin: "12" }, headers: web() });
  assert.equal(pin.status, 400);
  assert.equal(pin.data.error, "the PIN must be 4-8 digits");
});

test("key-only routes are not reachable with a session", async () => {
  assert.equal((await request("POST", "/api/account/join", { body: { code: "X" }, headers: web() })).status, 404);
  assert.equal((await request("POST", "/api/account/email", { body: { email: "x@example.com" }, headers: web() })).status, 404);
});

test("API key: created, used, cannot create keys, revoked", async () => {
  const k = await request("POST", "/api/tokens", { body: { name: "script" }, headers: web() });
  assert.equal(k.status, 200);
  const auth = { authorization: `Bearer ${k.data.token}` };
  assert.equal((await request("GET", "/api/screens", { headers: auth })).status, 200);
  assert.equal((await request("POST", "/api/tokens", { body: {}, headers: auth })).status, 403);
  assert.equal((await request("DELETE", "/api/account", { headers: auth })).status, 403);
  assert.equal((await request("DELETE", `/api/sessions/${k.data.id}`, { headers: web() })).status, 200);
  assert.equal((await request("GET", "/api/screens", { headers: auth })).status, 401);
});

// ---------------------------------------------------------------- OAuth + MCP

const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
let clientId = "";
let access = "";
let refresh = "";

test("MCP without a token: 401 with the metadata URL", async () => {
  const r = await request("POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate"), /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource"/);
  const m = await request("GET", "/.well-known/oauth-protected-resource");
  assert.equal(m.data.resource, `${BASE}/mcp`);
  const s = await request("GET", "/.well-known/oauth-authorization-server");
  assert.deepEqual(s.data.code_challenge_methods_supported, ["S256"]);
});

test("registration: dangerous redirects refused", async () => {
  for (const u of ["javascript:alert(1)", "http://evil.example/cb", "data:text/html,x", "https://x.example/#frag", "intent://x#Intent;end", "market://details?id=x", "myapp:/cb", "ms-settings:", "x-new-scheme:/cb"]) {
    assert.equal((await request("POST", "/oauth/register", { body: { client_name: "x", redirect_uris: [u] } })).status, 400, u);
  }
  const r = await request("POST", "/oauth/register", { body: { client_name: "Claude <b>", redirect_uris: [REDIRECT] } });
  assert.equal(r.status, 201);
  clientId = r.data.client_id;
  assert.equal(r.data.client_name, "Claude b");
});

test("consent page: parameters checked", async () => {
  const q = (x) => `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "s1", ...x })}`;
  assert.equal((await request("GET", q({}))).status, 200);
  assert.equal((await request("GET", q({ redirect_uri: "https://other.example/cb" }))).status, 400);
  assert.equal((await request("GET", q({ code_challenge_method: "plain" }))).status, 400);
  assert.equal((await request("GET", q({ client_id: "mcp_missing" }))).status, 400);
  const page = await request("GET", q({}));
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(page.text, /<script id="data" type="application\/json">/);
});

test("consent and code exchange with PKCE", async () => {
  const p = { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "abc" };
  assert.equal((await request("POST", "/oauth/approve", { body: { ...p, allow: true }, headers: { cookie } })).status, 401, "without the header");
  const no = await request("POST", "/oauth/approve", { body: { ...p, allow: false }, headers: web() });
  assert.match(no.data.redirect, /error=access_denied/);
  const yes = await request("POST", "/oauth/approve", { body: { ...p, allow: true }, headers: web() });
  const u = new URL(yes.data.redirect);
  assert.equal(u.searchParams.get("state"), "abc");
  const code = u.searchParams.get("code");
  const wrong = await request("POST", "/oauth/token", { form: true, body: { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: "x".repeat(43) } });
  assert.equal(wrong.status, 400);
  // The wrong attempt consumed the code: get another one.
  const yes2 = await request("POST", "/oauth/approve", { body: { ...p, allow: true }, headers: web() });
  const code2 = new URL(yes2.data.redirect).searchParams.get("code");
  const t = await request("POST", "/oauth/token", { form: true, body: { grant_type: "authorization_code", code: code2, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier } });
  assert.equal(t.status, 200, t.text);
  access = t.data.access_token;
  refresh = t.data.refresh_token;
  assert.equal(t.data.token_type, "Bearer");
  const again = await request("POST", "/oauth/token", { form: true, body: { grant_type: "authorization_code", code: code2, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier } });
  assert.equal(again.status, 400, "code already used");
});

const rpc = (method, params, id = 1, tok = access) =>
  request("POST", "/mcp", { body: { jsonrpc: "2.0", id, method, params }, headers: { authorization: `Bearer ${tok}` } });

test("MCP: initialize, tools/list, tools", async () => {
  const i = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(i.data.result.protocolVersion, "2025-06-18");
  assert.equal((await request("POST", "/mcp", { body: { jsonrpc: "2.0", method: "notifications/initialized" }, headers: { authorization: `Bearer ${access}` } })).status, 202);
  const l = await rpc("tools/list", {});
  const names = l.data.result.tools.map((t) => t.name);
  for (const n of ["list_screens", "show_miniapp", "deploy_miniapp", "screen_command"]) assert.ok(names.includes(n), n);
  const s = await rpc("tools/call", { name: "list_screens", arguments: {} });
  const out = s.data.result.structuredContent.screens[0];
  assert.equal(out.name, "Kitchen");
  assert.equal(out.battery, 50);
  assert.equal(out.online, true);
  const doc = await rpc("resources/read", { uri: "mosaipy://docs/api" });
  assert.match(doc.data.result.contents[0].text, /declare module "mosaipy"/);
  const cmd = await rpc("tools/call", { name: "screen_command", arguments: { screen: "kitchen", command: "update_app" } });
  assert.equal(cmd.data.result.isError, undefined, JSON.stringify(cmd.data));
  const msg = await rpc("tools/call", { name: "send_to_miniapp", arguments: { screen: "kitchen", message: { a: 1 } } });
  assert.equal(msg.data.result.isError, undefined, JSON.stringify(msg.data));
});

test("MCP: deploy_miniapp compiles, and cannot read server files", async () => {
  const good = await rpc("tools/call", {
    name: "deploy_miniapp",
    arguments: { name: "hello", source: 'import { Text } from "react-native";\nexport default function Hello() { const x: number = 1; return <Text>Hello {x}</Text>; }' },
  });
  assert.equal(good.data.result.isError, undefined, JSON.stringify(good.data));
  assert.equal(good.data.result.structuredContent.miniapp.version, 1);
  for (const imp of ["fs", "/etc/passwd", "../../server/src/server.mjs", "./x"]) {
    const r = await rpc("tools/call", { name: "deploy_miniapp", arguments: { name: "evil", source: `import x from "${imp}"; export default () => x;` } });
    assert.equal(r.data.result.isError, true, imp);
    assert.match(r.data.result.content[0].text, /not available/);
  }
  // The theft found in review: a computed require made esbuild read files from disk.
  for (const src of ['export default () => ((n)=>require("../data/bundles/"+n))("x")', 'export default () => import("react")', "export default function A(){return " + "[".repeat(200000) + "]".repeat(200000) + "}"]) {
    const r = await rpc("tools/call", { name: "deploy_miniapp", arguments: { name: "evil", source: src } });
    assert.equal(r.data.result.isError, true, src.slice(0, 60));
  }
  // The compiled bundle runs like on the screen: CommonJS with a require that only gives the known modules.
  const { compileMiniapp, EXTERNALS } = await import("../../server/src/compile.mjs");
  assert.ok(EXTERNALS.includes("mosaipy/native") && !EXTERNALS.includes("mosaipy/nativo"));
  const native = await compileMiniapp('import { native } from "mosaipy/native";\nexport default () => native;');
  assert.match(native, /require\("mosaipy\/native"\)/);
  await assert.rejects(compileMiniapp('import { nativo } from "mosaipy/nativo";\nexport default () => nativo;'), /not available/, "the 0.7.x module name is gone");
  const code = await compileMiniapp('import { useState } from "react";\nimport { Text } from "react-native";\nexport default function A() { const [n] = useState(2); return <Text>{n}</Text>; }');
  const asked = [];
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)((m) => (asked.push(m), { useState: (v) => [v], Text: "Text", jsx: (t, p) => ({ t, p }) }), mod, mod.exports);
  assert.equal(typeof mod.exports.default, "function");
  assert.deepEqual(mod.exports.default(), { t: "Text", p: { children: 2 } });
  assert.ok(asked.every((m) => ["react", "react-native", "react/jsx-runtime"].includes(m)), asked.join());
  // After the attacks compiling still works (esbuild runs in a separate process).
  const still = await rpc("tools/call", { name: "deploy_miniapp", arguments: { name: "hello", source: 'import { Text } from "react-native";\nexport default () => <Text>Hi again</Text>;' } });
  assert.equal(still.data.result.isError, undefined, JSON.stringify(still.data));
  const broken = await rpc("tools/call", { name: "deploy_miniapp", arguments: { name: "broken", source: "export default function ( {" } });
  assert.equal(broken.data.result.isError, true);
  assert.match(broken.data.result.content[0].text, /compile error/);
  const show = await rpc("tools/call", { name: "show_miniapp", arguments: { screen: "kitchen", miniapp: "hello" } });
  assert.equal(show.data.result.structuredContent.miniapp.name, "hello");
  const unknown = await rpc("tools/call", { name: "get_screen", arguments: { screen: "Bathroom" } });
  assert.equal(unknown.data.result.isError, true);
  const list = await rpc("tools/call", { name: "list_miniapps", arguments: {} });
  const hello = list.data.result.structuredContent.miniapps.find((m) => m.name === "hello");
  assert.equal(hello.version, 2);
  assert.equal(hello.screens, 1);
  assert.match(hello.updated_at, /^\d{4}-/);
});

test("MCP: the per-account compile cap", async () => {
  let capped = false;
  for (let i = 0; i < 12 && !capped; i++) {
    const r = await rpc("tools/call", { name: "deploy_miniapp", arguments: { name: "cap", source: "export default () => null;" } });
    if (r.data.result.isError && /too many deploys/.test(r.data.result.content[0].text)) capped = true;
  }
  assert.ok(capped);
});

test("MCP: the access token does not open the dashboard APIs, and vice versa", async () => {
  assert.equal((await request("GET", "/api/screens", { headers: { authorization: `Bearer ${access}` } })).status, 401);
  assert.equal((await rpc("tools/list", {}, 1, appToken)).status, 401);
});

test("refresh: rotates; reusing an old one revokes the whole family", async () => {
  const r = await request("POST", "/oauth/token", { form: true, body: { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId } });
  assert.equal(r.status, 200);
  assert.equal((await rpc("tools/list", {}, 1, access)).status, 401, "old access token revoked by the rotation");
  const fresh = r.data.access_token;
  assert.equal((await rpc("tools/list", {}, 1, fresh)).status, 200);
  const me = await request("GET", "/api/me", { headers: web() });
  const mcp = me.data.sessions.find((s) => s.type === "mcp");
  assert.ok(mcp, "the MCP client shows among the devices");
  assert.equal(mcp.name, "Claude b");
  assert.ok(!me.data.sessions.some((s) => s.type === "mcp-refresh-used"), "used markers are not listed");
  // The old refresh token comes back (a stolen copy): everything in the family stops.
  assert.equal((await request("POST", "/oauth/token", { form: true, body: { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId } })).status, 400);
  assert.equal((await rpc("tools/list", {}, 1, fresh)).status, 401, "the new access token is revoked too");
  assert.equal((await request("POST", "/oauth/token", { form: true, body: { grant_type: "refresh_token", refresh_token: r.data.refresh_token, client_id: clientId } })).status, 400, "and the new refresh token");
});

test("command line: give an email to a key-signed account", async () => {
  const cli = keyAccount(BASE);
  const acc = await cli.call("GET", "/account");
  assert.equal(acc.status, 200);
  assert.equal(acc.data.new, true);
  assert.equal(acc.data.screens, 0);
  assert.equal(acc.data.keys.length, 1);
  const e3 = `cli-${randomBytes(3).toString("hex")}@example.com`;
  assert.equal((await cli.call("POST", "/account/email", { email: e3 })).status, 200);
  const code = await codeFromLog(server, e3);
  assert.equal((await cli.call("POST", "/account/email/confirm", { email: e3, code: code === "00000000" ? "11111111" : "00000000" })).status, 401);
  assert.equal((await cli.call("POST", "/account/email", { email: e3 })).status, 200);
  const c2 = await codeFromLog(server, e3);
  const ok = await cli.call("POST", "/account/email/confirm", { email: e3, code: c2 });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await cli.call("POST", "/account/email", { email: `other-${e3}` })).status, 409, "the email is not changed from a key");
  assert.equal((await cli.call("GET", "/account")).data.email, e3);
  // Now the email signs in to the same account as the key.
  const w = await signIn(e3, "app");
  const me = await request("GET", "/api/me", { headers: { authorization: `Bearer ${w.data.token}` } });
  assert.equal(me.data.email, e3);
  assert.equal(me.data.id, acc.data.id);
  // A key cannot delete an account that has an email: that happens from the dashboard.
  const del = await cli.call("DELETE", "/account");
  assert.equal(del.status, 409);
  assert.ok(del.data.error);
  // An email that already has an account with screens is not taken by another key.
  const other = keyAccount(BASE);
  assert.equal((await other.call("POST", "/account/email", { email })).status, 200);
  const c3 = await codeFromLog(server, email);
  assert.equal((await other.call("POST", "/account/email/confirm", { email, code: c3 })).status, 409);
});

test("command line: reports, invites, join", async () => {
  const owner = keyAccount(BASE);
  const rep = await owner.call("POST", "/reports");
  assert.equal(rep.status, 200);
  assert.equal(rep.data.url, `/r/${rep.data.token}`);
  assert.equal((await request("POST", rep.data.url, { body: { scan: [1] } })).status, 200);
  const got = await owner.call("GET", `/reports/${rep.data.token}`);
  assert.deepEqual(got.data.data, { scan: [1] });
  assert.equal(typeof got.data.received, "number");
  const inv = await owner.call("POST", "/account/invite");
  assert.equal(inv.status, 200);
  assert.match(inv.data.code, /^[0-9A-Z]{10}$/);
  const joiner = keyAccount(BASE);
  const j = await joiner.call("POST", "/account/join", { code: inv.data.code });
  assert.equal(j.status, 200, j.text);
  assert.equal(j.data.account, (await owner.call("GET", "/account")).data.id);
  assert.equal((await joiner.call("GET", "/account")).data.keys.length, 2);
  assert.equal((await joiner.call("POST", "/account/join", { code: "AAAAAAAAAA" })).status, 404);
  // The key that joined can't remove the older one; the older one can remove it.
  const db = new DatabaseSync(server.dbFile());
  db.prepare("UPDATE account_keys SET created = created - 100 WHERE public_key = ?").run(owner.key.pub);
  db.close();
  const ownerId = `k${owner.key.pub.slice(0, 16)}`, joinerId = `k${joiner.key.pub.slice(0, 16)}`;
  assert.equal((await joiner.call("DELETE", `/account/keys/${ownerId}`)).status, 403);
  // Nor bring in more keys: only the oldest one invites.
  assert.equal((await joiner.call("POST", "/account/invite")).status, 403);
  assert.equal((await owner.call("DELETE", `/account/keys/${joinerId}`)).status, 200);
});

test("consent page: Gemini or Copilot on a page anyone can host is flagged", async () => {
  for (const [name, uri] of [["Gemini", "https://script.google.com/macros/s/x/cb"], ["GitHub Copilot", "https://evil.github.io/cb"]]) {
    const r = await request("POST", "/oauth/register", { body: { client_name: name, redirect_uris: [uri] } });
    const q = `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: r.data.client_id, redirect_uri: uri, code_challenge: challenge, code_challenge_method: "S256", state: "s" })}`;
    assert.match((await request("GET", q)).text, /"impostor":"(Gemini|Copilot)"/, name);
  }
});

test("registration: an app's own reverse-domain scheme is accepted", async () => {
  assert.equal((await request("POST", "/oauth/register", { body: { client_name: "x", redirect_uris: ["com.example.app:/oauth"] } })).status, 201);
});

test("consent page: Claude spelt with Cyrillic letters is flagged", async () => {
  const r = await request("POST", "/oauth/register", { body: { client_name: "Сlаude", redirect_uris: ["https://x.example/cb"] } });
  const q = `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: r.data.client_id, redirect_uri: "https://x.example/cb", code_challenge: challenge, code_challenge_method: "S256", state: "s" })}`;
  assert.match((await request("GET", q)).text, /"impostor":"Claude"/);
});

test("consent page: a client calling itself Mosaipy is flagged, look-alikes too", async () => {
  for (const name of ["Mosaipy", "M0SAIPY sync", "Mosa1py", "Mosaïpy", "Мosаipy", "ΜΟSΑΙΡΥ"]) {
    const r = await request("POST", "/oauth/register", { body: { client_name: name, redirect_uris: ["https://x.example/cb"] } });
    const q = `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: r.data.client_id, redirect_uri: "https://x.example/cb", code_challenge: challenge, code_challenge_method: "S256", state: "s" })}`;
    assert.match((await request("GET", q)).text, /"impostor":"Mosaipy"/, name);
  }
});

test("command line: mini apps upload, list, delete", async () => {
  const cli = keyAccount(BASE);
  const up = await cli.call("POST", "/miniapps", { name: "clock", code: "module.exports={default:()=>null}" });
  assert.equal(up.status, 200, up.text);
  assert.deepEqual(Object.keys(up.data.miniapp).sort(), ["id", "name", "size", "version"]);
  const again = await cli.call("POST", "/miniapps", { name: "clock", code: "module.exports={default:()=>1}" });
  assert.equal(again.data.miniapp.version, 2);
  const list = await cli.call("GET", "/miniapps");
  assert.deepEqual(Object.keys(list.data.miniapps[0]).sort(), ["id", "name", "screens", "screenshot", "signed", "size", "studio", "updatedAt", "version"]);
  assert.equal((await cli.call("POST", "/miniapps", { name: "a/b", code: "x" })).status, 400);
  assert.equal((await cli.call("DELETE", `/miniapps/${up.data.miniapp.id}`)).data.deleted, true);
  assert.equal((await cli.call("DELETE", `/miniapps/${up.data.miniapp.id}`)).status, 404);
});

test("confirming with a new code: an old session is not enough", async () => {
  ageSessions();
  const r = await request("POST", "/api/tokens", { body: { name: "x" }, headers: web() });
  assert.equal(r.status, 403);
  assert.equal(r.data.reauth, true);
  assert.ok(r.data.error);
  assert.equal((await request("POST", "/api/reauth/code", { body: {}, headers: web() })).status, 200);
  const c = await codeFromLog(server, email);
  assert.equal((await request("POST", "/api/reauth", { body: { code: c }, headers: web() })).status, 200);
  assert.equal((await request("POST", "/api/tokens", { body: { name: "x" }, headers: web() })).status, 200);
});

test("invites: not from an API key nor from an old session", async () => {
  const k = await request("POST", "/api/tokens", { body: { name: "inv" }, headers: web() });
  assert.equal((await request("POST", "/api/account/invite", { headers: { authorization: `Bearer ${k.data.token}` } })).status, 403);
  assert.equal((await request("POST", "/api/reauth/code", { body: {}, headers: { authorization: `Bearer ${k.data.token}` } })).status, 403);
  assert.equal((await request("POST", "/api/account/invite", { headers: web() })).status, 200, "session just confirmed");
  ageSessions();
  const r = await request("POST", "/api/account/invite", { headers: web() });
  assert.equal(r.status, 403);
  assert.equal(r.data.reauth, true);
  const ap = await request("POST", "/oauth/approve", { body: { client_id: clientId, redirect_uri: REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", allow: true }, headers: web() });
  assert.equal(ap.status, 403, "OAuth consent with an old session");
  assert.equal(ap.data.reauth, true);
  // The account deletion below needs a recent session again.
  const del = await request("DELETE", "/api/account", { headers: web() });
  assert.equal(del.status, 403, "account deletion with an old session");
  await request("POST", "/api/reauth/code", { body: {}, headers: web() });
  assert.equal((await request("POST", "/api/reauth", { body: { code: await codeFromLog(server, email) }, headers: web() })).status, 200);
});

test("deleting the account: a recent sign-in, then everything is gone", async () => {
  const r = await request("DELETE", "/api/account", { headers: web() });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.deleted, true);
  assert.equal((await request("GET", "/api/me", { headers: web() })).status, 401);
  assert.equal((await request("GET", "/api/me", { headers: { authorization: `Bearer ${appToken}` } })).status, 401);
});

test("pages: dashboard and static files", async () => {
  const p = await request("GET", "/account?lang=it");
  assert.equal(p.status, 200);
  assert.match(p.text, /"lang":"it"/);
  assert.match(p.text, /"signIn":"Accedi"/);
  assert.match(p.headers.get("cache-control"), /no-store/);
  for (const f of ["/account.js", "/account.css", "/oauth.js", "/mosaipy.d.ts", "/favicon.svg", "/icon-192.png"]) assert.equal((await request("GET", f)).status, 200, f);
  assert.equal((await request("GET", "/mcp")).status, 405);
  const home = await request("GET", "/?lang=de");
  assert.equal(home.status, 200);
  assert.doesNotMatch(home.text, /\{\{/);
  assert.match(home.text, /Jedes Tablet wird zum Bildschirm|<html lang="de">/);
  const h = await request("GET", "/health");
  assert.equal(h.data.version, JSON.parse(readFileSync(new URL("../../server/package.json", import.meta.url), "utf8")).version);
  assert.equal((await request("GET", "/app/ABCD-EFGH")).status, 200);
  assert.equal((await request("GET", "/apk.json")).status, 200);
});

test("host restriction: sign-in, API, OAuth and MCP only on the configured host", async () => {
  const s = await startServer({ env: { MOSAIPY_BASE: "https://hub.example.com" } });
  try {
    const req = client(s.base);
    for (const [m, p] of [["POST", "/auth/code"], ["GET", "/api/me"], ["POST", "/mcp"], ["POST", "/oauth/token"], ["GET", "/.well-known/oauth-authorization-server"]]) {
      const r = await req(m, p, { body: m === "POST" ? {} : undefined });
      assert.equal(r.status, 404, p);
      assert.match(r.data.error, /use https:\/\/hub\.example\.com/);
    }
    const acc = await req("GET", "/account?x=1");
    assert.equal(acc.status, 302);
    assert.equal(acc.headers.get("location"), "https://hub.example.com/account?x=1");
    // The right host works.
    const ok = await rawRequest(s.base, "POST", "/auth/code", { body: { email: "host@example.com" }, headers: { host: "hub.example.com", "x-requested-with": "mosaipy" } });
    assert.equal(ok.status, 200);
  } finally {
    await s.stop();
  }
});

test("the compile allow-list is identical in the CLI and on the server", async () => {
  const { readFileSync } = await import("node:fs");
  const { EXTERNALS } = await import("../../server/src/compile.mjs");
  const cli = readFileSync(new URL("../../tools/mosaipy.mjs", import.meta.url), "utf8");
  const list = cli.match(/export const EXTERNALS = \[([^\]]+)\]/)[1].match(/"([^"]+)"/g).map((s) => s.slice(1, -1));
  assert.deepEqual(list, EXTERNALS);
});

test("command-line keys: listed as devices, and they can be revoked", async () => {
  const k = keyAccount(BASE);
  const first = await k.call("GET", "/account");
  assert.equal(first.data.keys.length, 1);
  const id = first.data.keys[0].id;
  assert.match(id, /^k[0-9a-f]{16}$/);
  // The only key of an account without email cannot remove itself.
  assert.equal((await k.call("DELETE", `/account/keys/${id}`)).status, 409);
  const inv = await k.call("POST", "/account/invite");
  const second = keyAccount(BASE);
  assert.equal((await second.call("POST", "/account/join", { code: inv.data.code })).status, 200);
  const both = (await k.call("GET", "/account")).data.keys;
  assert.equal(both.length, 2);
  const other = both.find((x) => x.id !== id).id;
  assert.equal((await k.call("DELETE", `/account/keys/${other}`)).status, 200);
  // The revoked key no longer opens the account (a new key with no invite opens a new account).
  const after = await second.call("GET", "/account");
  assert.notEqual(after.data.id, first.data.id);
});

test("a key that joined with an invite cannot give the account an email", async () => {
  const owner = keyAccount(BASE);
  const inv = await owner.call("POST", "/account/invite");
  const invited = keyAccount(BASE);
  assert.equal((await invited.call("POST", "/account/join", { code: inv.data.code })).status, 200);
  const email = `invited-${Date.now()}@example.com`;
  const r = await invited.call("POST", "/account/email", { email });
  assert.equal(r.status, 403, r.text);
  assert.equal((await invited.call("POST", "/account/email/confirm", { email, code: "00000000" })).status, 403);
  // The owner's key still can.
  assert.equal((await owner.call("POST", "/account/email", { email: `owner-${email}` })).status, 200);
});

test("a key that joined with an invite cannot delete an account without email", async () => {
  const owner = keyAccount(BASE);
  const id = (await owner.call("GET", "/account")).data.id;
  const inv = await owner.call("POST", "/account/invite");
  const invited = keyAccount(BASE);
  assert.equal((await invited.call("POST", "/account/join", { code: inv.data.code })).status, 200);
  const r = await invited.call("DELETE", "/account");
  assert.equal(r.status, 403, r.text);
  assert.equal((await owner.call("GET", "/account")).data.id, id, "the account is still there");
  assert.equal((await owner.call("DELETE", "/account")).status, 200, "the owner's key still can");
});
