# Mosaipy

Turn any old Android tablet into a remote-managed screen. Each screen shows a *mini app* (a clock, the weather, a calendar, IP cameras, a menu board, a printer queue…) that you write in React Native and push from anywhere: from the web dashboard, the mobile app, the command line, or your AI assistant through MCP.

Android 5.0 and later are supported, so tablets that nobody uses any more can be put back to work.

![Choosing a mini app in the dashboard: the tablet switches from the clock to the weather](docs/images/switch.gif)

| Part | Folder | What it is |
|---|---|---|
| Tablet app | `tablet/` | The kiosk APK (Expo SDK 57 / React Native 0.86) for Android 7.1.1+. It becomes the Home app, stays full screen, survives reboots and crashes, and runs the mini app it is told to run. |
| Tablet app, compat | `tablet-compat/` | The same code built with React Native 0.72 for Android 5.0–7.1.0, with the modern TLS roots those systems lack. |
| Server | `server/` | Node + SQLite. Accounts, screens, mini apps, the web dashboard (`/account`), sign-in by email code, OAuth 2.1 and the MCP endpoint (`/mcp`). |
| Mini apps | `miniapps/<name>/index.tsx` | One React Native component per folder. The API is typed in `miniapps/mosaipy.d.ts`. |
| Command line | `tools/mosaipy.mjs` | Compiles and uploads mini apps, pairs and manages screens. |
| Tests | `test/server/` | Server tests (`node --test test/server/*.test.mjs`). |

Languages: English first and as fallback, then Italian, Spanish, French and German everywhere (site, dashboard, emails, tablet app, mini apps). The site follows the browser language; the switcher in the footer overrides it and is remembered.

Mosaipy is meant to be self-hosted: the server is one Docker container, and everything in this repository works without us.

If you'd rather not run a server, the instance at `hub.mosaipy.com` is run by the project and opens accounts on request. It saves you the parts that are hard at home: screens reachable from anywhere without opening ports, a public HTTPS address for the MCP connector (Claude and other assistants need one), sign-in emails that arrive, automatic APK updates and backups.

