// The Mosaipy server.
//
// Kinds of routes:
//   - open:         /health, the public site
//   - screen:       announce (self-signed), heartbeat, bundle            (screen.mjs)
//   - account:      screens, pairing, mini apps, invites, reports         (account.mjs)
//                   signed with a key (command line) or under /api with a session
//   - sign-in:      /auth/*, the dashboard /account, OAuth and MCP

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { db, now } from "./db.mjs";
import { env } from "./env.mjs";
import { signingAccount, accountKeyHeader, isKnownKey } from "./signature.mjs";
import { SIGNUPS_INVITE, sessionFromToken, isReview, freeStorage, miniappLimit } from "./auth.mjs";
import { site } from "./site.mjs";
import { accountRoutes, freeDiskBytes, MIN_FREE_DISK } from "./account.mjs";
import {
  announceRoute, heartbeatRoute, bundleRoute,
} from "./screen.mjs";
import { readBody, json, sendError, parseJson, clientIp, clientNetwork, network, overLimit, overNetLimit, limiterSize, bytesGone, slowReader, viaProxy, MAX_SMALL_BODY } from "./util.mjs";
import { dashboardPage, authRoutes, apiRoutes, accountEmailRoutes, requestSession, isRecent, REAUTH_ERROR } from "./dashboard.mjs";
import { resourceMetadata, serverMetadata, register, authorizePage, approve, token, corsHeaders } from "./oauth.mjs";
import { mcp } from "./mcp.mjs";
import { backfillStudioOrigins } from "./studio.mjs";

// Mini apps added from Studio before their origin was recorded (schema 4).
backfillStudioOrigins();

const PORT = Number(process.env.PORT || 8090);
// The server version, from package.json: written by hand in the code it would fall behind.
const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
// A mini app of up to 4 MB, inside its JSON (escaping, name, signature): a bit more room.
// Tests only: /health also says how many keys the rate limiter holds.
const TEST_MODE = env("MOSAIPY_TEST", "") === "1";
const MAX_BODY = 4 * 1024 * 1024 + 512 * 1024;
const BASE = env("MOSAIPY_BASE");
// Behind a reverse proxy, in production (the Docker image), the server is public: without its
// own address, the host in request signatures would come from the Host header, which the
// sender chooses. Not started that way.
if (!BASE && env("MOSAIPY_BEHIND_PROXY") === "1" && process.env.NODE_ENV === "production") {
  console.error("[mosaipy] MOSAIPY_BEHIND_PROXY=1 needs MOSAIPY_BASE (this server's public address, https://...): not starting");
  process.exit(1);
}

// The dashboard and OAuth page files; mosaipy.d.ts is the mini-app documentation.
const DASHBOARD_FILES = {
  "/account.css": "text/css; charset=utf-8",
  "/account.js": "text/javascript; charset=utf-8",
  "/oauth.js": "text/javascript; charset=utf-8",
  "/mosaipy.d.ts": "text/plain; charset=utf-8",
};
const staticCache = new Map();
function serveStatic(res, path) {
  if (!staticCache.has(path)) staticCache.set(path, readFileSync(new URL(`../static${path}`, import.meta.url)));
  res.writeHead(200, { "content-type": DASHBOARD_FILES[path], "cache-control": "no-cache", "x-content-type-options": "nosniff" });
  res.end(staticCache.get(path));
}
/** true if the request reached another host than $MOSAIPY_BASE (e.g. mosaipy.com behind Cloudflare). */
const isOtherHost = (req) => !!BASE && new URL(BASE).host !== String(req.headers.host || "");

// Last line of defence: a promise that fails where nobody waits for it is logged, not fatal.
// Every route is awaited inside the handler's try; this only keeps a slip from taking the
// whole server down (and resetting the in-memory rate limits with it).
process.on("unhandledRejection", (e) => console.error("[mosaipy] unhandled rejection:", e?.stack || e));

// Requests being answered right now, per network (an IPv4 address, an IPv6 /48). Past its
// share a network gets 429: connections are finite, and downloads read very slowly would
// otherwise let a single address hold all of them.
const IDLE_SECONDS = Math.max(1, Number(env("MOSAIPY_IDLE_SECONDS", "")) || 60);
const OPEN_PER_NETWORK = Math.max(1, Number(env("MOSAIPY_OPEN_PER_NETWORK", "")) || 200);
const open = new Map();
function tooManyOpen(req, res) {
  const net = network(clientIp(req), 48);
  const n = open.get(net) || 0;
  if (n >= OPEN_PER_NETWORK) return true;
  open.set(net, n + 1);
  res.once("close", () => {
    const left = (open.get(net) || 1) - 1;
    if (left > 0) open.set(net, left);
    else open.delete(net);
  });
  return false;
}

