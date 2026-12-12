# Contributing to Mosaipy

Thanks for helping. Bug reports, mini apps, translations and fixes are all welcome.

Many features don't need a change to the tablet app at all: the `mosaipy` module (see
`miniapps/mosaipy.d.ts`) reaches most of Android through the native bridge. If you can, try a
mini app first.

## The repository

| Folder | What | Language / tools |
|---|---|---|
| `server/` | API, dashboard, sign-in, OAuth, MCP | Node ≥ 22.13, SQLite (`node:sqlite`), no framework |
| `tablet/` | the kiosk app, Android 7.1.1+ | Expo SDK 57, React Native 0.86, Kotlin module in `modules/kiosk` |
| `tablet-compat/` | the same app for Android 5.0–7.1.0 | Expo SDK 49, React Native 0.72 |
| `miniapps/` | mini app API (`mosaipy.d.ts`) and examples | TSX, compiled with esbuild |
| `tools/` | command line (`mosaipy.mjs`), APK publishing | Node |
| `test/server/` | server tests | `node --test` |

**`tablet-compat/` has no sources of its own.** `tablet-compat/apk.sh` copies `src/`,
`assets/`, the plugins and the Kotlin code from `tablet/` before building, so after a fresh
clone that folder looks almost empty. That is expected. Always change the code in `tablet/`;
only the files that differ for the old toolchain live in `tablet-compat/` (`package.json`,
`app.json`, the module's `build.gradle`, root certificates).

## Server

```bash
cd server && npm install
MOSAIPY_EMAIL_CONSOLE=1 node --disable-warning=ExperimentalWarning src/server.mjs   # http://localhost:8090
```

With `MOSAIPY_EMAIL_CONSOLE=1` the sign-in codes are printed in the log instead of being emailed.
Run the tests from the repository root:

```bash
node --test test/server/*.test.mjs
```

## Tablet app

You need JDK 17 and the Android SDK (`brew install openjdk@17`, `brew install --cask android-commandlinetools`).

```bash
cd tablet && npm install
npx tsc --noEmit                                         # typecheck
EXPO_PUBLIC_SERVER=http://<your-computer-ip>:8090 ./apk.sh  # APK pointing at your local server
(cd ../tablet-compat && npm install && ./apk.sh)         # the Android 5 build
```

The APK needs a signing key. Create your own once and keep an offline copy (losing it means
installed tablets can't update any more):

```bash
mkdir -p tablet/keys
keytool -genkeypair -v -keystore tablet/keys/release.jks -alias mosaipy -keyalg RSA -keysize 4096 -validity 36500
printf "MOSAIPY_SIGNING_FILE=$PWD/tablet/keys/release.jks\nMOSAIPY_SIGNING_ALIAS=mosaipy\nMOSAIPY_SIGNING_PASSWORD=YOUR_PASSWORD\n" > tablet/keys/signing.properties
```

`tablet/keys/` is ignored by git. The build and `tools/publish-apk.sh` accept only the
certificate in `tablet/release-cert.sha256` (the project's): with your own key, set
`MOSAIPY_APK_CERT` to its SHA-256 (`keytool -list -v -keystore tablet/keys/release.jks`).
Just to try a build, `MOSAIPY_ALLOW_DEBUG_KEY=1 ./apk.sh` signs
with the public Android debug key instead: never put such an APK on a tablet you care about,
because anyone can sign an "update" for it.

Code in `tablet/src` also runs on Hermes from React Native 0.72: no `TextEncoder`,
`structuredClone`, `Array.prototype.at` and similar recent APIs. Build both APKs when you touch
it.

## Mini apps

```bash
cd miniapps && npm install
node tools/mosaipy.mjs upload miniapps/clock      # from the repository root
```

Mini apps are compiled to ES2016 so they run on both APKs. They may import only what the tablet
provides (`react`, `react-native`, `mosaipy`, …): see the README.

## Things that must not change

Once tablets are in use, a few names have to stay as they are:

- the Android package `com.mosaipy.tablet` and the component classes declared in
  `tablet/modules/kiosk/android/src/main/AndroidManifest.xml` (`KioskAdmin` and the two
  services): renaming them breaks updates and Device Owner on installed tablets;
- the keys the tablet app stores its state under (`mosaipy.*` in `tablet/src`), or tablets
  lose their pairing and settings after an update;

## Pull requests

- Keep a pull request to one change, and describe how you tested it.
- `node --test test/server/*.test.mjs` and the tablet typecheck must pass (CI runs both).
- Code, comments and user-facing text are in English first. If you add a user-facing string,
  add it in all five languages (en, it, es, fr, de) or leave the others to fall back to English.
- No new native modules in the APK when the bridge can do the job.

## License of contributions

By contributing you agree that your contribution is licensed like the folder it goes into:
AGPL-3.0-or-later for `server/`, MIT for everything else.
