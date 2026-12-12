// Generic examples (not cameras): ESC/POS printer, webhook,
// WebSocket, offline signage, native Android (Toast, vibration, notifications, views),
// external Java library (.dex), speech, storage, callbacks, messages from the account.
// The addresses point to a test server on the computer (10.0.2.2 = the Mac as seen from the
// emulator). Results on screen and in the private report (../test-base/report.ts).
//
// The test server on port 8099 and the somma.dex library are external fixtures, not in this
// repo: their routes (/ultimo-stampa, /ordine), response fields (hex, byte, ricevuto), class
// and method names (mosaipy.esempio.Somma.somma/saluta/chiama, Saluto) and expected strings
// are theirs and are kept exactly as they are.
import { useEffect, useRef, useState } from "react";
import { Image, ScrollView, Text, View } from "react-native";
import { apk, messages, events, files, storage, native, network, sound, Video } from "mosaipy";
import { REPORT_URL } from "../test-base/report";

const HOST = "10.0.2.2";
const WEB = `http://${HOST}:8099`;
// SHA-256 of the test server's somma.dex: the library is loaded only if it matches.
const SOMMA_SHA256 = "";
const CTX = { special: "context" };
const ACT = { special: "activity" };

type Result = { n: string; name: string; ok: boolean; detail: string };

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64(b: number[]) {
  let s = "";
  for (let i = 0; i < b.length; i += 3) {
    const x = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0);
    s += B64[(x >> 18) & 63] + B64[(x >> 12) & 63] + (i + 1 < b.length ? B64[(x >> 6) & 63] : "=") + (i + 2 < b.length ? B64[x & 63] : "=");
  }
  return s;
}
const bytes = (t: string) => t.split("").map((c) => c.charCodeAt(0) & 255);
const hex = (b: number[]) => b.map((x) => (x < 16 ? "0" : "") + x.toString(16)).join("");
const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const err = (e: any) => String((e && e.message) || e);

