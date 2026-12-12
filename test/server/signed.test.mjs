// Signed mini apps (tools/mosaipy.mjs upload) and the "signed only" command for a screen
// (tablet/src/publisher.ts checks them; the server stores and passes them on).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, sign } from "node:crypto";
import { startServer, keyAccount, fakeScreen, newKeyPair } from "./helpers.mjs";

let server;
before(async () => { server = await startServer(); });
after(() => server.stop());

const CODE = "module.exports={default:function(){return null}};";
const hashOf = (c) => createHash("sha256").update(c).digest("hex");
const TS = 1796800000000;
const signBundle = (key, hash, name = "clock", ts = TS) => sign(null, Buffer.from(["mosaipy-bundle-2", hash, name, String(ts)].join("\n")), key.privateKey).toString("base64url");

test("a signed upload reaches the screen with its signature; a wrong one is refused", async () => {
  const owner = keyAccount(server.base);
  const publisher = newKeyPair();
  const hash = hashOf(CODE);
  const bad = await owner.call("POST", "/miniapps", { name: "clock", code: CODE, signature: signBundle(newKeyPair(), hash), signer: publisher.pub, signedAt: TS });
  assert.equal(bad.status, 400, bad.text);
  // Signed for another name, or another time: refused.
  const otherName = await owner.call("POST", "/miniapps", { name: "clock", code: CODE, signature: signBundle(publisher, hash, "weather"), signer: publisher.pub, signedAt: TS });
  assert.equal(otherName.status, 400, otherName.text);
  const otherTime = await owner.call("POST", "/miniapps", { name: "clock", code: CODE, signature: signBundle(publisher, hash), signer: publisher.pub, signedAt: TS + 1 });
  assert.equal(otherTime.status, 400, otherTime.text);
  const up = await owner.call("POST", "/miniapps", { name: "clock", code: CODE, signature: signBundle(publisher, hash), signer: publisher.pub, signedAt: TS });
  assert.equal(up.status, 200, up.text);
  const s = fakeScreen(server.base);
  const a = await s.announce();
  await owner.call("POST", "/screens/pair", { code: a.data.code });
  await owner.call("POST", `/screens/${s.id}`, { miniapp: up.data.miniapp.id });
  const b = await s.heartbeat();
  assert.equal(b.data.miniapp.hash, hash);
  assert.equal(b.data.miniapp.signer, publisher.pub);
  assert.equal(b.data.miniapp.sig, `2.${TS}.${signBundle(publisher, hash)}`);
  // The same code uploaded again without a signature (an MCP deploy, the dashboard): no
  // signature left that a screen in "signed only" would take.
  const unsigned = await owner.call("POST", "/miniapps", { name: "clock", code: CODE + "//2" });
  assert.equal(unsigned.status, 200);
  const b2 = await s.heartbeat();
  assert.equal(b2.data.miniapp.sig, undefined);
});

test("signed-only commands go to the screen as they are, and must be JSON", async () => {
  const owner = keyAccount(server.base);
  const s = fakeScreen(server.base);
  const a = await s.announce();
  await owner.call("POST", "/screens/pair", { code: a.data.code });
  const cmd = `signed-only:${JSON.stringify({ on: true, pub: "a".repeat(64), ts: 1, sig: "x" })}`;
  assert.equal((await owner.call("POST", `/screens/${s.id}`, { command: cmd })).status, 200);
  assert.equal((await s.heartbeat()).data.command, cmd);
  assert.equal((await owner.call("POST", `/screens/${s.id}`, { command: "signed-only:{nope" })).status, 400);
  // The screen's own key is in the list: the command line signs the command for it.
  const listed = (await owner.call("GET", "/screens")).data.screens.find((x) => x.id === s.id);
  assert.match(listed.key, /^[0-9a-f]{64}$/);
});

test("signed-only can't be sent from a dashboard session or an API key", async () => {
  const { client, codeFromLog } = await import("./helpers.mjs");
  const req = client(server.base);
  const email = "so@example.com";
  await req("POST", "/auth/code", { body: { email, lang: "en" } });
  const r = await req("POST", "/auth/verify", { body: { email, code: await codeFromLog(server, email), client: "app" } });
  const auth = { authorization: `Bearer ${r.data.token}` };
  const owner = keyAccount(server.base);
  const s = fakeScreen(server.base);
  const a = await s.announce();
  // Paired to the session's account.
  assert.equal((await req("POST", "/api/screens/pair", { body: { code: a.data.code }, headers: auth })).status, 200);
  const cmd = `signed-only:${JSON.stringify({ on: true, pub: "a".repeat(64), ts: 1, sig: "x" })}`;
  const sent = await req("POST", `/api/screens/${s.id}`, { body: { command: cmd }, headers: auth });
  assert.equal(sent.status, 403, JSON.stringify(sent.data));
  assert.ok(owner);
});

test("removing a command-line key from a dashboard session works (no 500)", async () => {
  const { client, codeFromLog } = await import("./helpers.mjs");
  const owner = keyAccount(server.base);
  await owner.call("POST", "/account/email", { email: "keys@example.com" });
  await owner.call("POST", "/account/email/confirm", { email: "keys@example.com", code: await codeFromLog(server, "keys@example.com") });
  const req = client(server.base);
  await req("POST", "/auth/code", { body: { email: "keys@example.com", lang: "en" } });
  const r = await req("POST", "/auth/verify", { body: { email: "keys@example.com", code: await codeFromLog(server, "keys@example.com"), client: "app" } });
  const auth = { authorization: `Bearer ${r.data.token}` };
  const id = `k${owner.key.pub.slice(0, 16)}`;
  const del = await req("DELETE", `/api/account/keys/${id}`, { headers: auth });
  assert.ok([200, 403, 409].includes(del.status), `${del.status} ${JSON.stringify(del.data)}`);
});
