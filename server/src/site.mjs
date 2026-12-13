// The public site: the landing page, the icons, the APK download and the page that opens
// when a phone camera scans the QR code of a screen.
//
// The APKs are not in the Docker image: they live in the data volume (`$MOSAIPY_DATA/apk/`),
// so publishing a new one means copying two files, without rebuilding anything.
//   mosaipy.apk            the modern APK (Android 7.1.1+)
//   mosaipy-android5.apk   the compat APK (Android 5 - 7.1.0)
//   apk.json               { version, versionCode, size, sha256, compat: { ...same } }

import { readFileSync, existsSync, statSync, createReadStream } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream";
import { DATA_DIR } from "./db.mjs";
import { LANGS, langOf, t } from "./i18n.mjs";
import { createHash } from "node:crypto";
import { STUDIO_HOST } from "./studio.mjs";
import { studioSite } from "./studio-site.mjs";
import { env } from "./env.mjs";

// The public source repository (e.g. https://github.com/<owner>/mosaipy). While it is not set,
// the GitHub and documentation links are left out of the page.
// Where to ask for an account on a server that opens them on request (MOSAIPY_SIGNUPS=invite):
// a mailto: or https: link. Without it the page only says that access is on request.
const CONTACT = /^(mailto:[^\s"<>]+|https:\/\/[^\s"<>]+)$/.test(env("MOSAIPY_CONTACT", "")) ? env("MOSAIPY_CONTACT") : "";
const SIGNUPS_INVITE = env("MOSAIPY_SIGNUPS", "open") === "invite";
const LANG_NAMES = { en: "English", it: "Italiano", es: "Español", fr: "Français", de: "Deutsch" };

/** This server's public address: $MOSAIPY_BASE, else the host the request came to. */
const publicBase = (req) => (env("MOSAIPY_BASE", "") || `${req.headers["x-forwarded-proto"] === "https" ? "https" : "http"}://${String(req.headers.host || "localhost").replace(/[^\w.:-]/g, "")}`).replace(/\/+$/, "");
const BASE_HOST = (() => { try { return new URL(env("MOSAIPY_BASE", "")).host.toLowerCase(); } catch { return ""; } })();
const REPO = /^https:\/\/[^\s"<>]+$/.test(env("MOSAIPY_REPO", "")) ? env("MOSAIPY_REPO").replace(/\/+$/, "") : "";

const STATIC_DIR = new URL("../static/", import.meta.url);
const readStatic = (name) => {
  try {
    return readFileSync(new URL(name, STATIC_DIR));
  } catch {
    return null;
  }
};

const FILES = {
  "/favicon.ico": "image/x-icon",
  "/favicon.svg": "image/svg+xml",
  "/icon.png": "image/png",
  "/icon-192.png": "image/png",
  "/apple-touch-icon.png": "image/png",
  // The photos of mini apps in use, on the home page.
  "/cases/home-cameras.jpg": "image/jpeg",
  "/cases/countdown.jpg": "image/jpeg",
  "/cases/album.jpg": "image/jpeg",
  // Inter (SIL Open Font License, fonts/OFL.txt), served from here: no request to a third
  // party when someone opens the site.
  "/fonts/inter-latin.woff2": "font/woff2",
  "/fonts/inter-latin-ext.woff2": "font/woff2",
};

// Two APKs. The modern one (React Native 0.86) needs Android 7.0; the compat one (React
// Native 0.72) goes down to Android 5.0 and carries the root certificates that Android
// before 7.1.1 does not know. /apk picks one by reading the Android version from the browser.
const APK_MODERN = join(DATA_DIR, "apk", "mosaipy.apk");
const APK_COMPAT = join(DATA_DIR, "apk", "mosaipy-android5.apk");
const APK_INFO = join(DATA_DIR, "apk", "apk.json");
// /apk/android5 is the name printed on the site for the compat build.
const APK_ROUTES = { "/apk": null, "/mosaipy.apk": null, "/apk/modern": "modern", "/apk/compat": "compat", "/apk/android5": "compat" };

/** true if the browser is on Android below 7.1.1. Without a readable version: modern. */
function isOldAndroid(req) {
  const m = String(req.headers["user-agent"] || "").match(/Android (\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return false;
  const [a, b, c] = [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)];
  return a < 7 || (a === 7 && (b === 0 || (b === 1 && c < 1)));
}

/** One entry of apk.json. */
function apkEntry(x) {
  if (!x || typeof x !== "object") return null;
  if (!x.version) return null;
  return { version: x.version, versionCode: x.versionCode, size: x.size, sha256: x.sha256 };
}
function apkInfo() {
  let raw;
  try {
    raw = JSON.parse(readFileSync(APK_INFO, "utf8"));
  } catch {
    return null;
  }
  const modern = apkEntry(raw);
  const compat = apkEntry(raw.compat);
  return modern || compat ? { ...(modern || {}), compat } : null;
}
/** /apk.json for every tablet: the modern build at the top level, the compat one under `compat`. */
function apkJson() {
  return apkInfo() || {};
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The CSP hashes of the page's own inline scripts: those run, and no other inline script. */
function scriptHashes(html) {
  const out = [];
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) out.push(`'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`);
  return out.join(" ");
}

function page(res, html, status = 200) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    // The language comes from Accept-Language or the `lang` cookie: no shared caches.
    "cache-control": "private, max-age=300",
    vary: "Accept-Language, Cookie",
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    // Public pages have no actions, but nobody needs to frame them either.
    "x-frame-options": "DENY",
    // Everything from here: the pages' own inline clock and copy buttons, the font, the icons.
    "content-security-policy": `default-src 'self'; script-src 'self' ${scriptHashes(html)}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'`,
  });
  res.end(html);
}