export default function Examples() {
  const [results, setResults] = useState<Result[]>([]);
  const [media, setMedia] = useState<{ img?: string; video?: string }>({});
  const [videoStates, setVideoStates] = useState("");
  const [imageLoaded, setImageLoaded] = useState("");
  const list = useRef<Result[]>([]);
  const videoRef = useRef("");
  const imgRef = useRef("");

  const mark = (n: string, name: string, ok: boolean, detail: any) => {
    const d = typeof detail === "string" ? detail : JSON.stringify(detail);
    const i = list.current.findIndex((e: Result) => e.n === n);
    const e = { n, name, ok, detail: String(d).slice(0, 600) };
    if (i >= 0) list.current[i] = e; else list.current.push(e);
    setResults([...list.current]);
  };
  const run = async (n: string, name: string, f: () => Promise<{ ok: boolean; d: any }>) => {
    const t0 = Date.now();
    try {
      const r = await Promise.race([f(), wait(30000).then(() => ({ ok: false, d: "timed out (30 s)" }))]);
      mark(n, name, r.ok, (typeof r.d === "string" ? r.d : JSON.stringify(r.d)) + " [" + (Date.now() - t0) + " ms]");
    } catch (e) {
      mark(n, name, false, "EXCEPTION " + err(e));
    }
  };

  // 12. Message from the account -> reply with the heartbeat.
  useEffect(() => messages.listen((d) => {
    messages.publish({ echo: d, examples: list.current.filter((e: Result) => e.ok).length + "/" + list.current.length });
    mark("12", "account message -> mini app -> publish", true, { received: d, published: "echo" });
  }), []);

  useEffect(() => {
    (async () => {
      mark("12", "account message -> mini app -> publish", false, "waiting for `mosaipy message`...");

      // 1. ESC/POS printer on TCP 9100.
      await run("1", "ESC/POS printer (TCP 9100)", async () => {
        const b = [0x1b, 0x40, 0x1b, 0x61, 1, 0x1b, 0x45, 1, ...bytes("MOSAIPY BAR\n"), 0x1b, 0x45, 0,
          0x1b, 0x61, 0, ...bytes("1x Coffee       1,20\n2x Croissant   2,60\n"), 0x1d, 0x21, 0x11, ...bytes("TOT 3,80\n"), 0x1d, 0x21, 0,
          0x0a, 0x0a, 0x1d, 0x56, 0x00];
        const r = await network.exchange({ host: HOST, port: 9100, base64: base64(b), waitMs: 300, ms: 3000 });
        await wait(500);
        const v = await network.http({ url: `${WEB}/ultimo-stampa` });
        const s = JSON.parse(v.text || "{}");
        return { ok: s.hex === hex(b), d: { sent: b.length, receivedByServer: s.byte, identical: s.hex === hex(b), exchange: r } };
      });

      // 2. Order webhook (JSON POST).
      await run("2", "order webhook (network.http POST JSON)", async () => {
        const order = { table: 7, lines: [{ item: "Pizza", qty: 2 }, { item: "Beer", qty: 2 }], note: "no onion", ts: Date.now() };
        const r = await network.http({ url: `${WEB}/ordine`, method: "POST", type: "application/json", text: JSON.stringify(order) });
        const j = JSON.parse(r.text || "{}");
        return { ok: r.status === 201 && j.ricevuto === true, d: { status: r.status, response: j, ms: r.ms } };
      });

      // 3. WebSocket (React Native's global one).
      await run("3", "WebSocket (RN global) echo", () => new Promise((ok) => {
        const t0 = Date.now();
        const ws = new WebSocket(`ws://${HOST}:8099/ws`);
        const done = (x: { ok: boolean; d: any }) => { try { ws.close(); } catch (e) {} ok(x); };
        ws.onopen = () => ws.send("ping-42");
        ws.onmessage = (m: any) => done({ ok: m.data === "eco:ping-42", d: { received: m.data, ms: Date.now() - t0 } });
        ws.onerror = (e: any) => done({ ok: false, d: "error " + (e && e.message) });
        setTimeout(() => done({ ok: false, d: "no reply in 8 s" }), 8000);
      }));

      // 4. Offline signage: download, then show from the local files.
      await run("4", "offline: download image+mp4 and show from file", async () => {
        const t0 = Date.now();
        const steps: string[] = [];
        const step = (s: string) => { steps.push(s + "@" + (Date.now() - t0)); mark("4", "offline: download image+mp4 and show from file", false, "running " + steps.join(" ")); };
        const a = await files.download(`${WEB}/cartello.png`, "signage/sign.png");
        step("png");
        const b = await files.download(`${WEB}/clip.mp4`, "signage/clip.mp4");
        step("mp4");
        const listing = files.list("signage").map((x) => x.name + ":" + x.bytes);
        setMedia({ img: "file://" + files.path("signage/sign.png"), video: files.path("signage/clip.mp4") });
        step("show");
        const until = Date.now() + 12000;
        while (Date.now() < until && !(videoRef.current.indexOf("live") >= 0 && imgRef.current)) await wait(300);
        step("seen");
        const ok = a.ok && b.ok && videoRef.current.indexOf("live") >= 0 && imgRef.current.indexOf("ok") === 0;
        return { ok, d: { png: a.ok ? a.bytes : a.error, mp4: b.ok ? b.bytes : b.error, files: listing, video: videoRef.current.trim().slice(0, 60), image: imgRef.current, times: steps } };
      });

      // 5. Native Android through the bridge.
      await run("5a", "Toast (javaUi)", async () => {
        const r = await native.javaUi({ op: "sequence", steps: [
          { op: "static", class: "android.widget.Toast", name: "makeText", args: [CTX, "Hello from the mini app (native Toast)", 1] },
          { op: "method", object: { $: 0 }, name: "show" },
        ] });
        return { ok: r[0] && r[0].class === "android.widget.Toast", d: r[0] && r[0].class };
      });
      await run("5b", "Vibrator", async () => {
        const v = native.method("context", "getSystemService", "vibrator");
        const has = native.method(v, "hasVibrator");
        native.method(v, "vibrate", native.typed("long", 300));
        return { ok: !!v, d: { class: v.class, hasVibrator: has, vibrate: "called without errors" } };
      });
      await run("5c", "notification (NotificationManager)", async () => {
        const icon = native.get("android.R$drawable", "ic_dialog_info");
        const b = native.new("android.app.Notification$Builder", CTX);
        native.method(b, "setSmallIcon", icon);
        native.method(b, "setContentTitle", "Mosaipy examples");
        native.method(b, "setContentText", "Notification created by a mini app");
        const n = native.method(b, "build");
        const nm = native.method("context", "getSystemService", "notification");
        native.method(nm, "notify", 4242, n);
        return { ok: true, d: { notificationManager: nm.class, notification: n.text.slice(0, 120), id: 4242 } };
      });
      await run("5d", "AudioManager", async () => {
        const am = native.method("context", "getSystemService", "audio");
        const d = { mode: native.method(am, "getMode"), ringer: native.method(am, "getRingerMode"), musicVolume: native.method(am, "getStreamVolume", 3),
          musicMax: native.method(am, "getStreamMaxVolume", 3), musicActive: native.method(am, "isMusicActive"), speaker: native.method(am, "isSpeakerphoneOn") };
        return { ok: typeof d.musicMax === "number", d };
      });
      await run("5e", "BluetoothAdapter.getDefaultAdapter", async () => {
        const bt = native.static("android.bluetooth.BluetoothAdapter", "getDefaultAdapter");
        if (!bt) return { ok: true, d: "null: this device has no Bluetooth (call succeeded)" };
        return { ok: true, d: { enabled: native.method(bt, "isEnabled"), name: native.method(bt, "getName"), state: native.method(bt, "getState") } };
      });
      await run("5f", "NfcAdapter.getDefaultAdapter", async () => {
        const nfc = native.static("android.nfc.NfcAdapter", "getDefaultAdapter", CTX);
        return { ok: true, d: nfc ? { enabled: native.method(nfc, "isEnabled") } : "null: no NFC (call succeeded)" };
      });
      await run("5g", "UsbManager.getDeviceList", async () => {
        const um = native.method("context", "getSystemService", "usb");
        const l = native.method(um, "getDeviceList");
        const v = native.values(l);
        return { ok: !!um, d: { usbManager: um && um.class, devices: Object.keys(v || {}).length, list: v } };
      });
      await run("5h", "ConsumerIrManager", async () => {
        const ir = native.method("context", "getSystemService", "consumer_ir");
        return { ok: true, d: ir ? { class: ir.class, emitter: native.method(ir, "hasIrEmitter") } : "null: no IR service" };
      });
      await run("5i", "PackageManager features", async () => {
        const pm = native.method("context", "getPackageManager");
        const fi = native.method(pm, "getSystemAvailableFeatures");
        const all = (native.values(fi) || []).map((x: any) => {
          if (!x) return "(gles)";
          const name = native.get(x, "name");
          native.release(x);
          return name || "(gles)";
        });
        const key: Record<string, boolean> = {};
        ["android.hardware.bluetooth", "android.hardware.bluetooth_le", "android.hardware.nfc", "android.hardware.usb.host", "android.hardware.consumerir",
          "android.hardware.camera", "android.hardware.microphone", "android.hardware.wifi", "android.hardware.telephony", "android.software.app_widgets"]
          .forEach((f) => { key[f.replace("android.hardware.", "")] = native.method(pm, "hasSystemFeature", f); });
        return { ok: all.length > 0, d: { total: all.length, key, list: all.join(",").replace(/android\.(hardware|software)\./g, "") } };
      });

      // 6. A native view on top of the mini app (addContentView), then removed.
      await run("6", "native view (TextView+ProgressBar) addContentView", async () => {
        const r = await native.javaUi({ op: "sequence", steps: [
          { op: "new", class: "android.widget.LinearLayout", args: [ACT] },
          { op: "new", class: "android.widget.TextView", args: [ACT] },
          { op: "method", object: { $: 1 }, name: "setText", args: ["Native Android view (TextView) added by the mini app"] },
          { op: "method", object: { $: 1 }, name: "setTextColor", args: [-1] },
          { op: "method", object: { $: 1 }, name: "setTextSize", args: [native.typed("float", 20)] },
          { op: "new", class: "android.widget.ProgressBar", args: [ACT] },
          { op: "method", object: { $: 0 }, name: "addView", args: [{ $: 5 }] },
          { op: "method", object: { $: 0 }, name: "addView", args: [{ $: 1 }] },
          { op: "method", object: { $: 0 }, name: "setBackgroundColor", args: [0xcc2244aa | 0] },
          { op: "method", object: { $: 0 }, name: "setPadding", args: [24, 16, 24, 16] },
          { op: "method", object: { $: 0 }, name: "setGravity", args: [16] },
          { op: "new", class: "android.widget.FrameLayout$LayoutParams", args: [-2, -2] },
          { op: "set", object: { $: 11 }, name: "leftMargin", args: [700] },
          { op: "set", object: { $: 11 }, name: "topMargin", args: [900] },
          { op: "method", object: ACT, name: "addContentView", args: [{ $: 0 }, { $: 11 }] },
        ] });
        const view = r[0];
        await wait(800);
        const measure = await native.javaUi({ op: "sequence", steps: [
          { op: "method", object: view.h, name: "isShown" },
          { op: "method", object: view.h, name: "getWidth" },
          { op: "method", object: view.h, name: "getHeight" },
          { op: "method", object: view.h, name: "getParent" },
        ] });
        // Stays visible 25 s (for the screenshot), then it is removed: result in 6b.
        setTimeout(async () => {
          try {
            await native.javaUi({ op: "method", object: measure[3].h, name: "removeView", args: [{ h: view.h }] });
            const after = await native.javaUi({ op: "method", object: view.h, name: "getParent" });
            mark("6b", "native view removed (removeView)", after === null, { parentAfter: after });
          } catch (e) { mark("6b", "native view removed (removeView)", false, err(e)); }
        }, 25000);
        return { ok: measure[0] === true && measure[1] > 0, d: { shown: measure[0], width: measure[1], height: measure[2], parent: measure[3] && measure[3].class } };
      });

      // 7. External Java library (.dex) loaded with DexClassLoader. Code that runs with the
      // app's rights: never load it without checking its hash (download refuses a file whose
      // SHA-256 differs), all the more over plain http. Copy this pattern, not a bare download.
      await run("7a", "dex: download + DexClassLoader", async () => {
        if (!/^[0-9a-f]{64}$/.test(SOMMA_SHA256)) return { ok: false, d: "set SOMMA_SHA256 to the fixture's hash (shasum -a 256 somma.dex)" };
        const s = await files.download(`${WEB}/somma.dex`, "libraries/somma.dex", SOMMA_SHA256);
        if (!s.ok) return { ok: false, d: s.error };
        const cc = native.method("context", "getCodeCacheDir");
        const optimized = native.method(cc, "getAbsolutePath");
        const parent = native.method("context", "getClassLoader");
        const cl = native.new("dalvik.system.DexClassLoader", s.path, optimized, null, parent);
        (globalThis as any).__dexCl = cl;
        return { ok: !!cl, d: { bytes: s.bytes, loader: cl && cl.class, optimized } };
      });
      const cl = (globalThis as any).__dexCl;
      await run("7b", "dex: static by NAME (expected: not found)", async () => {
        try { const x = native.static("mosaipy.esempio.Somma", "somma", 2, 3); return { ok: false, d: "unexpected: " + x }; }
        catch (e) { return { ok: err(e).indexOf("ClassNotFound") >= 0, d: "limit confirmed: " + err(e) }; }
      });
      await run("7c", "dex: loadClass alone -> handle?", async () => {
        const k = native.method(cl, "loadClass", "mosaipy.esempio.Somma");
        return { ok: true, d: { returned: k, note: "a Class comes back as {classOf}, not a handle: passing it back looks it up by name -> use 'sequence'" } };
      });
      await run("7d", "dex: static method through a sequence (getMethod+invoke)", async () => {
        const r = native.java({ op: "sequence", steps: [
          { op: "method", object: cl.h, name: "loadClass", args: ["mosaipy.esempio.Somma"] },
          { op: "method", object: { $: 0 }, name: "getMethod", args: ["somma", { array: "java.lang.Class", values: [{ classOf: "int" }, { classOf: "int" }] }] },
          { op: "method", object: { $: 1 }, name: "invoke", args: [null, 2, 40] },
        ] });
        return { ok: r[2] === 42, d: { "Somma.somma(2,40)": r[2], method: r[1] && r[1].text } };
      });
      await run("7e", "dex: instance (newInstance) + instance method", async () => {
        const r = native.java({ op: "sequence", steps: [
          { op: "method", object: cl.h, name: "loadClass", args: ["mosaipy.esempio.Somma"] },
          { op: "method", object: { $: 0 }, name: "newInstance" },
        ] });
        const o = r[1];
        const s = native.method(o, "saluta", "Mosaipy");
        // Somma.chiama(Saluto, String): the dex instance passed as the dex's interface.
        const ext = native.java({ op: "sequence", steps: [
          { op: "method", object: cl.h, name: "loadClass", args: ["mosaipy.esempio.Somma"] },
          { op: "method", object: cl.h, name: "loadClass", args: ["mosaipy.esempio.Saluto"] },
          { op: "method", object: { $: 0 }, name: "getMethod", args: ["chiama", { array: "java.lang.Class", values: [{ $: 1 }, { classOf: "java.lang.String" }] }] },
          { op: "method", object: { $: 2 }, name: "invoke", args: [null, { h: o.h }, "tablet"] },
        ] });
        return { ok: s === "Ciao Mosaipy dal dex" && ext[3] === "esterno:Ciao tablet dal dex", d: { instance: o.class, greet: s, call: ext[3] } };
      });
      await run("7f", "dex: the dex's interface through native.implement (expected: not found)", async () => {
        try { const p = native.implement(["mosaipy.esempio.Saluto"], () => {}); p.detach(); return { ok: false, d: "unexpected: created" }; }
        catch (e) { return { ok: err(e).indexOf("ClassNotFound") >= 0, d: "limit confirmed: " + err(e) }; }
      });

      // 8. Speech recognition.
      await run("8", "SpeechRecognizer.isRecognitionAvailable", async () => {
        const v = native.static("android.speech.SpeechRecognizer", "isRecognitionAvailable", CTX);
        return { ok: typeof v === "boolean", d: { available: v } };
      });

      // 9. Voice for the queue call.
      await run("9", "speech: 'Number 42, desk 3' + done event", () => new Promise((ok) => {
        const t0 = Date.now();
        const seen: string[] = [];
        const stop = events((e) => {
          if (e.type !== "speech" || e.id !== "queue42") return;
          seen.push(e.state + "@" + (Date.now() - t0));
          if (e.state === "done" || e.state === "error") { stop(); ok({ ok: e.state === "done", d: { events: seen, languages: sound.languages().length } }); }
        });
        const r = sound.speak("Number 42, desk 3", { language: "en-US", id: "queue42", stream: "music" });
        setTimeout(() => { stop(); ok({ ok: false, d: { speak: r, events: seen, note: "no 'done' in 20 s" } }); }, 20000);
      }));

      // 10. Persistent storage: a start counter, and a file.
      await run("10", "persistent storage (AsyncStorage + file)", async () => {
        const STARTS_KEY = "examples.starts";
        const before = await storage.get(STARTS_KEY);
        const n = (parseInt(before || "0", 10) || 0) + 1;
        await storage.set(STARTS_KEY, String(n));
        const after = await storage.get(STARTS_KEY);
        const state = { queue: [41, 42, 43], last: Date.now() };
        await files.write("state/queue.json", JSON.stringify(state));
        const read = JSON.parse((await files.read("state/queue.json")) || "{}");
        return { ok: after === String(n) && read.last === state.last, d: { start: n, storageBefore: before, file: read } };
      });

      // 11. Callbacks: abstract classes and an interface.
      await run("11a", "callback ABSTRACT class PhoneStateListener", async () => {
        try { const p = native.implement(["android.telephony.PhoneStateListener"], () => {}); p.detach(); return { ok: true, d: "created" }; }
        catch (e) { return { ok: err(e).indexOf("interface") >= 0, d: err(e) }; }
      });
      await run("11b", "callback ABSTRACT class ScanCallback", async () => {
        try { const p = native.implement(["android.bluetooth.le.ScanCallback"], () => {}); p.detach(); return { ok: true, d: "created" }; }
        catch (e) { return { ok: err(e).indexOf("interface") >= 0, d: err(e) }; }
      });
      await run("11c", "callback INTERFACE OnAudioFocusChangeListener", () => new Promise((ok) => {
        const am = native.method("context", "getSystemService", "audio");
        const l1 = native.implement(["android.media.AudioManager$OnAudioFocusChangeListener"], (m, a) => {
          done({ ok: m === "onAudioFocusChange" && a[0] < 0, d: { method: m, change: a[0], r1, r2 } });
        });
        const l2 = native.implement(["android.media.AudioManager$OnAudioFocusChangeListener"], () => {});
        let r1: any, r2: any;
        const done = (x: any) => {
          try { native.method(am, "abandonAudioFocus", l1); native.method(am, "abandonAudioFocus", l2); } catch (e) {}
          l1.detach(); l2.detach(); ok(x);
        };
        r1 = native.method(am, "requestAudioFocus", l1, 3, 1);
        r2 = native.method(am, "requestAudioFocus", l2, 3, 1);
        setTimeout(() => done({ ok: false, d: { r1, r2, note: "no callback in 5 s" } }), 5000);
      }));

      messages.publish({ examples: list.current.filter((e: Result) => e.ok).length + "/" + list.current.length });
    })();
  }, []);

  // Private report.
  useEffect(() => {
    if (!results.length) return;
    const t = setTimeout(() => {
      fetch(REPORT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ app: "examples", apk: apk.version, results, videoStates, imageLoaded }) }).catch(() => {});
    }, 1500);
    return () => clearTimeout(t);
  }, [results, videoStates, imageLoaded]);

  const good = results.filter((e: Result) => e.ok).length;
  return (
    <View style={{ flex: 1, backgroundColor: "#0b1020", flexDirection: "row" }}>
      <ScrollView style={{ flex: 1, padding: 8 }}>
        <Text style={{ color: "#fff", fontSize: 16, marginBottom: 4 }}>Examples · APK {apk.version} · {good}/{results.length} ok</Text>
        {results.map((e: Result) => (
          <Text key={e.n} style={{ color: e.ok ? "#7fe08a" : "#ff7b7b", fontSize: 10, marginBottom: 2 }}>
            {e.ok ? "✓" : "✗"} {e.n}. {e.name}: {e.detail.slice(0, 220)}
          </Text>
        ))}
      </ScrollView>
      <View style={{ width: 320, padding: 6 }}>
        <Text style={{ color: "#9ab", fontSize: 10 }}>Offline (local files)</Text>
        {media.img ? (
          <Image source={{ uri: media.img }} style={{ width: 240, height: 120, marginVertical: 4 }}
            onLoad={(e: any) => { const s = e.nativeEvent && e.nativeEvent.source; imgRef.current = "ok " + (s ? s.width + "x" + s.height : ""); setImageLoaded(imgRef.current); }}
            onError={(e: any) => { imgRef.current = "error " + JSON.stringify(e.nativeEvent); setImageLoaded(imgRef.current); }} />
        ) : null}
        {media.video ? (
          <Video url={media.video} loop style={{ width: 300, height: 170 }}
            onStatus={(e) => { videoRef.current += " " + e.status + (e.detail ? "(" + e.detail.slice(0, 60) + ")" : ""); setVideoStates(videoRef.current.slice(-300)); }} />
        ) : null}
        <Text style={{ color: "#9ab", fontSize: 9 }}>img: {imageLoaded}{"\n"}video: {videoStates.slice(-200)}</Text>
      </View>
    </View>
  );
}
