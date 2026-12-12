// The screen <-> server protocol. The screen knows nothing about the account: every thirty
// seconds it asks "what should I show?" and gets back a hash. The account decides the rest.
//
//   POST /screen/announce      first contact, self-signed: { key, info } -> { id, code, paired }
//   POST /screen/heartbeat     { info, confirm? } -> what to show (or a pairing to confirm)
//   GET  /screen/bundle/:hash  the code of the assigned mini app

import { db, now, newId, newPairingCode, readBundle, sha256 } from "./db.mjs";
import { verifyWith, signingScreen } from "./signature.mjs";
import { PAIRING_TTL, PAIRING_GRACE, checkDigits } from "./account.mjs";
import { json, sendError, parseJson, clientIp, clientNetwork, network, overLimit, overNetLimit } from "./util.mjs";

// The info fields a screen may report, with their limits. Only known fields, and short:
// what the screen says about itself ends up in the app.
// What a tablet may report, each field with its type: a number field never carries text
// (text written by a tablet reaches AI assistants over MCP, and only the fields kept under
// "reported_by_tablet" are labelled as such).
const NUMBERS = ["width", "height", "battery", "freeStorageMb", "clockOffset"];
const BOOLEANS = ["charging", "safeMode", "confirmPairing", "signedOnly"];
const TEXTS = { model: 80, brand: 60, android: 20, appVersion: 20, error: 200 };

/** Text from a tablet, without control characters (they could rewrite a terminal showing it). Tabs and newlines stay. */
const plainText = (s) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ");

/** Known fields only, each of its own type, and short. `x` uses the English field names. */
export function cleanInfo(x) {
  const out = {};
  if (!x || typeof x !== "object") return out;
  for (const k of NUMBERS) if (typeof x[k] === "number" && Number.isFinite(x[k])) out[k] = x[k];
  for (const k of BOOLEANS) if (typeof x[k] === "boolean") out[k] = x[k];
  for (const [k, max] of Object.entries(TEXTS)) if (typeof x[k] === "string") out[k] = plainText(x[k]).slice(0, max);
  if (x.kind === "tv" || x.kind === "tablet" || x.kind === "phone") out.kind = x.kind;
  if (typeof x.shown === "string" && /^[0-9a-f]{64}$/.test(x.shown)) out.shown = x.shown;
  // The status the mini app publishes (mosaipy.messages.publish): short, text.
  if (typeof x.miniappStatus === "string") out.miniappStatus = plainText(x.miniappStatus).slice(0, 2000);
  return out;
}

/**
 * If the code of an unpaired screen has expired, gives it a new one and keeps the old one
 * for the grace period. Runs at every heartbeat: a screen that is off does not rotate, but
 * its code has expired anyway and pairing refuses it (see "/screens/pair").
 */
function rotateCode(s) {
  if (s.account_id || (s.code_expires && now() < s.code_expires)) return s;
  db.prepare("UPDATE screens SET prev_code = code, prev_code_expires = ?, code = ?, code_expires = ? WHERE id = ?").run(
    now() + PAIRING_GRACE, newPairingCode(), now() + PAIRING_TTL, s.id,
  );
  return db.prepare("SELECT * FROM screens WHERE id = ?").get(s.id);
}

// ---------------------------------------------------------------- shared logic

/**
 * First contact. The key comes in the body and the signature proves the screen holds the
 * private key: not authentication, it only prevents announcing yourself with someone
 * else's key. If the key is already known, the same screen comes back: a rebooted tablet
 * does not become a new tablet. Returns the screen row, or { status, message }.
 */
function announce(req, body, key, info) {
  // A known screen may have a wrong clock (see signature.mjs): pass its row.
  const known = db.prepare("SELECT * FROM screens WHERE public_key = ?").get(key) || null;
  if (!verifyWith(req, body, key, known)) return { status: 401, message: "invalid signature" };
  if (overNetLimit("announce", clientIp(req), 30, 600, 3600)) return { status: 429, message: "too many announcements" };
  let s = db.prepare("SELECT * FROM screens WHERE public_key = ?").get(key);
  if (!s) {
    // New screens also per /48: someone with a whole IPv6 block has 65,536 /64s.
    if (overLimit(`new-screen-net:${network(clientIp(req), 48)}`, 100, 3600)) return { status: 429, message: "too many announcements" };
    const id = newId();
    db.prepare("INSERT INTO screens (id, public_key, code, code_expires, info, created, net) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      id, key, newPairingCode(), now() + PAIRING_TTL, JSON.stringify(cleanInfo(info)), now(), clientNetwork(req),
    );
    s = db.prepare("SELECT * FROM screens WHERE id = ?").get(id);
  } else {
    db.prepare("UPDATE screens SET net = ? WHERE id = ?").run(clientNetwork(req), s.id);
  }
  return { screen: rotateCode(s) };
}

