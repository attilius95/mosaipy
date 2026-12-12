// Pairing from another network waits for Accept on the screen; from the screen's own network
// it is immediate. The server runs behind a (pretend) proxy, so X-Forwarded-For sets the
// address each request comes from.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { startServer, keyAccount, fakeScreen } from "./helpers.mjs";

let server;
before(async () => {
  server = await startServer({ env: { MOSAIPY_BEHIND_PROXY: "1" } });
});
after(() => server.stop());

const HOME = { "x-forwarded-for": "203.0.113.10" };
const AWAY = { "x-forwarded-for": "198.51.100.77" };

/** A screen whose requests come from `from`. */
function screenFrom(from) {
  const s = fakeScreen(server.base);
  const signed = s.signed;
  s.signed = (m, p, b, extra = {}) => signed(m, p, b, { ...from, ...extra });
  s.answer = (id, accept) => s.signed("POST", "/screen/heartbeat", { info: {}, confirm: { id, accept } });
  return s;
}
const row = (id) => {
  const db = new DatabaseSync(server.dbFile(), { readOnly: true });
  const r = db.prepare("SELECT * FROM screens WHERE id = ?").get(id);
  db.close();
  return r;
};

test("from the screen's network: paired at once, nothing to confirm", async () => {
  const s = screenFrom(HOME);
  const a = await s.announce();
  const owner = keyAccount(server.base);
  const p = await owner.call("POST", "/screens/pair", { code: a.data.code }, HOME);
  assert.equal(p.status, 200, p.text);
  assert.equal((await s.heartbeat()).data.paired, true);
});

test("from another network: pending until Accept, and only the named request is accepted", async () => {
  const s = screenFrom(HOME);
  const a = await s.announce();
  const remote = keyAccount(server.base);
  const p = await remote.call("POST", "/screens/pair", { code: a.data.code, name: "Lobby" }, AWAY);
  assert.equal(p.status, 409, p.text);
  assert.equal(p.data.pending, true);
  assert.match(p.data.error, /confirm on the screen/);
  assert.equal(row(s.id).account_id, null, "not paired yet");

  const h = await s.heartbeat();
  assert.equal(h.data.paired, false);
  assert.ok(h.data.confirm, "the screen is asked");
  assert.match(h.data.confirm.by, /^account [0-9a-f]{6}$/, "a key account has no email");

  // An answer that names another request changes nothing.
  const wrong = await s.answer("0".repeat(32), true);
  assert.equal(wrong.data.paired, false);
  assert.equal(row(s.id).account_id, null);

  const ok = await s.answer(h.data.confirm.id, true);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.paired, true);
  assert.equal(ok.data.name, "Lobby");
  const list = await remote.call("GET", "/screens");
  assert.equal(list.data.screens.length, 1);
});

test("declined: not paired, and the code changes", async () => {
  const s = screenFrom(HOME);
  const a = await s.announce();
  const remote = keyAccount(server.base);
  assert.equal((await remote.call("POST", "/screens/pair", { code: a.data.code }, AWAY)).status, 409);
  const h = await s.heartbeat();
  const no = await s.answer(h.data.confirm.id, false);
  assert.equal(no.data.paired, false);
  assert.notEqual(no.data.code, a.data.code, "a new code");
  assert.equal(no.data.confirm, undefined);
  assert.equal(row(s.id).pending_id, null);
  assert.equal((await remote.call("POST", "/screens/pair", { code: a.data.code }, AWAY)).status, 404, "the old code is gone");
});

test("an expired request cannot be accepted", async () => {
  const s = screenFrom(HOME);
  const a = await s.announce();
  const remote = keyAccount(server.base);
  await remote.call("POST", "/screens/pair", { code: a.data.code }, AWAY);
  const id = (await s.heartbeat()).data.confirm.id;
  const db = new DatabaseSync(server.dbFile());
  db.prepare("UPDATE screens SET pending_expires = 1 WHERE id = ?").run(s.id);
  db.close();
  assert.equal((await s.heartbeat()).data.confirm, undefined, "no longer shown");
  assert.equal((await s.answer(id, true)).data.paired, false);
  assert.equal(row(s.id).account_id, null);
});

