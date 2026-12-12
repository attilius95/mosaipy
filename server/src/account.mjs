// Account routes: screens, pairing, mini apps, invites, reports. The same for whoever signs
// with a key (command line), for the dashboard and the app (session) and for MCP clients:
// only the way you prove who you are changes, not what you can do.

import { statfsSync } from "node:fs";
import { verify } from "node:crypto";
import { publicKeyFrom } from "./signature.mjs";
import {
  db, now, newId, newPairingCode, normalizePairingCode, saveBundle, removeBundleIfUnused, DATA_DIR,
} from "./db.mjs";
import { env } from "./env.mjs";
import { miniappLimit, freeStorage } from "./auth.mjs";
import { studioApps, studioApp, studioView, addFromStudio, STUDIO_HOST } from "./studio.mjs";
import { studioCategories } from "./studio-site.mjs";
import { json, sendError, parseJson, clientIp, clientNetwork, network, wideNetwork, overLimit, overNetLimit, addressKnown } from "./util.mjs";

const MAX_REPORTS = 50; // per account
export const ONLINE_SECONDS = 90; // since the last heartbeat; the screen beats every 30

// The pairing code of an unpaired screen changes every PAIRING_TTL seconds. A photo of the
// QR or the code (taken in a shop, ending up on social media) is good for a minute at most,
// not enough to take someone else's tablet. The code that just went out stays valid for
// PAIRING_GRACE seconds: whoever is typing it at the moment of the change is not turned
// away. An unpaired tablet beats every 5 seconds and always shows the current one.
export const PAIRING_TTL = Number(env("MOSAIPY_PAIRING_TTL", 60));
export const PAIRING_GRACE = Number(env("MOSAIPY_PAIRING_GRACE", 30));
// Pairing from a network other than the screen's (another public IP, or another IPv6 /64)
// waits for Accept on the screen for this long. From the same network (the phone on the
// tablet's Wi-Fi, the usual case) it is immediate: whoever is there can already touch it.
export const CONFIRM_TTL = 120;
// MOSAIPY_PAIRING_CONFIRM=always: every pairing waits for Accept, even from the screen's own
// network (an operator whose tablets stand in public places, on guest Wi-Fi). A single tablet
// can ask for the same from its hidden menu (info.confirmPairing).
const CONFIRM_ALWAYS = env("MOSAIPY_PAIRING_CONFIRM", "") === "always";

/** The 3 digits shown both to whoever asked and on the tablet: "accept only if it shows 482". */
export const checkDigits = (pendingId) => String(parseInt(String(pendingId).slice(0, 8), 16) % 1000).padStart(3, "0");

export const MIN_FREE_DISK = Number(env("MOSAIPY_MIN_FREE_MB", 500)) * 1024 * 1024;
/** Free bytes on the data disk (Infinity if it cannot be read: better than refusing everything). */
export function freeDiskBytes() {
  try {
    const st = statfsSync(DATA_DIR);
    return st.bavail * st.bsize;
  } catch {
    return Infinity;
  }
}

// Per-account quotas: an account opened for free must not be able to fill the disk.
const MAX_MINIAPPS = 300;
const MAX_MINIAPP_BYTES = 200 * 1024 * 1024;
// An account without email (a bare key, free to open on a server with open sign-ups) gets
// less: many of them together must not fill the disk.
const MAX_MINIAPP_BYTES_NO_EMAIL = 40 * 1024 * 1024;

export const COMMANDS = ["reload", "restart", "update"];
export const MAX_COMMAND_LENGTH = 8000;

/**
 * The account's command-line keys, as devices: id "k" + the first 16 hex digits of the key.
 * A key that joined with an invite, or sits on a stolen laptop, can be removed from here.
 */
