// The space free accounts share (MOSAIPY_FREE_STORAGE_MB) counts only accounts that are
// still limited, and a report token held by an alias account takes no data.

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startServer, keyAccount, codeFromLog, client } from "./helpers.mjs";

async function withEmail(s, email) {
  const k = keyAccount(s.base);
  await k.call("POST", "/account/email", { email });
  const done = await k.call("POST", "/account/email/confirm", { email, code: await codeFromLog(s, email) });
  assert.equal(done.status, 200, done.text);
  return k;
}

test("what a promoted account stores doesn't use up the free accounts' space", async () => {
  const s = await startServer({ env: { MOSAIPY_FREE_MINIAPPS: "1", MOSAIPY_FREE_STORAGE_MB: "1" } });
  try {
    // A free account, then listed in allowed-emails.txt: no limit any more.
    const promoted = await withEmail(s, "customer@example.com");
    writeFileSync(join(s.dir, "allowed-emails.txt"), "customer@example.com\n");
    assert.equal((await promoted.call("POST", "/miniapps", { name: "big", code: "x".repeat(1024 * 1024) })).status, 200);
    assert.equal((await promoted.call("POST", "/miniapps", { name: "big2", code: "x".repeat(1024 * 1024) })).status, 200);
    // A free account still has the whole shared megabyte.
    const free = await withEmail(s, "free@example.com");
    const up = await free.call("POST", "/miniapps", { name: "small", code: "x".repeat(1024) });
    assert.equal(up.status, 200, up.text);
    const rep = await free.call("POST", "/reports", {});
    assert.equal(rep.status, 200, rep.text);
    assert.equal((await client(s.base)("POST", rep.data.url, { body: { ok: true } })).status, 200);
  } finally {
    await s.stop();
  }
});

test("a report token held by an alias account takes no data", async () => {
  const s = await startServer({ env: { MOSAIPY_SIGNUPS: "open", MOSAIPY_FREE_MINIAPPS: "1" } });
  try {
    const req = client(s.base);
    const signIn = async (email) => {
      await req("POST", "/auth/code", { body: { email, lang: "en" } });
      const r = await req("POST", "/auth/verify", { body: { email, code: await codeFromLog(s, email), client: "app" } });
      assert.equal(r.status, 200, r.text);
    };
    await signIn("person@example.com");
    await signIn("person+two@example.com");
    // A token the alias account got before the rule existed: written straight into the database.
    const db = new DatabaseSync(s.dbFile());
    const token = "ab".repeat(32);
    const own = "cd".repeat(32);
    const id = (email) => db.prepare("SELECT id FROM accounts WHERE email = ?").get(email).id;
    db.prepare("INSERT INTO reports (token, account_id, created) VALUES (?, ?, ?)").run(token, id("person+two@example.com"), Math.floor(Date.now() / 1000));
    db.prepare("INSERT INTO reports (token, account_id, created) VALUES (?, ?, ?)").run(own, id("person@example.com"), Math.floor(Date.now() / 1000));
    db.close();
    const refused = await req("POST", `/r/${token}`, { body: { x: 1 } });
    assert.equal(refused.status, 403, refused.text);
    // The mailbox's first account is served as before.
    assert.equal((await req("POST", `/r/${own}`, { body: { x: 1 } })).status, 200);
  } finally {
    await s.stop();
  }
});
