// A download nobody reads must not hold a connection for ever, and one network can't keep
// more than its share of requests open at once.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, wait } from "./helpers.mjs";

const SIZE = 48 * 1024 * 1024;
function dataDirWithApk() {
  const dir = mkdtempSync(join(tmpdir(), "mosaipy-test-"));
  mkdirSync(join(dir, "apk"));
  writeFileSync(join(dir, "apk", "mosaipy.apk"), Buffer.alloc(SIZE, 1));
  return dir;
}
/** Asks for the APK and reads nothing until told to. */
function stalled(base) {
  const { hostname, port } = new URL(base);
  const sock = connect(Number(port), hostname, () => sock.write(`GET /apk HTTP/1.1\r\nHost: ${hostname}\r\n\r\n`));
  sock.pause();
  sock.on("error", () => {});
  return {
    sock,
    /** Reads what is left: resolves with the number of bytes that arrive before the end. */
    drain: () => new Promise((resolve) => {
      let n = 0;
      sock.on("data", (d) => (n += d.length));
      sock.on("close", () => resolve(n));
      sock.resume();
    }),
  };
}

test("a download left unread is closed after the idle time", async () => {
  const dir = dataDirWithApk();
  const s = await startServer({ dataDir: dir, env: { MOSAIPY_IDLE_SECONDS: "1" } });
  try {
    const downloads = Array.from({ length: 10 }, () => stalled(s.base));
    await wait(5000);
    for (const d of downloads) {
      const got = await d.drain();
      assert.ok(got < SIZE, `the server gave up on it (${got} of ${SIZE} bytes arrived)`);
    }
    // A download that is read arrives whole.
    const whole = await fetch(`${s.base}/apk`);
    assert.equal((await whole.arrayBuffer()).byteLength, SIZE);
  } finally {
    await s.stop({ keep: false });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one network can't keep more than its share of requests open", async () => {
  const dir = dataDirWithApk();
  const s = await startServer({ dataDir: dir, env: { MOSAIPY_IDLE_SECONDS: "1", MOSAIPY_OPEN_PER_NETWORK: "5" } });
  try {
    const downloads = Array.from({ length: 5 }, () => stalled(s.base));
    await wait(500);
    assert.equal((await fetch(`${s.base}/health`)).status, 429, "the sixth is refused");
    // Once the stalled ones are dropped, the network is served again.
    await wait(5000);
    assert.equal((await fetch(`${s.base}/health`)).status, 200);
    for (const d of downloads) d.sock.destroy();
  } finally {
    await s.stop({ keep: false });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a download read drop by drop is closed too", async () => {
  const dir = dataDirWithApk();
  // Checked every second here (every 30 in production); the idle time is left at its default,
  // so only the minimum speed can be what closes it.
  const s = await startServer({ dataDir: dir, env: { MOSAIPY_SLOW_CHECK_SECONDS: "1" } });
  try {
    const { hostname, port } = new URL(s.base);
    const sock = connect(Number(port), hostname, () => sock.write(`GET /apk HTTP/1.1\r\nHost: ${hostname}\r\n\r\n`));
    sock.on("error", () => {});
    // A few hundred bytes every 100 ms: always moving, never getting anywhere.
    sock.pause();
    let got = 0;
    const drip = setInterval(() => { const d = sock.read(256); if (d) got += d.length; }, 100);
    sock.on("readable", () => {});
    await wait(8000);
    clearInterval(drip);
    // Then everything that is left, at full speed: the server has given up by now, so what
    // arrives is only what was already on its way.
    got += await new Promise((resolve) => {
      let n = 0;
      sock.removeAllListeners("readable");
      sock.on("data", (d) => (n += d.length));
      sock.on("close", () => resolve(n));
      sock.resume();
    });
    assert.ok(got < SIZE, `the server gave up on it (${got} of ${SIZE} bytes arrived)`);
    // A download at a normal speed still arrives whole.
    const whole = await fetch(`${s.base}/apk`);
    assert.equal((await whole.arrayBuffer()).byteLength, SIZE);
  } finally {
    await s.stop({ keep: false });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("connections that never send a request are counted for their address too", async () => {
  const s = await startServer({ env: { MOSAIPY_OPEN_PER_NETWORK: "5" } });
  try {
    const { hostname, port } = new URL(s.base);
    const mute = () => new Promise((resolve) => {
      const sock = connect(Number(port), hostname);
      sock.on("error", () => {});
      let closed = false;
      sock.on("close", () => (closed = true));
      // Open and still open a moment later, or closed by the server.
      sock.on("connect", () => setTimeout(() => resolve({ sock, refused: closed }), 300));
    });
    // Twice the share of requests is the share of connections: ten stay, the rest are closed.
    const held = [];
    for (let i = 0; i < 10; i++) held.push(await mute());
    assert.equal(held.filter((c) => c.refused).length, 0, "the first ten stay open");
    const more = await mute();
    assert.equal(more.refused, true, "the eleventh is closed at once");
    // Once they go, the address is served again.
    for (const c of held) c.sock.destroy();
    await wait(300);
    assert.equal((await fetch(`${s.base}/health`)).status, 200);
  } finally {
    await s.stop();
  }
});