export function listKeys(account) {
  return db.prepare("SELECT public_key, name, created FROM account_keys WHERE account_id = ? ORDER BY created").all(account)
    .map((k) => ({ id: `k${k.public_key.slice(0, 16)}`, type: "cli", name: k.name, created: k.created, lastUsed: null }));
}
/** Removes one of the account's keys (id as listKeys gives it). false if there is no such key. */
export function revokeKey(account, id) {
  if (!/^k[0-9a-f]{16}$/.test(id)) return false;
  const rows = db.prepare("SELECT public_key FROM account_keys WHERE account_id = ? AND substr(public_key, 1, 16) = ?").all(account, id.slice(1));
  if (rows.length !== 1) return false;
  db.prepare("DELETE FROM account_keys WHERE public_key = ?").run(rows[0].public_key);
  return true;
}

/** True if no key of the account is older than the one signing (the owner's, not an invited one). */
export function isOldestKey(who) {
  if (!who.key) return false;
  const mine = db.prepare("SELECT created FROM account_keys WHERE public_key = ?").get(who.key);
  return !!mine && !db.prepare("SELECT 1 FROM account_keys WHERE account_id = ? AND created < ? LIMIT 1").get(who.account, mine.created);
}

const isJson = (t) => { try { JSON.parse(t); return true; } catch { return false; } };

/** The screen as the account API shows it. */
export function screenView(s) {
  const info = JSON.parse(s.info || "{}");
  const row = s.miniapp_id ? db.prepare("SELECT id, name, version, hash, studio FROM miniapps WHERE id = ?").get(s.miniapp_id) : null;
  const app = row ? { id: row.id, name: row.name, version: row.version } : null;
  // Whether the screen already shows it: from the tablet's own report; null when the
  // tablet doesn't say.
  const applied = row && typeof info.shown === "string" ? info.shown === row.hash : null;
  return {
    id: s.id,
    // Without a name, the model only if it looks like one: it is written by the tablet.
    name: s.name || (typeof info.model === "string" && /^[\p{L}\p{N} ._()+-]{1,40}$/u.test(info.model) ? info.model : "Screen"),
    code: s.code,
    online: !!s.last_seen && now() - s.last_seen < ONLINE_SECONDS,
    lastSeen: s.last_seen,
    pairedAt: s.paired_at,
    miniapp: app ? { ...app, applied } : null,
    pinSet: !!s.pin,
    // The tablet's own key: "signed only" commands are signed for it (tablet/src/publisher.ts).
    key: s.public_key,
    info,
  };
}

// ---------------------------------------------------------------- routes

const ownScreen = (account, id) => db.prepare("SELECT * FROM screens WHERE id = ? AND account_id = ?").get(id, account);

/**
 * `who`: { account, key? , isNew? }. `key` is set only for a signing key (command line):
 * the session-based callers (dashboard, app, MCP) don't have one.
 */
