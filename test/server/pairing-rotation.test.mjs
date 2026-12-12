// The rotating pairing code, against a server with short timings (3 s code, 3 s grace).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, keyAccount, fakeScreen, wait } from "./helpers.mjs";

let server, account;
before(async () => {
  server = await startServer({ env: { MOSAIPY_PAIRING_TTL: "3", MOSAIPY_PAIRING_GRACE: "3" } });
  account = keyAccount(server.base);
});
after(() => server.stop());

async function screen() {
  const s = fakeScreen(server.base);
  const a = await s.announce();
  return { s, code: a.data.code };
}
const pair = async (code) => (await account.call("POST", "/screens/pair", { code })).status;

test("the code changes after its lifetime, and the old one still pairs during the grace", async () => {
  const { s, code } = await screen();
  await wait(3500);
  const b = await s.heartbeat();
  assert.notEqual(b.data.code, code);
  assert.equal(await pair(code), 200);
});

test("after the grace an old code (a photo) does not pair; the current one does", async () => {
  const { s, code } = await screen();
  await wait(3500);
  await s.heartbeat(); // rotates: `code` becomes the previous one
  await wait(3500);
  await s.heartbeat(); // rotates again: the first one is gone
  assert.equal(await pair(code), 404);
  const current = (await s.heartbeat()).data.code;
  assert.equal(await pair(current), 200);
});

test("the code of a screen that is off expires without heartbeats", async () => {
  const { code } = await screen();
  await wait(7000);
  assert.equal(await pair(code), 404);
});

test("the per-address cap stops whoever opens a new account for each attempt", async () => {
  let stopped = false;
  for (let i = 0; i < 40 && !stopped; i++) {
    const r = await keyAccount(server.base).call("POST", "/screens/pair", { code: "AAAA-BBBB" });
    if (r.status === 429) stopped = true;
  }
  assert.ok(stopped);
});
