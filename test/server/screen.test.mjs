// The screen <-> server protocol (see server/src/screen.mjs).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { startServer, client, keyAccount, fakeScreen, signatureHeaders, newKeyPair } from "./helpers.mjs";

let server, request, owner, BASE;
const BUNDLE = "module.exports={default:function(){return null}};";
let app;
before(async () => {
  server = await startServer();
  BASE = server.base;
  request = client(BASE);
  owner = keyAccount(BASE);
  app = (await owner.call("POST", "/miniapps", { name: "clock", code: BUNDLE })).data.miniapp;
});
after(() => server.stop());

const storedScreen = (id) => {
  const db = new DatabaseSync(server.dbFile());
  const row = db.prepare("SELECT * FROM screens WHERE id = ?").get(id);
  db.close();
  return { ...row, info: JSON.parse(row.info) };
};
const hashOf = (s) => createHash("sha256").update(s).digest("hex");

// ---------------------------------------------------------------- new routes

test("new: announce, unpaired heartbeat, pair, paired heartbeat", async () => {
  const s = fakeScreen(BASE);
  const a = await s.announce({ model: "Tab S9", brand: "Samsung", android: "14", appVersion: "1.0.0" });
  assert.equal(a.status, 200, a.text);
  assert.deepEqual(Object.keys(a.data).sort(), ["code", "id", "paired"]);
  assert.match(a.data.code, /^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
  assert.equal(a.data.paired, false);

  const u = await s.heartbeat({ model: "Tab S9", battery: 0.9 });
  assert.deepEqual(Object.keys(u.data).sort(), ["code", "expires", "paired"]);
  assert.equal(u.data.paired, false);
  assert.equal(u.data.code, a.data.code);

  const p = await owner.call("POST", "/screens/pair", { code: a.data.code.toLowerCase().replace("-", " "), name: "Hall" });
  assert.equal(p.status, 200, p.text);
  await owner.call("POST", `/screens/${s.id}`, { miniapp: app.id, pin: "4321", coming: "Christmas tree" });
  // coming is cleared by assigning a mini app: set it again afterwards.
  await owner.call("POST", `/screens/${s.id}`, { coming: "Christmas tree" });
  await owner.call("POST", `/screens/${s.id}`, { command: 'message:{"hi":1}' });

  const b = await s.heartbeat({
    model: "Tab S9", brand: "Samsung", android: "14", appVersion: "1.0.0", width: 2560, height: 1600, battery: 0.8, charging: true,
    error: "oops", safeMode: true, freeStorageMb: 120, clockOffset: 400, miniappStatus: '{"ok":true}', bogus: "dropped",
  });
  assert.equal(b.status, 200, b.text);
  assert.deepEqual(b.data, {
    paired: true,
    pairing: b.data.pairing,
    owner: b.data.owner,
    code: a.data.code,
    name: "Hall",
    pin: "4321",
    command: 'message:{"hi":1}',
    commandId: b.data.commandId,
    miniapp: { id: app.id, name: "clock", hash: hashOf(BUNDLE), version: 1 },
    coming: "Christmas tree",
  });
  const row = storedScreen(s.id);
  assert.equal(row.info.miniappStatus, '{"ok":true}');
  assert.equal(row.info.safeMode, true);
  assert.equal(row.info.bogus, undefined);
  assert.match(b.data.commandId, /^[0-9a-f]{32}$/);
  assert.equal(row.command, null, "without acks the command is delivered once");

  // The account API shows the English info.
  const view = (await owner.call("GET", `/screens/${s.id}`)).data.screen;
  assert.equal(view.info.width, 2560);
  assert.equal(view.pinSet, true);
  assert.deepEqual(view.miniapp, { id: app.id, name: "clock", version: 1, applied: null });

  // Transient fields disappear when the tablet stops reporting them.
  const c = await s.heartbeat({ model: "Tab S9", battery: 0.7 });
  assert.equal(c.data.command, null);
  const after = storedScreen(s.id).info;
  for (const k of ["error", "safeMode", "freeStorageMb", "clockOffset", "miniappStatus"]) assert.equal(after[k], undefined, k);
  assert.equal(after.brand, "Samsung", "stable fields are kept");

  // Bundle: only the assigned one.
  const bundle = await s.bundle(hashOf(BUNDLE));
  assert.equal(bundle.status, 200);
  assert.equal(bundle.text, BUNDLE);
  const other = await s.bundle("0".repeat(64));
  assert.equal(other.status, 404);
  assert.equal(other.data.error, "not assigned");
});

test("new: commands are queued in English and delivered as they are", async () => {
  const s = fakeScreen(BASE);
  const a = await s.announce();
  await owner.call("POST", "/screens/pair", { code: a.data.code });
  for (const command of ["reload", "restart", "update"]) {
    assert.equal((await owner.call("POST", `/screens/${s.id}`, { command })).status, 200);
    assert.equal((await s.heartbeat()).data.command, command);
  }
});

test("new: bad signatures and errors use { error }", async () => {
  const s = fakeScreen(BASE);
  const noKey = await request("POST", "/screen/announce", { body: { info: {} } });
  assert.equal(noKey.status, 401);
  assert.deepEqual(noKey.data, { error: "invalid signature" });
  const hb = await request("POST", "/screen/heartbeat", { body: { info: {} }, headers: { "x-screen": "0".repeat(32) } });
  assert.equal(hb.status, 401);
  assert.deepEqual(hb.data, { error: "invalid signature" });
  // Announcing with someone else's key: the signature does not match.
  const victim = newKeyPair();
  const text = JSON.stringify({ key: victim.pub, info: {} });
  const forged = await request("POST", "/screen/announce", { body: text, headers: signatureHeaders(s.key.privateKey, "POST", "/screen/announce", text, { host: new URL(BASE).host }) });
  assert.equal(forged.status, 401);
  // A replayed request (same nonce) is refused.
  const a = await s.announce();
  const body = JSON.stringify({ info: {} });
  const headers = { ...signatureHeaders(s.key.privateKey, "POST", "/screen/heartbeat", body, { host: new URL(BASE).host }), "x-screen": a.data.id };
  assert.equal((await request("POST", "/screen/heartbeat", { body, headers })).status, 200);
  assert.equal((await request("POST", "/screen/heartbeat", { body, headers })).status, 401);
});

test("new: a rebooted tablet announcing again is the same screen", async () => {
  const s = fakeScreen(BASE);
  const a = await s.announce();
  const again = await s.announce();
  assert.equal(again.data.id, a.data.id);
});

test("/apk.json: the modern build at the top level, the compat one under compat", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  mkdirSync(join(server.dir, "apk"), { recursive: true });
  writeFileSync(join(server.dir, "apk", "apk.json"), JSON.stringify({
    version: "1.0.0", versionCode: 2, size: 100, sha256: "a".repeat(64),
    compat: { version: "1.0.0", versionCode: 1, size: 90, sha256: "b".repeat(64) },
  }));
  const j = (await request("GET", "/apk.json")).data;
  assert.equal(j.version, "1.0.0");
  assert.equal(j.versionCode, 2);
  assert.equal(j.compat.versionCode, 1);
  assert.equal(j.compat.sha256, "b".repeat(64));
  assert.equal(j.versione, undefined);
  assert.equal(j.android5, undefined);
});

