// What the tablet does with the server's word on its pairing (tablet/src/pairing.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../server/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../../tablet/src/pairing.ts", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "ts", format: "esm" });
const { decide } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);

const A = "a".repeat(32), B = "b".repeat(32), ANNA = "1".repeat(32), BRUNO = "2".repeat(32);
const held = { id: A, owner: ANNA };

test("only the pairing that ended wipes the tablet", () => {
  assert.equal(decide(held, true, { paired: false, unpaired: A }), "wipe", "its account removed it");
  // A database brought back from a backup: the server knows the tablet unpaired, or not at all.
  assert.equal(decide(held, true, { paired: false }), "orphan");
  // An older pairing that ended before this one, still in the backup.
  assert.equal(decide(held, true, { paired: false, unpaired: B }), "orphan");
  for (const junk of [null, "", 0, true, {}, [A]]) assert.equal(decide(held, true, { paired: false, unpaired: junk }), "orphan");
});

test("without a pairing held, 'not paired' means what it meant before", () => {
  assert.equal(decide(null, true, { paired: false }), "wipe");
  assert.equal(decide(null, false, { paired: false }), "none", "a tablet waiting to be paired");
  assert.equal(decide(held, false, { paired: false }), "none");
});

test("paired: the id is kept, the same account keeps the data, another one does not get it", () => {
  assert.equal(decide(null, false, { paired: true, pairing: A, owner: ANNA }), "hold");
  assert.equal(decide(held, true, { paired: true, pairing: A, owner: ANNA }), "none");
  assert.equal(decide(held, true, { paired: true, pairing: B, owner: ANNA }), "hold", "paired again by the same account");
  assert.equal(decide(held, true, { paired: true, pairing: B, owner: BRUNO }), "wipe", "paired by another account");
  // A server that sends no ids (older): nothing changes.
  assert.equal(decide(held, true, { paired: true }), "none");
  assert.equal(decide(null, true, { paired: true, pairing: "x", owner: ANNA }), "none");
});
