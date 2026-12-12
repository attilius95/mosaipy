// OAuth 2.1 for MCP clients (Claude, and anyone following the MCP specification).
//
//   /.well-known/oauth-protected-resource   where authorization for /mcp lives
//   /.well-known/oauth-authorization-server our endpoints
//   POST /oauth/register                    the client registers itself (RFC 7591)
//   GET  /oauth/authorize                   the page: email sign-in, then "Allow"
//   POST /oauth/approve                     the page's "Allow" (fetch, not a form)
//   POST /oauth/token                       code -> token, and refresh
//
// Public clients with PKCE S256 only: no secret to keep. The code is valid 5 minutes and
// once; the access token one hour; the refresh token 60 days, rotating on every use.
// Revoking a client from the dashboard removes both.

import { createHash } from "node:crypto";
import { db, now, newId } from "./db.mjs";
import { newSession, sessionFromToken, hashToken } from "./auth.mjs";
import { json, parseJson, clientIp, clientNetwork, network, overLimit, overNetLimit } from "./util.mjs";
import { env } from "./env.mjs";
import { langOf } from "./i18n.mjs";
import { dashboardTexts } from "./dashboard.mjs";

export const SCOPE = "mosaipy";

/** The public address of this server: $MOSAIPY_BASE, or the one of the request. */
export function base(req) {
  const configured = env("MOSAIPY_BASE");
  if (configured) return configured.replace(/\/$/, "");
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0] || (req.socket.encrypted ? "https" : "http");
  return `${proto}://${req.headers.host}`;
}

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
  "access-control-expose-headers": "www-authenticate, mcp-session-id",
};
export const corsHeaders = cors;

function reply(res, status, data, extra = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...cors, ...extra });
  res.end(JSON.stringify(data));
}
const oauthError = (res, status, code, description) => reply(res, status, { error: code, error_description: description });

export function resourceMetadata(req, res) {
  const b = base(req);
  reply(res, 200, {
    resource: `${b}/mcp`,
    authorization_servers: [b],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Mosaipy",
    resource_documentation: `${b}/account#ai`,
  });
}

