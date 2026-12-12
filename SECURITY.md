# Security policy

## Reporting a vulnerability

Please **don't open a public issue** for security problems. Report them privately:

- with GitHub's **"Report a vulnerability"** button (Security tab of this repository), or
- by email to **support@mosaipy.com** with "Security" in the subject.

Include what you found, how to reproduce it and the versions involved (server version from
`/health`, tablet app version from the dashboard). We will acknowledge the report within a few
days, keep you updated, and credit you when the fix is released, unless you prefer otherwise.

## Supported versions

Fixes go into the latest server release and the latest tablet APK. The hosted instance
(`hub.mosaipy.com`) is updated first.

## What is in scope

- The server: authentication (email codes, sessions, OAuth 2.1, API keys), request signatures,
  pairing, access control between accounts, the MCP endpoint and the mini app compiler.
- The tablet app: the kiosk lock, the hidden menu and PIN, updates and their verification, and
  anything that lets someone who is **not** the account owner run code on a tablet.

## The trust model (please read before reporting)

A mini app runs with the same permissions as the tablet app, and the `native` bridge reaches
almost all of Android. This is by design: **whoever controls a Mosaipy account controls every
tablet paired to it.** So:

- reports that "a mini app can do X on the tablet" are expected behaviour, not vulnerabilities.
  For example, on a Device Owner tablet `installApk` installs any APK silently, given its
  SHA-256: only Mosaipy's own update is held to Mosaipy's package and signing key;
- anything that lets someone gain control of an account, pair a screen to the wrong account,
  push a mini app or a command to a screen they don't own, or install an APK that wasn't signed
  with the project's key **is** a vulnerability, and a serious one.

The screen's own key (its identity towards the server) is within reach of its mini apps too:
the `native` bridge reaches Java and the app's files, so no place in the app is out of their
reach, and a key the Android keystore won't export would still sign for them. A mini app
pushed by someone who had the account, even briefly, may have copied it and can go on posing
as that screen after you take the account back: receive its PIN, its mini apps and the
messages and commands meant for it. **After an account was taken over: unpair every screen and
pair it again** (unpairing wipes the tablet and makes it a new key; the copied one is left
holding a screen with no account). If an APK could have been installed, factory reset.

Treat the account like the admin password of your tablets: protect the email address it signs
in with, and revoke API keys, command-line keys and sessions you don't use (dashboard → Account,
or `mosaipy keys` / `mosaipy revoke`).

The same goes for the server: **whoever controls the server a tablet talks to controls the
tablet.** The tablet signs its requests, and the signature names the server, so a
request signed for one server is no good on another. That check needs `MOSAIPY_BASE`: without
it the server takes its own name from the request's Host header, which the sender picks. A
tablet pointed at another server also starts over with a new key, and the command line
keeps one key per server, so a relay never holds an identity the real server knows. Mini app bundles are checked against the
hash the server sends, but the server's answers are not signed: a compromised server can push
code. So:

- run your own server over `https`. Plain `http` is accepted only for local network addresses
  (the command line refuses it elsewhere unless `MOSAIPY_ALLOW_HTTP=1`),
  and there someone on the same network can impersonate the server;
- changing the server in the tablet's hidden menu wipes the tablet (mini apps, their data, the
  screen's key), as if it went to a new owner. On a screen not paired yet it takes the PIN or
  the first 30 minutes after setup (counted on the tablet's boot clock too, which a fake time
  server can't move); without network the only change allowed is back to the default server.
  The pairing screen shows a non-default server in red: someone could otherwise point it at a
  relay before the owner pairs it;
- for tablets in public places, or anywhere the account itself is a risk, turn on **signed only**
  for the screen: `mosaipy signed-only <screen> on`, from the command line only (the
  dashboard, the phone app and API keys can't send it). The tablet pins the key of that
  computer and from then on runs only mini apps uploaded (and signed) from it. The signature
  covers the code, the mini app's name and when it was signed: the tablet never runs a version
  of a name older than one it already ran. The command itself is signed for the tablet's own
  key, so it can't be replayed on another screen.
  Someone who takes over the account, or the server, can't push code to it: unpairing it from
  the server wipes the tablet but keeps the pin. The pin goes only with an "off" signed by the
  same key, or from the tablet's hidden menu, by someone standing in front of it (with the
  PIN, if one is set). The first "on" is trusted as it comes: whoever holds a command-line key
  of the account when it is sent decides the publisher. Mini apps deployed by an AI assistant
  over MCP or from the dashboard are not signed, so such a screen doesn't run them.
  Limits: mini apps run in the same JavaScript as the tablet's own code, and can reach its
  native modules. A mini app runs with the tablet's powers: it can change the tablet's
  settings, its server address or its "signed only" key included, and unpairing (which wipes
  what belongs to the account) does not undo that. A tablet that ran a mini app you don't
  trust gets a factory reset. Signed only decides which code runs; it doesn't isolate a signed
  mini app from the rest of the tablet. Locking `fetch` and the request classes at start-up
  (tablet/src/lock.ts) makes tampering with the heartbeat harder, not impossible.

What the whole system rests on, said plainly: the integrity of the **account** (its email, its
sessions, API keys, command-line keys and MCP tokens: any of them can push code to every
tablet), of the **server** and of **TLS** between them. An AI assistant connected over MCP acts
with the account's rights: text a tablet writes (errors, the mini app's status) reaches it as
data, and the tool descriptions say so, but an assistant fooled by a prompt injection can still
do what the account can do. API keys don't expire on their own: revoke the ones you don't use.
A command-line key that joined with an invite has the account's rights on screens and mini
apps, but it can't give an account without email its own email, nor remove the keys that were
there before it, nor delete the account: only the oldest key (and the dashboard, once the
account has an email) can. It can still unpair screens and delete mini apps one by one, like
anyone the account invites: invite only people you trust with them.

A page shown in a mini app's WebView never gets the tablet's camera or microphone (the
library granted them silently; patched at build time by `tools/patch-webview.mjs`).

Pairing from the tablet's own network (same public IPv4, or same IPv6 /64) is immediate by
choice. Pairing from an AI assistant over MCP always asks on the tablet: the request comes from
the assistant's servers, never from the tablet's network. On a shared network (guest Wi-Fi, carrier-grade NAT) whoever sees the code on the screen
can pair it without a tap there: for tablets in such places, turn on "Always ask before pairing"
in the hidden menu, or set `MOSAIPY_PAIRING_CONFIRM=always` on the server.

Handing a tablet to someone else: unpairing wipes what Mosaipy knows about (mini apps, their
data, the WebViews, the apps they installed silently, CA certificates and a proxy set as Device
Owner). The wipe runs in native code at the app's next start, before any JavaScript loads, so
the mini app being removed can't interfere with it. A mini app with full access can change more than that, so for a tablet that leaves your
hands for good, do a factory reset.

A server that loses its database (or gets an older one back from a backup) does not wipe the
tablets: a tablet wipes itself only when the server names the
pairing it holds as ended. Told "not paired" without that, it keeps everything, PIN included,
and shows its pairing code; paired again by the same account it carries on, paired by another
it wipes itself first. The tablet takes the server's word for which account that is.
