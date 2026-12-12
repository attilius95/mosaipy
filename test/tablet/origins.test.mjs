// The WebView origin check of the tablet app (tablet/src/origins.ts), compiled on the fly.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../server/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../../tablet/src/origins.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "esm" });
const { originMatcher } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);

const cases = [
  ["https://example.com", "https://example.com/page", true],
  ["https://example.com", "https://example.com.evil.it/", false],
  ["https://example.com", "https://example.com:x@evil.com/", false],
  ["https://*.example.com", "https://a.b.example.com/p", true],
  ["https://*.example.com", "https://example.com", true],
  ["https://*.example.com", "https://evil.com/.example.com", false],
  ["https://*.example.com", "https://evil.com\\.example.com/", false],
  ["https://*.example.com", "https://evil.com%2f.example.com/", false],
  ["https://*", "https://user:pass@x.com/", false],
  ["https://*", "http://x.com/", false],
  ["http://*", "http://192.168.1.4:8080/mjpeg", true],
  ["http://192.168.1.4:8080", "http://192.168.1.4:8080/a", true],
  ["http://192.168.1.4:8080", "http://192.168.1.4:9090/a", false],
  ["https://example.com", "https://example.com:8443/", false],
  ["https://example.com", "https://example.com:443/", true],
  ["http://192.168.1.4", "http://192.168.1.4:8080/", false],
  ["http://192.168.1.4:*", "http://192.168.1.4:8080/", true],
  ["about:blank", "about:blank", true],
  ["*", "https://anything.example/", true],
];

for (const [pattern, url, expected] of cases) {
  test(`${pattern} ${expected ? "allows" : "refuses"} ${url}`, () => {
    assert.equal(originMatcher(pattern)(url), expected);
  });
}
