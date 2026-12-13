// Per-address limits: who is trusted to say the client's address, and how addresses group.

import { test } from "node:test";
import assert from "node:assert/strict";
import { isPrivateAddress, network, clientIp, isCloudflare } from "../../server/src/util.mjs";
import { startServer, client, codeFromLog } from "./helpers.mjs";

test("only a proxy on a private or loopback address may set X-Forwarded-For", () => {
  for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "10.1.2.3", "172.18.0.4", "192.168.1.9", "fd00::1", "fe80::1"]) assert.ok(isPrivateAddress(ip), ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "2001:db8::1", "::ffff:8.8.8.8", ""]) assert.ok(!isPrivateAddress(ip), ip);
  process.env.MOSAIPY_BEHIND_PROXY = "1";
  try {
    const req = (remote) => ({ headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" }, socket: { remoteAddress: remote } });
    assert.equal(clientIp(req("172.18.0.2")), "5.6.7.8", "from the proxy: the address the proxy added");
    assert.equal(clientIp(req("203.0.113.7")), "203.0.113.7", "from the internet: the header is ignored");
  } finally {
    delete process.env.MOSAIPY_BEHIND_PROXY;
  }
});

test("an IPv6 /64 is one network", () => {
  assert.equal(network("2001:db8:1:2::1"), network("2001:db8:1:2:ffff::9"));
  assert.notEqual(network("2001:db8:1:2::1"), network("2001:db8:1:3::1"));
});

test("past the daily cap of wrong codes, nobody signs in to that email today", async () => {
  const s = await startServer({ env: { MOSAIPY_BEHIND_PROXY: "1" } });
  try {
    const req = client(s.base);
    const email = "capped@example.com";
    const from = (n) => ({ "x-forwarded-for": `10.9.${(n >> 8) & 255}.${n & 255}` });
    // 300 wrong codes from 30 networks: the daily cap.
    for (let net = 0; net < 30; net++) for (let k = 0; k < 10; k++) await req("POST", "/auth/verify", { body: { email, code: "00000000", client: "web" }, headers: from(net) });
    // Past it, a network with its own live code may still try (the real person), 20 times in all.
    for (let net = 100; net < 120; net++) {
      await req("POST", "/auth/code", { body: { email }, headers: from(net) });
      assert.equal((await req("POST", "/auth/verify", { body: { email, code: "00000001", client: "web" }, headers: from(net) })).status, 401);
    }
    const h = from(900);
    await req("POST", "/auth/code", { body: { email }, headers: h });
    const right = await codeFromLog(s, email);
    assert.equal((await req("POST", "/auth/verify", { body: { email, code: right, client: "web" }, headers: h })).status, 429);
  } finally {
    await s.stop();
  }
});

test("invite-only server: a new key gets no account from a wrong invite code", async () => {
  const { keyAccount } = await import("./helpers.mjs");
  const s = await startServer({ env: { MOSAIPY_SIGNUPS: "invite" } });
  try {
    const k = keyAccount(s.base);
    assert.equal((await k.call("GET", "/account")).status, 403);
    assert.equal((await k.call("POST", "/account/join", { code: "AAAAAAAAAA" })).status, 404);
    assert.equal((await k.call("GET", "/account")).status, 403, "still no account");
    assert.equal((await k.call("POST", "/miniapps", { name: "x", code: "module.exports=1" })).status, 403);
  } finally {
    await s.stop();
  }
});

test("a small-order public key (no private key behind it) is refused", async () => {
  const s = await startServer();
  try {
    const req = client(s.base);
    const sig = Buffer.alloc(64);
    sig[0] = 1;
    const nonce = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const headers = { "x-key": "01" + "00".repeat(31), "x-ts": String(Math.floor(Date.now() / 1000)), "x-nonce": nonce(), "x-signature": sig.toString("base64url") };
    assert.equal((await req("GET", "/account", { headers })).status, 401);
  } finally {
    await s.stop();
  }
});

test("codes requested from many networks don't lock the owner out of a network they signed in from", async () => {
  const s = await startServer({ env: { MOSAIPY_BEHIND_PROXY: "1" } });
  try {
    const req = client(s.base);
    const email = "owner@example.com";
    const home = { "x-forwarded-for": "10.1.0.1" };
    await req("POST", "/auth/code", { body: { email }, headers: home });
    assert.equal((await req("POST", "/auth/verify", { body: { email, code: await codeFromLog(s, email), client: "web" }, headers: home })).status, 200);
    // Someone else asks for codes from 30 networks: the shared allowance is gone.
    for (let n = 0; n < 30; n++) await req("POST", "/auth/code", { body: { email }, headers: { "x-forwarded-for": `10.2.${n}.1` } });
    assert.equal((await req("POST", "/auth/code", { body: { email }, headers: { "x-forwarded-for": "10.3.0.1" } })).status, 429, "a new network waits");
    assert.equal((await req("POST", "/auth/code", { body: { email }, headers: home })).status, 200, "the owner's network does not");
  } finally {
    await s.stop();
  }
});

