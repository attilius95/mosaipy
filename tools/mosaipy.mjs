#!/usr/bin/env node
// The Mosaipy command line: manages screens and is how mini apps built here (also by an
// AI) reach the server.
//
//   node tools/mosaipy.mjs account
//   node tools/mosaipy.mjs email you@example.com [CODE]   (link an email: then sign in at /account)
//   node tools/mosaipy.mjs screens
//   node tools/mosaipy.mjs pair ABCD-EFGH [name]
//   node tools/mosaipy.mjs upload miniapps/clock [name]
//   node tools/mosaipy.mjs show <screen> <miniapp> | -     (id, name or code)
//   node tools/mosaipy.mjs reload | restart | update <screen>
//   node tools/mosaipy.mjs message <screen> <json>
//   node tools/mosaipy.mjs signed-only <screen> on|off   (only mini apps signed from this computer)
//   node tools/mosaipy.mjs info <screen>
//   node tools/mosaipy.mjs coming <screen> "Christmas tree" | -   (notice on the screen)
//   node tools/mosaipy.mjs report new | <token>          (data sent by a mini app)
//   node tools/mosaipy.mjs rename <screen> "Kitchen"
//   node tools/mosaipy.mjs pin <screen> 1234 | -
//   node tools/mosaipy.mjs unpair <screen>
//   node tools/mosaipy.mjs miniapps
//   node tools/mosaipy.mjs invite | join CODE
//   node tools/mosaipy.mjs keys | revoke <key id>          (the account's command-line keys)
//   node tools/mosaipy.mjs compile miniapps/clock
//
// The server is chosen with MOSAIPY_SERVER (default http://localhost:8090). The key is
// listed in the account as "command line on <this computer's name>": MOSAIPY_KEY_NAME
// picks another name.
// The key lives in ~/.mosaipy/key-<host>: one per server, so a local test account never
// mixes with the real one.

import { createPrivateKey, createPublicKey, sign, randomBytes, createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, chmodSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve, basename, dirname, sep } from "node:path";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";

const SERVER = (process.env.MOSAIPY_SERVER || "http://localhost:8090").replace(/\/$/, "");
// Plain http is fine on this computer or the local network; anywhere else, whoever sits on
// the path reads and changes what goes to the server (mini apps included).
{
  const u = new URL(SERVER);
  // An address counts as local only as a whole: "localhost.evil.com" or "10.attacker.net" don't.
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const local = isIP(h)
    ? /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{0,2}:|fe80:)/.test(h)
    : /^(localhost|[^.]+|.+\.(local|lan|home\.arpa))$/.test(h);
  // Refused, like on the tablet: MOSAIPY_ALLOW_HTTP=1 for a test on purpose.
  if (u.protocol === "http:" && !local && process.env.MOSAIPY_ALLOW_HTTP !== "1") {
    process.stderr.write(`error: ${SERVER} is plain http over the internet: use https (or MOSAIPY_ALLOW_HTTP=1 to test on purpose)\n`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------- key

const HOST = new URL(SERVER).host.replace(/[^\w.-]/g, "_");
const KEY_DIR = join(homedir(), ".mosaipy");
const KEY_FILE = join(KEY_DIR, `key-${HOST}`);
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function loadKey() {
  if (!existsSync(KEY_FILE)) {
    mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 });
    // "wx": never overwrite a key that appeared in the meantime.
    writeFileSync(KEY_FILE, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  }
  // Made earlier by hand (or by a copy) with looser permissions: only this user may read the
  // key. Not on Windows, where these modes mean nothing.
  if (process.platform !== "win32") {
    try { if (statSync(KEY_DIR).mode & 0o077) chmodSync(KEY_DIR, 0o700); } catch {}
    try { if (statSync(KEY_FILE).mode & 0o077) chmodSync(KEY_FILE, 0o600); } catch {}
  }
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(readFileSync(KEY_FILE, "utf8").trim(), "hex")]), format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(12).toString("hex");
  return { privateKey, publicKey };
}

