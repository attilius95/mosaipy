// Shared helpers for the server tests. Every test file starts its own local server on a
// free port, with a throwaway data folder and MOSAIPY_EMAIL_CONSOLE=1 (sign-in codes are
// read from its log). Never pointed at a real server: the tests open accounts, send codes
// and hit the rate limits.

import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes, generateKeyPairSync, createPrivateKey, createPublicKey, sign } from "node:crypto";

const SERVER = fileURLToPath(new URL("../../server/src/server.mjs", import.meta.url));
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Starts the server. `env` is added to the environment; `dataDir` defaults to a new temp
 * folder. Resolves once it listens.
 */
export async function startServer({ env = {}, dataDir } = {}) {
  const dir = dataDir || mkdtempSync(join(tmpdir(), "mosaipy-test-"));
  // Port 0: the server's system picks a free one and the server prints it. Choosing one here
  // and passing it on raced with the other test files starting their servers in parallel.
  let log = "";
  // A variable given as null is removed.
  const childEnv = { ...process.env, MOSAIPY_DATA: dir, PORT: "0", MOSAIPY_EMAIL_CONSOLE: "1", MOSAIPY_LOG: "0", MOSAIPY_BASE: "", MOSAIPY_STARTERS: "0", ...env };
  for (const k of Object.keys(childEnv)) if (childEnv[k] === null) delete childEnv[k];
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SERVER], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  // Up to 30 seconds: on a loaded machine (or CI) starting can take a while.
  for (let i = 0; i < 600 && !/listening on \d+\n/.test(log); i++) {
    if (child.exitCode !== null) throw new Error(`server exited:\n${log}`);
    await wait(50);
  }
  if (!/listening on \d+\n/.test(log)) throw new Error(`server did not start:\n${log}`);
  // The whole line: the output can arrive in pieces ("listening on 5", then "4321").
  const port = Number(/listening on (\d+)\n/.exec(log)[1]);
  // 127.0.0.1, not "localhost": that can be ::1 for one request and 127.0.0.1 for the next,
  // two different networks for the pairing rule (screen and account must be on the same one).
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    dir,
    log: () => log,
    dbFile: () => join(dir, "mosaipy.db"),
    async stop({ keep = !!dataDir } = {}) {
      child.kill("SIGTERM");
      await new Promise((r) => (child.exitCode !== null ? r() : child.once("exit", r)));
      if (!keep) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The last sign-in code the server "emailed" to `email`. */
export async function codeFromLog(server, email) {
  for (let i = 0; i < 60; i++) {
    const lines = server.log().split("\n").filter((r) => r.includes(`[email] to ${email}:`));
    const m = lines.length && lines[lines.length - 1].match(/(\d{4}) (\d{4})/);
    if (m) return m[1] + m[2];
    await wait(50);
  }
  throw new Error(`no code for ${email} in the log`);
}

/** fetch + JSON. Adds the dashboard header on /auth/* unless `noDashboardHeader`. */
export function client(base) {
  return async function request(method, path, { body, headers = {}, form, noDashboardHeader } = {}) {
    const r = await fetch(base + path, {
      method,
      headers: {
        ...(path.startsWith("/auth/") && !noDashboardHeader ? { "x-requested-with": "mosaipy" } : {}),
        ...(body !== undefined ? { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : form ? new URLSearchParams(body).toString() : typeof body === "string" ? body : JSON.stringify(body),
      redirect: "manual",
    });
    const text = await r.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: r.status, data, text, headers: r.headers };
  };
}

/** A request with node:http, which (unlike fetch) lets the test set the Host header. */
export function rawRequest(base, method, path, { body, headers = {} } = {}) {
  const u = new URL(path, base);
  const text = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(u, { method, headers: { ...(text ? { "content-type": "application/json", "content-length": Buffer.byteLength(text) } : {}), ...headers } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        let json = {};
        try {
          json = JSON.parse(data);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, data: json, text: data });
      });
    });
    req.on("error", reject);
    req.end(text);
  });
}

// ---------------------------------------------------------------- signing

export function newKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { privateKey, pub: publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex") };
}
/** A key pair from its PKCS#8 DER hex (as stored in the migration fixture). */
export function keyPairFromPkcs8(hex) {
  const privateKey = createPrivateKey({ key: Buffer.from(hex, "hex"), format: "der", type: "pkcs8" });
  return { privateKey, pub: createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(12).toString("hex") };
}

/**
 * Signature headers for "mosaipy-2" \n HOST \n METHOD \n PATH \n sha256(body) \n TS \n NONCE.
 * `host`: the server the request is for (host:port of the base URL).
 */
export function signatureHeaders(privateKey, method, path, bodyText, { ts, host } = {}) {
  if (!host) throw new Error("signatureHeaders: host is required");
  const t = String(ts ?? Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const msg = ["mosaipy-2", host, method, path, createHash("sha256").update(bodyText).digest("hex"), t, nonce].join("\n");
  const sig = sign(null, Buffer.from(msg), privateKey).toString("base64url");
  return { "x-ts": t, "x-nonce": nonce, "x-signature": sig, "x-sig": "2" };
}

/** An account signing with a key, like the command-line tool. */
export function keyAccount(base, key = newKeyPair()) {
  const request = client(base);
  const host = new URL(base).host;
  return {
    key,
    call(method, path, body, extra = {}) {
      const text = body === undefined ? "" : JSON.stringify(body);
      const headers = { ...signatureHeaders(key.privateKey, method, path, text, { host }), "x-key": key.pub, ...extra };
      return request(method, path, { body: body === undefined ? undefined : text, headers });
    },
  };
}

/** A fake tablet. */
export function fakeScreen(base, { key = newKeyPair(), id = null } = {}) {
  const request = client(base);
  const host = new URL(base).host;
  const screen = {
    key,
    id,
    signed(method, path, body, extra = {}) {
      const text = body === undefined ? "" : JSON.stringify(body);
      const headers = { ...signatureHeaders(key.privateKey, method, path, text, { host }), ...(screen.id ? { "x-screen": screen.id } : {}), ...extra };
      return request(method, path, { body: body === undefined ? undefined : text, headers });
    },
    async announce(info = { model: "Test", android: "13" }) {
      const r = await screen.signed("POST", "/screen/announce", { key: key.pub, info });
      if (r.data.id) screen.id = r.data.id;
      return r;
    },
    heartbeat: (info = {}) => screen.signed("POST", "/screen/heartbeat", { info }),
    bundle: (hash) => screen.signed("GET", `/screen/bundle/${hash}`),
  };
  return screen;
}