test("a waiting request is not replaced by another account's; the check digits match", async () => {
  const s = screenFrom(HOME);
  const a = await s.announce();
  const first = keyAccount(server.base);
  const p = await first.call("POST", "/screens/pair", { code: a.data.code }, AWAY);
  assert.equal(p.status, 409);
  assert.match(p.data.check, /^\d{3}$/);
  assert.match(p.data.error, new RegExp(`enter the number ${p.data.check}`));
  const h = await s.heartbeat();
  assert.equal(h.data.confirm.check, p.data.check, "the tablet shows the same digits");
  // Someone else with the same code, while it waits: refused, and the first stays.
  const other = await keyAccount(server.base).call("POST", "/screens/pair", { code: a.data.code }, { "x-forwarded-for": "192.0.2.50" });
  assert.equal(other.status, 409);
  assert.equal(other.data.busy, true);
  assert.equal(other.data.pending, undefined);
  assert.equal((await s.heartbeat()).data.confirm.id, h.data.confirm.id);
  // The same account asking again gets the same request back.
  const again = await first.call("POST", "/screens/pair", { code: a.data.code }, AWAY);
  assert.equal(again.data.check, p.data.check);
});

test("a tablet that always asks: even from its own network", async () => {
  const s = screenFrom(HOME);
  const a = await s.announce({ model: "Test", confirmPairing: true });
  const owner = keyAccount(server.base);
  const p = await owner.call("POST", "/screens/pair", { code: a.data.code }, HOME);
  assert.equal(p.status, 409, p.text);
  assert.equal(p.data.pending, true);
  assert.equal(row(s.id).account_id, null);
});

test("MOSAIPY_PAIRING_CONFIRM=always: every pairing waits for the screen", async () => {
  const strict = await startServer({ env: { MOSAIPY_BEHIND_PROXY: "1", MOSAIPY_PAIRING_CONFIRM: "always" } });
  try {
    const s = fakeScreen(strict.base);
    const signed = s.signed;
    s.signed = (m, p, b, extra = {}) => signed(m, p, b, { ...HOME, ...extra });
    const a = await s.announce();
    const p = await keyAccount(strict.base).call("POST", "/screens/pair", { code: a.data.code }, HOME);
    assert.equal(p.status, 409, `${p.status} ${p.text} / announce ${a.status} ${a.text}`);
    assert.equal(p.data.pending, true);
  } finally {
    await strict.stop();
  }
});

test("whoever keeps asking after each Decline runs out, the owner does not", async () => {
  const s = screenFrom(HOME);
  await s.announce();
  const attacker = keyAccount(server.base);
  const EVIL = { "x-forwarded-for": "198.51.100.200" };
  for (let i = 0; i < 3; i++) {
    const code = (await s.heartbeat()).data.code;
    assert.equal((await attacker.call("POST", "/screens/pair", { code }, EVIL)).status, 409);
    const h = await s.heartbeat();
    await s.answer(h.data.confirm.id, false);
  }
  const code = (await s.heartbeat()).data.code;
  assert.equal((await attacker.call("POST", "/screens/pair", { code }, EVIL)).status, 429, "the attacker is out of tries");
  const owner = await keyAccount(server.base).call("POST", "/screens/pair", { code }, { "x-forwarded-for": "192.0.2.77" });
  assert.equal(owner.status, 409);
  assert.equal(owner.data.pending, true, "the owner can still ask");
});

test("the code of a screen paired to another account answers like an unknown one", async () => {
  const s = screenFrom(HOME);
  const a = await s.announce();
  const owner = keyAccount(server.base);
  assert.equal((await owner.call("POST", "/screens/pair", { code: a.data.code }, HOME)).status, 200);
  const other = await keyAccount(server.base).call("POST", "/screens/pair", { code: a.data.code }, HOME);
  assert.equal(other.status, 404);
  assert.match(other.data.error, /unknown or expired code/);
});