export function serverMetadata(req, res) {
  const b = base(req);
  reply(res, 200, {
    issuer: b,
    authorization_endpoint: `${b}/oauth/authorize`,
    token_endpoint: `${b}/oauth/token`,
    registration_endpoint: `${b}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
  });
}

/** An acceptable redirect: https, http only to this machine, or an app scheme. */
function isValidRedirect(u) {
  if (typeof u !== "string" || u.length > 500) return false;
  let x;
  try {
    x = new URL(u);
  } catch {
    return false;
  }
  if (x.hash) return false;
  if (x.protocol === "https:") return true;
  if (x.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(x.hostname);
  // Otherwise only an app's own scheme in the reverse-domain form native apps use (RFC 8252
  // §7.1: it contains a period, like "com.example.app:"). An allow-list, not a list of the
  // schemes to refuse: javascript:, intent:, market: and whatever comes next never qualify.
  if (/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+:$/.test(x.protocol)) return true;
  // And the code editors that sign in through a scheme of their own without a period: these
  // names, nothing that merely looks like them. The consent page shows the full address.
  return EDITOR_SCHEMES.includes(x.protocol);
}
const EDITOR_SCHEMES = ["cursor:", "vscode:", "vscode-insiders:", "windsurf:"];

export function register(req, res, body) {
  if (overNetLimit("oauth-register", clientIp(req), 20, 60, 3600)) return oauthError(res, 429, "slow_down", "too many registrations");
  const d = parseJson(body);
  if (!d) return oauthError(res, 400, "invalid_client_metadata", "invalid JSON");
  const uris = Array.isArray(d.redirect_uris) ? d.redirect_uris : [];
  if (!uris.length || uris.length > 10 || !uris.every(isValidRedirect)) return oauthError(res, 400, "invalid_redirect_uri", "redirect_uris must be https, http://localhost or an app scheme");
  const method = d.token_endpoint_auth_method || "none";
  if (method !== "none") return oauthError(res, 400, "invalid_client_metadata", "only public clients (token_endpoint_auth_method none) are supported");
  // No control, bidi or other invisible format characters: the name is shown on the consent page.
  const name = String(d.client_name || "MCP client").replace(/[\u0000-\u001f\u007f-\u009f<>]|\p{Cf}/gu, "").trim().slice(0, 80) || "MCP client";
  const id = `mcp_${newId()}`;
  db.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created) VALUES (?, ?, ?, ?)").run(id, name, JSON.stringify(uris), now());
  reply(res, 201, {
    client_id: id,
    client_id_issued_at: now(),
    client_name: name,
    redirect_uris: uris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
}

/** Checks the parameters of /oauth/authorize. Returns { client } or { error }. */
function check(p) {
  const client = db.prepare("SELECT * FROM oauth_clients WHERE id = ?").get(String(p.client_id || ""));
  if (!client) return { error: "unknown client" };
  const uris = JSON.parse(client.redirect_uris);
  if (!uris.includes(p.redirect_uri)) return { error: "redirect_uri does not match the registered one" };
  // From here on errors could be sent back to the client, but the page just shows them.
  if (p.response_type !== "code") return { error: "response_type must be code" };
  if (!p.code_challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge)) return { error: "PKCE code_challenge required" };
  if ((p.code_challenge_method || "plain") !== "S256") return { error: "code_challenge_method must be S256" };
  return { client };
}

const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Anyone can register a client and pick its name. A name that claims a well-known assistant
// while the redirect goes elsewhere is flagged on the consent page. Loopback redirects (an
// app on this very computer, like Claude Code) are not: they never leave the machine.
const KNOWN = [
  // Only the exact hosts their callbacks use: a subdomain someone else can host pages on
  // (script.google.com, *.github.io...) is not the assistant.
  { brand: "Claude", words: /claude|anthropic/i, hosts: /^https:\/\/(claude\.ai|claude\.com)$/i },
  { brand: "ChatGPT", words: /chatgpt|openai/i, hosts: /^https:\/\/(chatgpt\.com|chat\.openai\.com)$/i },
  { brand: "Gemini", words: /gemini|google/i, hosts: /^https:\/\/gemini\.google\.com$/i },
  // Mosaipy's own apps sign in with email, never through this page: a client calling itself
  // Mosaipy is always someone else.
  { brand: "Mosaipy", words: /mosaipy|mosaic?py/i, hosts: /^$/ },
  { brand: "Copilot", words: /copilot|microsoft|github/i, hosts: /^(https:\/\/(copilot\.microsoft\.com|vscode\.dev|insiders\.vscode\.dev)|vscode(-insiders)?:\/\/.*)$/i },
  // The code editors: on their own scheme (which opens the editor itself) or their own site.
  { brand: "Cursor", words: /cursor|anysphere/i, hosts: /^(cursor:\/\/.*|https:\/\/(www\.)?cursor\.com)$/i },
  { brand: "VS Code", words: /vscode|visualstudio/i, hosts: /^(https:\/\/(vscode\.dev|insiders\.vscode\.dev)|vscode(-insiders)?:\/\/.*)$/i },
  { brand: "Windsurf", words: /windsurf|codeium/i, hosts: /^(windsurf:\/\/.*|https:\/\/(www\.)?windsurf\.com)$/i },
];
// Cyrillic and Greek letters drawn like Latin ones.
const LOOKALIKES = {
  "а": "a", "в": "b", "е": "e", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t", "у": "y", "х": "x", "і": "i", "ј": "j", "ԁ": "d", "һ": "h", "ӏ": "l", "ѕ": "s", "ԛ": "q", "ԝ": "w",
  "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C", "Т": "T", "У": "Y", "Х": "X", "І": "I", "Ј": "J", "Ѕ": "S", "Ԍ": "G",
  "α": "a", "ο": "o", "ρ": "p", "ι": "i", "ν": "v", "κ": "k", "τ": "t", "υ": "u", "ε": "e", "ɡ": "g",
  "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K", "Μ": "M", "Ν": "N", "Ο": "O", "Ρ": "P", "Τ": "T", "Υ": "Y", "Χ": "X",
};
// Latin letters drawn like plain ones that have no accent to take off.
Object.assign(LOOKALIKES, { "ı": "i", "ȷ": "j", "ſ": "s", "ł": "l", "Ł": "L", "ŀ": "l", "Ŀ": "L", "đ": "d", "Đ": "D", "ð": "d", "ø": "o", "Ø": "O", "ħ": "h", "Ħ": "H", "ŧ": "t", "Ŧ": "T", "ĸ": "k", "ŋ": "n", "Ŋ": "N" });
// Of the letters that stay after taking the accents off, the ones real names are written with.
const NAME_LETTERS = /[a-zßæœøłđðþŋħ]/i;
const latinLookalikes = (x) => [...x].map((ch) => LOOKALIKES[ch] || ch).join("");

function impostorOf(name, host) {
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)) return null;
  // Spaces, dots, accents and look-alike letters don't hide the name: Cyrillic and Greek
  // letters that look Latin ("Сlaude" with a Cyrillic С) become the Latin ones first.
  const plain = latinLookalikes(String(name)).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9|]/gi, "").replace(/0/g, "o");
  const forms = [String(name), plain, plain.replace(/[1|]/g, "i"), plain.replace(/[1|]/g, "l"), plain.replace(/l/gi, "i"), plain.replace(/I/g, "l")];
  const k = KNOWN.find((x) => forms.some((f) => x.words.test(f)));
  if (k) return k.hosts.test(host) ? null : k.brand;
  // No list of look-alike letters is ever complete (Cherokee, IPA, small capitals...): a name
  // with letters other than the Latin alphabet, its accents and the few more that names are
  // written with (ß, æ, ø, ł...) gets a warning of its own
  // ("letters"), whatever it resembles. The address it sends back to is shown either way.
  const bare = String(name).normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  return [...bare].some((ch) => /\p{L}/u.test(ch) && !NAME_LETTERS.test(ch)) ? "letters" : null;
}

/** The consent page. Email sign-in on the page itself, if needed. */
export function authorizePage(req, res) {
  const url = new URL(req.url, "http://x");
  const p = Object.fromEntries(url.searchParams);
  const l = langOf(req);
  const T = dashboardTexts(l);
  const { client, error } = check(p);
  // The full origin of the redirect: the only true thing (the name is chosen by the client).
  let host = "";
  try {
    const u = new URL(p.redirect_uri);
    host = u.host ? `${u.protocol}//${u.host}` : u.protocol;
  } catch {}
  res.writeHead(error ? 400 : 200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
  });
  const data = error ? null : { p, client: client.name, host, impostor: impostorOf(client.name, host) };
  res.end(`<!doctype html><html lang="${l}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(T.connectTitle)} · Mosaipy</title><link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/account.css">
</head><body class="oauth"><main class="center-card">
<img src="/icon-192.png" alt="" class="logo">
${error ? `<h1>${escapeHtml(T.connectError)}</h1><p class="note">${escapeHtml(error)}</p>` : `<h1>${escapeHtml(T.connectTitle)}</h1><div id="root"></div>`}
</main>
${data ? `<script id="data" type="application/json">${JSON.stringify({ ...data, texts: T, lang: l }).replace(/</g, "\\u003c")}</script><script src="/oauth.js"></script>` : ""}
</body></html>`);
}

