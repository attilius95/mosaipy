// A tablet must tell "your owner removed you" (wipe) from "this server does not know you any
// more" (a database brought back from a backup: keep everything, ask to be paired again).
// The server gives each pairing an id; only the id of the pairing that ended wipes a tablet.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, rmSync } from "node:fs";
import { startServer, keyAccount, fakeScreen } from "./helpers.mjs";

async function paired(base, owner, screen = fakeScreen(base)) {
  const a = await screen.announce();
  const p = await owner.call("POST", "/screens/pair", { code: a.data.code, name: "Hall" });
  assert.equal(p.status, 200, p.text);
  return screen;
}

test("a pairing has an id and an owner tag; the id that ended comes back after unpairing", async () => {
  const s = await startServer();
  try {
    const anna = keyAccount(s.base), bruno = keyAccount(s.base);
    const fresh = fakeScreen(s.base);
    await fresh.announce();
    const never = (await fresh.heartbeat()).data;
    assert.equal(never.paired, false);
    assert.equal("unpaired" in never, false, "a screen never paired has no ended pairing");

    const screen = await paired(s.base, anna);
    const one = (await screen.heartbeat()).data;
    assert.equal(one.paired, true);
    assert.match(one.pairing, /^[0-9a-f]{32}$/);
    assert.match(one.owner, /^[0-9a-f]{32}$/);
    assert.deepEqual([one.pairing, one.owner], [(await screen.heartbeat()).data.pairing, (await screen.heartbeat()).data.owner], "the same at every heartbeat");
    // Not shown to the account: only the tablet needs it.
    const view = JSON.stringify((await anna.call("GET", `/screens/${screen.id}`)).data);
    assert.equal(view.includes(one.pairing), false);

    assert.equal((await anna.call("DELETE", `/screens/${screen.id}`)).status, 200);
    const gone = (await screen.heartbeat()).data;
    assert.equal(gone.paired, false);
    assert.equal(gone.unpaired, one.pairing, "the pairing that ended is named");

    // Paired again by the same account: a new pairing, the same owner. By another: another owner.
    const again = (await (await paired(s.base, anna, screen)).heartbeat()).data;
    assert.notEqual(again.pairing, one.pairing);
    assert.equal(again.owner, one.owner);
    await anna.call("DELETE", `/screens/${screen.id}`);
    const other = (await (await paired(s.base, bruno, screen)).heartbeat()).data;
    assert.notEqual(other.owner, one.owner);
  } finally {
    await s.stop();
  }
});

test("a database brought back from before the pairing names no ended pairing", async () => {
  const first = await startServer();
  const anna = keyAccount(first.base);
  const screen = fakeScreen(first.base);
  // The backup is taken while the tablet is announced but not paired yet.
  await screen.announce();
  await anna.call("GET", "/miniapps");
  const db = new DatabaseSync(first.dbFile());
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  copyFileSync(first.dbFile(), `${first.dbFile()}.backup`);
  await paired(first.base, anna, screen);
  const before = (await screen.heartbeat()).data;
  assert.equal(before.paired, true);
  await first.stop({ keep: true });
  copyFileSync(`${first.dbFile()}.backup`, first.dbFile());
  // What was written after the backup lives in these two: they go with the old file.
  for (const x of ["-wal", "-shm"]) rmSync(first.dbFile() + x, { force: true });

  const second = await startServer({ dataDir: first.dir });
  try {
    // The tablet now speaks to another port: a new fake with the same key and id.
    const same = fakeScreen(second.base, { key: screen.key, id: screen.id });
    const after = (await same.heartbeat()).data;
    assert.equal(after.paired, false);
    assert.equal("unpaired" in after, false, "nothing tells the tablet to wipe");
  } finally {
    await second.stop({ keep: false });
  }
});

test("an older database gets a pairing id for every paired screen", async () => {
  const first = await startServer();
  const anna = keyAccount(first.base);
  const screen = await paired(first.base, anna);
  await first.stop({ keep: true });
  // As version 4 left it: no pairing ids.
  const db = new DatabaseSync(first.dbFile());
  db.exec("ALTER TABLE screens DROP COLUMN pairing_id; ALTER TABLE screens DROP COLUMN unpaired_id; PRAGMA user_version = 4;");
  db.close();
  const second = await startServer({ dataDir: first.dir });
  try {
    const same = fakeScreen(second.base, { key: screen.key, id: screen.id });
    const b = (await same.heartbeat()).data;
    assert.equal(b.paired, true);
    assert.match(b.pairing, /^[0-9a-f]{32}$/);
  } finally {
    await second.stop({ keep: false });
  }
});
