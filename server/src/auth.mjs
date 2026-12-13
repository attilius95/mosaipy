// Email sign-in: the web dashboard, the management app and MCP clients.
//
// The account is the same as always (signed with a key, see signature.mjs). Email is just
// one more way into it: type the address, an 8-digit code arrives, the code becomes a
// SESSION. No password to remember, no password to steal.
//
// Sessions (table `sessions`, only the hash of the token is stored):
//   web          HttpOnly cookie of the dashboard (30 days since last use)
//   app          Bearer token of the management app (180 days since last use)
//   api          personal API key, created from the dashboard (never expires, revocable)
//   mcp          OAuth access token of an MCP client (1 hour)
//   mcp-refresh  OAuth refresh token (60 days, rotates on every use)
//   mcp-refresh-used  a refresh token already exchanged, kept to spot its reuse
//
// Emails are in English and the other site languages (see i18n.mjs).

import { randomBytes, createHash, createHmac, randomInt } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { db, now, newId, DATA_DIR } from "./db.mjs";
import { env } from "./env.mjs";
import { network, wideNetwork, overLimit, isPrivateAddress } from "./util.mjs";
import { sendSmtp, addressOf } from "./smtp.mjs";
import { giveStarters } from "./starters.mjs";

export const LIFETIMES = { web: 30 * 86400, app: 180 * 86400, api: null, mcp: 3600, "mcp-refresh": 60 * 86400 };
const CODE_LIFETIME = 600;
// How many codes of the same email can be valid at the same time, from one network (/56): the
// one just sent and the ones before it (the user may receive them out of order). Counted per
// network, so that whoever asks codes for someone else's email doesn't cancel the real one;
// with a cap for all networks together (see sendCode).
const LIVE_CODES = 3;
const LIVE_CODES_TOTAL = 10;
// 8-digit codes (a hundred million). Per day: 10 failures per email and network (whoever
// gets it wrong locks only themselves out) and 300 per email in total (an attack from many
// addresses). 300 attempts a day x at most 10 live codes over 10^8 = about 1% in a year of
// continuous attack; and locking out the real person takes 300 failures from at least 10
// IPv6 /48s (each counts for at most 30, see tooManyFailures) or 30 IPv4 networks.
export const FAILURES_PER_NETWORK = 10;
export const FAILURES_PER_DAY = 300;
// Past the daily cap, a few more tries are left for the real person (a network that never got
// it wrong and has its own live code). After those, nobody tries again for this email today:
// otherwise an attacker with many networks would keep guessing without a ceiling.
export const FAILURES_HARD_CAP = FAILURES_PER_DAY + 20;
const PER_48 = FAILURES_PER_NETWORK * 3;

// Code purposes: signing in (or opening an account), or linking an email to an existing
// account from the command line.
export const SIGN_IN = "signin";
export const LINK = "link";

export const hashToken = (t) => createHash("sha256").update(String(t)).digest("hex");

// Email codes have 8 digits: a plain hash of one is reversed in a moment. They are hashed
// with a key of this server instead, kept in its own file next to the database: a copy of
// the database alone does not give away the codes still valid.
const CODE_KEY = (() => {
  const file = join(DATA_DIR, "code.key");
  try {
    return readFileSync(file);
  } catch {
    const k = randomBytes(32);
    try { writeFileSync(file, k, { mode: 0o600, flag: "wx" }); } catch { return readFileSync(file); }
    return k;
  }
})();
const codeHash = (email, purpose, code) => createHmac("sha256", CODE_KEY).update(`${email}:${purpose}:${code}`).digest("hex");
const newToken = () => `mps_${randomBytes(32).toString("base64url")}`;

/** A reasonable email, lowercased; null if it isn't one. */
export function normalizeEmail(e) {
  const s = String(e || "").trim().toLowerCase();
  if (s.length > 254 || !/^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/.test(s)) return null;
  return s;
}

// ---------------------------------------------------------------- email codes

