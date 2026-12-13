// The database: a new installation gets the current schema; restarting changes nothing;
// a database this server did not create is refused instead of being touched.

import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { startServer } from "./helpers.mjs";

const SERVER = fileURLToPath(new URL("../../server/src/server.mjs", import.meta.url));
const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);

test("a new installation gets mosaipy.db, bundles/ and the current schema version", async () => {
  const fresh = await startServer();
  try {
    assert.match(fresh.dbFile(), /mosaipy\.db$/);
    const db = new DatabaseSync(fresh.dbFile(), { readOnly: true });
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 6);
    // The lookups by account, mini app and old pairing code use an index, not a full scan.
    const plan = (sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(" | ");
    for (const sql of [
      "SELECT * FROM screens WHERE account_id = 'a'",
      "SELECT COUNT(*) FROM screens WHERE miniapp_id = 'm'",
      "SELECT * FROM screens WHERE prev_code = 'ABCDEFGH'",
      "SELECT * FROM screens WHERE pending_account = 'a'",
      "SELECT * FROM miniapps WHERE account_id = 'a'",
      "SELECT * FROM reports WHERE account_id = 'a'",
      "SELECT * FROM account_keys WHERE account_id = 'a'",
    ]) assert.match(plan(sql), /USING (COVERING )?INDEX/, sql);
    // Freed space goes back to the disk (see db.mjs).
    assert.equal(db.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 2);
    for (const t of ["accounts", "screens", "miniapps", "sessions", "oauth_clients"]) assert.ok(tables(db).includes(t), t);
    db.close();
    assert.ok(readdirSync(fresh.dir).includes("bundles"));
  } finally {
    await fresh.stop();
  }
});

test("restarting on the same data changes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mosaipy-schema-"));
  try {
    const first = await startServer({ dataDir: dir });
    await first.stop();
    const before = readdirSync(dir).sort();
    const second = await startServer({ dataDir: dir });
    await second.stop();
    assert.deepEqual(readdirSync(dir).sort().filter((f) => !f.endsWith("-wal") && !f.endsWith("-shm")), before.filter((f) => !f.endsWith("-wal") && !f.endsWith("-shm")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a database this server did not create is refused and left as it is", () => {
  const dir = mkdtempSync(join(tmpdir(), "mosaipy-schema-"));
  try {
    const db = new DatabaseSync(join(dir, "mosaipy.db"));
    db.exec("CREATE TABLE something_else (x TEXT); INSERT INTO something_else VALUES ('keep me');");
    db.close();
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", SERVER], {
      env: { ...process.env, MOSAIPY_DATA: dir, PORT: "0", MOSAIPY_LOG: "0" },
      encoding: "utf8",
      timeout: 15000,
    });
    assert.notEqual(r.status, 0, "the server must not start");
    assert.match(r.stderr + r.stdout, /unknown database/);
    const after = new DatabaseSync(join(dir, "mosaipy.db"), { readOnly: true });
    assert.deepEqual(tables(after), ["something_else"]);
    assert.equal(after.prepare("PRAGMA user_version").get().user_version, 0);
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
