// Compiling on the server (MCP deploy_miniapp): crafted source can't stop the server, and
// normal code still compiles.

import { test } from "node:test";
import assert from "node:assert/strict";
import { compileMiniapp } from "../../server/src/compile.mjs";

const COMPONENT = `import { Text, View } from "react-native";
export default function Clock() {
  const label = (n: number) => (n < 10 ? "0" + n : String(n));
  return <View style={{ flex: 1 }}><Text>{label(new Date().getHours())}</Text></View>;
}`;

test("normal code compiles, long strings and data included", async () => {
  assert.match(await compileMiniapp(COMPONENT, "a1"), /module\.exports|__export/);
  // A big inline asset (base64): long runs of letters must not look like "nesting" nor be slow.
  const asset = `const IMG = "${"A".repeat(600_000)}";\n` + COMPONENT;
  const t = Date.now();
  assert.match(await compileMiniapp(asset, "a2"), /module\.exports|__export/);
  assert.ok(Date.now() - t < 10_000, `took ${Date.now() - t} ms`);
});

test("crafted source doesn't block the server: the event loop keeps running", async () => {
  let ticks = 0;
  const iv = setInterval(() => ticks++, 50);
  const t = Date.now();
  // The input that made the old check take minutes in the main process.
  await compileMiniapp("export default ()=>null;\n//" + "a".repeat(900_000), "a3").catch(() => {});
  clearInterval(iv);
  const elapsed = Date.now() - t;
  assert.ok(elapsed < 15_000, `took ${elapsed} ms`);
  // At most a few missed ticks: nothing ran for long on the main thread.
  assert.ok(ticks >= Math.floor(elapsed / 50) - 10, `ticks ${ticks} in ${elapsed} ms`);
});

test("deep JSX and long operator chains are refused before esbuild", async () => {
  const n = 100_000;
  const jsx = "export default ()=>(" + "<a>x".repeat(n) + "</a>".repeat(n) + ");";
  await assert.rejects(compileMiniapp(jsx, "a4"), /nested too deeply/);
  await assert.rejects(compileMiniapp("export default ()=>" + "!".repeat(400) + "0;", "a5"), /nested too deeply/);
  await assert.rejects(compileMiniapp("export default " + "a => ".repeat(400) + "0;", "a6"), /nested too deeply/);
  await assert.rejects(compileMiniapp("export default ()=>" + "a ? ".repeat(400) + "0" + " : 0".repeat(400) + ";", "a7"), /nested too deeply/);
});

test("the compile worker does not get the server's settings and secrets", async () => {
  const { workerEnv } = await import("../../server/src/compile.mjs");
  const env = workerEnv({
    PATH: "/usr/bin", HOME: "/home/node", TMPDIR: "/tmp",
    MOSAIPY_SMTP_PASS: "x", MOSAIPY_BASE: "https://hub", SITOWEB_RESEND_API_KEY: "x", RESEND_KEY: "x",
    SOME_SECRET: "x", GITHUB_TOKEN: "x", DB_PASSWORD: "x",
  });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH", "TMPDIR"]);
});
