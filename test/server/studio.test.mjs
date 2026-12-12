// Mosaipy Studio (server/src/studio.mjs, studio-site.mjs): the catalog served on its own host,
// and adding a mini app from it to an account.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { startServer, keyAccount, rawRequest, codeFromLog } from "./helpers.mjs";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c00000000049454e44ae426082", "hex");

function catalog(dir) {
  const code = 'module.exports = function Clock() { return null; };';
  const hash = createHash("sha256").update(code).digest("hex");
  const studio = join(dir, "studio");
  mkdirSync(join(studio, "bundles"), { recursive: true });
  mkdirSync(join(studio, "screenshots", "clock"), { recursive: true });
  writeFileSync(join(studio, "bundles", `${hash}.js`), code);
  // An app whose bundle was altered: listed, but never copied into an account.
  writeFileSync(join(studio, "bundles", `${"0".repeat(64)}.js`), "tampered");
  writeFileSync(join(studio, "screenshots", "clock", "1.png"), PNG);
  const app = (id, h, name) => ({
    id, hash: h, size: code.length, version: 1, category: "time", uses: [], author: { name: "Mosaipy" },
    name, description: { en: "A <b>clock</b>.", it: "Un orologio." }, settings: null, screenshots: [`screenshots/${id}/1.png`],
  });
  writeFileSync(join(studio, "catalog.json"), JSON.stringify({ version: 1, apps: [app("clock", hash, { en: "Clock", it: "Orologio" }), app("broken", "0".repeat(64), { en: "Broken" })] }));
}

test("Studio: site on its host, catalog, screenshots, adding to an account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mosaipy-test-"));
  catalog(dir);
  const s = await startServer({ dataDir: dir, env: { MOSAIPY_STUDIO_HOST: "studio.test", MOSAIPY_FREE_MINIAPPS: "1" } });
  try {
    const host = { host: "studio.test" };
    const home = await rawRequest(s.base, "GET", "/", { headers: host });
    assert.equal(home.status, 200);
    assert.match(home.text, /Clock/);
    assert.doesNotMatch(home.text, /<b>clock<\/b>/, "descriptions are escaped");
    const it = await rawRequest(s.base, "GET", "/?lang=it", { headers: host });
    assert.match(it.text, /Orologio/);
    const detail = await rawRequest(s.base, "GET", "/app/clock", { headers: host });
    assert.equal(detail.status, 200);
    assert.match(detail.text, /#studio=clock/);
    assert.equal((await rawRequest(s.base, "GET", "/app/nope", { headers: host })).status, 404);
    const cat = await rawRequest(s.base, "GET", "/catalog.json", { headers: host });
    assert.equal(cat.headers["access-control-allow-origin"], "*");
    assert.deepEqual(cat.data.apps.map((a) => a.id).sort(), ["broken", "clock"]);
    const shot = await rawRequest(s.base, "GET", "/screenshots/clock/1.png", { headers: host });
    assert.equal(shot.status, 200);
    assert.equal(shot.headers["content-type"], "image/png");
    // On the main host, / is still the home page.
    assert.doesNotMatch((await rawRequest(s.base, "GET", "/")).text, /#studio=clock/);

    // From an account.
    const k = keyAccount(s.base);
    await k.call("POST", "/account/email", { email: "k@example.com" });
    await k.call("POST", "/account/email/confirm", { email: "k@example.com", code: await codeFromLog(s, "k@example.com") });
    const list = await k.call("GET", "/studio");
    assert.equal(list.status, 200);
    assert.ok(list.data.apps.find((a) => a.id === "clock" && a.name === "Clock"));
    // Categories named for the account, and a search text with every language and the category's words.
    assert.deepEqual(list.data.categories, [{ id: "time", name: "time" }]);
    const clock = list.data.apps.find((a) => a.id === "clock");
    assert.match(clock.search, /\borologio\b/);
    assert.match(clock.search, /\bclock\b/);
    assert.equal((await k.call("POST", "/studio/clock/add")).status, 200);
    assert.equal((await k.call("POST", "/studio/clock/add")).status, 200, "adding again updates it");
    assert.equal((await k.call("POST", "/studio/broken/add")).status, 503);
    assert.equal((await k.call("POST", "/studio/nope/add")).status, 404);
    const mine = (await k.call("GET", "/miniapps")).data.miniapps;
    assert.equal(mine.filter((m) => m.name === "Clock").length, 1);
    // It says where it came from, with its picture.
    const fromStudio = mine.find((m) => m.name === "Clock");
    assert.equal(fromStudio.studio, "clock");
    assert.match(fromStudio.screenshot, /\/screenshots\/clock\/1\.png$/);
    // Library apps don't use up the free account's own slot.
    assert.equal((await k.call("POST", "/miniapps", { name: "mine", code: "a" })).status, 200);
    assert.equal((await k.call("GET", "/miniapps")).data.miniapps.find((m) => m.name === "mine").studio, null);
    // Uploading its own version of a Studio app makes it the account's own (the free slot,
    // so the other one goes first).
    const mineId = (await k.call("GET", "/miniapps")).data.miniapps.find((m) => m.name === "mine").id;
    assert.equal((await k.call("DELETE", `/miniapps/${mineId}`)).status, 200);
    assert.equal((await k.call("POST", "/miniapps", { name: "Clock", code: "custom" })).status, 200);
    assert.equal((await k.call("GET", "/miniapps")).data.miniapps.find((m) => m.name === "Clock").studio, null);
    // An own app with the same name is never overwritten.
    const k2 = keyAccount(s.base);
    await k2.call("POST", "/account/email", { email: "k2@example.com" });
    await k2.call("POST", "/account/email/confirm", { email: "k2@example.com", code: await codeFromLog(s, "k2@example.com") });
    assert.equal((await k2.call("POST", "/miniapps", { name: "Clock", code: "mine" })).status, 200);
    assert.equal((await k2.call("POST", "/studio/clock/add")).status, 409);
  } finally {
    await s.stop({ keep: false });
  }
});
