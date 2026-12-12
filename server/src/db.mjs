// Storage: one SQLite database for accounts, keys, screens and mini apps, and the mini-app
// bundles as files on disk, named by their hash.
//
// Bundles live outside the database because they are the only big thing, and because a
// name that is the hash of the content cannot be overwritten by mistake: two different
// versions have two different names, and a screen holding a hash always downloads exactly
// what it was assigned.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync, readFileSync, existsSync, renameSync, unlinkSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { env } from "./env.mjs";
import { migrate } from "./migrate.mjs";

export const DATA_DIR = env("MOSAIPY_DATA", join(process.cwd(), ".data"));

export const DB_FILE = join(DATA_DIR, "mosaipy.db");
const BUNDLES_DIR = join(DATA_DIR, "bundles");

mkdirSync(BUNDLES_DIR, { recursive: true });
// Temporary files left behind by a crash halfway through a write.
for (const f of readdirSync(BUNDLES_DIR)) if (f.includes(".tmp-")) try { unlinkSync(join(BUNDLES_DIR, f)); } catch {}

export const db = new DatabaseSync(DB_FILE);
migrate(db, DB_FILE);
// Space freed by deletions (expired reports, old accounts) goes back to the disk a little at a
// time (see the cleanup in auth.mjs): a file that only grows would fill the disk sooner or
// later. Switching an existing database over takes one full VACUUM, once.
if (db.prepare("PRAGMA auto_vacuum").get().auto_vacuum !== 2) {
  db.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
}
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");

export const now = () => Math.floor(Date.now() / 1000);
export const newId = () => randomBytes(16).toString("hex");
export const sha256 = (b) => createHash("sha256").update(b).digest("hex");

// No 0/O, 1/I/L: the code is read off a screen across the room and typed by hand. Eight
// characters out of 31 are about 40 bits: with the per-account attempt cap nobody guesses it.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export function newPairingCode() {
  const b = randomBytes(8);
  let s = "";
  for (let i = 0; i < 8; i++) s += ALPHABET[b[i] % ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
export function normalizePairingCode(s) {
  const clean = String(s || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : null;
}

export function saveBundle(code) {
  const buf = Buffer.from(code, "utf8");
  const h = sha256(buf);
  const path = join(BUNDLES_DIR, `${h}.js`);
  // A temporary file first, then the real name: a crash halfway does not leave a truncated
  // bundle that would then be served forever. If it exists but does not match, rewrite it.
  if (!existsSync(path) || sha256(readFileSync(path)) !== h) {
    const tmp = `${path}.tmp-${newId()}`;
    writeFileSync(tmp, buf);
    renameSync(tmp, path);
  }
  return { hash: h, size: buf.length };
}
/** Removes the file of a bundle no mini app uses any more (replaced or deleted). */
export function removeBundleIfUnused(h) {
  if (!h || !/^[0-9a-f]{64}$/.test(h)) return;
  if (db.prepare("SELECT 1 FROM miniapps WHERE hash = ?").get(h)) return;
  try { unlinkSync(join(BUNDLES_DIR, `${h}.js`)); } catch {}
}
export function readBundle(h) {
  if (!/^[0-9a-f]{64}$/.test(h)) return null;
  const path = join(BUNDLES_DIR, `${h}.js`);
  return existsSync(path) ? readFileSync(path) : null;
}

/** The one-time number: false if we have already seen it. Cleans up what expired. */
let lastCleanup = 0;
export function consumeNonce(nonce) {
  const t = now();
  // Cleanup at most once every 10 seconds, not on every request.
  if (t - lastCleanup >= 10) {
    lastCleanup = t;
    db.prepare("DELETE FROM nonces WHERE ts < ?").run(t - 300);
  }
  try {
    db.prepare("INSERT INTO nonces (nonce, ts) VALUES (?, ?)").run(nonce, t);
    return true;
  } catch {
    return false;
  }
}