/** The heartbeat: the screen says how it is, the server says what to show. */
function heartbeat(req, s, reported, ack) {
  const info = { ...JSON.parse(s.info || "{}"), ...cleanInfo(reported) };
  // These fields describe the current state: missing from a heartbeat means "gone".
  if (!reported?.error) delete info.error;
  for (const k of ["safeMode", "freeStorageMb", "clockOffset", "signedOnly"]) if (reported?.[k] === undefined) delete info[k];
  if (!reported?.miniappStatus) delete info.miniappStatus;
  db.prepare("UPDATE screens SET last_seen = ?, info = ?, net = ? WHERE id = ?").run(now(), JSON.stringify(info), clientNetwork(req), s.id);
  // Commands: the head of the queue (screens.command) stays until the screen says it has it
  // (ack = its id), so a heartbeat whose response is lost does not lose it; then the next one
  // in screen_commands takes its place. Tablets that send no ack get each command once.
  let cmd = s.command ? { command: s.command, id: s.command_id || null } : null;
  const acked = ack !== undefined && !!s.command_id && ack === s.command_id;
  const once = ack === undefined || !s.command_id;
  if (acked || (once && cmd)) {
    const next = promoteCommand(s.id);
    // With an ack the next one goes out right away; without, at the next heartbeat.
    if (acked) cmd = next;
  }
  if (!s.account_id) return { paired: false, screen: rotateCode(s) };
  const app = s.miniapp_id ? db.prepare("SELECT id, name, hash, version, sig, signer FROM miniapps WHERE id = ?").get(s.miniapp_id) : null;
  // "Coming": a mini app being prepared for this screen. After 3 hours it is no longer
  // announced, even if nobody removed it: better nothing than a stale promise.
  const coming = s.coming && now() - (s.coming_since || 0) < 3 * 3600 ? s.coming : null;
  return { paired: true, screen: s, app, coming, cmd };
}

/** The next queued command becomes the head (or none is left). Returns it. */
function promoteCommand(screenId) {
  const next = db.prepare("SELECT * FROM screen_commands WHERE screen_id = ? ORDER BY created, rowid LIMIT 1").get(screenId);
  if (next) db.prepare("DELETE FROM screen_commands WHERE id = ?").run(next.id);
  db.prepare("UPDATE screens SET command = ?, command_id = ? WHERE id = ?").run(next?.command ?? null, next?.id ?? null, screenId);
  return next ? { command: next.command, id: next.id } : null;
}

/** The bundle of the mini app assigned to this screen, and only that one. */
function bundle(req, h) {
  const s = signingScreen(req, "");
  if (!s) return { status: 401, message: "invalid signature" };
  const app = s.miniapp_id ? db.prepare("SELECT hash FROM miniapps WHERE id = ?").get(s.miniapp_id) : null;
  if (!app || app.hash !== h) return { status: 404, message: "not assigned" };
  const buf = readBundle(h);
  if (!buf) return { status: 404, message: "bundle missing" };
  return { buf };
}
function sendBundle(res, buf) {
  res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "private, max-age=31536000, immutable" });
  res.end(buf);
}

/** The id of this screen's pairing (made here for a row paired before ids existed). */
function pairingOf(s) {
  if (s.pairing_id) return s.pairing_id;
  const id = newId();
  db.prepare("UPDATE screens SET pairing_id = ? WHERE id = ? AND pairing_id IS NULL").run(id, s.id);
  return db.prepare("SELECT pairing_id FROM screens WHERE id = ?").get(s.id).pairing_id;
}

