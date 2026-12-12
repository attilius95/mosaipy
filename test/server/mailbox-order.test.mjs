// One mailbox, one free allowance, whatever the order: accounts opened with a key before
// the email exists can't each be linked to an alias of the same mailbox afterwards.

import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer, keyAccount, codeFromLog } from "./helpers.mjs";

test("key accounts opened first and linked to aliases later share one mailbox", async () => {
  const s = await startServer({ env: { MOSAIPY_SIGNUPS: "open", MOSAIPY_FREE_MINIAPPS: "1" } });
  try {
    // Four accounts, opened oldest first.
    const accounts = [];
    for (let i = 0; i < 4; i++) {
      const k = keyAccount(s.base);
      await k.call("GET", "/miniapps");
      accounts.push(k);
    }
    // Linked to aliases of one mailbox from the newest to the oldest.
    const aliases = ["box+d@example.com", "box+c@example.com", "box+b@example.com", "box@example.com"];
    let linked = 0;
    let withMiniapp = 0;
    for (let i = 3; i >= 0; i--) {
      const k = accounts[i];
      const email = aliases[3 - i];
      const asked = await k.call("POST", "/account/email", { email });
      if (asked.status === 200) {
        const done = await k.call("POST", "/account/email/confirm", { email, code: await codeFromLog(s, email) });
        if (done.status === 200) linked++;
      } else {
        assert.equal(asked.status, 409, asked.text);
        assert.match(asked.data.error, /mailbox/);
      }
      if ((await k.call("POST", "/miniapps", { name: "m", code: "x" })).status === 200) withMiniapp++;
    }
    assert.equal(linked, 1, "only the first alias is linked");
    assert.equal(withMiniapp, 1, "one mailbox, one mini app");
    // Another mailbox is another person.
    const other = keyAccount(s.base);
    assert.equal((await other.call("POST", "/account/email", { email: "boxer@example.com" })).status, 200);
    assert.equal((await other.call("POST", "/account/email/confirm", { email: "boxer@example.com", code: await codeFromLog(s, "boxer@example.com") })).status, 200);
    assert.equal((await other.call("POST", "/miniapps", { name: "m", code: "x" })).status, 200);
  } finally {
    await s.stop();
  }
});
