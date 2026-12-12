// Sending an email over SMTP, without a library: what Mosaipy sends is a short text and HTML
// message (sign-in codes), so a few commands are enough, and a server you run yourself can use
// the mailbox it already has (MOSAIPY_SMTP_*), with no outside service.
//
// Port 465: TLS from the first byte. Any other port (587): plain, then STARTTLS, and nothing
// is sent unless the server offers it. The certificate is always checked. AUTH PLAIN.
// The body is base64 (UTF-8): no line can start with a dot or run too long.

import { connect as tcp } from "node:net";
import { connect as tls } from "node:tls";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";

const TIMEOUT_MS = 15_000;

/** The bare address in "Name <a@b>" or "a@b". */
export const addressOf = (s) => (/<([^<>]+)>/.exec(s)?.[1] ?? String(s)).trim();

// Line breaks or anything outside a plain address in a header would let a value add headers
// of its own (or recipients): refused, not cleaned.
const safe = (s) => {
  if (/[\r\n\0]/.test(String(s))) throw new Error("smtp: line break in a header value");
  return String(s);
};
const word = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);
const b64lines = (s) => Buffer.from(s, "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n");

/** The message as sent after DATA (CRLF line ends, ending with the lone dot). */
export function buildMessage({ from, to, subject, text, html }) {
  const boundary = `mosaipy-${randomBytes(12).toString("hex")}`;
  const domain = addressOf(from).split("@")[1] || "localhost";
  const name = /^(.*?)\s*<[^<>]+>$/.exec(from)?.[1]?.replace(/^"|"$/g, "");
  const headers = [
    `From: ${name ? `${word(safe(name))} <${safe(addressOf(from))}>` : safe(addressOf(from))}`,
    `To: <${safe(to)}>`,
    `Subject: ${word(safe(subject))}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${randomBytes(16).toString("hex")}@${domain}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const parts = [
    `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64lines(text || "")}`,
    html ? `--${boundary}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64lines(html)}` : "",
    `--${boundary}--\r\n`,
  ].join("");
  return `${headers.join("\r\n")}\r\n\r\n${parts}.\r\n`;
}

/**
 * Sends one message. `host`, `port`, `user`, `pass`, `from` ("Name <a@b>"), `to` (a bare
 * address). `ca`: extra trusted certificates, `tlsFromStart`: TLS from the first byte (by
 * default on port 465 only): both for tests.
 */
export function sendSmtp({ host, port = 465, user, pass, from, to, subject, text, html, ca, tlsFromStart = port === 465 }) {
  if (!/^[^\s@<>]+@[^\s@<>]+$/.test(String(to))) return Promise.reject(new Error("smtp: invalid recipient"));
  const message = buildMessage({ from, to, subject, text, html });
  return new Promise((resolve, reject) => {
    let socket;
    let buffer = "";
    let waiting = null;
    const fail = (e) => { try { socket?.destroy(); } catch {} reject(e instanceof Error ? e : new Error(String(e))); };
    const timer = setTimeout(() => fail(new Error("smtp: timeout")), TIMEOUT_MS);
    const done = (v) => { clearTimeout(timer); resolve(v); };
    // One reply: lines "250-..." until the one "250 ...".
    const onData = (chunk) => {
      buffer += chunk.toString("latin1");
      const m = /(?:^|\r\n)(\d{3}) [^\r\n]*\r\n$/.exec(buffer);
      if (m && waiting) {
        const reply = { code: Number(m[1]), text: buffer };
        buffer = "";
        const w = waiting; waiting = null; w(reply);
      }
    };
    // What already arrived (the greeting can come before anyone waits for it) counts.
    const read = () => new Promise((r) => { waiting = r; onData(Buffer.alloc(0)); });
    const attach = (s) => {
      socket = s;
      s.on("data", onData);
      s.on("error", (e) => { clearTimeout(timer); fail(e); });
    };
    const expect = async (line, ok) => {
      if (line !== null) socket.write(`${line}\r\n`);
      const r = await read();
      if (!ok.includes(r.code)) throw new Error(`smtp: ${line === null ? "greeting" : line.split(" ")[0]} answered ${r.text.trim().slice(0, 200)}`);
      return r;
    };
    const opts = { host, port, servername: host, ca, minVersion: "TLSv1.2" };
    const run = async () => {
      await expect(null, [220]);
      const me = hostname().replace(/[^\w.-]/g, "") || "localhost";
      let ehlo = await expect(`EHLO ${me}`, [250]);
      if (!tlsFromStart) {
        if (!/STARTTLS/i.test(ehlo.text)) throw new Error("smtp: the server offers no STARTTLS: not sending in the clear");
        await expect("STARTTLS", [220]);
        socket.removeListener("data", onData);
        await new Promise((ok, ko) => {
          const t = tls({ ...opts, socket }, ok);
          t.once("error", ko);
          attach(t);
        });
        ehlo = await expect(`EHLO ${me}`, [250]);
      }
      if (user) await expect(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass ?? ""}`, "utf8").toString("base64")}`, [235]);
      await expect(`MAIL FROM:<${safe(addressOf(from))}>`, [250]);
      await expect(`RCPT TO:<${safe(to)}>`, [250, 251]);
      await expect("DATA", [354]);
      await expect(message.replace(/\r\n$/, ""), [250]);
      socket.write("QUIT\r\n");
      socket.end();
      done();
    };
    try {
      if (tlsFromStart) {
        const s = tls(opts);
        attach(s);
      } else {
        attach(tcp({ host, port }));
      }
    } catch (e) { clearTimeout(timer); return fail(e); }
    run().catch((e) => { clearTimeout(timer); fail(e); });
  });
}
