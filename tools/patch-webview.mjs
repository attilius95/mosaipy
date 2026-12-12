#!/usr/bin/env node
// Run by tablet/apk.sh and tablet-compat/apk.sh before the build:
//   node ../tools/patch-webview.mjs node_modules
//
// react-native-webview grants a page's camera and microphone request on its own whenever the
// app holds those Android permissions (and the setup grants them). A page shown in a mini
// app's WebView (or anything it embeds, or a compromised site) could then film and listen to
// the room with no prompt at all. Patched here: a WebView page never gets the camera or the
// microphone. Mini apps use the camera through Mosaipy's own APIs.
//
// Second patch: the allowlist of a WebView (originWhitelist, decided in JavaScript) is asked
// synchronously, with 250 ms to answer. The library then let the page go anywhere ("defaulting
// to allow loading"): a page could escape the allowlist just by navigating while the JS thread
// is busy. Patched: no answer in time, or interrupted, means not loaded.
//
// Idempotent, and it stops the build if the library code is not what it expects.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const modules = process.argv[2] || "node_modules";
const file = join(modules, "react-native-webview/android/src/main/java/com/reactnativecommunity/webview/RNCWebChromeClient.java");
const MARK = "// Mosaipy: no camera or microphone for pages";
const ANCHOR = /public void onPermissionRequest\(final PermissionRequest request\) \{\n/;

patchTimeout(join(modules, "react-native-webview/android/src/main/java/com/reactnativecommunity/webview/RNCWebViewClient.java"));

function patchTimeout(path) {
  const mark = "// Mosaipy: no answer in time = not loaded";
  let code = readFileSync(path, "utf8");
  if (code.includes(mark)) return console.log("webview: navigation timeout already patched");
  const timeout = /(defaulting to allow loading\."\);\n\s*RNCWebViewModuleImpl\.shouldOverrideUrlLoadingLock\.removeLock\(lockIdentifier\);\n\s*)return false;/;
  const interrupted = /(shouldOverrideUrlLoading was interrupted while waiting for result\.", e\);\n\s*RNCWebViewModuleImpl\.shouldOverrideUrlLoadingLock\.removeLock\(lockIdentifier\);\n\s*)return false;/;
  if (!timeout.test(code) || !interrupted.test(code)) {
    console.error(`webview: shouldOverrideUrlLoading timeout not found in ${path}: check the patch before building`);
    process.exit(1);
  }
  code = code.replace(timeout, `$1return true; ${mark}`).replace(interrupted, `$1return true; ${mark}`);
  writeFileSync(path, code);
  console.log("webview: a navigation not decided in time is blocked");
}

let src = readFileSync(file, "utf8");
if (src.includes(MARK)) {
  console.log("webview: already patched");
} else {
  if (!ANCHOR.test(src)) {
    console.error(`webview: onPermissionRequest not found in ${file}: check the patch before building`);
    process.exit(1);
  }
  src = src.replace(ANCHOR, (m) => `${m}        ${MARK}
        for (String r : request.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r) || PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) {
                request.deny();
                return;
            }
        }
`);
  writeFileSync(file, src);
  console.log("webview: camera and microphone denied to pages");
}
