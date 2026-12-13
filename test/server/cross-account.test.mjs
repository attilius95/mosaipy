// One account can't see or change another's screens, mini apps, reports or keys, even
// knowing their ids. Every query is filtered by account today: this guards against a
// regression.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, keyAccount, fakeScreen } from "./helpers.mjs";

let server;
before(async () => { server = await startServer(); });
after(() => server.stop());

test("account B gets 404 on everything of account A's, and A's things stay as they were", async () => {
  const a = keyAccount(server.base), b = keyAccount(server.base);
  const tablet = fakeScreen(server.base);
  const code = (await tablet.announce()).data.code;
  assert.equal((await a.call("POST", "/screens/pair", { code, name: "A kitchen" })).status, 200);
  const app = await a.call("POST", "/miniapps", { name: "a-app", code: "module.exports=1" });
  assert.equal(app.status, 200, app.text);
  const appId = app.data.miniapp.id;
  assert.equal((await a.call("POST", `/screens/${tablet.id}`, { miniapp: appId, pin: "1234" })).status, 200);
  const report = (await a.call("POST", "/reports")).data.token;
  const keys = (await a.call("GET", "/account")).data.keys || [];
  assert.ok(keys.length, "A lists its keys");
  const keyId = keys[0].id;

  // B has two keys, so that removing a key is not refused for being B's last way in.
  const inv = (await b.call("POST", "/account/invite")).data.code;
  assert.equal((await keyAccount(server.base).call("POST", "/account/join", { code: inv })).status, 200);
  // B's own screen and mini app, to try A's ids against.
  const mine = fakeScreen(server.base);
  assert.equal((await b.call("POST", "/screens/pair", { code: (await mine.announce()).data.code })).status, 200);

  const tries = [
    ["GET", `/screens/${tablet.id}`],
    ["POST", `/screens/${tablet.id}`, { name: "taken" }],
    ["POST", `/screens/${tablet.id}`, { pin: null }],
    ["POST", `/screens/${tablet.id}`, { command: 'message:{"x":1}' }],
    ["DELETE", `/screens/${tablet.id}`],
    ["POST", `/screens/${mine.id}`, { miniapp: appId }],
    ["DELETE", `/miniapps/${appId}`],
    ["GET", `/reports/${report}`],
    ["DELETE", `/account/keys/${keyId}`],
  ];
  for (const [method, path, body] of tries) {
    const r = await b.call(method, path, body);
    assert.equal(r.status, 404, `${method} ${path} ${JSON.stringify(body || "")}: ${r.status} ${r.text}`);
  }
  // Nothing of A's shows in B's lists.
  assert.ok(!JSON.stringify((await b.call("GET", "/screens")).data).includes(tablet.id));
  assert.ok(!JSON.stringify((await b.call("GET", "/miniapps")).data).includes(appId));

  // A's screen is untouched: same name, mini app and PIN, still paired; its key still works.
  const s = (await a.call("GET", `/screens/${tablet.id}`)).data.screen;
  assert.equal(s.name, "A kitchen");
  assert.equal(s.miniapp?.id ?? s.miniapp, appId);
  assert.equal((await a.call("GET", `/reports/${report}`)).status, 200);
  assert.equal(((await a.call("GET", "/account")).data.keys || []).length, keys.length);
  const hb = await tablet.heartbeat();
  assert.equal(hb.status, 200);
  assert.equal(hb.data.pin, "1234");
});
