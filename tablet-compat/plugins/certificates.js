// Calls Certificates.install(this) in MainApplication.onCreate, before any network
// request: see modules/kiosk/android/.../Certificates.kt.
const { withMainApplication } = require("expo/config-plugins");

module.exports = function certificates(config) {
  return withMainApplication(config, (c) => {
    let s = c.modResults.contents;
    if (!s.includes("Certificates.install")) {
      s = s.replace(/super\.onCreate\(\);/, "super.onCreate();\n    expo.modules.kiosk.Certificates.install(this);");
      if (!s.includes("Certificates.install")) throw new Error("MainApplication: super.onCreate() not found");
    }
    c.modResults.contents = s;
    return c;
  });
};
