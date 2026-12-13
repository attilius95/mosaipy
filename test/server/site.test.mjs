// The public site and the dashboard: language carried from one host to the other, the
// sign-in email in that language, readable device names, the phone app's store links.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startServer, client, wait } from "./helpers.mjs";
import { deviceName } from "../../server/src/auth.mjs";

let server, request;
before(async () => {
  server = await startServer();
  request = client(server.base);
  mkdirSync(server.dir, { recursive: true });
  writeFileSync(join(server.dir, "app-link.json"), JSON.stringify({ ios: "https://apps.apple.com/app/id1", android: "https://play.google.com/store/apps/details?id=x" }));
});
after(() => server.stop());

test("the site's sign-in links carry its language to the dashboard", async () => {
  const home = await request("GET", "/?lang=it");
  assert.match(home.text, /href="\/account\?lang=it"/);
  assert.doesNotMatch(home.text, /href="\/account"/);
  const app = await request("GET", "/app?lang=de");
  assert.match(app.text, /href="\/account\?lang=de"/);
});

test("the sign-in email is in the language of the page", async () => {
  for (const [lang, subject] of [["it", "Il tuo codice Mosaipy"], ["fr", "Votre code Mosaipy"], ["de", "Dein Mosaipy-Code"], ["es", "Tu código de Mosaipy"], ["en", "Your Mosaipy code"]]) {
    const email = `lang-${lang}@example.com`;
    assert.equal((await request("POST", "/auth/code", { body: { email, lang } })).status, 200);
    let line = "";
    for (let i = 0; i < 40 && !line; i++) {
      line = server.log().split("\n").find((l) => l.includes(`[email] to ${email}:`)) || "";
      if (!line) await wait(50);
    }
    assert.ok(line.includes(subject), `${lang}: ${line}`);
  }
});

test("device names are readable", () => {
  assert.equal(deviceName("", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"), "Chrome · macOS");
  assert.equal(deviceName("", "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1"), "Safari · iPhone");
  assert.equal(deviceName("iPhone19,7 · iOS", "Mosaipy"), "iPhone · iOS");
  assert.equal(deviceName("Pixel 9 · Android", ""), "Pixel 9 · Android");
  // Saved before this change: the bare user-agent prefix.
  assert.equal(deviceName("Mozilla/5.0", null), "Browser");
});

test("the dashboard knows the phone app's store links", async () => {
  const page = await request("GET", "/account?lang=en");
  assert.match(page.text, /apps\.apple\.com\/app\/id1/);
  assert.match(page.text, /play\.google\.com/);
  const home = await request("GET", "/?lang=en");
  assert.match(home.text, /#i-apple/);
  assert.match(home.text, /#i-play/);
});

test("security.txt names the contact, only when there is one", async () => {
  assert.equal((await request("GET", "/.well-known/security.txt")).status, 404, "no contact set: no file");
  const s = await startServer({ env: { MOSAIPY_CONTACT: "mailto:sec@example.com" } });
  try {
    const r = await client(s.base)("GET", "/.well-known/security.txt");
    assert.equal(r.status, 200);
    assert.match(r.text, /^Contact: mailto:sec@example\.com$/m);
    const exp = /^Expires: (.+)$/m.exec(r.text)[1];
    assert.ok(Date.parse(exp) > Date.now() + 300 * 86400_000);
  } finally {
    await s.stop();
  }
});

test("robots.txt lets everyone read the site", async () => {
  const r = await request("GET", "/robots.txt");
  assert.equal(r.status, 200);
  assert.match(r.text, /^User-agent: \*\nAllow: \/\n$/);
});

test("the home page links to Studio only where this server has one", async () => {
  const { startServer } = await import("./helpers.mjs");
  const without = await startServer();
  const withStudio = await startServer({ env: { MOSAIPY_STUDIO_HOST: "studio.test" } });
  try {
    const a = await (await fetch(`${without.base}/?lang=it`)).text();
    assert.equal(a.includes("{{studio}}"), false);
    assert.equal(/studio/i.test(a.replace(/<style[\s\S]*?<\/style>/g, "")), false, "no trace of Studio in the page");
    const b = await (await fetch(`${withStudio.base}/?lang=it`)).text();
    assert.equal(b.includes("{{"), false, "every placeholder is filled");
    assert.equal((b.match(/href="https:\/\/studio\.test\/\?lang=it"/g) || []).length, 3, "menu, mini apps section, footer");
    assert.match(b, /Sfoglia le mini app già pronte/);
  } finally {
    await without.stop();
    await withStudio.stop();
  }
});

test("the home page says at the top that there is a phone app, where this server has store links", async () => {
  const home = (await request("GET", "/?lang=it")).text;
  assert.equal(home.includes("{{"), false, "every placeholder is filled");
  const top = home.slice(home.indexOf('<div class="hero">'), home.indexOf('<div class="device"'));
  assert.match(top, /1\. Sul tablet/);
  assert.match(top, /2\. Sul telefono/);
  assert.match(top, /href="https:\/\/apps\.apple\.com\/app\/id1"/);
  assert.match(top, /href="https:\/\/play\.google\.com\/store\/apps\/details\?id=x"/);
  assert.match(home, /href="#phone-app"/);
  // A server without store links doesn't number the steps or talk about the phone.
  const { startServer } = await import("./helpers.mjs");
  const bare = await startServer();
  try {
    const page = await (await fetch(`${bare.base}/?lang=it`)).text();
    assert.equal(page.includes("{{"), false);
    assert.doesNotMatch(page.slice(page.indexOf('<div class="hero">'), page.indexOf('<div class="device"')), /Sul telefono|Sul tablet/);
    assert.doesNotMatch(page, /#phone-app/);
  } finally {
    await bare.stop();
  }
});

test("the photos of the use cases are served", async () => {
  const home = (await request("GET", "/?lang=en")).text;
  for (const name of ["home-cameras", "countdown", "album"]) {
    assert.ok(home.includes(`src="/cases/${name}.jpg"`), name);
    const r = await fetch(`${server.base}/cases/${name}.jpg`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/jpeg");
  }
});