/** The pairing request waiting for Accept on this screen, as the screen shows it. */
function pendingRequest(s) {
  if (!s.pending_id || !s.pending_account || !(s.pending_expires > now())) return null;
  const a = db.prepare("SELECT email FROM accounts WHERE id = ?").get(s.pending_account);
  return { id: s.pending_id, by: maskEmail(a?.email) || `account ${s.pending_account.slice(0, 6)}`, check: checkDigits(s.pending_id), expires: s.pending_expires };
}
/** "anna@example.com" -> "an***@example.com": enough to recognise your own, on a public screen. */
export function maskEmail(email) {
  if (!email || !email.includes("@")) return null;
  const [user, domain] = [email.slice(0, email.lastIndexOf("@")), email.slice(email.lastIndexOf("@") + 1)];
  return `${user.slice(0, 2)}***@${domain}`;
}

// ---------------------------------------------------------------- routes

export function announceRoute(req, res, body) {
  const data = parseJson(body);
  if (!data || typeof data.key !== "string") return sendError(res, 401, "invalid signature");
  const r = announce(req, body, data.key, data.info);
  if (!r.screen) return sendError(res, r.status, r.message);
  json(res, 200, { id: r.screen.id, code: r.screen.code, paired: !!r.screen.account_id });
}

export function heartbeatRoute(req, res, body, signed = null) {
  const s = signed || signingScreen(req, body);
  if (!s) return sendError(res, 401, "invalid signature");
  // A tablet asks every few seconds at most (sooner only while commands are queued): a fake
  // screen looping on heartbeats must not load the database for everyone.
  if (!signed && overLimit(`hb:${s.id}`, 60, 60)) return sendError(res, 429, "too many requests");
  const data = parseJson(body) || {};
  // The answer to a pairing request from another network (see "/screens/pair"), tapped on
  // the screen. It names the request it answers: an Accept cannot land on a newer one.
  const answer = data.confirm;
  if (answer && typeof answer.id === "string" && answer.id === s.pending_id && !s.account_id) {
    if (answer.accept === true && s.pending_account && s.pending_expires > now()) {
      db.prepare(
        "UPDATE screens SET account_id = ?, paired_at = ?, name = COALESCE(pending_name, name), prev_code = NULL, prev_code_expires = NULL, pending_id = NULL, pending_account = NULL, pending_name = NULL, pending_expires = NULL, pairing_id = ?, unpaired_id = NULL WHERE id = ?",
      ).run(s.pending_account, now(), newId(), s.id);
    } else {
      // Refused: a new code, so whoever asked cannot simply try again with the same one.
      db.prepare("UPDATE screens SET code = ?, code_expires = ?, prev_code = NULL, prev_code_expires = NULL, pending_id = NULL, pending_account = NULL, pending_name = NULL, pending_expires = NULL WHERE id = ?").run(
        newPairingCode(), now() + PAIRING_TTL, s.id,
      );
    }
    return heartbeatRoute(req, res, JSON.stringify({ info: data.info }), db.prepare("SELECT * FROM screens WHERE id = ?").get(s.id));
  }
  const r = heartbeat(req, s, data.info, "ack" in data ? (typeof data.ack === "string" ? data.ack : null) : undefined);
  if (!r.paired) {
    const confirm = pendingRequest(r.screen);
    // unpaired: the pairing its account ended. A tablet that holds another one (or was paired
    // after the backup this database came from) is not told to wipe itself by this answer.
    return json(res, 200, { paired: false, code: r.screen.code, expires: r.screen.code_expires, ...(r.screen.unpaired_id ? { unpaired: r.screen.unpaired_id } : {}), ...(confirm ? { confirm } : {}) });
  }
  json(res, 200, {
    paired: true,
    // Which pairing this is, and a tag of the account (not its id): the tablet keeps both.
    // Paired again by the same account it keeps its data; by another, it wipes itself first.
    pairing: pairingOf(s),
    owner: sha256(`mosaipy-owner\n${s.account_id}`).slice(0, 32),
    code: s.code,
    name: s.name,
    pin: s.pin,
    command: r.cmd?.command ?? null,
    commandId: r.cmd?.id ?? null,
    // The signature only when there is one (a screen in "signed only" needs it).
    miniapp: r.app ? Object.fromEntries(Object.entries(r.app).filter(([, v]) => v != null)) : null,
    coming: r.coming,
  });
}

export function bundleRoute(req, res, h) {
  const r = bundle(req, h);
  if (!r.buf) return sendError(res, r.status, r.message);
  sendBundle(res, r.buf);
}
