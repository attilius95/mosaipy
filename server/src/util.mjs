// The small things every route needs: reading the body, answering in JSON, knowing who is
// calling, and a cap on attempts.

import { db, now } from "./db.mjs";
import { env } from "./env.mjs";
import { lookup } from "node:dns";
import { isIP } from "node:net";

export const MAX_SMALL_BODY = 300 * 1024; // everything except mini-app bundles

export function readBody(req, max = MAX_SMALL_BODY) {
  return new Promise((resolve, reject) => {
    const tooLarge = Object.assign(new Error("too large"), { status: 413 });
    // Too large: the rest is read and thrown away, and the 413 goes out once the client has
    // finished sending; answering (and closing) earlier makes it see a reset, not the 413.
    // Past 8 MB the connection is simply cut.
    const discard = () => {
      req.removeAllListeners("data");
      req.removeAllListeners("end");
      let dropped = 0;
      req.on("data", (c) => {
        dropped += c.length;
        if (dropped > 8 * 1024 * 1024) { req.destroy(); reject(tooLarge); }
      });
      req.on("end", () => reject(tooLarge));
      req.resume();
    };
    if (Number(req.headers["content-length"] || 0) > max) return discard();
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > max) discard();
      else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

export const sendError = (res, status, message, extra = {}) => json(res, status, { error: message, ...extra });

export function parseJson(body) {
  if (!body) return {};
  try {
    const x = JSON.parse(body);
    return x && typeof x === "object" ? x : null;
  } catch {
    return null;
  }
}

/**
 * Who is calling. Behind Traefik the socket is always Traefik: the real address is the LAST
 * one in X-Forwarded-For, the one Traefik added. The first one is written by the client, and
 * whoever wants to dodge the cap changes it on every request.
 */
let proxyWarned = false;

// MOSAIPY_TRUSTED_PROXY: the proxy's host names or addresses, comma-separated (for example
// "traefik"). When set, X-Forwarded-For is believed only from those addresses, not from any
// private one: another container on the same Docker network can't pick its own address.
// Names are looked up again every minute (a restarted container may get a new address).
const TRUSTED = String(env("MOSAIPY_TRUSTED_PROXY", "")).split(",").map((x) => x.trim()).filter(Boolean);
let trustedAddresses = new Set();
const bare = (ip) => String(ip || "").toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");
function refreshTrusted() {
  const found = new Set();
  let left = TRUSTED.length;
  for (const name of TRUSTED) {
    lookup(name, { all: true }, (err, list) => {
      if (!err) for (const a of list) found.add(bare(a.address));
      // A failed lookup keeps the addresses known so far, rather than trusting nobody.
      else for (const a of trustedAddresses) found.add(a);
      if (--left === 0) trustedAddresses = found;
    });
  }
}
if (TRUSTED.length) {
  refreshTrusted();
  setInterval(refreshTrusted, 60_000).unref();
}
const fromProxy = (direct) => (TRUSTED.length ? trustedAddresses.has(bare(direct)) : isPrivateAddress(direct));

/** true for a connection that comes from the reverse proxy: its address says nothing about the caller. */
export const viaProxy = (direct) => env("MOSAIPY_BEHIND_PROXY") === "1" && fromProxy(direct);

/**
 * false when the caller's real address is unknown: X-Forwarded-For came, the server is behind
 * a proxy, but not from an address it trusts (MOSAIPY_TRUSTED_PROXY not resolved, or another
 * container). Every such caller would look like the same address: nothing is decided on it.
 */
export function addressKnown(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").trim();
  return !(xff && env("MOSAIPY_BEHIND_PROXY") === "1" && !fromProxy(req.socket.remoteAddress));
}

export function clientIp(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((x) => x.trim()).filter(Boolean);
  const direct = req.socket.remoteAddress;
  // A reverse proxy is clearly there (X-Forwarded-For from a private address) but the server
  // was not told: every client then looks like the proxy, which merges all the per-address
  // limits into one and makes every pairing look "from the tablet's network". Said loudly, once.
  if (xff.length && env("MOSAIPY_BEHIND_PROXY") !== "1" && isPrivateAddress(direct) && !proxyWarned) {
    proxyWarned = true;
    console.warn("[mosaipy] WARNING: requests come through a reverse proxy but MOSAIPY_BEHIND_PROXY is not 1: every client looks like the proxy. Set MOSAIPY_BEHIND_PROXY=1.");
  }
  // The header is believed only when the connection itself comes from a proxy on this
  // machine or a private network (Docker, a LAN reverse proxy). Reached directly from the
  // internet, the server ignores it: otherwise anyone could pick their own address.
  const ip = xff.length && env("MOSAIPY_BEHIND_PROXY") === "1" && fromProxy(direct) ? xff[xff.length - 1] : direct;
  // Behind Cloudflare the address above is a Cloudflare edge: every caller would share it.
  // With MOSAIPY_CLOUDFLARE=1, and only when the connection really comes from Cloudflare's
  // published ranges, the caller is CF-Connecting-IP. A client reaching the origin directly
  // can send that header too, but its own address is then not Cloudflare's, so it is ignored.
  if (env("MOSAIPY_CLOUDFLARE") === "1" && isCloudflare(ip)) {
    const cf = String(req.headers["cf-connecting-ip"] || "").trim();
    if (isIP(cf)) return cf;
  }
  return ip;
}

// https://www.cloudflare.com/ips-v4 and /ips-v6 (checked 2026-12-13).
const CLOUDFLARE = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
  "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
].map((c) => { const [a, bits] = c.split("/"); return { bytes: ipBytes(a), bits: Number(bits) }; });

/** An address as bytes (4 for IPv4, 16 for IPv6), or null. */
function ipBytes(ip) {
  const s = bare(ip).split("%")[0];
  if (isIP(s) === 4) return s.split(".").map(Number);
  if (isIP(s) !== 6) return null;
  const [head, tail] = s.split("::");
  const a = head ? head.split(":") : [], b = tail ? tail.split(":") : [];
  const groups = tail !== undefined ? [...a, ...Array(8 - a.length - b.length).fill("0"), ...b] : a;
  return groups.flatMap((g) => { const n = parseInt(g || "0", 16); return [n >> 8, n & 255]; });
}

export function isCloudflare(ip) {
  const x = ipBytes(ip);
  if (!x) return false;
  return CLOUDFLARE.some(({ bytes, bits }) => {
    if (!bytes || bytes.length !== x.length) return false;
    for (let i = 0; i < bits; i += 8) {
      const keep = Math.min(8, bits - i), mask = (0xff << (8 - keep)) & 0xff;
      if ((x[i / 8] & mask) !== (bytes[i / 8] & mask)) return false;
    }
    return true;
  });
}

/** Loopback, RFC 1918, link-local or IPv6 unique-local: where a reverse proxy would sit. */
export function isPrivateAddress(ip) {
  const s = String(ip || "").toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");
  if (s === "::1" || s.startsWith("fc") || s.startsWith("fd") || s.startsWith("fe80:")) return true;
  const m = s.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** The caller's network (see network()): the key for per-address limits. */
export const clientNetwork = (req) => network(clientIp(req));

/**
 * The "network" of an address, for caps: an IPv4 address counts alone, an IPv6 address
 * counts for its /64 (whoever has a /64 has billions of free addresses, and a /64 is what
 * ISPs hand out).
 */
export function network(ip, bits = 64) {
  let s = String(ip || "").trim().toLowerCase();
  if (s.startsWith("::ffff:") && s.includes(".")) return s.slice(7);
  if (!s.includes(":")) return s;
  s = s.split("%")[0].split("/")[0];
  const [head, tail] = s.split("::");
  const a = head ? head.split(":") : [];
  const b = tail !== undefined && tail ? tail.split(":") : [];
  const all = (tail !== undefined ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b] : a).map((x) => parseInt(x || "0", 16) || 0);
  // The first `bits` bits (a multiple of 8), as groups.
  const out = [];
  for (let i = 0; i < Math.ceil(bits / 16); i++) {
    const keep = Math.min(16, bits - i * 16);
    out.push(((all[i] || 0) & (0xffff << (16 - keep)) & 0xffff).toString(16));
  }
  return `${out.join(":")}::/${bits}`;
}

/**
 * The wider network of an address, for caps that someone with many /64s could spread out:
 * a home or small office usually gets a /56. IPv4 addresses count alone.
 */
export const wideNetwork = (ip) => network(ip, 56);

/**
 * A very simple in-memory cap: `n` attempts per `window` seconds per key. Each entry
 * remembers its window and goes as soon as the window is over.
 *
 * Two maps. The caps that protect accounts (codes, emails, sign-ups, pairing) live in one
 * that nothing evicts: its keys come only from requests that already passed the per-network
 * caps. The high-volume caps checked before anything else (per network, per key; `volatile`)
 * live in another with a hard size: past it the oldest goes, so filling it with made-up
 * traffic can never wipe out the important ones.
 */
const attempts = new Map();
const volatileAttempts = new Map();
const MAX_VOLATILE_KEYS = 200_000;
export function overLimit(key, n, window, { volatile = false } = {}) {
  const map = volatile ? volatileAttempts : attempts;
  const t = now();
  const entry = map.get(key);
  if (!entry && volatile && map.size >= MAX_VOLATILE_KEYS) map.delete(map.keys().next().value);
  const list = (entry?.list || []).filter((x) => x > t - window);
  // Past the cap nothing more is recorded: whoever insists does not make the list grow.
  if (list.length >= n) { map.set(key, { list, until: list[list.length - 1] + window }); return true; }
  list.push(t);
  map.set(key, { list, until: t + window });
  return false;
}
/** true if `key` is already at its cap. Records nothing and creates no entry. */
function atLimit(key, n, window, { volatile = false } = {}) {
  const entry = (volatile ? volatileAttempts : attempts).get(key);
  if (!entry) return false;
  const t = now();
  return entry.list.filter((x) => x > t - window).length >= n;
}
/**
 * A cap per network: `n` for the address's own network (an IPv4 address, an IPv6 /64) and
 * `nWide` for its /48 (whoever holds one has 65,536 /64s). The /48 is looked at first: once
 * it is full, its /64s get no entries of their own, so a whole IPv6 block can't make the map
 * that nothing evicts grow by one entry per /64.
 */
export function overNetLimit(name, ip, n, nWide, window, opts) {
  const wide = `${name}-wide:${network(ip, 48)}`;
  if (atLimit(wide, nWide, window, opts)) return true;
  if (overLimit(`${name}:${network(ip)}`, n, window, opts)) return true;
  return overLimit(wide, nWide, window, opts);
}
/** How many keys the limiter holds (tests). */
export const limiterSize = () => attempts.size + volatileAttempts.size;
// Every 30 seconds: entries whose window is over go.
setInterval(() => {
  const t = now();
  for (const map of [attempts, volatileAttempts]) for (const [k, e] of map) if (e.until <= t) map.delete(k);
}, 30_000).unref();
setInterval(() => {
  // Expired invites: rows that are no use to anyone.
  try { db.prepare("DELETE FROM invites WHERE expires < ?").run(now()); } catch {}
}, 600_000).unref();

/** Bytes of a connection that have really left for the reader: what was handed to it minus
 * what it still holds. An answer written in one piece (a bundle) counts as "written" at once,
 * and that number then stands still for as long as a slow tablet takes to download it.
 * null when this Node no longer has the two counters: better no minimum speed than one that
 * cuts honest downloads. */
export function bytesGone(socket) {
  const handle = socket._handle;
  if (typeof socket._bytesDispatched !== "number" || (handle && typeof handle.writeQueueSize !== "number")) return null;
  return socket._bytesDispatched - (handle ? handle.writeQueueSize : 0);
}

/**
 * Tells a reader below the minimum speed. Give it, at every check while an answer is being
 * sent, the bytes gone so far: true once the last two checks together moved less than
 * `perCheck` bytes each. Two, because the system hands data over in blocks and a reader well
 * above the minimum can show nothing within one; and from the first check on, not from the
 * start of the answer, so nobody is asked for two checks' worth after the time of one.
 */
export function slowReader(perCheck) {
  const seen = [];
  return (gone) => {
    seen.push(gone);
    if (seen.length > 3) seen.shift();
    return seen.length === 3 && gone - seen[0] < perCheck * 2;
  };
}
