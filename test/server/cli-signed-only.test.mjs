// The command line signs "signed only" commands for the tablet key it saw first. A server
// that presents a protected tablet's key as a new screen must not get an "off" signed for it.
// Run against a made-up server that answers what the test tells it to.

import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = fileURLToPath(new URL("../../tools/mosaipy.mjs", import.meta.url));

async function fakeServer() {
  const state = { screens: [], commands: [] };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url.endsWith("/screens")) return res.end(JSON.stringify({ screens: state.screens }));
      if (req.method === "POST" && /\/screens\/[^/]+$/.test(req.url)) { state.commands.push(JSON.parse(body).command); return res.end("{}"); }
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { state, base: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise((r) => server.close(r)) };
}
function cli(home, base, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, HOME: home, MOSAIPY_SERVER: base, MOSAIPY_YES: "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    child.stdout.on("data", (d) => (text += d));
    child.stderr.on("data", (d) => (text += d));
    child.on("exit", (code) => resolve({ code, text }));
  });
}
const screen = (id, key, name) => ({ id, key, name, code: "ABCD-EFGH" });

test("signed-only: a known tablet key under a new screen id is not signed for", async () => {
  const home = mkdtempSync(join(tmpdir(), "mosaipy-cli-"));
  const s = await fakeServer();
  try {
    const key = "a".repeat(64);
    s.state.screens = [screen("1".repeat(32), key, "Kitchen")];
    const on = await cli(home, s.base, ["signed-only", "Kitchen", "on"]);
    assert.equal(on.code, 0, on.text);
    assert.equal(s.state.commands.length, 1);

    // The server now shows the same tablet as a screen never seen before.
    s.state.screens = [screen("2".repeat(32), key, "Kitchen")];
    const off = await cli(home, s.base, ["signed-only", "Kitchen", "off", "--yes"]);
    assert.notEqual(off.code, 0, off.text);
    assert.match(off.text, /not signing/);
    assert.equal(s.state.commands.length, 1, "nothing was sent");

    // The screen it knows is still served.
    s.state.screens = [screen("1".repeat(32), key, "Kitchen")];
    assert.equal((await cli(home, s.base, ["signed-only", "Kitchen", "off"])).code, 0);
    assert.equal(s.state.commands.length, 2);
  } finally {
    await s.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test("signed-only off for a screen this computer never protected asks first", async () => {
  const home = mkdtempSync(join(tmpdir(), "mosaipy-cli-"));
  const s = await fakeServer();
  try {
    s.state.screens = [screen("3".repeat(32), "b".repeat(64), "Entrance")];
    // Not a terminal and no --yes: refused, nothing sent.
    const asked = await cli(home, s.base, ["signed-only", "Entrance", "off"]);
    assert.notEqual(asked.code, 0, asked.text);
    assert.match(asked.text, /confirmation|--yes/);
    assert.equal(s.state.commands.length, 0);
    // With --yes it goes.
    assert.equal((await cli(home, s.base, ["signed-only", "Entrance", "off", "--yes"])).code, 0);
    assert.equal(s.state.commands.length, 1);
  } finally {
    await s.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