// App Store and Google Play reviewers cannot read our emails: MOSAIPY_REVIEW_LOGIN=
// "email:12345678" gives that one address a fixed sign-in code and no email. It is a normal
// account otherwise (same limits, same failure caps). Leave it unset outside store reviews.
const REVIEW = (() => {
  const m = env("MOSAIPY_REVIEW_LOGIN", "").match(/^([^\s:@]+@[^\s:@]+):(\d{8})$/);
  return m ? { email: m[1].toLowerCase(), code: m[2] } : null;
})();
export const isReview = (email) => !!REVIEW && String(email).toLowerCase() === REVIEW.email;

/** Prepares a code for `email` and sends it. */
// All sign-in and confirmation emails together, whatever the address and the network: many
// addresses from many networks can't turn the server into a mail cannon, nor burn the
// mailbox's sending reputation. MOSAIPY_EMAILS_PER_HOUR (default 120).
const EMAILS_PER_HOUR = Math.max(1, Number(env("MOSAIPY_EMAILS_PER_HOUR", "120")) || 120);
// No single network fills the hourly cap: each IPv4 /24 or IPv6 /48 gets a twentieth of it
// (at least 2). Without this, about six addresses asking codes for made-up emails kept every
// new person out for an hour; now it takes twenty different networks.
const EMAILS_PER_NETWORK = Math.max(2, Math.ceil(EMAILS_PER_HOUR / 20));
export function emailNetwork(ip) {
  const s = network(ip, 48);
  const v4 = /^(\d+\.\d+\.\d+)\.\d+$/.exec(s);
  return v4 ? `${v4[1]}.0/24` : s;
}

export async function sendCode(email, purpose, lang, account = null, ip = "", { trusted = false } = {}) {
  const review = isReview(email) && purpose === SIGN_IN;
  // People who already belong here don't share the cap with strangers: whoever fills it from
  // many networks must not lock the owners out. A signed-in session confirming itself, or an
  // existing account signing in from a network it has used before, has an allowance of its
  // own (the per-address limits still apply).
  // Not "account" alone: a free key with no email adding one is anybody, and strangers with
  // many keys could otherwise fill this allowance too.
  const known = trusted || (!!db.prepare("SELECT 1 FROM accounts WHERE email = ?").get(email) && knownNetwork(email, ip));
  const perNetwork = known ? EMAILS_PER_NETWORK * 2 : EMAILS_PER_NETWORK;
  // Not for local and private addresses: an office on one LAN signs its people up together,
  // and the abuse this stops comes from the internet.
  if (!review && ip && !isPrivateAddress(ip) && overLimit(`emails-net:${known ? "known" : "new"}:${emailNetwork(ip)}`, perNetwork, 3600)) {
    throw Object.assign(new Error("too many sign-in emails from this network, try again in a while"), { status: 429 });
  }
  if (!review && known && overLimit("emails-known", EMAILS_PER_HOUR * 2, 3600)) {
    console.error("[mosaipy] email cap for known accounts reached this hour");
    throw Object.assign(new Error("too many sign-in emails on this server right now, try again in a while"), { status: 429 });
  }
  if (!review && !known && overLimit("emails-all", EMAILS_PER_HOUR, 3600)) {
    console.error("[mosaipy] email cap reached: no more sign-in emails this hour (MOSAIPY_EMAILS_PER_HOUR)");
    throw Object.assign(new Error("too many sign-in emails on this server right now, try again in a while"), { status: 429 });
  }
  const code = review ? REVIEW.code : String(randomInt(0, 100_000_000)).padStart(8, "0");
  const t = now();
  db.prepare("DELETE FROM email_codes WHERE expires < ?").run(t);
  const net = wideNetwork(ip);
  const mine = db.prepare("SELECT hash FROM email_codes WHERE email = ? AND purpose = ? AND ip = ? ORDER BY created DESC").all(email, purpose, net);
  for (const v of mine.slice(LIVE_CODES - 1)) db.prepare("DELETE FROM email_codes WHERE hash = ?").run(v.hash);
  // Over the cap for all networks: the oldest code of the /48 holding the most goes. Whoever
  // floods requests from one place throws away their own, not the real person's.
  for (;;) {
    const all = db.prepare("SELECT hash, ip FROM email_codes WHERE email = ? AND purpose = ? ORDER BY created").all(email, purpose);
    if (all.length < LIVE_CODES_TOTAL) break;
    const per48 = new Map();
    for (const r of all) { const k = network(r.ip || "", 48); per48.set(k, (per48.get(k) || 0) + 1); }
    const busiest = [...per48.entries()].sort((a, b) => b[1] - a[1])[0][0];
    db.prepare("DELETE FROM email_codes WHERE hash = ?").run(all.find((r) => network(r.ip || "", 48) === busiest).hash);
  }
  // The code exists only once the email has gone out: a send that fails leaves no code behind.
  if (!review) await sendEmail(email, codeEmail(lang, code, purpose));
  db.prepare("INSERT OR REPLACE INTO email_codes (hash, email, purpose, account_id, expires, created, ip) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    codeHash(email, purpose, code), email, purpose, account, t + CODE_LIFETIME, t, net,
  );
  return true;
}

