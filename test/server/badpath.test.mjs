// Request lines that aren't paths ("//", "http://", "//[") must get 400 and leave the server
// running: parsing them used to throw outside the request handler's try.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { startServer } from "./helpers.mjs";

function raw(base, line) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const sock = connect(Number(port), hostname, () => sock.end(`${line}\r\nHost: ${hostname}\r\nConnection: close\r\n\r\n`));
    let data = "";
    sock.on("data", (d) => (data += d));
    sock.on("end", () => resolve(data));
    sock.on("error", reject);
  });
}

test("odd request paths get 400 and the server keeps running", async () => {
  const s = await startServer();
  try {
    for (const line of ["GET // HTTP/1.1", "GET /// HTTP/1.1", "GET //[ HTTP/1.1", "GET http:// HTTP/1.1"]) {
      const answer = await raw(s.base, line);
      assert.match(answer.split("\r\n")[0], /^HTTP\/1\.1 (400|404)/, `${line} -> ${answer.split("\r\n")[0]}`);
    }
    const health = await fetch(`${s.base}/health`);
    assert.equal(health.status, 200);
  } finally {
    await s.stop();
  }
});

test("a key sending too many signed requests gets 429 before its signature is checked", async () => {
  const { keyAccount } = await import("./helpers.mjs");
  const s = await startServer();
  try {
    const k = keyAccount(s.base);
    let limited = 0;
    for (let i = 0; i < 320; i++) if ((await k.call("GET", "/account")).status === 429) limited++;
    assert.ok(limited >= 15, `429s: ${limited}`);
    assert.equal((await fetch(`${s.base}/health`)).status, 200);
  } finally {
    await s.stop();
  }
});

test("made-up x-key and x-screen headers never grow the rate limiter", async () => {
  const s = await startServer({ env: { MOSAIPY_TEST: "1" } });
  try {
    const before = (await (await fetch(`${s.base}/health`)).json()).limiter;
    const junk = () => "z" + Math.random().toString(36).repeat(300);
    const statuses = new Set();
    for (let i = 0; i < 400; i++) {
      const r = await fetch(`${s.base}/account`, { headers: { "x-key": junk(), "x-ts": "1", "x-nonce": "n", "x-signature": "x" } });
      statuses.add(r.status);
      const h = await fetch(`${s.base}/screen/heartbeat`, { method: "POST", headers: { "x-screen": junk(), "content-type": "application/json" }, body: "{}" });
      statuses.add(h.status);
    }
    const after = (await (await fetch(`${s.base}/health`)).json()).limiter;
    // Only the per-network entries (a handful), not one per request.
    assert.ok(after - before < 10, `limiter grew from ${before} to ${after}`);
    assert.ok(!statuses.has(500), [...statuses].join(","));
  } finally {
    await s.stop();
  }
});

test("free keys adding emails can't use up the owners' email allowance", async () => {
  const { client, codeFromLog, keyAccount } = await import("./helpers.mjs");
  const s = await startServer({ env: { MOSAIPY_EMAILS_PER_HOUR: "2" } });
  try {
    const req = client(s.base);
    // The owner signs in once from this network: it becomes a known network for that email.
    await req("POST", "/auth/code", { body: { email: "owner@example.com", lang: "en" } });
    const ok = await req("POST", "/auth/verify", { body: { email: "owner@example.com", code: await codeFromLog(s, "owner@example.com"), client: "app" } });
    assert.equal(ok.status, 200);
    // Strangers with free keys fill the shared cap by linking emails.
    let refused = 0;
    for (let i = 0; i < 6; i++) {
      const k = keyAccount(s.base);
      const r = await k.call("POST", "/account/email", { email: `x${i}@example.com` });
      if (r.status === 429) refused++;
    }
    assert.ok(refused >= 3, `shared cap reached (${refused} refused)`);
    // The owner still gets a code from the network they use.
    const again = await req("POST", "/auth/code", { body: { email: "owner@example.com", lang: "en" } });
    assert.equal(again.status, 200, JSON.stringify(again.data));
  } finally {
    await s.stop();
  }
});

test("aliases of one mailbox share one free allowance", async () => {
  const { client, codeFromLog } = await import("./helpers.mjs");
  const s = await startServer({ env: { MOSAIPY_SIGNUPS: "open", MOSAIPY_FREE_MINIAPPS: "1" } });
  try {
    const req = client(s.base);
    const signIn = async (email) => {
      await req("POST", "/auth/code", { body: { email, lang: "en" } });
      const r = await req("POST", "/auth/verify", { body: { email, code: await codeFromLog(s, email), client: "app" } });
      return { authorization: `Bearer ${r.data.token}` };
    };
    const first = await signIn("someone@gmail.com");
    assert.equal((await req("POST", "/api/miniapps", { body: { name: "a", code: "x" }, headers: first })).status, 200);
    for (const alias of ["someone+two@gmail.com", "some.one@gmail.com", "someone@googlemail.com"]) {
      const h = await signIn(alias);
      const r = await req("POST", "/api/miniapps", { body: { name: "b", code: "y" }, headers: h });
      assert.equal(r.status, 403, `${alias}: ${JSON.stringify(r.data)}`);
      // Reports take the free accounts' shared space too: an alias gets none either.
      const rep = await req("POST", "/api/reports", { headers: h });
      assert.equal(rep.status, 403, `${alias} report: ${JSON.stringify(rep.data)}`);
    }
    assert.equal((await req("POST", "/api/reports", { headers: first })).status, 200);
    // A different mailbox is a different person.
    const other = await signIn("someoneelse@gmail.com");
    assert.equal((await req("POST", "/api/miniapps", { body: { name: "c", code: "z" }, headers: other })).status, 200);
  } finally {
    await s.stop();
  }
});

