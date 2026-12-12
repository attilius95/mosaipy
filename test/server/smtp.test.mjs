// The SMTP client (server/src/smtp.mjs) against a small fake server, over TLS on port 465
// style and STARTTLS: what it sends, and that it refuses what it should.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as tcpServer } from "node:net";
import { createServer as tlsServer, TLSSocket } from "node:tls";
import { sendSmtp, buildMessage } from "../../server/src/smtp.mjs";

let dir, key, cert;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "mosaipy-smtp-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore" });
  key = readFileSync(join(dir, "k.pem"));
  cert = readFileSync(join(dir, "c.pem"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** A fake SMTP session on `socket`: records the commands and the message. */
function session(socket, got, { starttls = false, upgrade, greet = true } = {}) {
  let inData = false, data = "";
  // After STARTTLS a server doesn't greet again: the client goes on with EHLO.
  if (greet) socket.write("220 fake ESMTP\r\n");
  let buf = "";
  const onData = (c) => {
    buf += c.toString();
    let i;
    while ((i = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (inData) {
        if (line === ".") { inData = false; got.message = data; socket.write("250 queued\r\n"); } else data += line + "\r\n";
        continue;
      }
      got.commands.push(line);
      if (/^EHLO/.test(line)) socket.write(`250-fake\r\n${starttls ? "250-STARTTLS\r\n" : ""}250 AUTH PLAIN\r\n`);
      else if (line === "STARTTLS") { socket.write("220 go\r\n"); socket.removeListener("data", onData); upgrade(); return; }
      else if (/^AUTH PLAIN /.test(line)) socket.write(Buffer.from(line.slice(11), "base64").toString() === "\0noreply@example.com\0pw" ? "235 ok\r\n" : "535 no\r\n");
      else if (/^(MAIL|RCPT)/.test(line)) socket.write("250 ok\r\n");
      else if (line === "DATA") { inData = true; socket.write("354 go\r\n"); }
      else if (line === "QUIT") { socket.write("221 bye\r\n"); socket.end(); }
    }
  };
  socket.on("data", onData);
}

const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const mail = { host: "localhost", user: "noreply@example.com", pass: "pw", from: "Mosaipy <noreply@example.com>", to: "you@example.org", subject: "Il tuo codice è 1234 5678", text: "Codice: 1234 5678\n.\nfine", html: "<p>1234 5678</p>" };

test("implicit TLS session end to end", async () => {
  const got = { commands: [] };
  const srv = tlsServer({ key, cert }, (s) => session(s, got));
  const port = await listen(srv);
  try {
    await sendSmtp({ ...mail, port, ca: cert, tlsFromStart: true });
    // QUIT goes last and isn't waited for: only what comes before it.
    assert.deepEqual(got.commands.map((c) => c.split(" ")[0]).slice(0, 5), ["EHLO", "AUTH", "MAIL", "RCPT", "DATA"]);
    assert.equal(got.commands[2], "MAIL FROM:<noreply@example.com>");
    assert.equal(got.commands[3], "RCPT TO:<you@example.org>");
    assert.match(got.message, /^Subject: =\?UTF-8\?B\?/m);
    assert.match(got.message, /^From: Mosaipy <noreply@example.com>/m);
    // The body is base64: a line with a lone dot in the text can't end the message early.
    const text = /Content-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/.exec(got.message)[1];
    assert.equal(Buffer.from(text.replace(/\r\n/g, ""), "base64").toString(), mail.text);
  } finally { srv.close(); }
});

test("STARTTLS: upgraded before AUTH, and refused if the server doesn't offer it", async () => {
  const got = { commands: [] };
  const srv = tcpServer((plain) => session(plain, got, {
    starttls: true,
    upgrade: () => {
      const t = new TLSSocket(plain, { isServer: true, key, cert });
      session(t, got, { greet: false });
    },
  }));
  const port = await listen(srv);
  try {
    await sendSmtp({ ...mail, port, ca: cert });
    const names = got.commands.map((c) => c.split(" ")[0]);
    assert.ok(names.indexOf("STARTTLS") < names.indexOf("AUTH"), names.join(","));
  } finally { srv.close(); }

  const got2 = { commands: [] };
  const srv2 = tcpServer((plain) => session(plain, got2));
  const port2 = await listen(srv2);
  try {
    await assert.rejects(sendSmtp({ ...mail, port: port2, ca: cert }), /no STARTTLS/);
    assert.ok(!got2.commands.some((c) => /^AUTH/.test(c)), "no password in the clear");
  } finally { srv2.close(); }
});

test("a certificate that doesn't check out is refused", async () => {
  const got = { commands: [] };
  const srv = tlsServer({ key, cert }, (s) => session(s, got));
  const port = await listen(srv);
  try {
    await assert.rejects(sendSmtp({ ...mail, port, tlsFromStart: true }));
    assert.equal(got.commands.length, 0);
  } finally { srv.close(); }
});

test("line breaks in a header value are refused (no header injection)", () => {
  assert.throws(() => buildMessage({ ...mail, subject: "hi\r\nBcc: x@evil.com" }), /line break/);
  return assert.rejects(sendSmtp({ ...mail, to: "a@b.c\r\nRCPT TO:<x@evil.com>" }), /invalid recipient/);
});
