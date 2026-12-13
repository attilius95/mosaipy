// Database schema, versioned with PRAGMA user_version.
//
//   0  a new, empty file
//   1  the first schema
//   2  miniapps.starter
//   3  miniapps.sig, miniapps.signer
//   4  miniapps.studio
//   5  screens.pairing_id, screens.unpaired_id
//   6  the current schema: indexes for the lookups by account, mini app and old pairing code
//
// The schema is applied at startup in one transaction: if anything fails, nothing changes
// and the server does not start. Future migrations go in STEPS below, one step per
// version, after a consistent backup of the file (VACUUM INTO).

import { chmodSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const SCHEMA_VERSION = 6;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS accounts (
    id       TEXT PRIMARY KEY,
    created  INTEGER NOT NULL,
    email    TEXT,
    lang     TEXT,
    -- 1: opened as a free account (MOSAIPY_FREE_MINIAPPS): few mini apps. Accounts opened
    -- while the setting was off, or by an email in allowed-emails.txt, have no such limit.
    free     INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS accounts_email ON accounts(email) WHERE email IS NOT NULL;

  -- The public keys that speak for an account: the command-line tool that uploads mini
  -- apps, or a device added with an invite. No passwords.
  CREATE TABLE IF NOT EXISTS account_keys (
    public_key TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    name       TEXT,
    created    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS miniapps (
    id         TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    hash       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    version    INTEGER NOT NULL,
    created    INTEGER NOT NULL,
    updated    INTEGER NOT NULL,
    -- 1: one of the mini apps a new account starts with (starters.mjs), not counted toward a
    -- free account's limit until the account uploads its own under the same name.
    starter    INTEGER NOT NULL DEFAULT 0,
    -- The publisher's signature, "2.<signing time ms>.<signature>" of the lines mosaipy-bundle-2, hash, name, time; and its public key (hex):
    -- what a screen in "signed only" checks before running it (tablet/src/publisher.ts).
    sig        TEXT,
    signer     TEXT,
    -- Added from Mosaipy Studio: the catalog id ("clock"). NULL for the account's own.
    studio     TEXT,
    UNIQUE (account_id, name)
  );
  CREATE INDEX IF NOT EXISTS miniapps_hash ON miniapps(hash);

  CREATE TABLE IF NOT EXISTS screens (
    id                TEXT PRIMARY KEY,
    public_key        TEXT NOT NULL UNIQUE,
    -- The pairing code the tablet shows. It rotates while the screen is unpaired (see
    -- rotateCode in screen.mjs); the previous one stays valid for a short grace period.
    code              TEXT NOT NULL UNIQUE,
    code_expires      INTEGER,
    prev_code         TEXT,
    prev_code_expires INTEGER,
    account_id        TEXT REFERENCES accounts(id) ON DELETE SET NULL,
    name              TEXT,
    miniapp_id        TEXT REFERENCES miniapps(id) ON DELETE SET NULL,
    pin               TEXT,
    -- A command waiting for the screen ("reload"), delivered at the heartbeats until the
    -- screen acknowledges its id (tablets that don't send acks: until the first delivery).
    command           TEXT,
    command_id        TEXT,
    info              TEXT NOT NULL DEFAULT '{}',
    last_seen         INTEGER,
    created           INTEGER NOT NULL,
    paired_at         INTEGER,
    -- "Coming soon" notice shown on the screen while a mini app is being prepared.
    coming            TEXT,
    coming_since      INTEGER,
    -- Highest signed timestamp accepted from this screen (see signature.mjs, MAX_DRIFT).
    last_ts           INTEGER,
    -- The network the screen last spoke from (IPv4 address or IPv6 /64), and a pairing
    -- request from another network waiting for Accept on the screen (see account.mjs).
    net               TEXT,
    pending_id        TEXT,
    pending_account   TEXT REFERENCES accounts(id) ON DELETE SET NULL,
    pending_name      TEXT,
    pending_expires   INTEGER,
    -- The id of the current pairing, given to the tablet at every heartbeat, and the id of
    -- the last one that ended (the account removed the screen). A tablet wipes itself only
    -- when the pairing it holds is the one that ended: a server that merely does not know
    -- it any more (a database brought back from a backup) wipes nothing (see screen.mjs).
    pairing_id        TEXT,
    unpaired_id       TEXT
  );

  -- Commands waiting behind the one in screens.command (the head of the queue): two messages
  -- sent within a heartbeat no longer replace each other. At most 20 per screen.
  CREATE TABLE IF NOT EXISTS screen_commands (
    id        TEXT PRIMARY KEY,
    screen_id TEXT NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
    command   TEXT NOT NULL,
    created   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS screen_commands_screen ON screen_commands(screen_id, created);

  -- A short code to add another key (a computer, a second device) to the same account.
  -- Valid ten minutes, once.
  CREATE TABLE IF NOT EXISTS invites (
    code       TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires    INTEGER NOT NULL
  );

  -- A throwaway address a mini app sends data to (a network scan, a diagnosis) that only
  -- the account that created it can read.
  CREATE TABLE IF NOT EXISTS reports (
    token      TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    created    INTEGER NOT NULL,
    data       TEXT,
    received   INTEGER
  );

  CREATE TABLE IF NOT EXISTS nonces (
    nonce TEXT PRIMARY KEY,
    ts    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS nonces_ts ON nonces(ts);

  -- Up to 3 live codes per email: asking for a new one does not delete the one the person
  -- is about to type (otherwise anyone could keep them from signing in).
  CREATE TABLE IF NOT EXISTS email_codes (
    hash       TEXT PRIMARY KEY,
    email      TEXT NOT NULL,
    purpose    TEXT NOT NULL,
    account_id TEXT,
    expires    INTEGER NOT NULL,
    created    INTEGER NOT NULL,
    ip         TEXT
  );
  CREATE INDEX IF NOT EXISTS email_codes_email ON email_codes(email, purpose);

  -- Wrong codes per email, network and day: they survive a server restart.
  CREATE TABLE IF NOT EXISTS code_failures (
    email TEXT NOT NULL,
    ip    TEXT NOT NULL,
    day   INTEGER NOT NULL,
    n     INTEGER NOT NULL,
    PRIMARY KEY (email, ip, day)
  );

  -- Networks (/56) where someone proved they read this email (a right code): they keep their
  -- own allowance of codes, so strangers asking for codes can't lock the owner out.
  CREATE TABLE IF NOT EXISTS known_networks (
    email TEXT NOT NULL,
    net   TEXT NOT NULL,
    last  INTEGER NOT NULL,
    PRIMARY KEY (email, net)
  );

  -- Only the hash of the token is stored.
  CREATE TABLE IF NOT EXISTS sessions (
    hash       TEXT PRIMARY KEY,
    id         TEXT NOT NULL UNIQUE,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    type       TEXT NOT NULL,
    name       TEXT,
    created    INTEGER NOT NULL,
    last_used  INTEGER NOT NULL,
    expires    INTEGER,
    client_id  TEXT,
    family     TEXT
  );
  CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account_id);

  -- Lookups by account and mini app (lists, counts, and the foreign keys when an account or
  -- a mini app is deleted), and the pairing code a screen showed a minute ago.
  CREATE INDEX IF NOT EXISTS screens_account ON screens(account_id);
  CREATE INDEX IF NOT EXISTS screens_miniapp ON screens(miniapp_id);
  CREATE INDEX IF NOT EXISTS screens_pending_account ON screens(pending_account);
  CREATE INDEX IF NOT EXISTS screens_prev_code ON screens(prev_code);
  CREATE INDEX IF NOT EXISTS miniapps_account ON miniapps(account_id);
  CREATE INDEX IF NOT EXISTS reports_account ON reports(account_id);
  CREATE INDEX IF NOT EXISTS account_keys_account ON account_keys(account_id);
  CREATE INDEX IF NOT EXISTS sessions_family ON sessions(family);

  -- OAuth 2.1 for MCP clients (see oauth.mjs): self-registered clients and codes.
  CREATE TABLE IF NOT EXISTS oauth_clients (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    created       INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS oauth_codes (
    hash         TEXT PRIMARY KEY,
    client_id    TEXT NOT NULL,
    account_id   TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    challenge    TEXT NOT NULL,
    expires      INTEGER NOT NULL
  );
`;

// ---------------------------------------------------------------- runner

const hasTables = (db) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get();

// One step per version: from N-1 to N (SQL text, or a function given the database).
const STEPS = {
  5: (db) => {
    const cols = db.prepare("PRAGMA table_info(screens)").all().map((c) => c.name);
    if (!cols.includes("pairing_id")) db.exec("ALTER TABLE screens ADD COLUMN pairing_id TEXT");
    if (!cols.includes("unpaired_id")) db.exec("ALTER TABLE screens ADD COLUMN unpaired_id TEXT");
    // Screens already paired get an id now: the tablet learns it at its next heartbeat.
    db.exec("UPDATE screens SET pairing_id = lower(hex(randomblob(16))) WHERE account_id IS NOT NULL AND pairing_id IS NULL");
  },
  4: (db) => {
    if (!db.prepare("PRAGMA table_info(miniapps)").all().some((c) => c.name === "studio")) {
      db.exec("ALTER TABLE miniapps ADD COLUMN studio TEXT");
    }
    // The mini apps new accounts used to start with are in Studio now: the copies nobody
    // shows on a screen go (the names they had, or made with the account itself).
    const names = ["Clock", "Orologio", "Reloj", "Horloge", "Uhr", "Weather", "Meteo", "El tiempo", "Météo", "Wetter",
      "Welcome", "Benvenuto", "Bienvenida", "Bienvenue", "Willkommen", "Countdown", "Conto alla rovescia", "Cuenta atrás",
      "Compte à rebours", "Mosaic", "Mosaico", "Mosaïque", "Mosaik"];
    db.prepare(
      `DELETE FROM miniapps WHERE starter = 1
         AND id NOT IN (SELECT miniapp_id FROM screens WHERE miniapp_id IS NOT NULL)
         AND (name IN (${names.map(() => "?").join(",")})
              OR created - (SELECT created FROM accounts WHERE accounts.id = miniapps.account_id) < 120)`,
    ).run(...names);
  },
  3: (db) => {
    const cols = db.prepare("PRAGMA table_info(miniapps)").all().map((c) => c.name);
    if (!cols.includes("sig")) db.exec("ALTER TABLE miniapps ADD COLUMN sig TEXT");
    if (!cols.includes("signer")) db.exec("ALTER TABLE miniapps ADD COLUMN signer TEXT");
  },
  2: (db) => {
    if (!db.prepare("PRAGMA table_info(miniapps)").all().some((c) => c.name === "starter")) {
      db.exec("ALTER TABLE miniapps ADD COLUMN starter INTEGER NOT NULL DEFAULT 0");
    }
  },
};

/** `file`: the database path, for the backup taken before upgrading an existing database. */
export function migrate(db, file) {
  const version = db.prepare("PRAGMA user_version").get().user_version;
  if (version >= SCHEMA_VERSION) return;
  // Version 0 with tables in it is not a Mosaipy database.
  if (version === 0 && hasTables(db)) throw new Error("[mosaipy] unknown database: not created by this server version");
  if (version > 0 && file) {
    const backup = `${file}.v${version}-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
    db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
    try { chmodSync(backup, 0o600); } catch {}
    // Only the latest three upgrade copies are kept: they are for going back right after an
    // upgrade, not an archive (that is the operator's backup job).
    try {
      const dir = dirname(file), base = basename(file);
      const old = readdirSync(dir).filter((f) => f.startsWith(`${base}.v`) && f.endsWith(".bak"))
        .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((x, y) => y.t - x.t).slice(3);
      for (const { f } of old) unlinkSync(join(dir, f));
    } catch {}
    console.log(`[mosaipy] database upgraded from version ${version}; copy of the old one: ${backup}`);
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    for (let v = version + 1; v <= SCHEMA_VERSION && version > 0; v++) if (typeof STEPS[v] === "function") STEPS[v](db); else if (STEPS[v]) db.exec(STEPS[v]);
    db.exec(SCHEMA);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    console.error(`[mosaipy] database setup failed, nothing changed: ${e.message}`);
    throw e;
  }
}