test("the old protocol is gone: Italian routes, unsigned host, /salute", async () => {
  assert.equal((await request("POST", "/schermo/battito", { body: { info: {} } })).status, 404);
  assert.equal((await request("GET", "/salute")).status, 404);
  // A signature that doesn't name the server (the old format) is refused.
  const s = fakeScreen(BASE);
  const a = await s.announce();
  const body = JSON.stringify({ info: {} });
  const headers = { ...signatureHeaders(s.key.privateKey, "POST", "/screen/heartbeat", body, { host: new URL(BASE).host }), "x-screen": a.data.id };
  delete headers["x-sig"];
  assert.equal((await request("POST", "/screen/heartbeat", { body, headers })).status, 401);
});

test("new: a command stays until the screen acknowledges it", async () => {
  const s = fakeScreen(BASE);
  const a = await s.announce();
  await owner.call("POST", "/screens/pair", { code: a.data.code });
  await owner.call("POST", `/screens/${s.id}`, { command: "reload" });
  const beat = (ack) => s.signed("POST", "/screen/heartbeat", { info: {}, ack });
  const first = await beat(null);
  assert.equal(first.data.command, "reload");
  // The response got lost: the next heartbeat still has no ack, and gets it again.
  const again = await beat(null);
  assert.equal(again.data.command, "reload");
  assert.equal(again.data.commandId, first.data.commandId);
  const acked = await beat(first.data.commandId);
  assert.equal(acked.data.command, null);
  assert.equal(storedScreen(s.id).command, null);
  assert.equal((await beat(first.data.commandId)).data.command, null);
  // A new command, even the same text, has a new id.
  await owner.call("POST", `/screens/${s.id}`, { command: "reload" });
  const next = await beat(first.data.commandId);
  assert.equal(next.data.command, "reload");
  assert.notEqual(next.data.commandId, first.data.commandId);
});