const today = () => Math.floor(now() / 86400);
/** true if a right code for this email was entered from this network (/56) in the last 180 days. */
export function knownNetwork(email, ip) {
  return !!db.prepare("SELECT 1 FROM known_networks WHERE email = ? AND net = ? AND last > ?").get(email, wideNetwork(ip), now() - 180 * 86400);
}
/** true if this network got a code wrong for this email today. */
export function hasFailed(email, ip) {
  return !!db.prepare("SELECT 1 FROM code_failures WHERE email = ? AND ip = ? AND day = ?").get(email, wideNetwork(ip), today());
}

/**
 * Wrong codes are counted per purpose: wrong "link this email" codes (typed by whoever holds
 * a CLI key) don't use up the sign-in attempts of the email's owner.
 */
export const failureKey = (email, purpose = SIGN_IN) => (purpose === SIGN_IN ? email : `${purpose}:${email}`);

/** true if, from this network or in total, this email has failed too many times today. */
export function tooManyFailures(email, ip = "") {
  const d = today();
  // Failures count per /56 for IPv6: a /64 each would let one home connection spread them out.
  const net = wideNetwork(ip);
  const mine = db.prepare("SELECT n FROM code_failures WHERE email = ? AND ip = ? AND day = ?").get(email, net, d)?.n || 0;
  if (mine >= FAILURES_PER_NETWORK) return true;
  // The total counts each IPv6 /48 for at most PER_48 failures: one /48 holds 256 /56s, and
  // must not reach the daily cap (and lock the email out of new networks) on its own.
  const per48 = new Map();
  for (const r of db.prepare("SELECT ip, n FROM code_failures WHERE email = ? AND day = ?").all(email, d)) {
    const k = r.ip.includes(":") ? network(r.ip, 48) : r.ip;
    per48.set(k, (per48.get(k) || 0) + r.n);
  }
  let all = 0;
  for (const [k, n] of per48) all += k.includes(":") ? Math.min(n, PER_48) : n;
  if (all < FAILURES_PER_DAY) return false;
  // A network the owner already signed in from, and that never got it wrong today, is not
  // shut out by failures from elsewhere.
  if (mine === 0 && knownNetwork(email, ip)) return false;
  if (all >= FAILURES_HARD_CAP) return true;
  // Total cap reached (an attack from many addresses): still let through whoever never got
  // it wrong and requested a code that is still live themselves. The real person, that is.
  const ownCode = db.prepare("SELECT 1 FROM email_codes WHERE email = ? AND ip = ? AND expires > ?").get(email, net, now());
  return !(mine === 0 && ownCode);
}

/**
 * Is the code right? Looks it up among the live codes of the email (by hash: whoever does
 * not know the code does not know its hash). If so, consumes them all. Every failure counts
 * toward the daily cap, but does not delete the codes: a random guesser cannot throw away
 * the real one. Returns the row or null.
 */
export function verifyCode(email, purpose, code, ip = "") {
  if (tooManyFailures(failureKey(email, purpose), ip)) return null;
  const clean = String(code || "").replace(/\D/g, "");
  const row = /^\d{8}$/.test(clean)
    ? db.prepare("SELECT * FROM email_codes WHERE hash = ? AND email = ? AND purpose = ?").get(codeHash(email, purpose, clean), email, purpose)
    : null;
  if (!row || row.expires < now()) {
    db.prepare("INSERT INTO code_failures (email, ip, day, n) VALUES (?, ?, ?, 1) ON CONFLICT(email, ip, day) DO UPDATE SET n = n + 1").run(failureKey(email, purpose), wideNetwork(ip).slice(0, 64), today());
    return null;
  }
  db.prepare("DELETE FROM email_codes WHERE email = ? AND purpose = ?").run(email, purpose);
  db.prepare("INSERT INTO known_networks (email, net, last) VALUES (?, ?, ?) ON CONFLICT(email, net) DO UPDATE SET last = excluded.last").run(email, wideNetwork(ip).slice(0, 64), now());
  return row;
}