The Mosaipy app for iPhone and Android ([App Store](https://apps.apple.com/app/id6818821445) and [Google Play](https://play.google.com/store/apps/details?id=com.mosaipy.app)) works with any Mosaipy server: it uses `hub.mosaipy.com` by default, and a long press on the logo in the sign-in screen sets your own server. Its source is not part of this repository.

## How it works

1. Install the APK on the tablet (`https://<your-server>/apk` picks the right build from the browser's Android version). On first launch, "Prepare the tablet" walks through permissions, autostart, battery and the Home app.
2. The tablet announces itself to the server with its own Ed25519 key (stored encrypted on the tablet) and shows a QR code and a pairing code (`ABCD-EFGH`). The code changes every minute.
3. Pair it from the dashboard, the mobile app (scan the QR) or `node tools/mosaipy.mjs pair ABCD-EFGH Kitchen`. From another network, type on the tablet the 3-digit number the requester shows.
4. Upload a mini app (`node tools/mosaipy.mjs upload miniapps/weather`) and assign it (`node tools/mosaipy.mjs show kitchen weather`). The tablet picks it up at its next heartbeat (≤ 30 s).
5. Uploading a new version under the same name updates every screen showing it.

## Mini apps

![A tablet showing four mini apps in turn: clock, weather, Christmas tree, advent calendar](docs/images/miniapps.gif)

A folder with an `index.tsx` that default-exports a component:

```tsx
import { Text, View } from "react-native";
import { useNow } from "mosaipy";

export default function Clock() {
  const now = useNow();
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "#000" }}>
      <Text style={{ color: "#fff", fontSize: 80 }}>{now.toLocaleTimeString()}</Text>
    </View>
  );
}
```

It is compiled by esbuild into one CommonJS file targeting ES2016, so it runs on both APKs. A mini app may import only what the tablet provides: `react`, `react-native`, `mosaipy`, `mosaipy/native`, `expo-location`, `expo-battery`, `expo-device`, `react-native-webview`. Pure-JS npm libraries are bundled into the mini app. Everything else in Android is reached through the `native` bridge, never by adding native modules to the APK.

What `mosaipy` offers (see `miniapps/mosaipy.d.ts` for the full, documented contract):

- `native`: a reflection bridge to all of Android: classes, methods, fields, multi-step sequences, listeners on interfaces *and* abstract classes (generated at runtime with dexmaker), synchronous answers from JS, broadcast receivers, background threads, continuous stream reads (sockets, Bluetooth, USB), and loading external `.dex`/`.jar` libraries.
- `network`: full HTTP (Basic/Digest, self-signed certificates, binary), UDP broadcast/multicast, raw TCP/TLS exchanges, a native `WebSocket`, Wi-Fi info, port checks and LAN scans.
- `Video`: RTSP, HTTP (MP4, HLS, DASH), local files and the tablet's own camera. It also offers digital zoom, on-device motion detection, JPEG snapshots and commands by name (`video(name)`). It falls back to software decoders when the hardware ones are exhausted.
- `NativeView`: any Android `View` built through the bridge, inside the React layout.
- `sound`: tones, text-to-speech, file/URL playback, per-stream volume, microphone level.
- Device and storage: `display`, `sensors`, `permissions`, `files`, `storage` (stays on the tablet), `system` (intents, apps, shell, APK install, foreground service, activity results, hardware keys, accessibility).
- Account link: `messages` (receive messages from the account, publish a short status visible in the dashboard), `events`, `apk`, `base64`.
- Hooks: `useNow`, `useScreen`, `useLocation`, `useBattery`.

Every mini app starts clean: when it changes (or is retried after an error) the tablet releases the handles, listeners, sounds, sensors, sockets, timers and views left by the previous one. An error in a mini app never takes the screen down: the error is shown, reported to the account, and the mini app is retried after a minute. Slow work (network, files, the async bridge) runs on its own threads, so the heartbeat never stalls.

Things to know when writing one:

- Stop timers and loops in your `useEffect` cleanups.
- Limits:
  - at most 2000 `setTimeout` and 100 `setInterval` timers active, with a 16 ms minimum interval;
  - unhandled promise rejections don't stop the mini app but are reported to the account.
- Text-to-speech: use full locales (`en-US`). On Android 5 the Pico engine crashes on languages without a country.
- Android 13+ delivers some system broadcasts from other processes (for example `DOWNLOAD_COMPLETE`) only to receivers registered with `exported: true`.
- On Android 5 every camera open leaks two audio sessions in the system until the app restarts (an Android bug).
- Server limits:
  - a bundle is at most 4 MB;
  - an account holds at most 300 mini apps and 200 MB (40 MB until it has an email);
  - an account keeps at most 50 reports, each up to 256 KB.

Examples and tests: `miniapps/examples` exercises real-world cases (ESC/POS printer, webhooks, WebSocket, offline signage, native views, external libraries, speech, account messages). `miniapps/test-base` checks every primitive on Android 5 and 16. Mini apps that import `./report` need a `report.ts`, which is kept out of git: create a report with `node tools/mosaipy.mjs report new` and export its URL.

## Managing your screens

![The web dashboard with two screens online](docs/images/dashboard.png)

- Web dashboard: `https://<your-server>/account`. You sign in with an 8-digit code sent by email; there are no passwords.
- Mobile app: Mosaipy on the [App Store](https://apps.apple.com/app/id6818821445) and [Google Play](https://play.google.com/store/apps/details?id=com.mosaipy.app). To use it with your own server, long-press the logo on the sign-in screen and enter the server's address.
- AI assistants (MCP): add `https://<your-server>/mcp` as a custom connector (for example in Claude) and sign in with your email. The tools let the assistant list and control screens, send messages to mini apps, and write and deploy new mini apps; the server compiles them in a sandbox. Clients that can't do OAuth can use an API key created in the dashboard.
- Command line: `node tools/mosaipy.mjs` (run without arguments for help). The CLI account is an Ed25519 key in `~/.mosaipy/`. Link it to your email with `node tools/mosaipy.mjs email you@example.com` to use the same account in the dashboard.

While a mini app is still being written, the screen can say what is coming (`node tools/mosaipy.mjs coming kitchen "Christmas tree"`); it switches when the mini app is assigned.

![The clock with a "Coming up: Christmas tree" notice, then the tree](docs/images/coming.gif)

## The kiosk

| Level | How | What it does |
|---|---|---|
| Normal | Just the APK | Home app, full screen, always on, reopens after reboots. "Lock" in the hidden menu uses Android's app pinning. |
| Device Owner | Once with adb, on a factory-reset tablet with no Google account | Silent, complete lock: no status bar, no lock screen, no way out. APK updates install silently. |

```bash
adb install mosaipy-tablet.apk
adb shell dpm set-device-owner com.mosaipy.tablet/expo.modules.kiosk.KioskAdmin
```


### Hidden menu

Seven taps within three seconds in the top-left corner (with a TV remote: OK seven times within five seconds, or the menu key three times). If the account set a PIN, the menu asks for it. From there you can reload, lock or unlock, open the Android settings, or change the server. A paired screen without a PIN offers only reload, updates and, when it has lost the network, the Wi-Fi page (so a new Wi-Fi password never needs a factory reset); set a PIN from the account before you put a screen in Device Owner if you want the full menu on site; an unpaired one offers unlock and Android settings only in the 30 minutes after the setup; without network it also offers a Wi-Fi network list of its own (as Device Owner; Android's Wi-Fi settings otherwise) and, if another server is set, a way back to the default one. Changing to another server takes the PIN or those 30 minutes.

### Watchdog

A native thread relaunches the app if JavaScript freezes, slows to a crawl or runs out of memory. After three relaunches in ten minutes the tablet enters *safe mode* and reports it to the account: ten minutes the first time, twice as long each time it happens again within an hour of the end, up to 5 h 20 min. A wipe clears it.

### Updates

The tablet checks `/apk.json` at startup, every 6 hours and on the `update` command. It downloads the newer build of its own family (modern or compat) and verifies its SHA-256. With Device Owner the update installs silently; otherwise Android asks for a tap on "Update".

## Building

You need JDK 17 and the Android SDK (`brew install openjdk@17`, `brew install --cask android-commandlinetools`).

```bash
(cd tablet && ./apk.sh)            # modern APK, default server https://hub.mosaipy.com
(cd tablet-compat && ./apk.sh)     # Android 5+ APK (copies the shared code from tablet/)
EXPO_PUBLIC_SERVER=http://<your-computer-ip>:8090 ./apk.sh   # point a build at a local server
```

Both APKs share the package name and the signing key. The compat `versionCode` is always the modern one minus one. Code in `tablet/src` must not use JavaScript APIs that Hermes 0.72 lacks (`TextEncoder`, `structuredClone`, `Array.prototype.at`…): build both APKs after every change.

### Signing key

The APK is signed with `tablet/keys/release.jks` and `tablet/keys/signing.properties` (keys `MOSAIPY_SIGNING_FILE`, `MOSAIPY_SIGNING_ALIAS`, `MOSAIPY_SIGNING_PASSWORD`). They are kept out of git. A fresh clone has no key: create your own (see [CONTRIBUTING.md](CONTRIBUTING.md)) and keep an offline copy, because losing it means installed tablets can no longer update without being uninstalled. `MOSAIPY_ALLOW_DEBUG_KEY=1` builds with the public Android debug key, for testing only.

## Running the server

```bash
cd server && npm install
node --disable-warning=ExperimentalWarning src/server.mjs     # port 8090, data in ./.data
MOSAIPY_EMAIL_CONSOLE=1 node src/server.mjs                   # local only: sign-in codes go to the log
```

Configuration is all environment variables:

| Variable | Meaning |
|---|---|
| `MOSAIPY_DATA` | Data folder |
| `PORT` | Port to listen on |
| `MOSAIPY_BASE` | Public URL of the dashboard, OAuth and MCP host. Set it on any server reachable by others: request signatures name this host, and without it the server takes the host from the request itself, which the sender chooses. |
| `MOSAIPY_REPO` | Public source repository shown on the home page (GitHub and docs links are hidden while unset) |
| `MOSAIPY_BEHIND_PROXY=1` | Trust the last `X-Forwarded-For`, only on connections from a private or loopback address (your reverse proxy) |
| `MOSAIPY_TRUSTED_PROXY` | Host names or addresses of the reverse proxy, comma-separated (e.g. `traefik`): `X-Forwarded-For` is then believed only from them, not from every private address. Set it when other containers share the proxy's Docker network |
| `MOSAIPY_CLOUDFLARE=1` | The dashboard host is behind Cloudflare: the caller is `CF-Connecting-IP`, believed only when the connection comes from Cloudflare's published address ranges. Without it every caller looks like a Cloudflare edge, and the per-network limits and the immediate pairing from the tablet's own network stop working. Needs `MOSAIPY_BEHIND_PROXY=1` too if a reverse proxy sits between Cloudflare and the server. |
| `MOSAIPY_IDLE_SECONDS` | A connection on which nothing moves for this long is closed (default 60): a download nobody reads doesn't hold it for ever. An answer read slower than 4 KB a second, measured over a minute, is closed as well. |
| `MOSAIPY_OPEN_PER_NETWORK` | Requests being answered at the same moment for one network (an IPv4 address, an IPv6 /48), default 200. Past it the network gets 429 until some finish. Twice as many connections are accepted from one address (not counted for the reverse proxy). |
| `MOSAIPY_SMTP_HOST`, `MOSAIPY_SMTP_PORT`, `MOSAIPY_SMTP_USER`, `MOSAIPY_SMTP_PASS` | Sign-in emails through your own mailbox. Port 465 is TLS from the start; any other (587) needs STARTTLS, and nothing is sent in the clear. The user defaults to the sender's address. Some hosts (Hetzner, for one) block 465 and 25: use 587. |
| `MOSAIPY_EMAILS_PER_HOUR` | Sign-in and confirmation emails the server sends in an hour, all addresses together (default 120). One IPv4 /24 or IPv6 /48 may use a twentieth of it (at least 2); accounts signing in from a network they used before have an allowance of their own, twice as large. |
| `MOSAIPY_RESEND_KEY` | Sign-in emails through Resend instead (used when no SMTP host is set) |
| `MOSAIPY_EMAIL_FROM` | The sender, e.g. `Mosaipy <noreply@example.com>` |
| `MOSAIPY_SIGNUPS` | `open` (default): anyone can open an account. `invite`: existing accounts keep working, new ones only for emails listed in `$MOSAIPY_DATA/allowed-emails.txt` (one per line, read at every sign-up). New CLI keys can only join an account with an invite code. |
| `MOSAIPY_PAIRING_CONFIRM` | `always`: every pairing waits for Accept on the tablet, even from the tablet's own network (tablets in public places, on guest Wi-Fi). Unset: only pairing from another network asks. A single tablet can ask for the same from its hidden menu. |
| `MOSAIPY_MIN_FREE_MB` | Mini app uploads are refused when the data disk has less free space than this (default 500). |
| `MOSAIPY_FREE_MINIAPPS` | A number, unset by default. New accounts (opened from then on, whose email is not in `allowed-emails.txt`) keep at most that many mini apps, and need an email before the first one (keys are free to make); updating one they have always works. Listing an email in `allowed-emails.txt` lifts the limit at once. For a server open to the public. |
| `MOSAIPY_FREE_STORAGE_MB` | With `MOSAIPY_FREE_MINIAPPS`: what all limited free accounts may store together (unset: no cap). Past it, their uploads get 507 until space frees up. |
| `MOSAIPY_STARTERS` | `1` gives a new account five starter mini apps (off by default: on a server with the Studio catalog, accounts add them from Studio). |
| `MOSAIPY_CONTACT` | A `mailto:` or `https:` link: "Request access" on the home page (with `invite`) and the contact on `/privacy` |
| `MOSAIPY_OPERATOR` | Who runs the server, shown on `/privacy` |
| `MOSAIPY_REVIEW_LOGIN` | `email:12345678`: a fixed sign-in code for one address, for App Store and Google Play reviewers. Unset otherwise. |
| `MOSAIPY_IOS_APP_ID`, `MOSAIPY_ANDROID_CERTS` | App links for the management app: `<TeamID>.com.mosaipy.app`, and the SHA-256 fingerprints of its Android signing certificates (comma-separated) |

The `Dockerfile` builds a production image; mount a volume at `/data` (database `mosaipy.db`, mini app bundles, APKs):

```bash
docker build -t mosaipy server
docker run -d -p 127.0.0.1:8090:8090 -v mosaipy-data:/data \
  -e MOSAIPY_BASE=https://screens.example.com -e MOSAIPY_BEHIND_PROXY=1 mosaipy   # behind your HTTPS reverse proxy
```

Keep the `127.0.0.1:` in `-p`. With `MOSAIPY_BEHIND_PROXY=1` the server trusts `X-Forwarded-For` from private
addresses, and a port published on every interface can reach the container through Docker's own private
network: then anyone can fake their address, which skips the per-network limits and the "same network"
pairing rule.

Tests: `node --test test/server/*.test.mjs`.

## Security in short

- Tablets and the CLI sign every request: Ed25519 over method, path, body hash, timestamp and a one-time nonce.
- Pairing codes rotate every minute and are rate-limited per account and per IP. Pairing from a network other than the tablet's waits for a tap on the tablet: the requester sees a 3-digit number that has to be typed on the tablet (a wrong one declines); `MOSAIPY_PAIRING_CONFIRM=always` (or a switch in the tablet's hidden menu) makes every pairing wait.
- A screen can download only the bundle assigned to it.
- People sign in with emailed one-time codes:
  - codes have 8 digits, last 10 minutes and are rate-limited per network;
  - dashboard sessions use an `HttpOnly` `__Host-` cookie plus a CSRF header;
  - creating API keys, invites, OAuth grants or deleting the account requires a fresh code.
- MCP uses OAuth 2.1 with PKCE (S256) and dynamic client registration; refresh tokens rotate.
- Mini apps uploaded through MCP are compiled in a separate process. Compilation is transform-only, so no file access is possible.
- Mini apps run with the same permissions as the tablet app. They are trusted code written by the account owner, not a place for third-party code.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to run the server, build the APKs and send a pull request, and [SECURITY.md](SECURITY.md) to report a vulnerability privately. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

- Server (`server/`): [GNU AGPL v3.0 or later](server/LICENSE). You can run, change and host it freely; if you offer a modified version to others over a network, you share your changes under the same license.
- Everything else (tablet apps, mini app API and examples, command line, tests): [MIT](LICENSE). Mini apps you write are yours, under any license you like.

"Mosaipy" and the Mosaipy logo are the project's name and mark: forks are welcome, under a different name.