/** A request signed with the account key: METHOD\nPATH\nsha256(body)\nTS\nNONCE, Ed25519. */
async function call(method, path, data) {
  const { privateKey, publicKey } = loadKey();
  const body = data === undefined ? "" : JSON.stringify(data);
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  // Version 2: the server's host is signed too (a signature made for one server is no good on another).
  const message = ["mosaipy-2", new URL(SERVER).host.toLowerCase(), method, path, createHash("sha256").update(body).digest("hex"), ts, nonce].join("\n");
  const signature = sign(null, Buffer.from(message), privateKey).toString("base64url");
  const r = await fetch(SERVER + path, {
    method,
    headers: {
      "content-type": "application/json",
      "x-key": publicKey, "x-ts": ts, "x-nonce": nonce, "x-signature": signature, "x-sig": "2",
      // Headers carry Latin-1 only: a computer named "Łukasz–PC" would make every request fail.
      "x-key-name": (process.env.MOSAIPY_KEY_NAME || `command line on ${hostname()}`).replace(/[^\x20-\x7e]/g, "-").slice(0, 60),
    },
    body: body || undefined,
    // A redirect would resend the body and the signed headers wherever it points: not followed.
    redirect: "manual",
  });
  if (r.status >= 300 && r.status < 400) throw new Error(`${r.status}: the server redirects to ${r.headers.get("location") || "?"}; set MOSAIPY_SERVER to the final address`);
  const text = await r.text();
  let reply = null;
  try { reply = JSON.parse(text); } catch {}
  if (!r.ok) throw new Error(`${r.status} ${reply?.error || ""}`.trim());
  // A success that isn't JSON is not Mosaipy answering (a wrong address, a captive portal's
  // page): never reported as done, or "revoked" could be believed of a key that still works.
  if (!reply || typeof reply !== "object") throw new Error(`the server at ${SERVER} didn't answer like a Mosaipy server (${r.status}, ${(r.headers.get("content-type") || "?").split(";")[0]}): check MOSAIPY_SERVER`);
  return reply;
}

// ---------------------------------------------------------------- compile

/**
 * A mini app is a folder with an `index.tsx` (or .jsx/.js) whose default export is a React
 * Native component. It compiles to a single CommonJS file; what the screen already has
 * inside (react, react-native, expo-location, ...) stays out and the screen provides it.
 *
 * The list below is the CONTRACT with the APK, and must stay identical to EXTERNALS in
 * server/src/compile.mjs: adding a module here without adding it to the tablet's module
 * table produces a mini app that compiles and then, on the screen, dies with "module not
 * available".
 */
export const EXTERNALS = [
  "react", "react/jsx-runtime", "react-native",
  "mosaipy", "mosaipy/native", "expo-location", "expo-battery", "expo-device", "react-native-webview",
];

async function loadEsbuild() {
  // The mini-apps workspace has esbuild; the server has the same version as a fallback.
  for (const dir of ["../miniapps", "../server"]) {
    const path = resolve(import.meta.dirname, dir, "node_modules/esbuild/lib/main.js");
    if (existsSync(path)) return import(pathToFileURL(path).href);
  }
  throw new Error("esbuild not found: run npm install in miniapps/");
}

// What goes into a bundle reaches the server and every screen showing it: only files of the
// mini app's workspace (the nearest folder above it with a package.json, so ../shared works),
// never a file elsewhere on this computer that an import, a symlink or a "../../.." points to.
// The search stops below the home folder: a package.json there (or above it) would make the
// whole home folder "the workspace".
function confine(folder) {
  // realpathSync.native: the case as it is on disk (macOS and Windows find "~/desktop" even
  // when the folder is "Desktop", and plain realpathSync keeps what was typed). Compared
  // ignoring case there too.
  const real = (p) => realpathSync.native(p);
  const fold = process.platform === "darwin" || process.platform === "win32" ? (p) => p.toLowerCase() : (p) => p;
  const own = real(resolve(folder));
  let home = resolve(homedir());
  try { home = real(home); } catch {}
  const above = (d) => fold(d) === fold(home) || fold(home).startsWith(fold(d) + sep) || dirname(d) === d;
  // The project the mini app belongs to (its package.json), at most three folders up and
  // never at or above the home folder: outside home, without that cap, the search could reach
  // the volume's root and let files from anywhere into the bundle.
  let root = own;
  let d = own;
  for (let up = 0; up <= 3 && !above(d); up++, d = dirname(d)) {
    if (existsSync(join(d, "package.json"))) { root = d; break; }
  }
  return {
    name: "confine",
    setup(b) {
      b.onLoad({ filter: /.*/ }, (args) => {
        let file;
        try { file = real(args.path); } catch { file = args.path; }
        if (fold(file) !== fold(root) && !fold(file).startsWith(fold(root) + sep)) {
          return { errors: [{ text: `${args.path} is outside the mini app's folder (${root}): not bundled` }] };
        }
        return undefined;
      });
    },
  };
}