/** The "Allow": comes with the dashboard's web session. Returns where to send the browser. */
export function approve(req, res, body, session) {
  const p = parseJson(body);
  if (!p) return json(res, 400, { error: "invalid JSON" });
  const { client, error } = check(p);
  if (error) return json(res, 400, { error });
  const target = new URL(p.redirect_uri);
  if (p.state) target.searchParams.set("state", String(p.state).slice(0, 500));
  if (!p.allow) {
    target.searchParams.set("error", "access_denied");
    return json(res, 200, { redirect: target.toString() });
  }
  const code = `mpc_${newId()}${newId()}`;
  db.prepare("INSERT INTO oauth_codes (hash, client_id, account_id, redirect_uri, challenge, expires) VALUES (?, ?, ?, ?, ?, ?)").run(
    hashToken(code), client.id, session.account_id, p.redirect_uri, p.code_challenge, now() + 300,
  );
  target.searchParams.set("code", code);
  target.searchParams.set("iss", base(req));
  json(res, 200, { redirect: target.toString() });
}

function tokenPair(account, client, family) {
  const access = newSession(account, "mcp", { client, family });
  const refresh = newSession(account, "mcp-refresh", { client, family });
  return { access_token: access.token, token_type: "Bearer", expires_in: 3600, refresh_token: refresh.token, scope: SCOPE };
}

