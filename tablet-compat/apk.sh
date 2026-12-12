#!/usr/bin/env bash
# The APK for Android 5.0 to 7.1.0 (React Native 0.72, Expo SDK 49).
#
# The code is the one in ../tablet: it is copied here (src, assets, plugins, the kiosk's
# Kotlin) and built with the old toolchain. Only what differs lives in this folder:
# package.json, app.json, the module's build.gradle for SDK 49 and the root certificates
# (Certificates.kt lives in ../tablet). A change to the screen is made in ../tablet, then
# both APKs are built.
set -euo pipefail
cd "$(dirname "$0")"
S=../tablet

export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home}"
export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"
if [ ! -f $S/keys/signing.properties ]; then
  # The Android debug key is public: a tablet running a debug-signed build accepts any
  # "update" signed with it. Only on explicit request, for trying Mosaipy on your own tablets.
  if [ "${MOSAIPY_ALLOW_DEBUG_KEY:-}" != "1" ]; then
    echo "$S/keys/signing.properties is missing. Create your own signing key (see CONTRIBUTING.md),"
    echo "or run with MOSAIPY_ALLOW_DEBUG_KEY=1 to sign with the public Android debug key (testing only)."
    exit 1
  fi
  echo "warning: signed with the public Android debug key: for testing on your own tablets only."
fi

rsync -a --delete $S/src/ src/
rsync -a --delete $S/assets/ assets/
cp $S/plugins/kiosk.js plugins/kiosk.js
# Same signing key as the modern APK: it's the same package, and Android accepts an update
# only if the signature matches.
sed 's#rootProject.file("../keys/signing.properties")#rootProject.file("../../tablet/keys/signing.properties")#' $S/plugins/signing.js > plugins/signing.js
K=modules/kiosk/android/src/main
# All the Kotlin.
rsync -a --delete $S/$K/java/ $K/java/
cp $S/$K/AndroidManifest.xml $K/
# The module's JS interface: identical, only where requireNativeModule is imported from changes.
# Expo 49 calls requireNativeView "requireNativeViewManager", and exports it from expo-modules-core.
sed -e 's/} from "expo";/} from "expo-modules-core";/' -e 's/requireNativeView\([,( ]\)/requireNativeViewManager\1/g' $S/modules/kiosk/index.ts > modules/kiosk/index.ts
mkdir -p $K/res/xml && rsync -a --delete $S/$K/res/xml/ $K/res/xml/
mkdir -p $K/res/values && rsync -a --delete $S/$K/res/values/ $K/res/values/
mkdir -p $K/res/drawable-xhdpi && rsync -a --delete $S/$K/res/drawable-xhdpi/ $K/res/drawable-xhdpi/
# The permissions are the modern APK's: taken from there, never copied by hand.
node -e '
  const fs = require("fs");
  const m = JSON.parse(fs.readFileSync("../tablet/app.json", "utf8"));
  const c = JSON.parse(fs.readFileSync("app.json", "utf8"));
  c.expo.android.permissions = m.expo.android.permissions;
  fs.writeFileSync("app.json", JSON.stringify(c, null, 2) + "\n");
'

# Pages in a WebView never get the camera or the microphone (see the script).
node ../tools/patch-webview.mjs node_modules
npx expo prebuild -p android --clean --no-install
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
(cd android && ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a,armeabi-v7a --no-daemon -q)

version=$(node -p 'require("./app.json").expo.version')
out="../mosaipy-tablet-$version-android5.apk"
cp android/app/build/outputs/apk/release/app-release.apk "$out"

# The signature check: a release must not come out signed with the public Android debug key
# (for example if plugins/signing.js stopped matching the generated build.gradle).
BT="$ANDROID_HOME/build-tools/$(ls "$ANDROID_HOME/build-tools" | sort -V | tail -1)"
certs=$("$BT/apksigner" verify --print-certs "$out" 2>/dev/null || true)
signer=$(echo "$certs" | grep -m1 "certificate DN" || true)
if [ -z "$signer" ]; then echo "error: could not verify the signature of $out"; rm -f "$out"; exit 1; fi
if echo "$signer" | grep -q "CN=Android Debug"; then
  if [ "${MOSAIPY_ALLOW_DEBUG_KEY:-}" != "1" ]; then echo "error: $out is signed with the Android debug key"; rm -f "$out"; exit 1; fi
else
  # Exactly the project's release certificate ($S/release-cert.sha256), or the one in MOSAIPY_APK_CERT
  # for a fork with its own key: any other key is refused, not just the debug one.
  expected=$(echo "${MOSAIPY_APK_CERT:-$(cat $S/release-cert.sha256)}" | tr 'A-F' 'a-f' | tr -d ': \n')
  got=$(echo "$certs" | sed -n 's/.*certificate SHA-256 digest: //p' | head -1)
  if [ "$got" != "$expected" ]; then
    echo "error: $out is signed by $got, expected $expected (set MOSAIPY_APK_CERT for your own key)"; rm -f "$out"; exit 1
  fi
fi
echo "signed by: ${signer#*: }"
echo "APK: $(cd .. && pwd)/mosaipy-tablet-$version-android5.apk ($(du -h "$out" | cut -f1))"