async function compile(folder) {
  const { build } = await loadEsbuild();
  const entry = ["index.tsx", "index.jsx", "index.ts", "index.js"].map((f) => join(folder, f)).find(existsSync);
  if (!entry) throw new Error(`no index.tsx in ${folder}`);
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: "cjs",
    platform: "neutral",
    // es2016: async/await become generators, ?. and ?? become classic code. This way the
    // same mini app also runs on the Hermes of React Native 0.72 (APK for Android 5.0 to 7.1.0).
    target: "es2016",
    jsx: "automatic",
    external: EXTERNALS,
    minify: true,
    write: false,
    logLevel: "silent",
    plugins: [confine(folder)],
  });
  return result.outputFiles[0].text;
}

// ---------------------------------------------------------------- commands

async function findScreen(query) {
  const { screens } = await call("GET", "/screens");
  const q = String(query).toLowerCase();
  const byId = screens.find((x) => x.id === query || x.code.replace("-", "").toLowerCase() === q.replace("-", ""));
  if (byId) return byId;
  const byName = screens.filter((x) => (x.name || "").toLowerCase() === q);
  // Two screens with the same name: never pick one at random (an unpair could hit the wrong one).
  if (byName.length > 1) throw new Error(`${byName.length} screens are called "${query}": use the id (${byName.map((x) => x.id.slice(0, 8)).join(", ")}...) or the code`);
  if (!byName.length) throw new Error(`screen "${query}" not found`);
  return byName[0];
}
/** Asks y/N on the terminal; --yes (or a non-interactive run with MOSAIPY_YES=1) answers yes. */
async function confirm(question) {
  if (process.argv.includes("--yes") || process.env.MOSAIPY_YES === "1") return true;
  if (!process.stdin.isTTY) throw new Error("this command asks for confirmation: add --yes");
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^(y|yes|s|si|sì)$/i.test((await rl.question(question)).trim()); } finally { rl.close(); }
}

/**
 * The tablet's own key, as first seen from this computer (~/.mosaipy/screens-<server>.json).
 * "signed-only" commands are signed for it: a server that later swaps in another screen's key
 * can't get this computer to sign an "off" for a different tablet.
 */
async function pinnedScreenKey(s, { off = false } = {}) {
  const file = KEY_FILE.replace(/key-([^/\\]+)$/, "screens-$1.json");
  let known = {};
  try { known = JSON.parse(readFileSync(file, "utf8")); } catch {}
  if (known[s.id] && known[s.id] !== s.key) {
    throw new Error(`the server now gives screen ${plain(s.name)} another key than before (${known[s.id].slice(0, 16)} → ${String(s.key).slice(0, 16)}): not signing. If the tablet was really reset, remove its line from ${file}`);
  }
  // The same tablet key under a new id: a server that wants an "off" for a tablet this
  // computer protects could present it as a screen never seen before.
  const sameKey = Object.keys(known).find((id) => id !== s.id && known[id] === s.key);
  if (sameKey) {
    throw new Error(`the server gives screen ${plain(s.name)} the key this computer knows as screen ${sameKey.slice(0, 8)}... (${String(s.key).slice(0, 16)}): not signing. If the tablet was really paired again, remove that line from ${file}`);
  }
  if (!known[s.id]) {
    // "off" for a screen this computer never turned "on": nothing it should have to undo.
    if (off && !(await confirm(`This computer has never turned "signed only" on for "${plain(s.name)}" (tablet key ${String(s.key).slice(0, 16)}). Sign "off" for it anyway? [y/N] `))) {
      throw new Error("not signed");
    }
    known[s.id] = s.key;
    writeFileSync(file, JSON.stringify(known, null, 2), { mode: 0o600 });
  }
  return known[s.id];
}

async function findMiniapp(query) {
  const { miniapps } = await call("GET", "/miniapps");
  const m = miniapps.find((x) => x.id === query || x.name.toLowerCase() === String(query).toLowerCase());
  if (!m) throw new Error(`mini app "${query}" not found`);
  return m;
}