export function accountRoutes(req, res, body, who, path) {
  const M = req.method;
  const data = parseJson(body);
  if (data === null) return sendError(res, 400, "invalid JSON");
  let m;

  if (M === "GET" && path === "/account") {
    const a = db.prepare("SELECT email, created FROM accounts WHERE id = ?").get(who.account);
    const screens = db.prepare("SELECT COUNT(*) AS n FROM screens WHERE account_id = ?").get(who.account).n;
    return json(res, 200, { id: who.account, email: a?.email || null, created: a?.created, screens, keys: listKeys(who.account), new: !!who.isNew });
  }

  // Remove a command-line key. An account without an email keeps at least one: otherwise
  // nobody could ever sign in to it again.
  if (M === "DELETE" && (m = path.match(/^\/account\/keys\/(k[0-9a-f]{16})$/))) {
    const a = db.prepare("SELECT email FROM accounts WHERE id = ?").get(who.account);
    const n = db.prepare("SELECT COUNT(*) AS n FROM account_keys WHERE account_id = ?").get(who.account).n;
    if (!a?.email && n <= 1) return sendError(res, 409, "this is the account's only way in: add an email first (mosaipy email)");
    // From the command line a key removes itself or keys that joined after it, never an
    // older one: a key brought in with an invite can't shut out the one that invited it.
    // The dashboard (signed in with the email) removes any.
    const mine = who.key ? db.prepare("SELECT created FROM account_keys WHERE public_key = ?").get(who.key) : null;
    const target = db.prepare("SELECT public_key, created FROM account_keys WHERE account_id = ? AND substr(public_key, 1, 16) = ?").get(who.account, m[1].slice(1));
    if (mine && target && target.public_key !== who.key && target.created < mine.created) {
      return sendError(res, 403, "this key joined after that one: remove it from the dashboard, or from the older key");
    }
    return revokeKey(who.account, m[1]) ? json(res, 200, { ok: true }) : sendError(res, 404, "unknown key");
  }

  if (M === "POST" && path === "/account/invite") {
    // Only the oldest key (or the dashboard) brings others in: a key that joined with an invite
    // can't hand out more, so removing it is enough to undo what it was given.
    if (who.key && !isOldestKey(who)) return sendError(res, 403, "only the account's oldest key can invite other keys");
    if (overLimit(`invite:${who.account}`, 30, 600)) return sendError(res, 429, "too many invites");
    // 10 characters (~50 bits): guessing it in 10 minutes is not practical.
    const code = (newPairingCode() + newPairingCode()).replace(/-/g, "").slice(0, 10);
    db.prepare("INSERT INTO invites (code, account_id, expires) VALUES (?, ?, ?)").run(code, who.account, now() + 600);
    return json(res, 200, { code, expires: now() + 600 });
  }

  // This key moves to the invite's account. The account it leaves, if now empty, goes away;
  // if it has something, stop: merging two full accounts is not a decision to take with an
  // invite code.
  if (M === "POST" && path === "/account/join") {
    // Keys are free: the cap also applies per address. No global cap: a single attacker
    // would fill it and lock everyone out. The code (~50 bits, 10 minutes) stays unguessable.
    if ((who.account && overLimit(`join:${who.key}`, 10, 600)) || overNetLimit("join", clientIp(req), 20, 60, 600)) {
      return sendError(res, 429, "too many attempts");
    }
    const code = String(data.code || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
    const inv = db.prepare("SELECT * FROM invites WHERE code = ? AND expires > ?").get(code, now());
    if (!inv) return sendError(res, 404, "unknown or expired code");
    // A joining key is always newer than every key already there, even within the same second:
    // the oldest key is the owner's (it alone can add an email or remove older keys).
    const joined = Math.max(now(), (db.prepare("SELECT MAX(created) AS c FROM account_keys WHERE account_id = ?").get(inv.account_id).c ?? 0) + 1);
    // A key new to this server (invite-only signups): it gets in straight into the invite's
    // account. Nothing was created for it before the code checked out.
    if (!who.account) {
      db.prepare("DELETE FROM invites WHERE code = ?").run(code);
      db.prepare("INSERT INTO account_keys (public_key, account_id, name, created) VALUES (?, ?, ?, ?)").run(
        who.key, inv.account_id, String(req.headers["x-key-name"] || "").slice(0, 60) || null, joined,
      );
      return json(res, 200, { account: inv.account_id });
    }
    if (inv.account_id === who.account) return json(res, 200, { account: who.account });
    const full =
      db.prepare("SELECT COUNT(*) AS n FROM screens WHERE account_id = ?").get(who.account).n +
      // The starter mini apps don't make an account "full": they came with it.
      db.prepare("SELECT COUNT(*) AS n FROM miniapps WHERE account_id = ? AND starter = 0").get(who.account).n;
    if (full) return sendError(res, 409, "this device already has screens or mini apps on its account");
    db.prepare("DELETE FROM invites WHERE code = ?").run(code);
    // "created" restarts: the key counts as joining now (see the key removal above).
    db.prepare("UPDATE account_keys SET account_id = ?, created = ? WHERE public_key = ?").run(inv.account_id, joined, who.key);
    // The account it leaves goes away only if it is a bare key account: one with an email is
    // deleted from the dashboard, after a code, never by a key leaving it.
    const left = db.prepare("SELECT email FROM accounts WHERE id = ?").get(who.account);
    if (left && !left.email && !db.prepare("SELECT 1 FROM account_keys WHERE account_id = ?").get(who.account)) db.prepare("DELETE FROM accounts WHERE id = ?").run(who.account);
    return json(res, 200, { account: inv.account_id });
  }

  // An account with an email is deleted from the dashboard, after a code: not by a key that
  // may have come in with an invite.
  if (M === "DELETE" && path === "/account" && who.key && db.prepare("SELECT email FROM accounts WHERE id = ?").get(who.account)?.email) {
    return sendError(res, 409, "this account has an email: delete it from the dashboard");
  }
  // Without email, the account is deleted only by its oldest key: one brought in with an invite
  // must not be able to wipe the owner's account.
  if (M === "DELETE" && path === "/account" && who.key && !isOldestKey(who)) {
    return sendError(res, 403, "only the account's oldest key can delete it");
  }
  if (M === "DELETE" && path === "/account") {
    // "Delete my account": screens go back to pairing with a new code.
    for (const s of db.prepare("SELECT id FROM screens WHERE account_id = ?").all(who.account)) releaseScreen(s.id);
    const hashes = db.prepare("SELECT hash FROM miniapps WHERE account_id = ?").all(who.account).map((r) => r.hash);
    const email = db.prepare("SELECT email FROM accounts WHERE id = ?").get(who.account)?.email;
    db.prepare("DELETE FROM accounts WHERE id = ?").run(who.account);
    // What the sign-in limits kept about the email goes too: networks it signed in from, codes
    // still pending, failures of the day.
    if (email) {
      db.prepare("DELETE FROM known_networks WHERE email = ?").run(email);
      db.prepare("DELETE FROM email_codes WHERE email = ?").run(email);
      db.prepare("DELETE FROM code_failures WHERE email = ? OR email LIKE ?").run(email, `%:${email}`);
    }
    for (const h of hashes) removeBundleIfUnused(h);
    return json(res, 200, { deleted: true });
  }

  if (M === "GET" && path === "/screens") {
    const rows = db.prepare("SELECT * FROM screens WHERE account_id = ? ORDER BY paired_at").all(who.account);
    return json(res, 200, { screens: rows.map(screenView) });
  }

  if (M === "POST" && path === "/screens/pair") {
    // Two caps: per account and per address. The per-account cap alone is not enough, since
    // an account opens for free with a new key on every request.
    // And per /48 for IPv6: someone with a whole block would otherwise get 30 tries per /64.
    if (overLimit(`pair:${who.account}`, 10, 600) || overNetLimit("pair-net", clientIp(req), 30, 60, 600)) {
      return sendError(res, 429, "too many attempts, try again in a few minutes");
    }
    const code = normalizePairingCode(data.code);
    const t = now();
    // The current code (plus the grace period, if the screen is off and has not rotated),
    // or the one that just went out. An old code from a photo finds nothing.
    const s =
      code &&
      db.prepare(
        "SELECT * FROM screens WHERE (code = ? AND (account_id IS NOT NULL OR code_expires IS NULL OR code_expires + ? > ?)) OR (prev_code = ? AND prev_code_expires > ? AND account_id IS NULL)",
      ).get(code, PAIRING_GRACE, t, code, t);
    // A screen paired to another account answers like an unknown code: an old code from a
    // photo doesn't even tell that the screen exists.
    if (!s || (s.account_id && s.account_id !== who.account)) return sendError(res, 404, "unknown or expired code: use the one the tablet shows now");
    const name = typeof data.name === "string" && data.name ? data.name.slice(0, 60) : null;
    const askScreen = CONFIRM_ALWAYS || JSON.parse(s.info || "{}").confirmPairing === true || s.net !== clientNetwork(req) || !addressKnown(req);
    if (!s.account_id && askScreen) {
      // Someone who saw the code from afar (a photo, a shop window, a stream): the screen
      // asks first. 409 and not 202, so that clients that only know "paired or error" show
      // the message instead of looking for a screen that is not there yet.
      const waiting = s.pending_id && s.pending_expires > now();
      // A request already waiting is not replaced by someone else's: whoever is at the
      // screen would see only the newest. The first one is declined, or expires, first.
      if (waiting && s.pending_account !== who.account) {
        return sendError(res, 409, "another pairing request is waiting on this screen: decline it on the tablet, or try again in 2 minutes", { busy: true });
      }
      // A few new requests per screen, per account and per network every 10 minutes: whoever
      // keeps asking again after each Decline runs out, without using up the owner's tries.
      if (!waiting && (overLimit(`ask:${s.id}:${who.account}`, 3, 600) || overLimit(`ask-net:${s.id}:${wideNetwork(clientIp(req))}`, 3, 600))) {
        return sendError(res, 429, "too many pairing requests for this screen, try again later");
      }
      const id = waiting ? s.pending_id : newId();
      const expires = waiting ? s.pending_expires : now() + CONFIRM_TTL;
      if (!waiting) {
        db.prepare("UPDATE screens SET pending_id = ?, pending_account = ?, pending_name = ?, pending_expires = ? WHERE id = ?").run(id, who.account, name, expires, s.id);
      }
      const check = checkDigits(id);
      return json(res, 409, {
        error: `confirm on the screen: on the tablet, enter the number ${check} within 2 minutes`,
        pending: true,
        check,
        expires,
      });
    }
    // Pairing again a screen that is already this account's keeps its pairing id.
    db.prepare("UPDATE screens SET account_id = ?, paired_at = ?, name = COALESCE(?, name), prev_code = NULL, prev_code_expires = NULL, pending_id = NULL, pending_account = NULL, pending_name = NULL, pending_expires = NULL, pairing_id = CASE WHEN account_id IS NULL THEN ? ELSE COALESCE(pairing_id, ?) END, unpaired_id = NULL WHERE id = ?").run(
      who.account, now(), name, newId(), newId(), s.id,
    );
    return json(res, 200, { screen: screenView(ownScreen(who.account, s.id)) });
  }

  if ((m = path.match(/^\/screens\/([0-9a-f]{32})$/))) {
    const s = ownScreen(who.account, m[1]);
    if (!s) return sendError(res, 404, "unknown screen");
    if (M === "GET") return json(res, 200, { screen: screenView(s) });
    if (M === "POST") {
      // Check everything first, then write: no half updates.
      if ("miniapp" in data && data.miniapp !== null && typeof data.miniapp !== "string") return sendError(res, 400, "invalid mini app");
      if ("pin" in data && data.pin != null && data.pin !== "" && !/^\d{4,8}$/.test(String(data.pin))) return sendError(res, 400, "the PIN must be 4-8 digits");
      if ("miniapp" in data && data.miniapp !== null && !db.prepare("SELECT 1 FROM miniapps WHERE id = ? AND account_id = ?").get(data.miniapp, who.account)) {
        return sendError(res, 404, "unknown mini app");
      }
      // "message:<json>": a message for the mini app, delivered with the next heartbeat.
      // "signed-only:<json>": pins or unpins the screen's publisher key (tablet/src/publisher.ts).
      // Passed through as it is: the tablet checks its signature, the server can't make one.
      const isMessage = typeof data.command === "string" && /^(message|signed-only):/.test(data.command) && data.command.length <= MAX_COMMAND_LENGTH && isJson(data.command.slice(data.command.indexOf(":") + 1));
      if ("command" in data && data.command != null && !isMessage && !COMMANDS.includes(data.command)) {
        return sendError(res, 400, "command must be reload, restart, update, message:<valid json> or signed-only:<valid json>");
      }
      // "Signed only" is set from the computer that holds the publisher key: only a
      // command-line key may send it, not a dashboard session, an app or an API key.
      if (typeof data.command === "string" && data.command.startsWith("signed-only:") && !who.key) {
        return sendError(res, 403, "signed-only is set from the command line (node tools/mosaipy.mjs signed-only <screen> on|off)");
      }
      if ("name" in data) db.prepare("UPDATE screens SET name = ? WHERE id = ?").run(String(data.name || "").slice(0, 60) || null, s.id);
      if ("pin" in data) {
        const pin = data.pin == null || data.pin === "" ? null : String(data.pin);
        db.prepare("UPDATE screens SET pin = ? WHERE id = ?").run(pin, s.id);
      }
      if ("coming" in data) {
        const text = data.coming ? String(data.coming).slice(0, 80) : null;
        db.prepare("UPDATE screens SET coming = ?, coming_since = ? WHERE id = ?").run(text, text ? now() : null, s.id);
      }
      if ("miniapp" in data) {
        // A mini app arrives: the "coming" notice has done its job.
        db.prepare("UPDATE screens SET coming = NULL, coming_since = NULL WHERE id = ?").run(s.id);
        db.prepare("UPDATE screens SET miniapp_id = ? WHERE id = ?").run(data.miniapp, s.id);
      }
      if (isMessage || COMMANDS.includes(data.command)) {
        const fresh = db.prepare("SELECT command FROM screens WHERE id = ?").get(s.id);
        if (!fresh.command) {
          db.prepare("UPDATE screens SET command = ?, command_id = ? WHERE id = ?").run(data.command, newId(), s.id);
        } else {
          // Behind the one waiting: a second message no longer replaces the first. Reload,
          // restart and update already waiting are not queued twice.
          const queued = db.prepare("SELECT command FROM screen_commands WHERE screen_id = ?").all(s.id).map((c) => c.command);
          if (!isMessage && (fresh.command === data.command || queued.includes(data.command))) {
            // already on its way
          } else if (queued.length >= 20) {
            return sendError(res, 429, "too many commands waiting for this screen: it is probably offline");
          } else {
            db.prepare("INSERT INTO screen_commands (id, screen_id, command, created) VALUES (?, ?, ?, ?)").run(newId(), s.id, data.command, now());
          }
        }
      }
      return json(res, 200, { screen: screenView(ownScreen(who.account, s.id)) });
    }
    if (M === "DELETE") {
      releaseScreen(s.id);
      return json(res, 200, { unpaired: true });
    }
  }

  if (M === "POST" && path === "/reports") {
    // Reports take space too: a free account without email gets none (keys are free to make).
    // Nor does a second free account on a mailbox that has one (an alias with + or dots).
    const allowance = miniappLimit(who.account);
    if (allowance.needsEmail) return sendError(res, 403, "add an email to the account first: node tools/mosaipy.mjs email you@example.com");
    if (allowance.sameMailbox) return sendError(res, 403, "another free account already uses this mailbox (an address with + or dots is the same mailbox): use that account");
    // Each report holds up to 256 KB: without a cap an account would fill the database.
    if (db.prepare("SELECT COUNT(*) AS n FROM reports WHERE account_id = ?").get(who.account).n >= MAX_REPORTS) {
      db.prepare("DELETE FROM reports WHERE token = (SELECT token FROM reports WHERE account_id = ? ORDER BY created, rowid LIMIT 1)").run(who.account);
    }
    const token = newId() + newId();
    db.prepare("INSERT INTO reports (token, account_id, created) VALUES (?, ?, ?)").run(token, who.account, now());
    return json(res, 200, { token, url: `/r/${token}` });
  }
  if ((m = path.match(/^\/reports\/([0-9a-f]{64})$/)) && M === "GET") {
    const r = db.prepare("SELECT * FROM reports WHERE token = ? AND account_id = ?").get(m[1], who.account);
    if (!r) return sendError(res, 404, "unknown report");
    return json(res, 200, { received: r.received, data: r.data ? JSON.parse(r.data) : null });
  }

  // Mosaipy Studio (studio.mjs): the library of reviewed mini apps, and adding one to the account.
  if (M === "GET" && path === "/studio") {
    const lang = db.prepare("SELECT lang FROM accounts WHERE id = ?").get(who.account)?.lang || "en";
    const base = STUDIO_HOST ? `https://${STUDIO_HOST}` : "";
    const apps = studioApps();
    return json(res, 200, { apps: apps.map((a) => studioView(a, lang, base)), categories: studioCategories(apps, lang) });
  }
  if ((m = path.match(/^\/studio\/([a-z0-9-]{1,60})\/add$/)) && M === "POST") {
    const r = addFromStudio(who.account, m[1]);
    return r.miniapp ? json(res, 200, { miniapp: r.miniapp }) : sendError(res, r.status, r.error);
  }

  if (M === "GET" && path === "/miniapps") {
    const rows = db.prepare("SELECT id, name, version, size, updated AS updatedAt, sig IS NOT NULL AS signed, studio FROM miniapps WHERE account_id = ? ORDER BY name").all(who.account);
    const count = db.prepare("SELECT COUNT(*) AS n FROM screens WHERE miniapp_id = ?");
    const base = STUDIO_HOST ? `https://${STUDIO_HOST}` : "";
    return json(res, 200, {
      miniapps: rows.map((r) => {
        // From Studio: where it came from and its picture (the account's own have neither).
        const app = r.studio ? studioApp(r.studio) : null;
        return { ...r, signed: !!r.signed, screens: count.get(r.id).n, studio: r.studio || null, screenshot: app?.screenshots?.[0] ? `${base}/${app.screenshots[0]}` : null };
      }),
    });
  }

  // Upload: same name, new version. Screens showing it get it at the next heartbeat,
  // because the hash changes.
  if (M === "POST" && path === "/miniapps") {
    // A name that is too long is refused: truncating it could make it collide with another.
    const name = String(data.name || "").trim();
    // Letters of any language (Spanish ñ, French ç, German ß...), digits, space, - _ .
    if (!/^[\p{L}\p{M}\p{N}_\- .]{1,60}$/u.test(name)) return sendError(res, 400, "invalid name");
    if (typeof data.code !== "string" || !data.code.length) return sendError(res, 400, "missing code");
    const bytes = Buffer.byteLength(data.code);
    // The documented size of a bundle, also for code compiled by the server (MCP).
    if (bytes > 4 * 1024 * 1024) return sendError(res, 413, "mini app too large (max 4 MB)");
    // The starter mini apps (starters.mjs) don't count: they came with the account.
    const usage = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM miniapps WHERE account_id = ? AND starter = 0").get(who.account);
    const existing = db.prepare("SELECT * FROM miniapps WHERE account_id = ? AND name = ?").get(who.account, name);
    const own = existing && !existing.starter;
    if (usage.n >= MAX_MINIAPPS && !own) return sendError(res, 413, "too many mini apps");
    // A free account on a hosted server: a new name only while under its limit; updating one
    // it already has is always fine.
    const { limit, needsEmail, sameMailbox } = miniappLimit(who.account);
    if (usage.n >= limit && !own) {
      if (sameMailbox) return sendError(res, 403, "another free account already uses this mailbox (an address with + or dots is the same mailbox): use that account", { limit });
      if (needsEmail) return sendError(res, 403, "add an email to the account first: node tools/mosaipy.mjs email you@example.com (or sign in with your email in the app or at /account)", { limit });
      const contact = env("MOSAIPY_CONTACT", "");
      return sendError(res, 403, `a free account keeps ${limit} mini app${limit === 1 ? "" : "s"}: update the one you have (same name) or delete it first${contact ? `. For more, write to ${contact.replace(/^mailto:/, "")}` : ""}`, { limit });
    }
    const pool = freeStorage(who.account);
    if (pool && pool.used - (own ? existing.size : 0) + bytes > pool.cap) {
      return sendError(res, 507, "the space for free accounts on this server is full, try again later");
    }
    const hasEmail = !!db.prepare("SELECT email FROM accounts WHERE id = ?").get(who.account)?.email;
    const cap = hasEmail ? MAX_MINIAPP_BYTES : MAX_MINIAPP_BYTES_NO_EMAIL;
    if (usage.bytes - (own ? existing.size : 0) + bytes > cap) {
      return sendError(res, 413, hasEmail ? "account storage is full" : "account storage is full (add an email to the account for more: mosaipy email)");
    }
    // Per-account quotas don't stop many accounts together (open sign-ups): the disk keeps a
    // margin for the database and the server itself.
    if (freeDiskBytes() < MIN_FREE_DISK) return sendError(res, 507, "the server is out of space, try again later");
    const { hash, size } = saveBundle(data.code);
    // Signed by its publisher (the command line signs every upload): kept with the bundle and
    // sent to the screens, which in "signed only" run nothing else. Checked here too, so that
    // a wrong signature is said at upload time rather than found on the tablet.
    let sig = null, signer = null;
    if (data.signature != null || data.signer != null) {
      // Version 2: the hash, the name and the signing time (ms). The tablet refuses a version
      // of a name older than one it has already run, and a bundle signed for another name.
      const key = publicKeyFrom(String(data.signer || ""));
      const raw = /^[A-Za-z0-9_-]{86}$/.test(String(data.signature || "")) ? Buffer.from(String(data.signature), "base64url") : null;
      const ts = Number(data.signedAt);
      const message = ["mosaipy-bundle-2", hash, name, String(ts)].join("\n");
      if (!key || !raw || raw.length !== 64 || !Number.isSafeInteger(ts) || ts <= 0 || !verify(null, Buffer.from(message), key, raw)) {
        removeBundleIfUnused(hash);
        return sendError(res, 400, "invalid signature for this mini app (update tools/mosaipy.mjs: signatures now cover the name and the time)");
      }
      sig = `2.${ts}.${String(data.signature)}`;
      signer = String(data.signer);
    }
    let id;
    if (existing) {
      id = existing.id;
      if (existing.hash !== hash) {
        // A starter uploaded again under its name is the account's own from now on.
        db.prepare("UPDATE miniapps SET hash = ?, size = ?, version = version + 1, updated = ?, starter = 0, studio = NULL, sig = ?, signer = ? WHERE id = ?").run(hash, size, now(), sig, signer, id);
        removeBundleIfUnused(existing.hash);
      } else if (sig && sig !== existing.sig) {
        // The same code, now signed (or signed again): the signature is what changes.
        db.prepare("UPDATE miniapps SET sig = ?, signer = ?, starter = 0, studio = NULL, updated = ? WHERE id = ?").run(sig, signer, now(), id);
      }
    } else {
      id = newId();
      db.prepare("INSERT INTO miniapps (id, account_id, name, hash, size, version, created, updated, sig, signer) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)").run(
        id, who.account, name, hash, size, now(), now(), sig, signer,
      );
    }
    return json(res, 200, { miniapp: { ...db.prepare("SELECT id, name, version, size FROM miniapps WHERE id = ?").get(id) } });
  }

  if ((m = path.match(/^\/miniapps\/([0-9a-f]{32})$/)) && M === "DELETE") {
    const old = db.prepare("SELECT hash FROM miniapps WHERE id = ? AND account_id = ?").get(m[1], who.account);
    const r = db.prepare("DELETE FROM miniapps WHERE id = ? AND account_id = ?").run(m[1], who.account);
    if (r.changes) removeBundleIfUnused(old?.hash);
    return r.changes ? json(res, 200, { deleted: true }) : sendError(res, 404, "unknown mini app");
  }

  return sendError(res, 404, "not found");
}

/** The screen goes back to pairing with a new code: whoever saw the old one cannot take it back. */
export function releaseScreen(id) {
  db.prepare(
    // unpaired_id: the pairing that ends here, which the tablet holds: it is what tells it
    // to wipe itself (screen.mjs). A screen already unpaired keeps the one it has.
    "UPDATE screens SET unpaired_id = COALESCE(pairing_id, unpaired_id), pairing_id = NULL, account_id = NULL, miniapp_id = NULL, pin = NULL, name = NULL, paired_at = NULL, command = NULL, command_id = NULL, code = ?, code_expires = ?, prev_code = NULL, prev_code_expires = NULL, pending_id = NULL, pending_account = NULL, pending_name = NULL, pending_expires = NULL, coming = NULL, coming_since = NULL WHERE id = ?",
  ).run(newPairingCode(), now() + PAIRING_TTL, id);
  db.prepare("DELETE FROM screen_commands WHERE screen_id = ?").run(id);
}
