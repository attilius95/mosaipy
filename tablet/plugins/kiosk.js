// The kiosk manifest: the main activity also becomes a LAUNCHER (HOME category), so it can
// be chosen as the Home screen and the Home button brings back here.
// `lockTaskMode=if_whitelisted` enters lock task by itself if the tablet is Device Owner.
// Cleartext traffic is allowed: mini apps talk to cameras, printers and other devices on the
// local network, many of which only speak http. The tablet's own server must be https (or on
// the local network), see allowedServer in src/App.tsx.
const { withAndroidManifest } = require("expo/config-plugins");

module.exports = function kiosk(config) {
  return withAndroidManifest(config, (c) => {
    const app = c.modResults.manifest.application[0];
    app.$["android:usesCleartextTraffic"] = "true";
    // No backup (cloud or adb) and, from Android 12, no device-to-device transfer: the mini
    // apps' storage can hold credentials, and the screen's key must stay on this tablet.
    app.$["android:allowBackup"] = "false";
    app.$["android:fullBackupContent"] = "false";
    app.$["android:dataExtractionRules"] = "@xml/mosaipy_data_extraction_rules";

    const main = app.activity.find((a) => a.$["android:name"] === ".MainActivity");
    main.$["android:lockTaskMode"] = "if_whitelisted";
    main.$["android:showWhenLocked"] = "true";
    main.$["android:turnScreenOn"] = "true";

    const hasHome = (main["intent-filter"] || []).some((f) =>
      (f.category || []).some((x) => x.$["android:name"] === "android.intent.category.HOME"),
    );
    if (!hasHome) {
      main["intent-filter"] = main["intent-filter"] || [];
      main["intent-filter"].push({
        action: [{ $: { "android:name": "android.intent.action.MAIN" } }],
        category: [
          { $: { "android:name": "android.intent.category.HOME" } },
          { $: { "android:name": "android.intent.category.DEFAULT" } },
        ],
      });
    }
    // A connected USB device opens the app (and with "always" the permission
    // stays): the mini app receives it as the event {type:"activity", event:"intent"}.
    const hasUsb = (main["intent-filter"] || []).some((f) =>
      (f.action || []).some((x) => x.$["android:name"] === "android.hardware.usb.action.USB_DEVICE_ATTACHED"),
    );
    if (!hasUsb) {
      main["intent-filter"].push({ action: [{ $: { "android:name": "android.hardware.usb.action.USB_DEVICE_ATTACHED" } }] });
      main["meta-data"] = main["meta-data"] || [];
      main["meta-data"].push({
        $: { "android:name": "android.hardware.usb.action.USB_DEVICE_ATTACHED", "android:resource": "@xml/usb_devices" },
      });
    }
    // mosaipy://... links (also from an NFC tag): they reach the mini app as the "intent" event.
    const hasLink = (main["intent-filter"] || []).some((f) => (f.data || []).some((d) => d.$["android:scheme"] === "mosaipy"));
    if (!hasLink) {
      main["intent-filter"].push({
        action: [{ $: { "android:name": "android.intent.action.VIEW" } }],
        category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }, { $: { "android:name": "android.intent.category.BROWSABLE" } }],
        data: [{ $: { "android:scheme": "mosaipy" } }],
      });
      main["intent-filter"].push({
        action: [{ $: { "android:name": "android.nfc.action.NDEF_DISCOVERED" } }],
        category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
        data: [{ $: { "android:scheme": "mosaipy" } }],
      });
    }
    // Televisions (Android TV, Google TV) list only apps with the LEANBACK_LAUNCHER category,
    // and show them with a 320x180 banner. Fire TV lists every installed app.
    app.$["android:banner"] = "@drawable/mosaipy_tv_banner";
    const hasTv = (main["intent-filter"] || []).some((f) =>
      (f.category || []).some((x) => x.$["android:name"] === "android.intent.category.LEANBACK_LAUNCHER"),
    );
    if (!hasTv) {
      main["intent-filter"].push({
        action: [{ $: { "android:name": "android.intent.action.MAIN" } }],
        category: [{ $: { "android:name": "android.intent.category.LEANBACK_LAUNCHER" } }],
      });
    }
    return c;
  });
};