test("wrong 'link this email' codes don't count against sign-in", async () => {
  const { keyAccount } = await import("./helpers.mjs");
  const s = await startServer({ env: { MOSAIPY_BEHIND_PROXY: "1" } });
  try {
    const req = client(s.base);
    const email = "victim@example.com";
    // 12 keys from one network each type wrong link codes for the victim's email.
    const seen = [];
    for (let k = 0; k < 12; k++) {
      const cli = keyAccount(s.base);
      for (let i = 0; i < 2; i++) seen.push((await cli.call("POST", "/account/email/confirm", { email, code: "00000000" }, { "x-forwarded-for": "10.7.0.1" })).status);
    }
    assert.equal(seen[0], 401);
    assert.equal(seen[seen.length - 1], 429, "the link attempts have their own cap");
    const h = { "x-forwarded-for": "10.7.0.1" };
    await req("POST", "/auth/code", { body: { email }, headers: h });
    assert.equal((await req("POST", "/auth/verify", { body: { email, code: await codeFromLog(s, email), client: "web" }, headers: h })).status, 200);
  } finally {
    await s.stop();
  }
});

test("codes requested from elsewhere don't cancel the real person's", async () => {
  const s = await startServer({ env: { MOSAIPY_BEHIND_PROXY: "1" } });
  try {
    const req = client(s.base);
    const email = "victim@example.com";
    const me = { "x-forwarded-for": "10.1.1.1" };
    await req("POST", "/auth/code", { body: { email }, headers: me });
    const mine = await codeFromLog(s, email);
    // Someone else asks for codes for the same email, from another /48, again and again.
    for (let i = 0; i < 12; i++) await req("POST", "/auth/code", { body: { email }, headers: { "x-forwarded-for": `2001:db8:77:${i}::1` } });
    const r = await req("POST", "/auth/verify", { body: { email, code: mine, client: "web" }, headers: me });
    assert.equal(r.status, 200, r.text);
  } finally {
    await s.stop();
  }
});

test("one IPv6 /48 can't use up an email's daily failures on its own", async () => {
  const s = await startServer({ env: { MOSAIPY_BEHIND_PROXY: "1" } });
  try {
    const req = client(s.base);
    const email = "target@example.com";
    // 10 wrong codes from each of 40 /56s, all in the same /48: 400 failures.
    for (let n = 0; n < 40; n++) {
      const h = { "x-forwarded-for": `2001:db8:5:${(n * 256).toString(16)}::1` };
      for (let k = 0; k < 10; k++) await req("POST", "/auth/verify", { body: { email, code: "00000000", client: "web" }, headers: h });
    }
    // The real person, from a new network, still gets in.
    const me = { "x-forwarded-for": "10.2.2.2" };
    await req("POST", "/auth/code", { body: { email }, headers: me });
    const r = await req("POST", "/auth/verify", { body: { email, code: await codeFromLog(s, email), client: "web" }, headers: me });
    assert.equal(r.status, 200, r.text);
  } finally {
    await s.stop();
  }
});

test("a few addresses asking codes for made-up emails can't lock new people out", async () => {
  const s = await startServer({ env: { MOSAIPY_BEHIND_PROXY: "1", MOSAIPY_EMAILS_PER_HOUR: "40" } });
  try {
    const req = client(s.base);
    // Six addresses on six networks, each asking as many codes as its own limits allow.
    for (let n = 0; n < 6; n++) {
      for (let i = 0; i < 20; i++) {
        await req("POST", "/auth/code", { body: { email: `fake${n}-${i}@example.com` }, headers: { "x-forwarded-for": `198.18.${20 + n}.1` } });
      }
    }
    // Someone new, from another network, still gets a code.
    const r = await req("POST", "/auth/code", { body: { email: "newcomer@example.com" }, headers: { "x-forwarded-for": "198.18.99.1" } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    await codeFromLog(s, "newcomer@example.com");
    // The same network, after its share, waits; a LAN address is not counted per network.
    const more = await req("POST", "/auth/code", { body: { email: "fake-more@example.com" }, headers: { "x-forwarded-for": "198.18.20.77" } });
    assert.equal(more.status, 429);
  } finally {
    await s.stop();
  }
});

test("behind Cloudflare the caller is CF-Connecting-IP, only on connections from Cloudflare", () => {
  for (const ip of ["104.16.1.1", "162.159.0.1", "2606:4700::1", "2a06:98c7::1"]) assert.ok(isCloudflare(ip), ip);
  for (const ip of ["8.8.8.8", "2a06:98c8::1", "10.0.0.1", ""]) assert.ok(!isCloudflare(ip), ip);
  const saved = { proxy: process.env.MOSAIPY_BEHIND_PROXY, cf: process.env.MOSAIPY_CLOUDFLARE };
  process.env.MOSAIPY_BEHIND_PROXY = "1";
  try {
    // Traefik on a private address adds the edge that connected to it, last.
    const req = (edge, cf) => ({ headers: { "x-forwarded-for": `9.9.9.9, ${edge}`, "cf-connecting-ip": cf }, socket: { remoteAddress: "172.18.0.2" } });
    delete process.env.MOSAIPY_CLOUDFLARE;
    assert.equal(clientIp(req("104.16.1.1", "203.0.113.5")), "104.16.1.1", "off unless MOSAIPY_CLOUDFLARE=1");
    process.env.MOSAIPY_CLOUDFLARE = "1";
    assert.equal(clientIp(req("104.16.1.1", "203.0.113.5")), "203.0.113.5");
    assert.equal(clientIp(req("2606:4700::1", "2001:db8::7")), "2001:db8::7");
    // Straight to the origin, the header is someone's claim: ignored.
    assert.equal(clientIp(req("198.51.100.9", "203.0.113.5")), "198.51.100.9");
    assert.equal(clientIp(req("104.16.1.1", "not an address")), "104.16.1.1");
  } finally {
    for (const [k, v] of [["MOSAIPY_BEHIND_PROXY", saved.proxy], ["MOSAIPY_CLOUDFLARE", saved.cf]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