test("the host is signed, and a signature for another host is refused", async () => {
  const s = fakeScreen(BASE);
  await s.announce();
  const host = new URL(BASE).host;
  const body = JSON.stringify({ info: {} });
  const send = (h) => request("POST", "/screen/heartbeat", { body, headers: { ...signatureHeaders(s.key.privateKey, "POST", "/screen/heartbeat", body, { host: h }), "x-screen": s.id } });
  assert.equal((await send(host)).status, 200, "signed for this server");
  assert.equal((await send("relay.example")).status, 401, "signed for another server");
});

test("new: commands queue up instead of replacing each other", async () => {
  const s = fakeScreen(BASE);
  const a = await s.announce();
  await owner.call("POST", "/screens/pair", { code: a.data.code });
  for (const n of [1, 2, 3]) await owner.call("POST", `/screens/${s.id}`, { command: `message:{"n":${n}}` });
  await owner.call("POST", `/screens/${s.id}`, { command: "reload" });
  await owner.call("POST", `/screens/${s.id}`, { command: "reload" }); // already on its way: once
  const beat = (ack) => s.signed("POST", "/screen/heartbeat", { info: {}, ack });
  const got = [];
  let r = await beat(null);
  for (let i = 0; i < 10 && r.data.command; i++) {
    got.push(r.data.command);
    r = await beat(r.data.commandId);
  }
  assert.deepEqual(got, ['message:{"n":1}', 'message:{"n":2}', 'message:{"n":3}', "reload"]);
  assert.equal(r.data.command, null);
});

test("legacy: queued commands go out one per heartbeat", async () => {
  const s = fakeScreen(BASE);
  const a = await s.announce();
  await owner.call("POST", "/screens/pair", { code: a.data.code });
  await owner.call("POST", `/screens/${s.id}`, { command: "reload" });
  await owner.call("POST", `/screens/${s.id}`, { command: "restart" });
  assert.equal((await s.heartbeat()).data.command, "reload");
  assert.equal((await s.heartbeat()).data.command, "restart");
  assert.equal((await s.heartbeat()).data.command, null);
});

test("message: commands must carry valid JSON", async () => {
  const s = fakeScreen(BASE);
  const a = await s.announce();
  await owner.call("POST", "/screens/pair", { code: a.data.code });
  assert.equal((await owner.call("POST", `/screens/${s.id}`, { command: "message:{not json" })).status, 400);
  assert.equal((await owner.call("POST", `/screens/${s.id}`, { command: 'message:{"ok":true}' })).status, 200);
});
