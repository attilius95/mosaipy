// Fixes from the December 2026 audit: what an unpaired screen keeps, how fast a screen may
// ask, how much an account without email may store.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, keyAccount, fakeScreen, codeFromLog, client } from "./helpers.mjs";

let server;
before(async () => {
  server = await startServer();
});
after(() => server.stop());

test("unpairing clears the 'coming' notice: the next owner doesn't get the last one's", async () => {
  const s = fakeScreen(server.base);
  const a = await s.announce();
  const first = keyAccount(server.base);
  assert.equal((await first.call("POST", "/screens/pair", { code: a.data.code })).status, 200);
  assert.equal((await first.call("POST", `/screens/${s.id}`, { coming: "Secret plans" })).status, 200);
  assert.equal((await s.heartbeat()).data.coming, "Secret plans");
  assert.equal((await first.call("DELETE", `/screens/${s.id}`)).status, 200);
  const code = (await s.heartbeat()).data.code;
  const second = keyAccount(server.base);
  assert.equal((await second.call("POST", "/screens/pair", { code })).status, 200);
  assert.equal((await s.heartbeat()).data.coming ?? null, null);
});

test("a screen looping on heartbeats is slowed down", async () => {
  const s = fakeScreen(server.base);
  await s.announce();
  let last;
  for (let i = 0; i < 61; i++) last = await s.heartbeat();
  assert.equal(last.status, 429);
});

test("an account without email stores less", async () => {
  const k = keyAccount(server.base);
  await k.call("GET", "/account"); // a known key: only those may send large bodies
  // 3 MB of code each: 40 MB without email is passed at the 14th.
  const big = "x".repeat(3 * 1024 * 1024);
  let r;
  for (let i = 0; i < 14; i++) {
    r = await k.call("POST", "/miniapps", { name: `big${i}`, code: `/*${i}*/${big}` });
    if (r.status !== 200) break;
  }
  assert.equal(r.status, 413, r.text);
  assert.match(r.data.error, /add an email/);
});

test("MOSAIPY_TRUSTED_PROXY: X-Forwarded-For from any other address is ignored", async () => {
  // The proxy is somewhere else: these requests come straight from 127.0.0.1, whatever they
  // say. Both would look like 127.0.0.1, so "same network" can't be trusted either.
  const s2 = await startServer({ env: { MOSAIPY_BEHIND_PROXY: "1", MOSAIPY_TRUSTED_PROXY: "192.0.2.1" } });
  try {
    const s = fakeScreen(s2.base);
    const signed = s.signed;
    s.signed = (m, p, b, extra = {}) => signed(m, p, b, { "x-forwarded-for": "203.0.113.10", ...extra });
    const a = await s.announce();
    const p = await keyAccount(s2.base).call("POST", "/screens/pair", { code: a.data.code }, { "x-forwarded-for": "198.51.100.77" });
    // Its real address is unknown (the proxy is not the one trusted): the screen asks.
    assert.equal(p.status, 409, p.text);
    assert.equal(p.data.pending, true);
  } finally {
    await s2.stop();
  }
});

test("MOSAIPY_FREE_MINIAPPS: a new account keeps one mini app, older accounts keep all", async () => {
  // An account opened before the setting...
  const s1 = await startServer();
  const old = keyAccount(s1.base);
  assert.equal((await old.call("POST", "/miniapps", { name: "a", code: "a" })).status, 200);
  await s1.stop({ keep: true });
  // ...then the server is restarted with it, same data.
  const s2 = await startServer({ dataDir: s1.dir, env: { MOSAIPY_FREE_MINIAPPS: "1" } });
  try {
    const k = keyAccount(s2.base);
    // Without an email: nothing yet (keys are free to make).
    const none = await k.call("POST", "/miniapps", { name: "one", code: "a" });
    assert.equal(none.status, 403, none.text);
    assert.match(none.data.error, /add an email/);
    assert.equal((await k.call("POST", "/account/email", { email: "free@example.com" })).status, 200);
    const code = await codeFromLog(s2, "free@example.com");
    assert.equal((await k.call("POST", "/account/email/confirm", { email: "free@example.com", code })).status, 200);
    assert.equal((await k.call("POST", "/miniapps", { name: "one", code: "a" })).status, 200);
    // Updating the one it has is fine.
    assert.equal((await k.call("POST", "/miniapps", { name: "one", code: "b" })).status, 200);
    const r = await k.call("POST", "/miniapps", { name: "two", code: "c" });
    assert.equal(r.status, 403, r.text);
    assert.match(r.data.error, /free account keeps 1 mini app/);
    // Deleting it makes room for another.
    const id = (await k.call("GET", "/miniapps")).data.miniapps[0].id;
    assert.equal((await k.call("DELETE", `/miniapps/${id}`)).status, 200);
    assert.equal((await k.call("POST", "/miniapps", { name: "two", code: "c" })).status, 200);
    // The older account is not limited.
    const o = keyAccount(s2.base, old.key);
    assert.equal((await o.call("POST", "/miniapps", { name: "b", code: "b" })).status, 200);
    assert.equal((await o.call("POST", "/miniapps", { name: "c", code: "c" })).status, 200);
  } finally {
    await s2.stop({ keep: false });
  }
});

test("MOSAIPY_FREE_STORAGE_MB: free accounts together can't fill the disk", async () => {
  const s = await startServer({ env: { MOSAIPY_FREE_MINIAPPS: "1", MOSAIPY_FREE_STORAGE_MB: "1" } });
  try {
    const up = async (email, size) => {
      const k = keyAccount(s.base);
      await k.call("POST", "/account/email", { email });
      await k.call("POST", "/account/email/confirm", { email, code: await codeFromLog(s, email) });
      return k.call("POST", "/miniapps", { name: "m", code: "x".repeat(size) });
    };
    assert.equal((await up("a@example.com", 200 * 1024)).status, 200);
    const r = await up("b@example.com", 900 * 1024);
    assert.equal(r.status, 507, r.text);
    assert.match(r.data.error, /space for free accounts/);
  } finally {
    await s.stop();
  }
});

test("reports count in the free accounts' space, and need an email", async () => {
  const s = await startServer({ env: { MOSAIPY_FREE_MINIAPPS: "1", MOSAIPY_FREE_STORAGE_MB: "1" } });
  try {
    const req = client(s.base);
    // No email: no report (it used to be 50 of 256 KB per key-only account).
    const bare = keyAccount(s.base);
    const r0 = await bare.call("POST", "/reports", {});
    assert.equal(r0.status, 403, r0.text);
    // With an email: reports fill the shared space, then 507.
    const k = keyAccount(s.base);
    await k.call("POST", "/account/email", { email: "rep@example.com" });
    await k.call("POST", "/account/email/confirm", { email: "rep@example.com", code: await codeFromLog(s, "rep@example.com") });
    const blob = JSON.stringify({ x: "A".repeat(250 * 1024) });
    let last;
    for (let i = 0; i < 6; i++) {
      const r = await k.call("POST", "/reports", {});
      assert.equal(r.status, 200, r.text);
      last = await req("POST", r.data.url, { body: blob });
      if (last.status !== 200) break;
    }
    assert.equal(last.status, 507);
  } finally {
    await s.stop();
  }
});