export function token(req, res, body) {
  if (overNetLimit("oauth-token", clientIp(req), 120, 600, 600)) return oauthError(res, 429, "slow_down", "too many requests");
  const type = String(req.headers["content-type"] || "");
  const p = type.includes("application/json") ? parseJson(body) || {} : Object.fromEntries(new URLSearchParams(body));
  if (p.grant_type === "authorization_code") {
    const row = db.prepare("SELECT * FROM oauth_codes WHERE hash = ?").get(hashToken(String(p.code || "")));
    if (row) db.prepare("DELETE FROM oauth_codes WHERE hash = ?").run(row.hash);
    if (!row || row.expires < now()) return oauthError(res, 400, "invalid_grant", "code unknown or expired");
    if (row.client_id !== p.client_id) return oauthError(res, 400, "invalid_grant", "client_id does not match");
    if (row.redirect_uri !== p.redirect_uri) return oauthError(res, 400, "invalid_grant", "redirect_uri does not match");
    const challenge = createHash("sha256").update(String(p.code_verifier || "")).digest("base64url");
    if (challenge !== row.challenge) return oauthError(res, 400, "invalid_grant", "PKCE verification failed");
    return reply(res, 200, tokenPair(row.account_id, row.client_id, newId()));
  }
  if (p.grant_type === "refresh_token") {
    const presented = hashToken(String(p.refresh_token || ""));
    // A refresh token that was already exchanged comes back: someone has a copy (stolen, or
    // the client is confused). The whole family is revoked, so whoever stole it loses access
    // too and the owner has to authorize the client again (OAuth 2.1, section 4.3.1).
    const used = db.prepare("SELECT family FROM sessions WHERE hash = ? AND type = 'mcp-refresh-used'").get(presented);
    if (used) {
      if (used.family) db.prepare("DELETE FROM sessions WHERE family = ?").run(used.family);
      return oauthError(res, 400, "invalid_grant", "refresh token already used: authorize again");
    }
    const s = sessionFromToken(String(p.refresh_token || ""), ["mcp-refresh"]);
    if (!s || (p.client_id && p.client_id !== s.client_id)) return oauthError(res, 400, "invalid_grant", "refresh token unknown or expired");
    // Rotation: the old access tokens go away; the old refresh token stays only as a marker,
    // to recognise it if it is presented again. Only the latest marker is kept (one row per
    // family, not one per hour): an older copy is simply unknown, and the one that matters is
    // the token the client holds when a thief has already used it, which is the latest.
    db.prepare("DELETE FROM sessions WHERE family = ? AND hash != ?").run(s.family, presented);
    db.prepare("UPDATE sessions SET type = 'mcp-refresh-used' WHERE hash = ?").run(presented);
    return reply(res, 200, tokenPair(s.account_id, s.client_id, s.family));
  }
  oauthError(res, 400, "unsupported_grant_type", "use authorization_code or refresh_token");
}

setInterval(() => {
  try {
    db.prepare("DELETE FROM oauth_codes WHERE expires < ?").run(now());
    // Clients registered but never used for a month: gone.
    db.prepare("DELETE FROM oauth_clients WHERE created < ? AND id NOT IN (SELECT client_id FROM sessions WHERE client_id IS NOT NULL)").run(now() - 30 * 86400);
  } catch {}
}, 600_000).unref();
