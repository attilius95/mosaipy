// The mini apps a new account starts with (server/src/starters.mjs).

import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer, keyAccount, client, codeFromLog, wait } from "./helpers.mjs";

test("a new account finds five starter mini apps, in its language, outside the free limit", async () => {
  const s = await startServer({ env: { MOSAIPY_STARTERS: "1", MOSAIPY_FREE_MINIAPPS: "1" } });
  try {
    // By email, in Italian (the language of the sign-in page).
    const req = client(s.base);
    const email = "nuovo@example.com";
    await req("POST", "/auth/code", { body: { email, lang: "it" } });
    const r = await req("POST", "/auth/verify", { body: { email, code: await codeFromLog(s, email), client: "app" } });
    const auth = { authorization: `Bearer ${r.data.token}` };
    let names = [];
    for (let i = 0; i < 100 && names.length < 5; i++) {
      names = ((await req("GET", "/api/miniapps", { headers: auth })).data.miniapps || []).map((m) => m.name);
      if (names.length < 5) await wait(200);
    }
    assert.deepEqual(names.sort(), ["Benvenuto", "Conto alla rovescia", "Meteo", "Mosaico", "Orologio"]);
    // Their bundles are served like any other.
    // A free account still has its own mini app to upload (the starters don't count)...
    const k = keyAccount(s.base);
    await k.call("POST", "/account/email", { email: "k@example.com" });
    await k.call("POST", "/account/email/confirm", { email: "k@example.com", code: await codeFromLog(s, "k@example.com") });
    for (let i = 0; i < 100 && ((await k.call("GET", "/miniapps")).data.miniapps || []).length < 5; i++) await wait(200);
    assert.equal((await k.call("POST", "/miniapps", { name: "mine", code: "a" })).status, 200);
    assert.equal((await k.call("POST", "/miniapps", { name: "mine2", code: "b" })).status, 403);
    // ...and a starter can be deleted.
    const clock = (await k.call("GET", "/miniapps")).data.miniapps.find((m) => m.name === "Clock");
    assert.equal((await k.call("DELETE", `/miniapps/${clock.id}`)).status, 200);
    // A key-only account with only its starters can still join another account.
    const owner = keyAccount(s.base);
    await owner.call("GET", "/account");
    const inv = await owner.call("POST", "/account/invite");
    const joiner = keyAccount(s.base);
    await joiner.call("GET", "/account");
    for (let i = 0; i < 100 && ((await joiner.call("GET", "/miniapps")).data.miniapps || []).length < 5; i++) await wait(200);
    assert.equal((await joiner.call("POST", "/account/join", { code: inv.data.code })).status, 200);
  } finally {
    await s.stop();
  }
});
