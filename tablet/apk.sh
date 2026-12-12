#!/usr/bin/env bash
# Builds the installable APK by hand, locally.
#
#   ./apk.sh                                              default server (hub.mosaipy.com)
#   EXPO_PUBLIC_SERVER=http://<computer-ip>:8090 ./apk.sh   to test on the local network
#
# Two ARM architectures come out: arm64 for recent tablets, armeabi-v7a for cheap 32-bit
# ones, which are exactly the kind of tablet that ends up hanging on a wall.
set -euo pipefail
cd "$(dirname "$0")"

export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home}"
export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"
if [ ! -f keys/signing.properties ]; then
  # The Android debug key is public: a tablet running a debug-signed build accepts any
  # "update" signed with it. Only on explicit request, for trying Mosaipy on your own tablets.
  if [ "${MOSAIPY_ALLOW_DEBUG_KEY:-}" != "1" ]; then
    echo "keys/signing.properties is missing. Create your own signing key (see CONTRIBUTING.md),"
    echo "or run with MOSAIPY_ALLOW_DEBUG_KEY=1 to sign with the public Android debug key (testing only)."
    exit 1
  fi
  echo "warning: signed with the public Android debug key: for testing on your own tablets only."
fi

# Pages in a WebView never get the camera or the microphone (see the script).
node ../tools/patch-webview.mjs node_modules
npx expo prebuild -p android --clean --no-install
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
(cd android && ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a,armeabi-v7a --no-daemon -q)

version=$(node -p 'require("./app.json").expo.version')
out="../mosaipy-tablet-$version.apk"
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
  # Exactly the project's release certificate (release-cert.sha256), or the one in MOSAIPY_APK_CERT
  # for a fork with its own key: any other key is refused, not just the debug one.
  expected=$(echo "${MOSAIPY_APK_CERT:-$(cat release-cert.sha256)}" | tr 'A-F' 'a-f' | tr -d ': \n')
  got=$(echo "$certs" | sed -n 's/.*certificate SHA-256 digest: //p' | head -1)
  if [ "$got" != "$expected" ]; then
    echo "error: $out is signed by $got, expected $expected (set MOSAIPY_APK_CERT for your own key)"; rm -f "$out"; exit 1
  fi
fi
echo "signed by: ${signer#*: }"
echo "APK: $(cd .. && pwd)/mosaipy-tablet-$version.apk ($(du -h "$out" | cut -f1))"
echo "server: ${EXPO_PUBLIC_SERVER:-https://hub.mosaipy.com}"
