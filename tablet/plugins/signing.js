// The APK signature: our own key (keys/release.jks, outside git), not the debug key shared
// by every Expo project. It matters for updates: Android installs a new version over the old
// one only if the signature is the same. Losing this key = uninstalling and re-pairing every
// tablet. Keep it somewhere safe, with a copy.
// Without keys/signing.properties (a fresh clone) the release build keeps Android's debug key:
// fine to try Mosaipy on your own tablets, but those APKs can't update ones signed by another key.
const { existsSync } = require("fs");
const { join } = require("path");
const { withAppBuildGradle } = require("expo/config-plugins");

module.exports = function signing(config) {
  return withAppBuildGradle(config, (c) => {
    // tablet/keys, also when this plugin runs from tablet-compat (which shares the key).
    const root = c.modRequest.projectRoot;
    const keys = [join(root, "keys", "signing.properties"), join(root, "..", "tablet", "keys", "signing.properties")];
    if (!keys.some((f) => existsSync(f))) return c;
    let g = c.modResults.contents;
    if (g.includes("signingConfigs.mosaipyRelease")) return c;
    g = g.replace(
      /signingConfigs \{/,
      `signingConfigs {
        mosaipyRelease {
            def p = new Properties()
            def f = rootProject.file("../keys/signing.properties")
            if (f.exists()) { f.withInputStream { p.load(it) } }
            storeFile p.getProperty("MOSAIPY_SIGNING_FILE") ? file(p.getProperty("MOSAIPY_SIGNING_FILE")) : null
            storePassword p.getProperty("MOSAIPY_SIGNING_PASSWORD")
            keyAlias p.getProperty("MOSAIPY_SIGNING_ALIAS")
            keyPassword p.getProperty("MOSAIPY_SIGNING_PASSWORD")
        }`,
    );
    // Only the release block: the debug one stays as it is.
    g = g.replace(/(release \{[\s\S]*?)signingConfig signingConfigs\.debug/, "$1signingConfig signingConfigs.mosaipyRelease");
    c.modResults.contents = g;
    return c;
  });
};