// ---------------------------------------------------------------- who may open an account
//
// MOSAIPY_SIGNUPS=open (the default) lets anyone open an account: right for a server you run
// for yourself or your team. MOSAIPY_SIGNUPS=invite is for a shared server hosted on
// request (hub.mosaipy.com): existing accounts keep working, a new email gets in only if it
// is listed in $MOSAIPY_DATA/allowed-emails.txt (one address per line, # for comments).
// The file is read at every new sign-up, so adding someone needs no restart.

export const SIGNUPS_INVITE = env("MOSAIPY_SIGNUPS", "open") === "invite";

export function allowedEmails() {
  try {
    return new Set(
      readFileSync(join(DATA_DIR, "allowed-emails.txt"), "utf8")
        .split("\n")
        .map((x) => x.replace(/#.*/, "").trim().toLowerCase())
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

/** May this email open a new account here? */
export function canOpenAccount(email) {
  return !SIGNUPS_INVITE || isReview(email) || allowedEmails().has(String(email).toLowerCase());
}

// MOSAIPY_FREE_MINIAPPS=N: a new account (not listed in allowed-emails.txt) may keep N mini
// apps; listing its email later lifts the limit. Unset (the default): no such limit, for a
// server you run yourself. Accounts opened before it was set are never limited.
export const FREE_MINIAPPS = Number.parseInt(env("MOSAIPY_FREE_MINIAPPS", ""), 10);
export const opensFree = () => Number.isInteger(FREE_MINIAPPS) && FREE_MINIAPPS >= 0 ? 1 : 0;

// MOSAIPY_FREE_STORAGE_MB: all free accounts together store at most this much (unset: no
// such cap). Each one holds little, but accounts are cheap to open: this keeps them from
// filling the disk between them.
const FREE_STORAGE = Number(env("MOSAIPY_FREE_STORAGE_MB", "")) * 1024 * 1024 || Infinity;

/** A free account (see MOSAIPY_FREE_MINIAPPS) that is still limited: not listed since. */
function limitedFree(a) {
  if (!a?.free || !opensFree()) return false;
  return !(a.email && allowedEmails().has(a.email.toLowerCase()));
}

/**
 * How many mini apps this account may keep: Infinity unless it is a free account. A free
 * account without an email gets none until it adds one: keys cost nothing to make, emails
 * have to receive a code.
 */
/**
 * The mailbox behind an address: "name+anything@x" is "name@x", and Gmail ignores dots in
 * the name. One mailbox, one free allowance: aliases don't multiply it.
 */
export function mailbox(email) {
  const [local, domain] = String(email || "").toLowerCase().split("@");
  if (!domain) return String(email || "").toLowerCase();
  let name = local.split("+")[0];
  const d = domain === "googlemail.com" ? "gmail.com" : domain;
  if (d === "gmail.com") name = name.replace(/\./g, "");
  return `${name}@${d}`;
}

/** Free accounts whose email is in the same mailbox as `email` (aliases of it, or itself). */
function freeAccountsOnMailbox(email) {
  const domain = String(email).split("@")[1] || "";
  const box = mailbox(email);
  const domains = domain === "gmail.com" || domain === "googlemail.com" ? ["gmail.com", "googlemail.com"] : [domain];
  return db.prepare(`SELECT rowid AS seq, id, email FROM accounts WHERE free = 1 AND (${domains.map(() => "email LIKE ?").join(" OR ")})`)
    .all(...domains.map((x) => `%@${x}`))
    .filter((o) => mailbox(o.email) === box);
}

/**
 * true if this free account may not take `email` because another free account already holds
 * an alias of the same mailbox. Asked when an email is linked: the order the accounts were
 * opened in says nothing there (keys can be made long before), so any other account counts.
 * The very same address is not an alias: linking it follows the rules for an email that
 * already has an account.
 */
export function mailboxTaken(account, email) {
  const a = db.prepare("SELECT id, email, free FROM accounts WHERE id = ?").get(account);
  if (!limitedFree({ ...a, email })) return false;
  return freeAccountsOnMailbox(email).some((o) => o.id !== account && o.email !== email);
}

export function miniappLimit(account) {
  const a = db.prepare("SELECT rowid AS seq, id, email, free, created FROM accounts WHERE id = ?").get(account);
  if (!limitedFree(a)) return { limit: Infinity };
  if (!a.email) return { limit: 0, needsEmail: true };
  // An older free account on the same mailbox (an alias of it) already has the allowance.
  // "Older": opened first, in the order the rows were written (two in the same second too).
  // This order is right for accounts opened by signing in with an email; an account opened
  // with a key can't take an alias afterwards at all (mailboxTaken).
  const older = freeAccountsOnMailbox(a.email).some((o) => o.seq < a.seq);
  return older ? { limit: 0, sameMailbox: true } : { limit: FREE_MINIAPPS };
}

/** Bytes all limited free accounts store together, and their cap. */
export function freeStorage(account) {
  const a = db.prepare("SELECT email, free FROM accounts WHERE id = ?").get(account);
  if (!limitedFree(a) || FREE_STORAGE === Infinity) return null;
  // Mini apps and reports: both are written by the account, both take disk. Only accounts
  // still limited count: one listed in allowed-emails.txt since has no cap, and what it
  // stores must not use up the space of those who have one.
  const listed = allowedEmails();
  const limited = (rows) => rows.filter((r) => !(r.email && listed.has(r.email.toLowerCase()))).reduce((n, r) => n + r.n, 0);
  const used = limited(db.prepare("SELECT a.email AS email, COALESCE(SUM(m.size), 0) AS n FROM miniapps m JOIN accounts a ON a.id = m.account_id WHERE a.free = 1 AND m.starter = 0 GROUP BY a.id").all())
    + limited(db.prepare("SELECT a.email AS email, COALESCE(SUM(LENGTH(r.data)), 0) AS n FROM reports r JOIN accounts a ON a.id = r.account_id WHERE a.free = 1 GROUP BY a.id").all());
  return { used, cap: FREE_STORAGE };
}

/** The account of this email; if there is none, a new one is opened (null if not allowed). */
export function accountForEmail(email, lang) {
  const a = db.prepare("SELECT id FROM accounts WHERE email = ?").get(email);
  if (a) return { account: a.id, isNew: false };
  if (!canOpenAccount(email)) return null;
  const id = newId();
  db.prepare("INSERT INTO accounts (id, created, email, lang, free) VALUES (?, ?, ?, ?, ?)").run(id, now(), email, lang || null, opensFree());
  giveStarters(id, lang || "en");
  return { account: id, isNew: true };
}

// ---------------------------------------------------------------- sessions

export function newSession(account, type, { name = null, client = null, family = null } = {}) {
  const t = newToken();
  const lifetime = LIFETIMES[type];
  const id = newId().slice(0, 16);
  db.prepare("INSERT INTO sessions (hash, id, account_id, type, name, created, last_used, expires, client_id, family) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    hashToken(t), id, account, type, name ? String(name).slice(0, 80) : null, now(), now(), lifetime ? now() + lifetime : null, client, family,
  );
  return { token: t, id, expires: lifetime ? now() + lifetime : null };
}

/**
 * The session of this token, if valid and of one of the allowed types. Web and app sessions
 * expire from the LAST use: whoever uses the dashboard every week never has to sign in again.
 */
export function sessionFromToken(t, types) {
  if (typeof t !== "string" || !t.startsWith("mps_") || t.length > 100) return null;
  const s = db.prepare("SELECT * FROM sessions WHERE hash = ?").get(hashToken(t));
  if (!s || !types.includes(s.type)) return null;
  const t0 = now();
  if (s.expires && s.expires < t0) {
    db.prepare("DELETE FROM sessions WHERE hash = ?").run(s.hash);
    return null;
  }
  // At most one write per minute per session.
  if (t0 - s.last_used > 60) {
    const expires = s.type === "web" || s.type === "app" ? t0 + LIFETIMES[s.type] : s.expires;
    db.prepare("UPDATE sessions SET last_used = ?, expires = ? WHERE hash = ?").run(t0, expires, s.hash);
  }
  return s;
}

export function revokeSession(account, id) {
  const s = db.prepare("SELECT family FROM sessions WHERE id = ? AND account_id = ?").get(id, account);
  if (!s) return false;
  // An MCP client has two tokens (access and refresh): they are revoked together.
  if (s.family) db.prepare("DELETE FROM sessions WHERE family = ? AND account_id = ?").run(s.family, account);
  else db.prepare("DELETE FROM sessions WHERE id = ? AND account_id = ?").run(id, account);
  return true;
}

/**
 * A readable name for the device a session was opened on. From a browser, its user agent
 * ("Chrome · macOS"); from the app, what it sends, without Apple's model codes, which new
 * iPhones report as "iPhone19,7" until the library learns their name.
 */
export function deviceName(sent, userAgent) {
  const tidy = (x) => String(x || "").replace(/\b(iPhone|iPad|iPod|Watch)\s?\d+,\d+\b/g, "$1").replace(/\s+/g, " ").trim();
  if (sent && !/^Mozilla\/\d/.test(sent)) return tidy(sent).slice(0, 80) || null;
  const ua = String(userAgent || sent || "");
  if (!ua) return null;
  const browser = /Edg(e|A|iOS)?\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /Firefox\/|FxiOS\//.test(ua) ? "Firefox"
    : /SamsungBrowser\//.test(ua) ? "Samsung Internet" : /Chrome\/|CriOS\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : null;
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /CrOS/.test(ua) ? "ChromeOS"
    : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : null;
  if (browser || os) return [browser || "Browser", os].filter(Boolean).join(" · ");
  return /^Mozilla\//.test(ua) ? "Browser" : ua.replace(/\s*\(.*$/, "").slice(0, 80);
}

/** The sessions of the account, for the dashboard: never the token, only what they are. */
export function listSessions(account) {
  const rows = db
    .prepare("SELECT id, type, name, created, last_used, expires, client_id FROM sessions WHERE account_id = ? AND type NOT IN ('mcp', 'mcp-refresh-used') ORDER BY last_used DESC")
    .all(account);
  return rows.map((r) => ({
    id: r.id,
    type: r.type === "mcp-refresh" ? "mcp" : r.type,
    name: (r.type === "web" || r.type === "app" ? deviceName(r.name, null) : r.name) || (r.client_id ? clientName(r.client_id) : null),
    created: r.created,
    lastUsed: r.last_used,
    expires: r.expires,
  }));
}
const clientName = (id) => db.prepare("SELECT name FROM oauth_clients WHERE id = ?").get(id)?.name || "MCP client";

// Cleanup: expired codes and sessions.
setInterval(() => {
  try {
    db.prepare("DELETE FROM email_codes WHERE expires < ?").run(now());
    db.prepare("DELETE FROM code_failures WHERE day < ?").run(today() - 1);
    db.prepare("DELETE FROM sessions WHERE expires IS NOT NULL AND expires < ?").run(now());
    db.prepare("DELETE FROM known_networks WHERE last < ?").run(now() - 180 * 86400);
    // What nobody uses after 30 days: screens never paired and not seen since (a tablet that
    // comes back just announces itself again), and accounts opened by a key alone with
    // nothing in them (no email, screens, mini apps or sessions).
    const old = now() - 30 * 86400;
    db.prepare("DELETE FROM screens WHERE account_id IS NULL AND paired_at IS NULL AND COALESCE(last_seen, created) < ?").run(old);
    db.prepare(`DELETE FROM accounts WHERE email IS NULL AND created < ?
      AND NOT EXISTS (SELECT 1 FROM screens WHERE account_id = accounts.id)
      AND NOT EXISTS (SELECT 1 FROM miniapps WHERE account_id = accounts.id AND starter = 0)
      AND NOT EXISTS (SELECT 1 FROM sessions WHERE account_id = accounts.id)`).run(old);
    // Freed pages back to the disk (the database is in incremental auto-vacuum, see db.mjs).
    db.exec("PRAGMA incremental_vacuum");
  } catch (e) {
    console.error(`[mosaipy] cleanup: ${e.message}`);
  }
}, 600_000).unref();

// ---------------------------------------------------------------- email

const EMAIL = {
  en: { subject: "Your Mosaipy code: {c}", text: "Your Mosaipy sign-in code is {c}.\n\nIt is valid for 10 minutes. If you did not ask for it, ignore this email: nobody can sign in without the code.", title: "Your sign-in code", note: "Valid for 10 minutes. If you did not ask for it, ignore this email." },
  it: { subject: "Il tuo codice Mosaipy: {c}", text: "Il tuo codice di accesso a Mosaipy è {c}.\n\nVale 10 minuti. Se non l'hai chiesto tu, ignora questa email: senza il codice nessuno può entrare.", title: "Il tuo codice di accesso", note: "Vale 10 minuti. Se non l'hai chiesto tu, ignora questa email." },
  es: { subject: "Tu código de Mosaipy: {c}", text: "Tu código de acceso a Mosaipy es {c}.\n\nEs válido durante 10 minutos. Si no lo has pedido, ignora este correo: nadie puede entrar sin el código.", title: "Tu código de acceso", note: "Válido durante 10 minutos. Si no lo has pedido, ignora este correo." },
  fr: { subject: "Votre code Mosaipy : {c}", text: "Votre code de connexion Mosaipy est {c}.\n\nIl est valable 10 minutes. Si vous ne l'avez pas demandé, ignorez cet e-mail : personne ne peut se connecter sans le code.", title: "Votre code de connexion", note: "Valable 10 minutes. Si vous ne l'avez pas demandé, ignorez cet e-mail." },
  de: { subject: "Dein Mosaipy-Code: {c}", text: "Dein Mosaipy-Anmeldecode lautet {c}.\n\nEr ist 10 Minuten gültig. Wenn du ihn nicht angefordert hast, ignoriere diese E-Mail: Ohne den Code kann sich niemand anmelden.", title: "Dein Anmeldecode", note: "10 Minuten gültig. Wenn du ihn nicht angefordert hast, ignoriere diese E-Mail." },
};

// The code that links this email to a command-line key gives that key the whole account:
// its email says so, so that nobody reads it out to someone who asks "for the code".
const LINK_EMAIL = {
  en: { subject: "Link your email to a Mosaipy command line: {c}", text: "Someone asked to link this email to a Mosaipy command-line key. The code is {c}.\n\nWhoever enters it gets your account. Enter it only in your own terminal, and never give it to anyone. If you did not ask for it, ignore this email.", title: "Link a command-line key", note: "Whoever enters this code gets your account. Never give it to anyone." },
  it: { subject: "Collega la tua email alla riga di comando di Mosaipy: {c}", text: "Qualcuno ha chiesto di collegare questa email a una chiave della riga di comando di Mosaipy. Il codice è {c}.\n\nChi lo inserisce ottiene il tuo account. Inseriscilo solo nel tuo terminale e non darlo mai a nessuno. Se non l'hai chiesto tu, ignora questa email.", title: "Collega una chiave della riga di comando", note: "Chi inserisce questo codice ottiene il tuo account. Non darlo mai a nessuno." },
  es: { subject: "Vincula tu correo a la línea de comandos de Mosaipy: {c}", text: "Alguien ha pedido vincular este correo a una clave de la línea de comandos de Mosaipy. El código es {c}.\n\nQuien lo introduzca obtiene tu cuenta. Introdúcelo solo en tu propio terminal y no se lo des nunca a nadie. Si no lo has pedido, ignora este correo.", title: "Vincular una clave de línea de comandos", note: "Quien introduzca este código obtiene tu cuenta. No se lo des nunca a nadie." },
  fr: { subject: "Liez votre e-mail à la ligne de commande Mosaipy : {c}", text: "Quelqu'un a demandé de lier cet e-mail à une clé de la ligne de commande Mosaipy. Le code est {c}.\n\nQuiconque le saisit obtient votre compte. Saisissez-le uniquement dans votre propre terminal et ne le donnez jamais à personne. Si vous ne l'avez pas demandé, ignorez cet e-mail.", title: "Lier une clé de ligne de commande", note: "Quiconque saisit ce code obtient votre compte. Ne le donnez jamais à personne." },
  de: { subject: "E-Mail mit der Mosaipy-Kommandozeile verbinden: {c}", text: "Jemand möchte diese E-Mail mit einem Schlüssel der Mosaipy-Kommandozeile verbinden. Der Code lautet {c}.\n\nWer ihn eingibt, bekommt dein Konto. Gib ihn nur in deinem eigenen Terminal ein und gib ihn niemals weiter. Wenn du ihn nicht angefordert hast, ignoriere diese E-Mail.", title: "Kommandozeilen-Schlüssel verbinden", note: "Wer diesen Code eingibt, bekommt dein Konto. Gib ihn niemals weiter." },
};

// The logo drawn with table cells (the app icon's four tiles), not an image: it shows even
// where images are blocked, and the email loads nothing from outside.
const tile = (c) => `<td style="width:10px;height:10px;background:${c};border-radius:3px;font-size:0;line-height:0">&nbsp;</td>`;
const LOGO = `<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:0 auto"><tr>
<td style="background:#1640b5;background-image:linear-gradient(135deg,#1b4fd8,#0f2f8f);border-radius:11px;padding:8px">
<table role="presentation" cellpadding="0" cellspacing="3" style="border-collapse:separate"><tr>${tile("#f0f3fb")}${tile("#6e89d1")}</tr><tr>${tile("#6e89d1")}${tile("#f0f3fb")}</tr></table>
</td><td style="padding-left:10px;font-weight:700;font-size:20px;color:#111;letter-spacing:-0.3px">Mosaipy</td></tr></table>`;

export function codeEmail(lang, code, purpose = SIGN_IN) {
  const T = (purpose === SIGN_IN ? EMAIL : LINK_EMAIL)[lang] || (purpose === SIGN_IN ? EMAIL : LINK_EMAIL).en;
  const c = `${code.slice(0, 4)} ${code.slice(4)}`;
  return {
    subject: T.subject.replace("{c}", c),
    text: T.text.replace("{c}", c),
    html: `<!doctype html><html><body style="margin:0;background:#f3f5fb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
<div style="max-width:440px;margin:0 auto;padding:32px 20px">
<div style="background:#fff;border-radius:16px;padding:28px;text-align:center">
${LOGO}
<h1 style="font-size:20px;color:#111;margin:18px 0 6px">${T.title}</h1>
<div style="font-size:36px;letter-spacing:6px;font-weight:700;color:#111;margin:18px 0">${c}</div>
<p style="color:#555;font-size:14px;margin:0">${T.note}</p>
</div></div></body></html>`,
  };
}

/**
 * Sends a sign-in email. Sender: $MOSAIPY_EMAIL_FROM.
 * - SMTP ($MOSAIPY_SMTP_HOST, _PORT (465), _USER, _PASS): the mailbox the domain already has.
 * - Otherwise Resend ($MOSAIPY_RESEND_KEY).
 * - Neither, with MOSAIPY_EMAIL_CONSOLE=1 (local only, for tests): the code goes to the log.
 */
async function sendEmail(to, { subject, text, html }) {
  const from = env("MOSAIPY_EMAIL_FROM", "Mosaipy <noreply@mosaipy.com>");
  const smtpHost = env("MOSAIPY_SMTP_HOST", "");
  if (smtpHost) {
    try {
      await sendSmtp({
        host: smtpHost, port: Number(env("MOSAIPY_SMTP_PORT", "465")) || 465,
        user: env("MOSAIPY_SMTP_USER", "") || addressOf(from), pass: process.env.MOSAIPY_SMTP_PASS,
        from, to, subject, text, html,
      });
      return;
    } catch (e) {
      console.error(`[email] SMTP: ${String(e.message).slice(0, 200)}`);
      throw Object.assign(new Error("could not send the email, try again"), { status: 502 });
    }
  }
  const key = process.env.MOSAIPY_RESEND_KEY;
  if (!key) {
    if (env("MOSAIPY_EMAIL_CONSOLE") === "1" && process.env.NODE_ENV !== "production") {
      console.log(`[email] to ${to}: ${subject}`);
      return;
    }
    throw Object.assign(new Error("email is not configured on this server"), { status: 503 });
  }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject, text, html }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) {
    console.error(`[email] Resend ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
    throw Object.assign(new Error("could not send the email, try again"), { status: 502 });
  }
}
