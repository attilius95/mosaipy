// The minimum speed for answers must look at what really left the server: a bundle is handed
// to the connection in one piece, so "bytes written" is complete at once and stays still
// while a tablet on a slow network is still downloading it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, createServer } from "node:net";
import { createHash } from "node:crypto";
import { startServer, keyAccount, fakeScreen, signatureHeaders, wait } from "./helpers.mjs";
import { bytesGone, slowReader } from "../../server/src/util.mjs";

test("what has left a connection is counted apart from what was written to it", async () => {
  const SIZE = 32 * 1024 * 1024; // more than the system takes in at once
  const listener = createServer();
  await new Promise((r) => listener.listen(0, "127.0.0.1", r));
  const client = connect(listener.address().port, "127.0.0.1");
  client.pause();
  const [served] = await Promise.all([new Promise((r) => listener.once("connection", r)), new Promise((r) => client.once("connect", r))]);
  try {
    served.write(Buffer.alloc(SIZE, 1));
    await wait(300);
    // Nobody is reading: all of it is "written", only a part has left.
    assert.equal(served.bytesWritten, SIZE);
    const stuck = bytesGone(served);
    assert.ok(stuck < SIZE, `part of it is still here (${stuck} of ${SIZE} left)`);
    await wait(300);
    assert.equal(bytesGone(served), stuck, "and nothing moves while nobody reads");
    // Once it is read, the count moves on to the end.
    client.resume();
    for (let i = 0; i < 200 && bytesGone(served) < SIZE; i++) await wait(50);
    assert.equal(bytesGone(served), SIZE);
  } finally {
    client.destroy();
    served.destroy();
    listener.close();
  }
});

test("the minimum speed is asked over two checks, never two checks' worth after one", () => {
  const perCheck = 4096 * 30;
  const run = (bytesASecond, checks) => {
    const tooSlow = slowReader(perCheck);
    // The first check falls anywhere in the answer's first 30 seconds: here right at its start.
    for (let i = 0; i < checks; i++) if (tooSlow(bytesASecond * 30 * i)) return i;
    return null;
  };
  // 5 and 6 KB/s are above the minimum: asking for two checks' worth at the first check
  // (245 KB after 30 seconds) would close them.
  for (const speed of [4096, 5000, 6000, 9000, 100000]) assert.equal(run(speed, 50), null, `${speed} B/s goes on`);
  // Below it, closed at the third check (two full intervals measured).
  for (const speed of [0, 50, 2000, 4000]) assert.equal(run(speed, 50), 2, `${speed} B/s is closed`);
  // Data that leaves in blocks: nothing in one check, twice as much in the next.
  const blocks = slowReader(perCheck);
  for (const gone of [0, 0, 300000, 300000, 600000, 600000, 900000]) assert.equal(blocks(gone), false);
  // A reader that stops is closed two checks later.
  const stops = slowReader(perCheck);
  assert.deepEqual([0, 500000, 1000000, 1000000, 1000000].map((g) => stops(g)), [false, false, false, false, true]);
});

test("without Node's counters there is no minimum speed, rather than a wrong one", () => {
  assert.equal(bytesGone({ bytesWritten: 100, _handle: { writeQueueSize: 0 } }), null);
  assert.equal(bytesGone({ bytesWritten: 100, _bytesDispatched: 100, _handle: {} }), null);
  assert.equal(bytesGone({ _bytesDispatched: 100, _handle: { writeQueueSize: 40 } }), 60);
});

test("a large bundle read far faster than the minimum arrives whole", async () => {
  // Checked every second here (every 30 in production).
  const s = await startServer({ env: { MOSAIPY_SLOW_CHECK_SECONDS: "1" } });
  try {
    const code = "module.exports={default:function(){return null}};//" + "x".repeat(4 * 1024 * 1024 - 100);
    const hash = createHash("sha256").update(code).digest("hex");
    const owner = keyAccount(s.base);
    await owner.call("GET", "/miniapps"); // the first request opens the account: only a known key may send a big body
    const up = await owner.call("POST", "/miniapps", { name: "big", code });
    const app = up.data.miniapp;
    assert.ok(app, `uploaded: ${up.status} ${up.text.slice(0, 200)}`);
    const screen = fakeScreen(s.base);
    const a = await screen.announce();
    assert.equal((await owner.call("POST", "/screens/pair", { code: a.data.code, name: "Hall" })).status, 200);
    await owner.call("POST", `/screens/${screen.id}`, { miniapp: app.id });

    const { hostname, port, host } = new URL(s.base);
    const path = `/screen/bundle/${hash}`;
    const headers = { ...signatureHeaders(screen.key.privateKey, "GET", path, "", { host }), "x-screen": screen.id, host };
    const head = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
    const sock = connect(Number(port), hostname, () => sock.write(`GET ${path} HTTP/1.1\r\n${head}connection: close\r\n\r\n`));
    sock.on("error", () => {});
    sock.pause();
    sock.on("readable", () => {});
    // 64 KB every 30 ms: about 2 MB a second, so the download outlasts the first check. Not
    // slower: on one machine the system takes megabytes at once and then nothing for seconds,
    // which a real network doesn't do.
    let got = 0, closed = false;
    sock.on("close", () => (closed = true));
    for (let i = 0; i < 1500 && !(closed && sock.readableLength === 0); i++) {
      let d;
      if ((d = sock.read(64 * 1024)) || (d = sock.read())) got += d.length;
      await wait(30);
    }
    sock.destroy();
    assert.ok(got >= Buffer.byteLength(code), `the whole bundle arrived (${got} of ${Buffer.byteLength(code)} bytes)`);
  } finally {
    await s.stop();
  }
});