// Text that comes from a tablet or a mini app is printed without control characters: escape
// sequences in a screen name or an error could rewrite the terminal.
// Text from the server or a tablet: no control characters, and no invisible or direction
// marks either (they could make a line read as something else).
// Zero-width and direction characters, and the Unicode "tags" (U+E0000-E007F, invisible
// letters that can hide instructions for an AI reading this output).
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
const plain = (x) => String(x ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(INVISIBLE, "");
// Everything printed goes through here: names, errors and texts come from the server and from
// tablets, and control characters (escape sequences) could rewrite the terminal. Newlines stay.
const out = (x) => console.log(String(x ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, " ").replace(INVISIBLE, ""));

function line(s) {
  const status = s.online ? "● online " : "○ offline";
  const app = s.miniapp ? `${s.miniapp.name} v${s.miniapp.version}` : "—";
  const battery = s.info.battery != null ? ` · battery ${Math.round(s.info.battery * 100)}%` : "";
  return `${status}  ${plain(s.name).padEnd(18)} ${s.code}  ${plain(app)}${battery}${s.info.error ? `\n    ⚠ ${plain(s.info.error)}` : ""}`;
}

const [command, ...args] = process.argv.slice(2).filter((a) => a !== "--yes");
try {
  switch (command) {
    case "account": {
      const a = await call("GET", "/account");
      out(`account ${a.id}${a.new ? " (just created)" : ""} on ${SERVER}\nemail: ${a.email || "—"}\nscreens: ${a.screens}`);
      break;
    }
    case "screens": {
      const { screens } = await call("GET", "/screens");
      out(screens.length ? screens.map(line).join("\n") : "no paired screens");
      break;
    }
    case "pair": {
      try {
        const { screen } = await call("POST", "/screens/pair", { code: args[0], name: args[1] });
        out(`paired: ${line(screen)}`);
      } catch (e) {
        // From another network the tablet asks first (Accept on the screen, within 2 minutes).
        const m = /^409 confirm on the screen\D*(\d{3})/.exec(e.message);
        if (!m) throw e;
        out(`on the tablet, enter the number ${m[1]} within 2 minutes; then \`mosaipy screens\` lists it`);
      }
      break;
    }
    case "upload":
    case "deploy": {
      const folder = resolve(args[0] || ".");
      const code = await compile(folder);
      const name = (args[1] || basename(folder)).trim();
      // Signed with this computer's key: a screen in "signed only" (signed-only <screen> on)
      // runs it; code from anywhere else, it doesn't.
      const { privateKey, publicKey } = loadKey();
      const hash = createHash("sha256").update(code).digest("hex");
      // The name and the time are signed too: a screen refuses a version older than one it
      // has already run, and a bundle signed for another name.
      const signedAt = Date.now();
      const signature = sign(null, Buffer.from(["mosaipy-bundle-2", hash, name, String(signedAt)].join("\n")), privateKey).toString("base64url");
      const { miniapp } = await call("POST", "/miniapps", { name, code, signature, signer: publicKey, signedAt });
      out(`uploaded "${miniapp.name}" v${miniapp.version} (${(miniapp.size / 1024).toFixed(1)} KB), signed`);
      break;
    }
    case "show": {
      const s = await findScreen(args[0]);
      const m = args[1] === "-" ? null : await findMiniapp(args[1]);
      await call("POST", `/screens/${s.id}`, { miniapp: m ? m.id : null });
      out(`${s.name}: ${m ? `will show "${m.name}"` : "no mini app"} within 30 seconds`);
      break;
    }
    case "signed-only": {
      // The screen runs only mini apps signed by this computer's key, from now on (on), or
      // anything its account sends again (off, accepted only signed by the key pinned).
      const s = await findScreen(args[0]);
      if (args[1] !== "on" && args[1] !== "off") throw new Error("usage: signed-only <screen> on|off");
      const { privateKey, publicKey } = loadKey();
      const on = args[1] === "on";
      const ts = Date.now();
      // Signed for the tablet's own key, not for the id the server gives it: a command made for
      // one screen does nothing on another.
      if (!/^[0-9a-f]{64}$/.test(String(s.key || ""))) throw new Error("this server doesn't say the screen's key: update the server");
      const message = ["mosaipy-signed-only-2", await pinnedScreenKey(s, { off: !on }), on ? "1" : "0", publicKey, String(ts)].join("\n");
      const sig = sign(null, Buffer.from(message), privateKey).toString("base64url");
      await call("POST", `/screens/${s.id}`, { command: `signed-only:${JSON.stringify({ on, pub: publicKey, ts, sig })}` });
      out(on
        ? `${s.name}: from the next heartbeat it runs only mini apps uploaded from this computer (key ${publicKey.slice(0, 16)}). Upload them again from here to sign them.`
        : `${s.name}: back to running any mini app of the account (if this computer's key is the one it pinned)`);
      break;
    }
    case "message": {
      // A message for the mini app (mosaipy.messages.listen), JSON or text.
      const s = await findScreen(args[0]);
      const text = args.slice(1).join(" ");
      await call("POST", `/screens/${s.id}`, { command: `message:${text}` });
      out(`${s.name}: message delivered at the next heartbeat`);
      break;
    }
    case "reload":
    case "restart":
    case "update": {
      const s = await findScreen(args[0]);
      await call("POST", `/screens/${s.id}`, { command });
      out(`${s.name}: "${command}" at the next heartbeat`);
      break;
    }
    case "report": {
      if (args[0] === "new") {
        const r = await call("POST", "/reports");
        out(`${SERVER}${r.url}`);
      } else {
        const r = await call("GET", `/reports/${args[0]}`);
        out(JSON.stringify(r, null, 2));
      }
      break;
    }
    case "info": {
      const s = await findScreen(args[0]);
      out(JSON.stringify(s, null, 2));
      break;
    }
    case "coming": {
      const s = await findScreen(args[0]);
      const text = args.slice(1).join(" ");
      await call("POST", `/screens/${s.id}`, { coming: text === "-" || !text ? null : text });
      out(text && text !== "-" ? `${s.name}: "coming: ${text}"` : `${s.name}: notice removed`);
      break;
    }
    case "rename": {
      if (!args[1] || !args[1].trim()) throw new Error('usage: rename <screen> "New name"');
      const s = await findScreen(args[0]);
      await call("POST", `/screens/${s.id}`, { name: args[1] });
      out("done");
      break;
    }
    case "pin": {
      if (!args[1] || (args[1] !== "-" && !/^\d{4,8}$/.test(args[1]))) throw new Error("usage: pin <screen> 1234 (4-8 digits) | -");
      const s = await findScreen(args[0]);
      await call("POST", `/screens/${s.id}`, { pin: args[1] === "-" ? null : args[1] });
      out(args[1] === "-" ? "PIN removed" : "PIN set");
      break;
    }
    case "unpair": {
      const s = await findScreen(args[0]);
      if (!(await confirm(`Unpair "${plain(s.name)}"? The tablet will be wiped. [y/N] `))) { out("not unpaired"); break; }
      await call("DELETE", `/screens/${s.id}`);
      out(`${s.name} unpaired: it will show a new pairing code`);
      break;
    }
    case "miniapps": {
      const { miniapps } = await call("GET", "/miniapps");
      out(miniapps.length ? miniapps.map((m) => `${plain(m.name).padEnd(18)} v${m.version}  ${(m.size / 1024).toFixed(1)} KB  on ${m.screens} screens`).join("\n") : "no mini apps");
      break;
    }
    case "invite": {
      const { code } = await call("POST", "/account/invite");
      out(`code ${code}, valid for 10 minutes`);
      break;
    }
    case "join": {
      await call("POST", "/account/join", { code: args[0] });
      out("this key now belongs to the invited account");
      break;
    }
    case "email": {
      // Gives this account an email: then you sign in from the dashboard (/account) and the app.
      if (!args[1]) {
        await call("POST", "/account/email", { email: args[0] });
        out(`code sent to ${args[0]}: run again with the code, e.g. email ${args[0]} 12345678`);
      } else {
        await call("POST", "/account/email/confirm", { email: args[0], code: args[1] });
        out(`${args[0]} is linked: sign in at ${SERVER}/account`);
      }
      break;
    }
    case "keys": {
      const { keys } = await call("GET", "/account");
      out(keys.map((k) => `${k.id}  ${plain(k.name) || "(no name)"}  added ${new Date(k.created * 1000).toISOString().slice(0, 10)}`).join("\n"));
      break;
    }
    case "revoke": {
      if (!/^k[0-9a-f]{16}$/.test(String(args[0] || ""))) throw new Error("usage: revoke <key id> (see: keys)");
      if (!(await confirm(`Remove key ${args[0]}? It will no longer open this account. [y/N] `))) { out("not removed"); break; }
      await call("DELETE", `/account/keys/${args[0]}`);
      out(`key ${args[0]} removed: it no longer opens this account`);
      break;
    }
    case "compile": {
      process.stdout.write(await compile(resolve(args[0] || ".")));
      break;
    }
    default:
      if (command && command !== "help") console.error(`unknown command "${command}"\n`);
      out(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(4, 23).map((l) => l.replace(/^\/\/ ?/, "")).join("\n") + "\n\nServer: MOSAIPY_SERVER (default http://localhost:8090)");
      if (command && command !== "help") process.exit(1);
  }
} catch (e) {
  console.error(`error: ${plain(e.message)}`);
  process.exit(1);
}
