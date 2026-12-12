// The rate limiter's two maps (server/src/util.mjs): flooding the high-volume one, the one
// checked before signatures, must never wipe out the caps that protect accounts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.MOSAIPY_DATA = mkdtempSync(join(tmpdir(), "mosaipy-test-"));
process.env.MOSAIPY_LOG = "0";
const { overLimit, limiterSize } = await import("../../server/src/util.mjs");

test("a flood of volatile keys never evicts the account caps", () => {
  assert.equal(overLimit("code-email:owner@example.com", 1, 3600), false);
  assert.equal(overLimit("code-email:owner@example.com", 1, 3600), true);
  for (let i = 0; i < 210_000; i++) overLimit(`screen-net:${i}`, 3000, 60, { volatile: true });
  assert.equal(overLimit("code-email:owner@example.com", 1, 3600), true, "the cap is still there");
  assert.ok(limiterSize() <= 200_001 + 10, `size ${limiterSize()}`);
});

test("a whole IPv6 block adds a bounded number of entries to the lasting map", async () => {
  const { overNetLimit } = await import("../../server/src/util.mjs");
  const before = limiterSize();
  let refused = 0;
  // 5,000 different /64s of one /48, one request each.
  for (let i = 0; i < 5000; i++) if (overNetLimit("test-cap", `2001:db8:77:${i.toString(16)}::1`, 20, 60, 3600)) refused++;
  assert.equal(refused, 5000 - 60, "the /48 cap holds");
  assert.ok(limiterSize() - before <= 61, `grew by ${limiterSize() - before}`);
  // One busy /64 doesn't use up its /48: its neighbours still pass.
  for (let i = 0; i < 100; i++) overNetLimit("test-cap2", "2001:db8:88:1::1", 20, 60, 3600);
  assert.equal(overNetLimit("test-cap2", "2001:db8:88:2::1", 20, 60, 3600), false);
  // IPv4 addresses count alone.
  for (let i = 0; i < 20; i++) assert.equal(overNetLimit("test-cap3", "203.0.113.5", 20, 60, 3600), false);
  assert.equal(overNetLimit("test-cap3", "203.0.113.5", 20, 60, 3600), true);
  assert.equal(overNetLimit("test-cap3", "203.0.113.6", 20, 60, 3600), false);
});