/** true if it answered. */
export function site(req, res, path) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;

  const l = langOf(req);
  // A language picked from the switcher (?lang=xx) is remembered for the next visits.
  const picked = new URL(req.url, "http://x").searchParams.get("lang");
  if (picked && LANGS.includes(picked)) {
    res.setHeader("set-cookie", `lang=${picked}; Path=/; Max-Age=31536000; SameSite=Lax${req.headers["x-forwarded-proto"] === "https" ? "; Secure" : ""}`);
  }

  // studio.mosaipy.com: the library of mini apps (studio-site.mjs).
  if (STUDIO_HOST && String(req.headers.host || "").toLowerCase() === STUDIO_HOST && studioSite(req, res, path, l, page)) return true;

  if (path === "/" || path === "/index.html") {
    const info = apkInfo();
    const stores = storeLinks();
    const mb = info?.size ? `${(info.size / 1048576).toFixed(0)} MB` : "";
    // The texts are ours (i18n.mjs) and some carry a <b>: they are not escaped. Only what
    // comes from outside is escaped, that is the version written in apk.json.
    let html = String(readStatic("index.html"));
    html = REPO ? html.replaceAll("{{repo}}", escapeHtml(REPO)) : html.replace(/<!--repo-->[\s\S]*?<!--\/repo-->/g, "");
    // The library of ready-made mini apps, where this server has one (MOSAIPY_STUDIO_HOST).
    html = STUDIO_HOST ? html.replaceAll("{{studio}}", escapeHtml(`https://${STUDIO_HOST}`)) : html.replace(/<!--studio-->[\s\S]*?<!--\/studio-->/g, "");
    // The phone app's store buttons, only for the stores this server has a link for.
    for (const [which, url] of [["ios", stores.ios], ["android", stores.android]]) {
      html = url ? html.replaceAll(`{{${which}}}`, escapeHtml(url)) : html.replace(new RegExp(`<!--${which}-->[\\s\\S]*?<!--\\/${which}-->`, "g"), "");
    }
    if (!stores.ios && !stores.android) html = html.replace(/<!--stores-->[\s\S]*?<!--\/stores-->/g, "");
    html = html
      .replaceAll("{{lang}}", l)
      .replaceAll("{{version}}", escapeHtml(info?.version || ""))
      .replaceAll("{{details}}", info?.version ? t(l, "details").replace("{v}", escapeHtml(info.version)).replace("{mb}", mb) : t(l, "comingSoon"))
      .replaceAll("{{oldAndroid}}", info?.compat ? t(l, "oldAndroid") : "")
      .replaceAll("{{hosting}}", SIGNUPS_INVITE ? t(l, "hostedOnRequest") + (CONTACT ? ` <a href="${escapeHtml(CONTACT)}">${t(l, "requestAccess")}</a>` : "") : t(l, "selfHost"))
      .replaceAll("{{langs}}", LANGS.map((x) => (x === l ? `<b>${LANG_NAMES[x]}</b>` : `<a href="/?lang=${x}" hreflang="${x}" lang="${x}">${LANG_NAMES[x]}</a>`)).join(" "))
      .replace(/\{\{t\.(\w+)\}\}/g, (_, k) => t(l, k))
      // The dashboard is on another host (no shared cookie): the language goes along in the link,
      // and with it the language of the sign-in email.
      .replaceAll('href="/account"', `href="/account?lang=${l}"`);
    page(res, html);
    return true;
  }

  // The privacy policy of this server. MOSAIPY_OPERATOR names who runs it; the contact is
  // MOSAIPY_CONTACT. Required by the app stores for the management app.
  // The privacy policy and the support page of this server (both required by the app
  // stores). MOSAIPY_OPERATOR names who runs it; the contact is MOSAIPY_CONTACT.
  // The guide: how to install, pair, write mini apps, self-host, with prompts for AI tools.
  // Addresses in it point at this server ($MOSAIPY_BASE, or the host the page was asked on).
  if (path === "/guide" || path === "/guide/" || path === "/docs" || path === "/docs/") {
    const base = escapeHtml(publicBase(req));
    let html = String(readStatic("guide.html"));
    html = REPO ? html.replaceAll("{{repo}}", escapeHtml(REPO)) : html.replace(/<!--repo-->[\s\S]*?<!--\/repo-->/g, "");
    const hosting = SIGNUPS_INVITE
      ? "This server opens accounts on request" + (CONTACT ? `: <a href="${escapeHtml(CONTACT)}">ask for one</a>.` : ".")
      : `Open <a href="${base}/account">${base}/account</a> and sign in: the account is created the first time.`;
    const contact = CONTACT ? `Write to <a href="${escapeHtml(CONTACT)}">${escapeHtml(CONTACT.replace(/^mailto:/, ""))}</a>.` : "Open an issue on the project's source repository.";
    const repoText = REPO ? escapeHtml(REPO) : "the Mosaipy source code (ask us for it until the public repository is online)";
    page(res, html.replaceAll("{{repotext}}", repoText).replaceAll("{{base}}", base).replaceAll("{{hosting}}", hosting).replaceAll("{{contact}}", contact));
    return true;
  }

  // A plain-text summary for AI tools (the llms.txt convention).
  if (path === "/llms.txt") {
    const base = publicBase(req);
    const text = String(readStatic("llms.txt")).replaceAll("{{base}}", base).replace(/\{\{repo\}\}\n?/g, REPO ? `- Source code: ${REPO}\n` : "");
    // Built from $MOSAIPY_BASE, or else from the Host header: then not for shared caches.
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": env("MOSAIPY_BASE", "") ? "public, max-age=3600" : "private, max-age=300" });
    res.end(req.method === "HEAD" ? undefined : text);
    return true;
  }

  const doc = { "/privacy": "privacy.html", "/support": "support.html" }[path.replace(/\/$/, "")];
  if (doc) {
    const operator = env("MOSAIPY_OPERATOR", "") ? escapeHtml(env("MOSAIPY_OPERATOR")) : "the operator of this server";
    const contact = CONTACT ? `<a href="${escapeHtml(CONTACT)}">${escapeHtml(CONTACT.replace(/^mailto:/, ""))}</a>` : "Open an issue on the project's source repository.";
    page(res, String(readStatic(doc)).replaceAll("{{operator}}", operator).replaceAll("{{contact}}", contact));
    return true;
  }

  if (FILES[path]) {
    const body = readStatic(path.slice(1));
    if (!body) return false;
    res.writeHead(200, { "content-type": FILES[path], "cache-control": "public, max-age=86400" });
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  }

  if (path in APK_ROUTES) {
    const info = apkInfo();
    const wanted = APK_ROUTES[path] || (isOldAndroid(req) ? "compat" : "modern");
    const file = wanted === "compat" && existsSync(APK_COMPAT) ? APK_COMPAT : APK_MODERN;
    if (!existsSync(file)) {
      page(res, `<!doctype html><meta charset=utf-8><p>${t(l, "notPublished")}</p>`, 404);
      return true;
    }
    const entry = file === APK_COMPAT ? info?.compat : info;
    const name = `mosaipy-${entry?.version || "android"}${file === APK_COMPAT ? "-android5" : ""}.apk`;
    res.writeHead(200, {
      "content-type": "application/vnd.android.package-archive",
      "content-length": statSync(file).size,
      "content-disposition": `attachment; filename="${name}"`,
      "cache-control": "no-cache",
      vary: "User-Agent",
      ...(entry?.sha256 ? { "x-sha256": entry.sha256 } : {}),
    });
    if (req.method === "HEAD") res.end();
    // pipeline closes the file even if the client leaves halfway: with .pipe() every
    // interrupted download left a file open, until the process fell over.
    else pipeline(createReadStream(file), res, () => {});
    return true;
  }

  // App links: the QR of a screen (https://mosaipy.com/app/CODE) opens the management app
  // when it is installed. MOSAIPY_IOS_APP_ID is "<TeamID>.<bundle id>"; MOSAIPY_ANDROID_CERTS
  // the SHA-256 fingerprints of the app's signing certificates (upload key and Play signing
  // key), comma-separated. Unset: 404, and links open this site as usual.
  // robots.txt: the public site is open to everyone, AI assistants included (llms.txt and the
  // guide are written for them). On the dashboard host, what isn't a page stays out.
  if (path === "/robots.txt") {
    const dashboardHost = !!BASE_HOST && String(req.headers.host || "").toLowerCase() === BASE_HOST;
    const body = dashboardHost
      ? "User-agent: *\nDisallow: /account\nDisallow: /api/\nDisallow: /auth/\nDisallow: /oauth/\nDisallow: /mcp\nAllow: /\n"
      : "User-agent: *\nAllow: /\n";
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" });
    res.end(body);
    return true;
  }
  // security.txt (RFC 9116): where to report a vulnerability. Only with a contact set: a
  // server run for oneself has no one to name. Expires a year ahead, recomputed every time.
  if (path === "/.well-known/security.txt" && CONTACT) {
    const host = String(req.headers.host || "").replace(/[^\w.:-]/g, "");
    const lines = [
      `Contact: ${CONTACT}`,
      ...(REPO && /^https:\/\/github\.com\//.test(REPO) ? [`Contact: ${REPO}/security/advisories/new`, `Policy: ${REPO}/blob/main/SECURITY.md`] : []),
      `Expires: ${new Date(Date.now() + 365 * 86400_000).toISOString().replace(/\.\d+Z$/, "Z")}`,
      "Preferred-Languages: en, it",
      ...(host ? [`Canonical: https://${host}/.well-known/security.txt`] : []),
    ];
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" });
    res.end(lines.join("\n") + "\n");
    return true;
  }
  if (path === "/.well-known/apple-app-site-association" && /^[A-Z0-9]{10}\.[\w.-]+$/.test(env("MOSAIPY_IOS_APP_ID", ""))) {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=3600" });
    res.end(JSON.stringify({ applinks: { details: [{ appIDs: [env("MOSAIPY_IOS_APP_ID")], components: [{ "/": "/app/*" }] }] } }));
    return true;
  }
  if (path === "/.well-known/assetlinks.json" && env("MOSAIPY_ANDROID_CERTS", "")) {
    const certs = env("MOSAIPY_ANDROID_CERTS").split(",").map((x) => x.trim().toUpperCase()).filter((x) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(x));
    res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=3600" });
    res.end(JSON.stringify([{ relation: ["delegate_permission/common.handle_all_urls"], target: { namespace: "android_app", package_name: env("MOSAIPY_ANDROID_PACKAGE", "com.mosaipy.app"), sha256_cert_fingerprints: certs } }]));
    return true;
  }

  if (path === "/apk.json") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-cache" });
    res.end(JSON.stringify(apkJson()));
    return true;
  }

  // The management app page: where the QR of a screen leads (mosaipy.com/app/CODE) and the
  // "get the app" link. It highlights the store of the phone that opens it. The store links
  // live in $MOSAIPY_DATA/app-link.json ({"ios": "...", "android": "..."}), so they can be
  // added when they exist without touching code or APK.
  const m = path.match(/^\/apps?(?:\/([0-9A-Za-z-]{8,9}))?\/?$/);
  if (m) {
    const code = m[1] ? escapeHtml(m[1].toUpperCase()) : "";
    const links = storeLinks();
    const ua = String(req.headers["user-agent"] || "");
    const ios = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && /Mobile/i.test(ua));
    const android = /Android/i.test(ua);
    const button = (which, label, url) => {
      const primary = (which === "ios" && ios) || (which === "android" && android) || (!ios && !android);
      const icon = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="${STORE_ICONS[which]}"/></svg>`;
      return url
        ? `<a class="store${primary ? "" : " secondary"}" href="${escapeHtml(url)}">${icon}${label}</a>`
        : `<span class="store disabled${primary ? "" : " secondary"}"><span class="row">${icon}${label}</span><small>${t(l, "appComingSoon")}</small></span>`;
    };
    const order = android
      ? [button("android", "Google Play", links.android), button("ios", "App Store", links.ios)]
      : [button("ios", "App Store", links.ios), button("android", "Google Play", links.android)];
    page(res, `<!doctype html><html lang="${l}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t(l, "appTitle")} · Mosaipy</title><link rel="icon" href="/favicon.svg"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><meta name="theme-color" content="#ffffff">
<style>
:root{color-scheme:light;--bg:#fff;--soft:#fafafa;--border:#e4e4e7;--text:#18181b;--muted:#52525b;--accent:#1b4fd8}
body{margin:0;font:16px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:var(--bg);color:var(--text);min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box;text-align:center}
.wrap{max-width:400px;width:100%}
img{width:56px;height:56px;border-radius:12px}
h1{font-size:24px;margin:18px 0 8px;letter-spacing:-.01em}
p{color:var(--muted);margin:0 auto 14px}
.store{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap;background:var(--accent);color:#fff;text-decoration:none;font-weight:600;font-size:16px;border:1px solid var(--accent);border-radius:8px;padding:12px;margin:10px 0}
.store svg{width:18px;height:18px;flex:none}
.store .row{display:flex;align-items:center;gap:8px}
.store.secondary{background:var(--soft);color:var(--text);border-color:var(--border)}
.store.disabled{opacity:.6}
.store small{display:block;width:100%;font-weight:400;font-size:13px;opacity:.8;margin-top:2px}
.code{border:1px solid var(--border);border-radius:8px;padding:14px;margin-top:20px;color:var(--muted);font-size:15px}
.code b{display:block;font:28px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:3px;margin-top:6px;color:var(--text)}
.footer{margin-top:24px;font-size:14px}
.footer a{color:var(--muted)}
</style></head>
<body><div class="wrap">
<img src="/favicon.svg" alt="">
<h1>${t(l, "appTitle")}</h1>
<p>${t(l, "appText")}</p>
${order.join("\n")}
${code ? `<div class="code">${t(l, "appCode")}<b>${code}</b></div>` : ""}
${code ? `<a class="store secondary" href="/account?lang=${l}#pair=${code}">${t(l, "appWeb")}</a>` : `<a class="store secondary" href="/account?lang=${l}">${t(l, "signIn")}</a>`}
<p class="footer"><a href="/">mosaipy.com</a> · <a href="/apk">${t(l, "appTablet")}</a></p>
</div></body></html>`);
    return true;
  }

  return false;
}

/** The Apple and Google Play marks of the store buttons (same as on the home page and the dashboard). */
const STORE_ICONS = {
  ios: "M16.37 12.6c-.02-2.4 1.96-3.56 2.05-3.62-1.12-1.64-2.86-1.86-3.48-1.89-1.48-.15-2.89.87-3.64.87-.75 0-1.9-.85-3.13-.83-1.61.02-3.09.94-3.92 2.38-1.67 2.9-.43 7.2 1.2 9.55.8 1.15 1.75 2.44 2.99 2.4 1.2-.05 1.65-.78 3.1-.78 1.45 0 1.86.78 3.12.75 1.29-.02 2.11-1.17 2.9-2.33.91-1.34 1.29-2.63 1.31-2.7-.03-.01-2.51-.96-2.5-3.8zM14 5.55c.66-.8 1.1-1.91.98-3.02-.95.04-2.1.63-2.78 1.43-.61.7-1.15 1.83-1 2.91 1.06.08 2.14-.54 2.8-1.32z",
  android: "M5 3.4v17.2c0 .8.9 1.3 1.6.9l14.6-8.6c.7-.4.7-1.4 0-1.8L6.6 2.5C5.9 2.1 5 2.6 5 3.4z",
};

/** The management app's store links, from $MOSAIPY_DATA/app-link.json ({"ios", "android"}). */
export function storeLinks() {
  try {
    const x = JSON.parse(readFileSync(join(DATA_DIR, "app-link.json"), "utf8"));
    const ok = (u) => (typeof u === "string" && /^https:\/\//.test(u) ? u : null);
    return { ios: ok(x.ios), android: ok(x.android) };
  } catch {
    return { ios: null, android: null };
  }
}