// A minimum speed for answers: one whose reader takes it drop by drop is always "moving", so
// the idle time never closes it. An answer still being sent is looked at every SLOW_CHECK
// seconds and must have advanced, over the last two looks, by at least MIN_SPEED bytes a second
// (4 KB/s: any real connection does better; a 40 MB APK at that speed would take almost three
// hours), or its connection is closed.
const SLOW_CHECK = Math.max(1, Number(env("MOSAIPY_SLOW_CHECK_SECONDS", "")) || 30);
const MIN_SPEED = 4096;
function watchSpeed(req, res) {
  const socket = req.socket;
  const tooSlow = slowReader(MIN_SPEED * SLOW_CHECK);
  const timer = setInterval(() => {
    // Only while the answer is being sent: a route still working (compiling, sending an
    // email) has written nothing yet and is not a slow reader.
    if (!res.headersSent || res.writableFinished) return;
    const gone = bytesGone(socket);
    if (gone !== null && tooSlow(gone)) socket.destroy();
  }, SLOW_CHECK * 1000);
  timer.unref();
  res.once("close", () => clearInterval(timer));
}

const server = createServer(async (req, res) => {
  watchSpeed(req, res);
  if (tooManyOpen(req, res)) {
    res.setHeader("connection", "close");
    res.setHeader("retry-after", "5");
    return sendError(res, 429, "too many requests open at once from this network");
  }
  // A request line that isn't a path ("//", "http://", "//[") must not throw outside the
  // try below: an uncaught exception would end the process for everyone.
  let path;
  try {
    path = new URL(req.url, "http://x").pathname;
  } catch {
    return sendError(res, 400, "bad request");
  }
  try {
    if (path === "/health") return json(res, 200, { ok: true, version: VERSION, ...(TEST_MODE ? { limiter: limiterSize() } : {}) });

    // Sign-in, API, OAuth and MCP only on the dashboard host: mosaipy.com goes through
    // Cloudflare, where the real caller address does not arrive and per-address caps would
    // not hold.
    // App-link files are the exception: they must be on the domain in the QR (mosaipy.com).
    // The dashboard host (API, sign-in, MCP) has nothing for search engines; the public site does.
    if (!isOtherHost(req)) res.setHeader("x-robots-tag", "noindex, nofollow");
    const appLink = path === "/.well-known/apple-app-site-association" || path === "/.well-known/assetlinks.json" || path === "/.well-known/security.txt";
    if (isOtherHost(req) && !appLink && /^\/(auth|api|oauth|mcp|\.well-known)(\/|$)/.test(path) && path !== "/oauth/authorize") {
      return sendError(res, 404, `not found: use ${BASE}`);
    }
    // The same for the routes signed by tablets and the command line: their per-address caps
    // (pairing, joining, announcing) need the caller's real address too. Tablets and the
    // command line talk to $MOSAIPY_BASE already.
    if (isOtherHost(req) && (accountKeyHeader(req) || /^\/screen\//.test(path)) && !(req.method === "GET" && /^\/(account|oauth\/authorize)\/?$/.test(path))) {
      return sendError(res, 404, `not found: use ${BASE}`);
    }
    if (req.method === "OPTIONS" && (path === "/mcp" || path.startsWith("/oauth/") || path.startsWith("/.well-known/"))) {
      res.writeHead(204, corsHeaders);
      return res.end();
    }
    // The dashboard lives at a single address ($MOSAIPY_BASE): the cookie is there, and so is
    // the OAuth consent. mosaipy.com/account redirects there.
    if (req.method === "GET" && ["/account", "/account/", "/oauth/authorize"].includes(path) && isOtherHost(req) && !accountKeyHeader(req)) {
      const u = new URL(req.url, "http://x");
      res.writeHead(302, { location: `${BASE.replace(/\/$/, "")}${u.pathname}${u.search}`, "cache-control": "no-store" });
      return res.end();
    }
    if (req.method === "GET" && (path === "/account" || path === "/account/") && !accountKeyHeader(req)) return await dashboardPage(req, res);
    if (req.method === "GET" && DASHBOARD_FILES[path]) return serveStatic(res, path);
    if (req.method === "GET" && path.startsWith("/.well-known/oauth-protected-resource")) return await resourceMetadata(req, res);
    if (req.method === "GET" && (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration")) return await serverMetadata(req, res);
    if (req.method === "GET" && path === "/oauth/authorize") return await authorizePage(req, res);
    if (req.method === "POST" && path === "/oauth/register") return await register(req, res, await readBody(req));
    if (req.method === "POST" && path === "/oauth/token") return await token(req, res, await readBody(req));
    if (req.method === "POST" && path === "/oauth/approve") {
      const body = await readBody(req);
      const s = requestSession(req, true, res);
      if (!s) return sendError(res, 401, "sign in first");
      // Giving an AI access creates a lasting credential: a recent sign-in is required.
      if (!isRecent(s)) return json(res, 403, REAUTH_ERROR);
      // The store-review account (fixed, shared code) can't hand out lasting credentials.
      const email = db.prepare("SELECT email FROM accounts WHERE id = ?").get(s.account_id)?.email;
      if (email && isReview(email)) return sendError(res, 403, "not allowed on the review account");
      return await approve(req, res, body, s);
    }
    if (path === "/mcp") {
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST, OPTIONS", ...corsHeaders });
        return res.end();
      }
      // No Bearer token, no body read: mcp() answers 401 with the sign-in metadata.
      const bearer = /^Bearer \S+/.test(String(req.headers.authorization || ""));
      // A token that is not a live MCP or API session reads no body either.
      const token = bearer ? String(req.headers.authorization).slice(7).trim() : "";
      const valid = bearer && !!sessionFromToken(token, ["mcp", "api"]);
      return await mcp(req, res, valid ? await readBody(req, MAX_BODY) : "");
    }
    if (path.startsWith("/auth/")) {
      if (await authRoutes(req, res, path, await readBody(req))) return;
      return sendError(res, 404, "not found");
    }
    if (path === "/api" || path.startsWith("/api/")) {
      const s = requestSession(req, false, res);
      if (!s) return sendError(res, 401, "not signed in");
      const body = await readBody(req, req.method === "POST" && path === "/api/miniapps" ? MAX_BODY : MAX_SMALL_BODY);
      if (overLimit(`api:${s.account_id}`, 600, 60)) return sendError(res, 429, "too many requests");
      // Awaited: a rejection inside (an email that fails to go out) lands in the catch below.
      return await apiRoutes(req, res, path, body, s);
    }

    if (!accountKeyHeader(req) && site(req, res, path)) return;

    // The screen protocol.
    // Screens: a heartbeat every 30 seconds (every 2 with commands waiting). Limited per screen
    // and per network before the signature is checked; an office's whole fleet stays far below.
    if (path.startsWith("/screen/")) {
      // Per network only: a per-screen cap counted before the signature would let whoever
      // knows a screen's id block its heartbeats.
      const V = { volatile: true };
      if (overLimit(`screen-net:${clientNetwork(req)}`, 3000, 60, V) || overLimit(`screen-net48:${network(clientIp(req), 48)}`, 6000, 60, V)) {
        res.setHeader("connection", "close");
        return sendError(res, 429, "too many requests, slow down");
      }
    }
    if (req.method === "POST" && path === "/screen/announce") return await announceRoute(req, res, await readBody(req));
    if (req.method === "POST" && path === "/screen/heartbeat") return await heartbeatRoute(req, res, await readBody(req));
    let m;
    if (req.method === "GET" && (m = path.match(/^\/screen\/bundle\/([0-9a-f]{64})$/))) return await bundleRoute(req, res, m[1]);

    // A mini-app report: no signature (the mini app has no keys), the permission is the
    // token itself, 256 bits, created by the account. Each submission replaces the last.
    if (req.method === "POST" && (m = path.match(/^\/r\/([0-9a-f]{64})$/))) {
      // First check that the token exists: invented tokens do not enter the cap map.
      const row = db.prepare("SELECT token, account_id, LENGTH(data) AS size FROM reports WHERE token = ?").get(m[1]);
      if (!row) return sendError(res, 404, "unknown");
      if (overLimit(`report:${m[1]}`, 120, 3600)) return sendError(res, 429, "too many submissions");
      // The account must still be one that may have reports: a token made before the rules
      // (no email, or a second free account on one mailbox) takes no more data.
      const allowance = miniappLimit(row.account_id);
      if (allowance.needsEmail || allowance.sameMailbox) return sendError(res, 403, "this account can't receive reports");
      const body = await readBody(req);
      if (Buffer.byteLength(body) > 262144) return sendError(res, 413, "too large");
      if (freeDiskBytes() < MIN_FREE_DISK) return sendError(res, 507, "the server is out of space, try again later");
      // A free account's reports count in the free accounts' shared space (MOSAIPY_FREE_STORAGE_MB).
      const pool = freeStorage(row.account_id);
      if (pool && pool.used - (row.size || 0) + Buffer.byteLength(body) > pool.cap) return sendError(res, 507, "the space for free accounts on this server is full, try again later");
      const data = parseJson(body);
      if (data === null) return sendError(res, 400, "invalid JSON");
      db.prepare("UPDATE reports SET data = ?, received = ? WHERE token = ?").run(JSON.stringify(data), now(), m[1]);
      return json(res, 200, { ok: true });
    }

    // Account routes signed with a key (the command line).
    if (accountKeyHeader(req)) {
      // Rate first, before reading the body and checking the signature (and before any write
      // to the database): per key, and per network for many keys at once.
      // Per network (a /64 and its /48) before anything else. A key that isn't 64 hex digits
      // is refused here, never counted: a made-up header must not become an entry of its own.
      if (overLimit(`signed-net:${clientNetwork(req)}`, 1200, 60, { volatile: true }) || overLimit(`signed-net48:${network(clientIp(req), 48)}`, 3000, 60, { volatile: true })) {
        res.setHeader("connection", "close");
        return sendError(res, 429, "too many requests, slow down");
      }
      if (!/^[0-9a-f]{64}$/.test(accountKeyHeader(req))) return sendError(res, 401, "invalid signature");
      // Only a key that already has an account may send a big body (a mini app upload): the
      // signature is checked after reading, so unknown keys get the small limit.
      const big = req.method === "POST" && path === "/miniapps" && isKnownKey(accountKeyHeader(req));
      const body = await readBody(req, big ? MAX_BODY : MAX_SMALL_BODY);
      // On a server that opens accounts by invitation, a new key may only join an existing
      // account (with an invite code from the dashboard), and no account is created for it
      // unless the code is right.
      const joinOnly = SIGNUPS_INVITE && path === "/account/join";
      const who = signingAccount(req, body, () => {
        if (SIGNUPS_INVITE) return false;
        // Per /64 and per /48: someone with a whole IPv6 block has 65,536 /64s.
        return !overNetLimit("new-account", clientIp(req), 20, 60, 3600);
      }, { joinOnly });
      if (!who) return sendError(res, 401, "invalid signature");
      // Per key only once the signature holds: whoever merely knows a public key can't use up
      // its allowance and lock its owner out.
      if (overLimit(`signed-key:${who.key || accountKeyHeader(req)}`, 300, 60, { volatile: true })) return sendError(res, 429, "too many requests, slow down");
      if (who.tooMany && SIGNUPS_INVITE && path !== "/account/join") {
        return sendError(res, 403, "signups closed: this server opens new accounts by invitation. Sign in on the dashboard, create an invite code and run: node tools/mosaipy.mjs join CODE");
      }
      if (who.tooMany) return sendError(res, 429, "too many new accounts from this address");
      if (await accountEmailRoutes(req, res, path, body, who)) return;
      return await accountRoutes(req, res, body, who, path);
    }
    sendError(res, 404, "not found");
  } catch (e) {
    if (e.status) {
      // The unread body stays on the socket: answer, then close.
      // Too large: readBody has already read and dropped the rest of the body; the
      // connection is not reused.
      if (e.status === 413) res.setHeader("connection", "close");
      return sendError(res, e.status, e.message);
    }
    console.error(e);
    sendError(res, 500, "internal error");
  }
});

// Connections too, not only requests: one that never sends a request isn't counted above, and
// a single address could hold every connection with them (each lasts until headersTimeout,
// then is opened again). Twice the share of requests, so that a network at its share still
// gets the 429 that says so. Not for the reverse proxy: all its connections are its own.
const conns = new Map();
server.on("connection", (socket) => {
  if (viaProxy(socket.remoteAddress)) return;
  const net = network(String(socket.remoteAddress || "").replace(/^::ffff:(?=\d+\.)/, ""), 48);
  const n = conns.get(net) || 0;
  if (n >= OPEN_PER_NETWORK * 2) return socket.destroy();
  conns.set(net, n + 1);
  socket.once("close", () => {
    const left = (conns.get(net) || 1) - 1;
    if (left > 0) conns.set(net, left);
    else conns.delete(net);
  });
});

// Whoever sends the body drop by drop does not keep the server busy for ever, but a 4 MB
// mini app on a slow line going up (30 KB a second) still has the time to arrive: with 30
// seconds, as it was, anything under 150 KB a second got a 408.
server.requestTimeout = 150_000;
server.headersTimeout = 20_000;
server.maxConnections = 4000;
// Nor does whoever asks for a file and never reads it: a connection on which nothing moves in
// either direction for this long is closed (a slow download that still moves goes on).
server.timeout = IDLE_SECONDS * 1000;

server.listen(PORT, () => {
  // The real port: with PORT=0 the system picks a free one (the tests do).
  console.log(`[mosaipy] listening on ${server.address()?.port ?? PORT}`);
  // Without it, the host in request signatures comes from the Host header, which the sender
  // chooses: signatures are then not tied to this server.
  if (!BASE) console.warn("[mosaipy] MOSAIPY_BASE is not set: set it to this server's public address (https://...) so that request signatures are tied to it");
});
