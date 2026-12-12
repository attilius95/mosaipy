// Request signatures: Ed25519 over a string always built the same way, so the signing code
// on the tablet and in the command-line tool stays tiny.
//
//     "mosaipy-2" \n HOST \n METHOD \n PATH \n sha256(body) \n TIMESTAMP \n NONCE
//
// HOST is the server the client meant to talk to: a request signed for another server (a
// relay someone set up and pointed a tablet at) is useless here.
//
// Two kinds of signers:
//   - a SCREEN, header `x-screen: <id>`, key registered at announce time;
//   - an ACCOUNT key (command-line tool), header `x-key: <public key>`: the key is in the
//     request, and the signature proves the sender holds the private key. A key never seen
//     before opens a new account, so the first run needs no sign-up.
//
// Headers: `x-signature`, `x-ts`, `x-nonce`, `x-sig: 2`, and optionally `x-key-name`.
//
// The query string never carries anything that grants a permission: only the path is signed.

import { createPublicKey, verify } from "node:crypto";
import { db, now, sha256, consumeNonce, newId } from "./db.mjs";
import { env } from "./env.mjs";
import { giveStarters } from "./starters.mjs";

export const WINDOW = 60;
// A screen with a wrong clock (a tablet with no clock battery, time never taken from the
// network) must not stay locked out forever: outside the window it is accepted if its
// timestamp never goes back compared to the last accepted request. A request copied and
// replayed has a timestamp already passed, and the nonce does the rest.
// A screen that has never signed in time is not locked out either: every response carries
// a Date header, the tablet takes its offset from it (tablet/src/identity.ts, syncClock)
// and the next request is signed with the server's time, even after a 401.
const MAX_DRIFT = 30 * 86400;
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export const header = (req, name) => String(req.headers[name] || "");
export const screenIdHeader = (req) => header(req, "x-screen");
export const accountKeyHeader = (req) => header(req, "x-key");

// The Ed25519 points of small order (sign bit ignored). With one of these as the "public key"
// a trivial signature verifies for any message: no private key behind it, so they are refused.
const SMALL_ORDER = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];
const isSmallOrder = (hex) => {
  const masked = hex.slice(0, 62) + (parseInt(hex.slice(62), 16) & 0x7f).toString(16).padStart(2, "0");
  return SMALL_ORDER.includes(masked);
};

export function publicKeyFrom(hex) {
  if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex) || isSmallOrder(hex)) return null;
  try {
    return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(hex, "hex")]), format: "der", type: "spki" });
  } catch {
    return null;
  }
}

function fromBase64url(s) {
  try {
    const b = Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");
    return b.length === 64 ? b : null;
  } catch {
    return null;
  }
}

/** The host a signature must name: the one in $MOSAIPY_BASE, else the one the request came to. */
function expectedHost(req) {
  const base = env("MOSAIPY_BASE", "");
  if (base) try { return new URL(base).host.toLowerCase(); } catch {}
  return String(req.headers.host || "").toLowerCase();
}

/**
 * Verifies the signature of `req` with the public key `hex`. The nonce is consumed last.
 * `screen`: the screen row, if a screen is signing (see MAX_DRIFT).
 */
export function verifyWith(req, body, hex, screen = null) {
  const ts = header(req, "x-ts");
  const nonce = header(req, "x-nonce");
  const signature = header(req, "x-signature");
  if (!ts || !nonce || !signature) return reject("missing headers");
  if (!/^[0-9a-f]{32}$/.test(nonce)) return reject("malformed nonce");
  if (!/^\d{1,12}$/.test(ts)) return reject("malformed timestamp");
  const skew = Math.abs(now() - Number(ts));
  if (skew > WINDOW) {
    // Strictly after the last accepted one (a copied request has a timestamp already seen),
    // and only for a screen that has already signed in time at least once.
    const trusted = screen && screen.last_ts && skew <= MAX_DRIFT && Number(ts) > screen.last_ts;
    if (!trusted) return reject("timestamp outside the window");
  }

  const key = publicKeyFrom(hex);
  if (!key) return reject("unreadable key");
  const raw = fromBase64url(signature);
  if (!raw) return reject("signature of the wrong size");

  const path = new URL(req.url, "http://x").pathname;
  if (header(req, "x-sig") !== "2") return reject("unsupported signature version");
  const message = ["mosaipy-2", expectedHost(req), req.method.toUpperCase(), path, sha256(body || ""), ts, nonce].join("\n");
  if (!verify(null, Buffer.from(message), key, raw)) return reject("invalid signature");
  if (!consumeNonce(nonce)) return reject("nonce replayed");
  // Never backwards: a request from when the clock was ahead does not become valid again.
  if (screen) db.prepare("UPDATE screens SET last_ts = MAX(COALESCE(last_ts, 0), ?) WHERE id = ?").run(Number(ts), screen.id);
  return true;
}

/** The signing screen, or null. */
export function signingScreen(req, body) {
  const id = screenIdHeader(req);
  if (!/^[0-9a-f]{32}$/.test(id)) return reject("malformed screen id");
  const s = db.prepare("SELECT * FROM screens WHERE id = ?").get(id);
  if (!s) return reject("unknown screen");
  return verifyWith(req, body, s.public_key, s) ? s : null;
}

/** true if this key already belongs to an account. */
export const isKnownKey = (hex) => !!db.prepare("SELECT 1 FROM account_keys WHERE public_key = ?").get(String(hex || ""));

/**
 * The signing account, or null. A new key opens a new account, unless `canOpen` says no;
 * with `joinOnly` a new key gets { key, isNew: true, account: null } and nothing is created
 * (it may only join an existing account with an invite).
 */
export function signingAccount(req, body, canOpen = () => true, { joinOnly = false } = {}) {
  const key = accountKeyHeader(req);
  if (!verifyWith(req, body, key)) return null;
  const row = db.prepare("SELECT account_id FROM account_keys WHERE public_key = ?").get(key);
  if (row) return { account: row.account_id, key };
  if (joinOnly) return { account: null, key, isNew: true };
  // New accounts: capped per address (keys are free to generate).
  if (!canOpen()) return { tooMany: true };
  const account = newId();
  // A free account when MOSAIPY_FREE_MINIAPPS is set (see auth.mjs: not imported here,
  // auth.mjs imports this file).
  const free = Number.isInteger(Number.parseInt(env("MOSAIPY_FREE_MINIAPPS", ""), 10)) ? 1 : 0;
  db.prepare("INSERT INTO accounts (id, created, free) VALUES (?, ?, ?)").run(account, now(), free);
  giveStarters(account, "en");
  db.prepare("INSERT INTO account_keys (public_key, account_id, name, created) VALUES (?, ?, ?, ?)").run(
    key,
    account,
    header(req, "x-key-name").slice(0, 60) || null,
    now(),
  );
  return { account, key, isNew: true };
}

function reject(why) {
  if (env("MOSAIPY_LOG") !== "0") console.log(`[mosaipy] rejected: ${why}`);
  return null;
}
