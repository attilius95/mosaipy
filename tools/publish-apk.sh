#!/usr/bin/env bash
# Publishes an APK on mosaipy.com/apk.
#   ./tools/publish-apk.sh mosaipy-tablet-X.Y.Z.apk            (modern, Android 7.1.1+)
#   ./tools/publish-apk.sh mosaipy-tablet-X.Y.Z-android5.apk   (compat, Android 5 - 7.1.0)
# The file goes in under a temporary name and is then renamed: whoever is downloading at
# that moment does not get half an old APK and half a new one. apk.json keeps both versions.
#
# Deployment paths (they belong to the running deployment, keep them as they are):
#   container "mosaipy", data volume mounted at /data, APKs in /data/apk/
#   (mosaipy.apk, mosaipy-android5.apk, apk.json).
set -euo pipefail
# The server: MOSAIPY_SSH=user@host (where the "mosaipy" container runs).
target="${MOSAIPY_SSH:?set MOSAIPY_SSH=user@host of the server}"
apk="${1:?usage: publish-apk.sh mosaipy-tablet-X.Y.Z[-android5].apk}"
name=$(basename "$apk" .apk)
if [[ "$name" == *-android5 ]]; then dest=mosaipy-android5.apk; flavor=compat; else dest=mosaipy.apk; flavor=modern; fi
version=$(echo "$name" | sed -e 's/^mosaipy-tablet-//' -e 's/-android5$//')
# The version ends up in apk.json and in a command run on the server: only X.Y.Z is accepted.
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "the file name must be mosaipy-tablet-X.Y.Z[-android5].apk"; exit 1; }
# versionCode from the APK manifest: it is what the tablet compares with its own.
BT=/opt/homebrew/share/android-commandlinetools/build-tools/$(ls /opt/homebrew/share/android-commandlinetools/build-tools | sort -V | tail -1)
code=$("$BT/aapt2" dump badging "$apk" | sed -n "s/.*versionCode='\([0-9]*\)'.*/\1/p" | head -1)
[[ "$code" =~ ^[0-9]+$ ]] || { echo "versionCode not found in $apk"; exit 1; }
# Only an APK signed with exactly the release certificate: the project's (tablet/release-cert.sha256),
# or MOSAIPY_APK_CERT for a fork with its own key. Tablets accept updates only from that key.
export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home}"
certs=$("$BT/apksigner" verify --print-certs "$apk" 2>/dev/null || true)
echo "$certs" | grep -q "certificate DN" || { echo "error: $apk is not signed (apksigner)"; exit 1; }
if echo "$certs" | grep -q "CN=Android Debug"; then echo "error: $apk is signed with the Android debug key"; exit 1; fi
expected=$(echo "${MOSAIPY_APK_CERT:-$(cat "$(dirname "$0")/../tablet/release-cert.sha256")}" | tr 'A-F' 'a-f' | tr -d ': \n')
got=$(echo "$certs" | sed -n 's/.*certificate SHA-256 digest: //p' | head -1)
[ "$(echo "$certs" | grep -c "certificate DN")" = "1" ] || { echo "error: $apk has more than one signer"; exit 1; }
if [ -z "$expected" ] || [ "$got" != "$expected" ]; then
  echo "error: $apk is signed by $got, expected $expected"; exit 1
fi
size=$(wc -c < "$apk" | tr -d " ")
sha=$(shasum -a 256 "$apk" | cut -d' ' -f1)
entry=$(printf '{"version":"%s","versionCode":%s,"size":%s,"sha256":"%s"}' "$version" "$code" "$size" "$sha")

# A private temporary folder on the server (mktemp), not a guessable name in /tmp.
remote=$(ssh "$target" "mktemp -d")
[[ "$remote" =~ ^/tmp/tmp\.[A-Za-z0-9]+$ ]] || { echo "unexpected temporary folder on the server: $remote"; exit 1; }
scp -q "$apk" "$target:$remote/$dest"
ssh "$target" "docker cp $remote/$dest mosaipy:/data/apk/$dest.new && rm -rf $remote && docker exec mosaipy mv /data/apk/$dest.new /data/apk/$dest"
# The apk.json entry travels on stdin, never inside the remote command line.
ssh "$target" "docker exec -i mosaipy node -e '
  const fs = require(\"fs\"), f = \"/data/apk/apk.json\";
  let j = {}; try { j = JSON.parse(fs.readFileSync(f, \"utf8\")); } catch {}
  const v = JSON.parse(fs.readFileSync(0, \"utf8\"));
  j = process.argv[1] === \"compat\" ? { ...j, compat: v } : { ...v, compat: j.compat };
  fs.writeFileSync(f, JSON.stringify(j));
' $flavor" <<<"$entry"
curl -s "${MOSAIPY_SERVER:-https://hub.mosaipy.com}/apk.json"; echo