test("OAuth registration: the editors' own schemes are accepted, look-alikes are not", async () => {
  const { client } = await import("./helpers.mjs");
  const s = await startServer();
  try {
    const request = client(s.base);
    // The editors that sign in through a scheme of their own, without a period in it.
    for (const u of ["cursor://anysphere.cursor-mcp/oauth/callback", "vscode://publisher.extension/callback", "vscode-insiders://publisher.extension/callback", "windsurf://codeium.windsurf/callback"]) {
      assert.equal((await request("POST", "/oauth/register", { body: { client_name: "x", redirect_uris: [u] } })).status, 201, u);
    }
    // Any other scheme without a period stays out.
    for (const u of ["cursors://x/cb", "vscodes://x/cb", "myapp://x/cb"]) {
      assert.equal((await request("POST", "/oauth/register", { body: { client_name: "x", redirect_uris: [u] } })).status, 400, u);
    }
  } finally {
    await s.stop();
  }
});

test("consent page: names in unusual letters and the editors' names are flagged", async () => {
  const { client } = await import("./helpers.mjs");
  const s = await startServer();
  try {
    const request = client(s.base);
    const challenge = "a".repeat(43);
    const page = async (name, uri) => {
      const r = await request("POST", "/oauth/register", { body: { client_name: name, redirect_uris: [uri] } });
      assert.equal(r.status, 201, `${name}: ${r.text}`);
      const q = `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: r.data.client_id, redirect_uri: uri, code_challenge: challenge, code_challenge_method: "S256", state: "s" })}`;
      return (await request("GET", q)).text;
    };
    // Cherokee, IPA and small-capital letters drawn like Latin ones: no list of look-alikes
    // is ever complete, so any name in unusual letters gets a warning of its own.
    for (const name of ["Ꮯlaude", "Clɑude", "Cʟᴀᴜᴅᴇ", "日本語アプリ"]) {
      assert.match(await page(name, "https://x.example/cb"), /"impostor":"(letters|Claude)"/, name);
    }
    // Accents are ordinary letters.
    assert.match(await page("Café Señor Müller", "https://x.example/cb"), /"impostor":null/);
    // The editors: their name on someone else's site is flagged, on their own scheme it isn't.
    for (const [name, brand] of [["Cursor", "Cursor"], ["Visual Studio Code", "VS Code"], ["VS Code", "VS Code"], ["Windsurf", "Windsurf"]]) {
      assert.match(await page(name, "https://x.example/cb"), new RegExp(`"impostor":"${brand}"`), name);
    }
    assert.match(await page("Cursor", "cursor://anysphere.cursor-mcp/oauth/callback"), /"impostor":null/);
    assert.match(await page("Visual Studio Code", "vscode://publisher.extension/callback"), /"impostor":null/);
    assert.match(await page("Visual Studio Code", "https://vscode.dev/redirect"), /"impostor":null/);
    assert.match(await page("Windsurf", "windsurf://codeium.windsurf/callback"), /"impostor":null/);
    assert.match(await page("Cursor", "http://127.0.0.1:5555/cb"), /"impostor":null/);
  } finally {
    await s.stop();
  }
});

test("consent page: Latin look-alikes (dotless ı, long ſ, barred ł) don't hide a known name", async () => {
  const { client } = await import("./helpers.mjs");
  const s = await startServer();
  try {
    const request = client(s.base);
    const challenge = "a".repeat(43);
    const page = async (name, uri) => {
      const r = await request("POST", "/oauth/register", { body: { client_name: name, redirect_uris: [uri] } });
      assert.equal(r.status, 201, `${name}: ${r.text}`);
      const q = `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: r.data.client_id, redirect_uri: uri, code_challenge: challenge, code_challenge_method: "S256", state: "s" })}`;
      return (await request("GET", q)).text;
    };
    // Latin letters that look like plain ones and have no accent to take off (dotless ı,
    // long ſ, barred ł): the known name is recognised through them.
    for (const [name, brand] of [["Gemını", "Gemini"], ["Mosaıpy", "Mosaipy"], ["Wındsurf", "Windsurf"], ["GıtHub Copılot", "Copilot"], ["Curſor", "Cursor"], ["Cłaude", "Claude"]]) {
      assert.match(await page(name, "https://x.example/cb"), new RegExp(`"impostor":"${brand}"`), name);
    }
    // On their own they are unusual letters; the ones real names are written with are not.
    assert.match(await page("Brıdge ſync", "https://x.example/cb"), /"impostor":"letters"/);
    assert.match(await page("Łukasz Søren Straße Þór", "https://x.example/cb"), /"impostor":null/);
  } finally {
    await s.stop();
  }
});
