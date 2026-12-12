// Test of the tablet app: tries every primitive and shows/sends the result.
import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { apk, events, files, native, permissions, network, display, sensors, system, sound, Video, messages, video as controlVideo, NativeView } from "mosaipy";
import { REPORT_URL } from "./report";

// A tiny Java library (mosaipy.example.Sum + interface Greeter), built with javac + d8
// (sources: ./java/mosaipy/example/):
//   public static int sum(int a, int b);  interface Greeter { String greet(String name); }
//   public static String call(Greeter g, String name) { return "external:" + g.greet(name); }
const DEX = "ZGV4CjAzNQBApObQPDW/Xd36bdozV8sD7KK8UDhDxIRoBAAAcAAAAHhWNBIAAAAAAAAAANQDAAAVAAAAcAAAAAcAAADEAAAABgAAAOAAAAAAAAAAAAAAAAgAAAAoAQAAAgAAAGgBAADAAgAAqAEAADwCAABEAgAAUgIAAFUCAABaAgAAXQIAAGECAABmAgAAegIAAI4CAACpAgAAxAIAANsCAADlAgAA6AIAAPACAAD2AgAAAQMAAAgDAAANAwAAFwMAAAIAAAAHAAAACAAAAAkAAAAKAAAACwAAAA0AAAADAAAAAAAAACQCAAAEAAAAAgAAAAAAAAAFAAAAAgAAACwCAAAGAAAAAgAAADQCAAAFAAAAAwAAACwCAAANAAAABgAAAAAAAAABAAUAAAAAAAMABQAAAAAAAwAEAA4AAAADAAEAEwAAAAQAAgARAAAABQAFAAAAAAAFAAMADwAAAAUAAAASAAAABAAAAAEGAAABAAAAAAAAAAEAAAAAAAAAtwMAAAAAAAAFAAAAAQAAAAEAAAAAAAAADAAAAAAAAAC/AwAAAAAAAAIAAgAAAAAAFAIAAAIAAACwEA8ABAACAAIAAAAaAgAAGAAAACIAAwBwEAEAAAAaARAAbiACABAADAByIAQAMgAMAm4gAgAgAAwCbhADAAIADAIRAgEAAQABAAAAIAIAAAQAAABwEAAAAAAOAAQCAAAOAAUCAAAOAAMADgACAAAAAAAAAAEAAAACAAAAAgAAAAQAAgAGPGluaXQ+AAxHcmVldGVyLmphdmEAAUkAA0lJSQABTAACTEwAA0xMTAASTGphdmEvbGFuZy9PYmplY3Q7ABJMamF2YS9sYW5nL1N0cmluZzsAGUxqYXZhL2xhbmcvU3RyaW5nQnVpbGRlcjsAGUxtb3NhaXB5L2V4YW1wbGUvR3JlZXRlcjsAFUxtb3NhaXB5L2V4YW1wbGUvU3VtOwAIU3VtLmphdmEAAVYABmFwcGVuZAAEY2FsbAAJZXh0ZXJuYWw6AAVncmVldAADc3VtAAh0b1N0cmluZwCdAX5+RDh7ImJhY2tlbmQiOiJkZXgiLCJjb21waWxhdGlvbi1tb2RlIjoiZGVidWciLCJoYXMtY2hlY2tzdW1zIjpmYWxzZSwibWluLWFwaSI6MjEsInNoYS0xIjoiYTdhZDE4YTcwNDYwYjc5OWQwNDgyZTQ5N2MxMDlhNzViZjdmOTFkZSIsInZlcnNpb24iOiI4LjEwLjktZGV2In0AAAAAAQSBCAAAAAMABYGABPwDAQm8AwEJqAMAAAAMAAAAAAAAAAEAAAAAAAAAAQAAABUAAABwAAAAAgAAAAcAAADEAAAAAwAAAAYAAADgAAAABQAAAAgAAAAoAQAABgAAAAIAAABoAQAAASAAAAMAAACoAQAAAyAAAAMAAAAUAgAAARAAAAMAAAAkAgAAAiAAABUAAAA8AgAAACAAAAIAAAC3AwAAABAAAAEAAADUAwAA";
const is070 = () => apk.code >= 191;

type Result = { name: string; ok: boolean; detail: string };

export default function TestBase() {
  const [results, setResults] = useState<Result[]>([]);
  const [videos, setVideos] = useState<string[]>([]);
  const [motion, setMotion] = useState(0);
  const [videoLog, setVideoLog] = useState("");
  const [msg, setMsg] = useState("");
  const [view, setView] = useState<any>(null);

  useEffect(() => messages.listen((d) => setMsg(JSON.stringify(d))), []);

  useEffect(() => {
    const list: Result[] = [];
    const mark = (name: string, ok: boolean, detail: any) => {
      list.push({ name, ok, detail: typeof detail === "string" ? detail : JSON.stringify(detail) });
      setResults([...list]);
    };
    const check = async (name: string, f: () => Promise<any> | any, verify: (x: any) => boolean = () => true) => {
      try {
        const x = await f();
        mark(name, verify(x), String(JSON.stringify(x)).slice(0, 300));
      } catch (e: any) {
        mark(name, false, "EXCEPTION " + (e && e.message));
      }
    };
    (async () => {
      await check("apk", () => apk, (x) => x.base === true);
      await check("java Build.MODEL", () => native.get("android.os.Build", "MODEL"), (x) => typeof x === "string");
      await check("java SDK_INT", () => native.get("android.os.Build$VERSION", "SDK_INT"), (x) => typeof x === "number");
      await check("java static Math.max", () => native.static("java.lang.Math", "max", 3, 9), (x) => x === 9);
      await check("java new StringBuilder + method", () => {
        const sb = native.new("java.lang.StringBuilder", "hello");
        native.method(sb, "append", " world");
        const t = native.method(sb, "toString");
        native.release(sb);
        return t;
      }, (x) => x === "hello world");
      await check("java context.getPackageName", () => native.method("context", "getPackageName"), (x) => x === "com.mosaipy.tablet");
      await check("java audio service + volume", () => {
        const am = native.method("context", "getSystemService", "audio");
        return native.method(am, "getStreamMaxVolume", 3);
      }, (x) => typeof x === "number" && x > 0);
      await check("java typed long", () => native.static("java.lang.Long", "toHexString", native.typed("long", 255)), (x) => x === "ff");
      await check("java byte[] base64", () => native.static("java.util.Arrays", "toString", { base64: "AQID" }), (x) => x === "[1, 2, 3]");
      await check("java readable error", async () => {
        try { native.static("java.lang.Integer", "parseInt", "xx"); return "no error"; } catch (e: any) { return e.message; }
      }, (x) => String(x).indexOf("NumberFormat") >= 0);
      await check("java sequence", () => native.java({ op: "sequence", steps: [
        { op: "new", class: "java.util.ArrayList" },
        { op: "method", object: { $: 0 }, name: "add", args: ["a"] },
        { op: "method", object: { $: 0 }, name: "size" },
      ] }), (x) => Array.isArray(x) && x[2] === 1);
      await check("java values of a Bundle", () => {
        const b = native.new("android.os.Bundle");
        native.method(b, "putString", "k", "v");
        return native.values(b);
      }, (x) => x && x.k === "v");
      await check("java async + ui", async () => {
        const a = await native.javaAsync({ op: "static", class: "java.lang.System", name: "currentTimeMillis" });
        const u = await native.javaUi({ op: "static", class: "android.os.Looper", name: "myLooper" });
        return { a: typeof a, u: u && u.class };
      }, (x) => x.a === "number" && x.u === "android.os.Looper");
      // Listener: a Runnable run by the main Handler -> "java" event.
      await check("java implement (Runnable)", () => new Promise((ok) => {
        const r = native.implement(["java.lang.Runnable"], (method) => { r.detach(); ok(method); });
        const h = native.new("android.os.Handler", native.static("android.os.Looper", "getMainLooper"));
        native.method(h, "post", r);
        setTimeout(() => ok("timed out"), 3000);
      }), (x) => x === "run");
      await check("broadcast (battery)", () => new Promise((ok) => {
        const r = native.receiver(["android.intent.action.BATTERY_CHANGED"], (e) => { r.detach(); ok(e.extras && e.extras.level); });
        setTimeout(() => ok("timed out"), 3000);
      }), (x) => typeof x === "number");
      await check("network.http (hub)", () => network.http({ url: "https://hub.mosaipy.com/apk.json" }), (x) => x.status === 200);
      await check("network.http digest", () => network.http({ url: "https://httpbin.org/digest-auth/auth/u/p", user: "u", password: "p" }), (x) => x.status === 200);
      await check("network.http base64", () => network.http({ url: "https://hub.mosaipy.com/apk.json", response: "base64" }), (x) => !!x.base64);
      await check("network.udp DNS", () => network.udp({ host: "8.8.8.8", port: 53, base64: "q80BAAABAAAAAAAAB2V4YW1wbGUDY29tAAABAAE=", listenMs: 3000, max: 1, response: "base64" }), (x) => x.replies && x.replies.length === 1);
      await check("network.exchange (raw HTTP)", () => network.exchange({ host: "example.com", port: 80, text: "HEAD / HTTP/1.0\r\nHost: example.com\r\n\r\n", waitMs: 4000 }), (x) => String(x.text).indexOf("HTTP/1") === 0);
      await check("network.wifi", () => network.wifi(), (x) => x !== null);
      await check("files write/read", async () => {
        await files.write("test/a.txt", "hello");
        await files.write("test/a.txt", " again", false, true);
        return await files.read("test/a.txt");
      }, (x) => x === "hello again");
      await check("files outside the folder forbidden", async () => { try { await files.read("../../x"); return "read"; } catch (e: any) { return "forbidden"; } }, (x) => x === "forbidden");
      await check("files list/space", () => ({ e: files.list("test").length, s: files.space() }), (x) => x.e >= 1 && x.s.free > 0);
      await check("files download", () => files.download("https://hub.mosaipy.com/apk.json", "test/apk.json"), (x) => x.ok === true);
      await check("sound.volume", () => sound.volume("music"), (x) => x >= 0);
      await check("sound.speak options", () => sound.speak("test", { language: "en-US", rate: 1.1 }), (x) => x === true);
      await check("sound.play (event)", () => new Promise((ok) => {
        const stop = events((e) => { if (e.type === "audio") { stop(); ok(e.state); } });
        sound.play("https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3", { volume: 0.1 });
        setTimeout(() => ok("timed out"), 12000);
      }), (x) => x === "playing" || x === "ended");
      sound.stop();
      await check("sound.play local file", async () => {
        // A 0.4 s WAV generated here (440 Hz tone, 8 kHz, 8 bit).
        const n = 3200;
        const b: number[] = [];
        const s4 = (t: string) => { for (let i = 0; i < 4; i++) b.push(t.charCodeAt(i)); };
        const u32 = (v: number) => { b.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >> 24) & 255); };
        const u16 = (v: number) => { b.push(v & 255, (v >> 8) & 255); };
        s4("RIFF"); u32(36 + n); s4("WAVE"); s4("fmt "); u32(16); u16(1); u16(1); u32(8000); u32(8000); u16(1); u16(8); s4("data"); u32(n);
        for (let i = 0; i < n; i++) b.push(128 + Math.round(60 * Math.sin((2 * Math.PI * 440 * i) / 8000)));
        const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let b64 = "";
        for (let i = 0; i < b.length; i += 3) {
          const x = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0);
          b64 += A[(x >> 18) & 63] + A[(x >> 12) & 63] + (i + 1 < b.length ? A[(x >> 6) & 63] : "=") + (i + 2 < b.length ? A[x & 63] : "=");
        }
        await files.write("test/s.wav", b64, true);
        return await new Promise((ok) => {
          const stop = events((e) => { if (e.type === "audio") { stop(); ok(e.state + " " + (e.detail || "")); } });
          sound.play(files.path("test/s.wav"), { volume: 0.1 });
          setTimeout(() => ok("timed out"), 8000);
        });
      }, (x) => String(x).indexOf("playing") === 0 || String(x).indexOf("ended") === 0);
      sound.stop();
      await check("display.brightness", () => display.brightness(0.5) && display.brightness(-1), (x) => x === true);
      await check("sensors.list", () => sensors.list(), (x) => Array.isArray(x));
      await check("permissions.check", () => permissions.check(["CAMERA", "RECORD_AUDIO"]), (x) => "CAMERA" in x);
      await check("system.apps", () => system.apps().length, (x) => x > 0);
      await check("system.shell", () => system.shell(["getprop", "ro.build.version.sdk"]), (x) => x.code === 0 && x.stdout.trim() === String(native.get("android.os.Build$VERSION", "SDK_INT")));
      await check("system.device", () => system.device(), (x) => !!x.model);
      await check("microphone", () => sound.microphone(500), () => true);
      setVideos(["https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8", "camera://back"]);
      if (is070()) await tests070(check, setView);
      messages.publish({ testBase: list.filter((e) => e.ok).length + "/" + list.length });
    })();
  }, []);

  useEffect(() => {
    if (!results.length) return;
    const t = setTimeout(() => {
      fetch(REPORT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ results, motion, video: videoLog, msg }) }).catch(() => {});
    }, 1500);
    return () => clearTimeout(t);
  }, [results, motion, videoLog, msg]);

  const passed = results.filter((e) => e.ok).length;
  return (
    <View style={{ flex: 1, backgroundColor: "#0b1020", flexDirection: "row" }}>
      <ScrollView style={{ flex: 1, padding: 8 }}>
        <Text style={{ color: "#fff", fontSize: 16 }}>Test {apk.version}: {passed}/{results.length} {msg}</Text>
        {results.map((e, i) => (
          <Text key={i} style={{ color: e.ok ? "#7fe08a" : "#ff7b7b", fontSize: 10 }}>{e.ok ? "✓" : "✗"} {e.name}: {e.detail.slice(0, 120)}</Text>
        ))}
      </ScrollView>
      <View style={{ width: 300 }}>
        {videos.map((u) => (
          <Video key={u} url={u} name={u.indexOf("camera://") === 0 ? "cam" : "hls"} style={{ height: 170, marginBottom: 4 }} motion={u.indexOf("camera://") === 0} params={{ stepMs: 800 }}
            onMotion={() => setMotion((m) => m + 1)}
            onStatus={(e) => setVideoLog((c) => (c.length > 600 ? "" : c) + ` ${u.slice(0, 12)}:${e.status}${e.detail ? "(" + e.detail.slice(0, 60) + ")" : ""}`)} />
        ))}
        {view ? <NativeView object={view} style={{ height: 40, backgroundColor: "#223" }} /> : null}
        <Text style={{ color: "#9ab", fontSize: 9 }}>{videoLog.slice(-300)} motion {motion}</Text>
      </View>
    </View>
  );
}

type Check = (name: string, f: () => Promise<any> | any, verify?: (x: any) => boolean) => Promise<void>;
const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** Threads, views, callbacks, cleanup. */
async function tests070(check: Check, setView: (v: any) => void) {
  await check("070 slow work doesn't block the rest", async () => {
    // Async native calls run on separate threads: this sleep must not stop the rest (the
    // heartbeat to the server included).
    native.javaAsync({ op: "static", class: "java.lang.Thread", name: "sleep", args: [native.typed("long", 20000)] }).catch(() => {});
    const t0 = Date.now();
    await native.javaAsync({ op: "static", class: "java.lang.System", name: "currentTimeMillis" });
    return Date.now() - t0;
  }, (ms) => ms < 3000);
  await check("070 varargs with one argument", () => native.static("java.lang.String", "format", "%d", 5), (x) => x === "5");
  await check("070 enum as an object", () => {
    const cfg = native.get("android.graphics.Bitmap$Config", "ARGB_8888");
    const b = native.static("android.graphics.Bitmap", "createBitmap", 8, 4, cfg);
    const w = native.method(b, "getWidth");
    native.release(cfg, b);
    return { enum: cfg.enum, w };
  }, (x) => x.enum === "ARGB_8888" && x.w === 8);
  await check("070 class as an object", () => native.class("java.lang.String"), (x: any) => typeof x.h === "number" && x.classOf === "java.lang.String");
  await check("070 abstract class (ScanCallback)", () => new Promise((ok) => {
    const cb = native.implement(["android.bluetooth.le.ScanCallback"], (method, args) => { cb.detach(); ok(method + ":" + args[0]); });
    native.method(cb, "onScanFailed", 7);
    setTimeout(() => ok("timed out"), 3000);
  }), (x) => x === "onScanFailed:7");
  await check("070 real NetworkCallback", () => new Promise((ok) => {
    const cm = native.method("context", "getSystemService", "connectivity");
    const req = native.method(native.new("android.net.NetworkRequest$Builder"), "build");
    const cb = native.implement(["android.net.ConnectivityManager$NetworkCallback"], (method) => {
      if (method === "onAvailable") { try { native.method(cm, "unregisterNetworkCallback", cb); } catch {} cb.detach(); ok(method); }
    });
    native.method(cm, "registerNetworkCallback", req, cb);
    setTimeout(() => ok("timed out"), 5000);
  }), (x) => x === "onAvailable");
  await check("070 synchronous answer from JS (Callable)", async () => {
    const c = native.implement(["java.util.concurrent.Callable"], () => 42, { waitMs: 3000 });
    const v = await native.thread({ op: "method", object: { h: c.h }, name: "call" });
    c.detach();
    return v;
  }, (x) => x === 42);
  await check("070 stream (InputStream)", () => new Promise((ok) => {
    const s = native.new("java.io.ByteArrayInputStream", { base64: "aGVsbG8gc3RyZWFt" });
    let all = "";
    native.stream(s, (d, error) => { if (d === null) ok(error || all); else all += d; }, { text: true, chunk: 4 });
    setTimeout(() => ok("timed out"), 3000);
  }), (x) => x === "hello stream");
  await check("070 external library (dex)", async () => {
    await files.write("lib/sum.dex", DEX, true);
    native.loadDex(files.path("lib/sum.dex"));
    return native.static("mosaipy.example.Sum", "sum", 2, 40);
  }, (x) => x === 42);
  await check("070 library interface, answered by JS", async () => {
    const g = native.implement(["mosaipy.example.Greeter"], (m, a) => "hello " + a[0], { waitMs: 3000 });
    const v = await native.thread({ op: "static", class: "mosaipy.example.Sum", name: "call", args: [{ h: g.h }, "world"] });
    g.detach();
    return v;
  }, (x) => x === "external:hello world");
  await check("070 Cursor (SQLite)", () => {
    const db = native.static("android.database.sqlite.SQLiteDatabase", "create", null);
    native.method(db, "execSQL", "create table t(a integer, b text)");
    native.method(db, "execSQL", "insert into t values (1, 'x'), (2, 'y')");
    const c = native.method(db, "rawQuery", "select * from t", null);
    const rows = native.values(c);
    native.method(c, "close"); native.method(db, "close"); native.release(c, db);
    return rows;
  }, (x) => Array.isArray(x) && x.length === 2 && x[1].b === "y");
  await check("070 NativeView", async () => {
    const tv = await native.javaUi({ op: "new", class: "android.widget.TextView", args: [{ special: "activity" }] });
    await native.javaUi({ op: "method", object: tv.h, name: "setText", args: ["native view"] });
    await native.javaUi({ op: "method", object: tv.h, name: "setTextColor", args: [-1] });
    setView(tv);
    await wait(1500);
    return native.javaUi({ op: "method", object: tv.h, name: "getWidth" });
  }, (x) => x > 50);
  await check("070 files.uri", () => files.uri("lib/sum.dex"), (x) => String(x).indexOf("content://") === 0);
  await check("070 foreground service", () => new Promise((ok) => {
    const stop = events((e) => { if (e.type === "service") { stop(); system.service.stop(); ok(e.state); } });
    if (!system.service.start({ title: "Test", text: "test service", types: ["media"] })) ok("not started");
    setTimeout(() => ok("timed out"), 4000);
  }), (x) => x === "active");
  await check("070 native WebSocket (wss)", () => new Promise((ok) => {
    const w = new network.WebSocket("wss://ws.postman-echo.com/raw");
    w.onopen = () => w.send("echo-070");
    w.onmessage = (e) => { ok(e.data); w.close(); };
    w.onerror = (e) => ok("error " + e.message);
    setTimeout(() => ok("timed out"), 10000);
  }), (x) => x === "echo-070");
  await check("070 http total time (endless stream)", async () => {
    const t0 = Date.now();
    const r = await network.http({ url: "https://hub.mosaipy.com/apk.json", ms: 4000, totalMs: 4000 });
    return { status: r.status, ms: Date.now() - t0, all: !!r.allHeaders };
  }, (x) => x.status === 200 && x.all);
  await check("070 http digest SHA-256", () => network.http({ url: "https://httpbin.org/digest-auth/auth/u/p/SHA-256", user: "u", password: "p", ms: 10000 }), (x) => x.status === 200);
  await check("070 video(name).status", async () => {
    let x: any = null;
    for (let i = 0; i < 15; i++) { x = await controlVideo("hls").status(); if (x && typeof x.ms === "number" && x.state === "ready") break; await wait(1000); }
    return x;
  }, (x) => x && typeof x.ms === "number");
  await check("070 activity events", () => typeof system.activity === "function" && typeof system.startForResult === "function", (x) => x === true);
  await check("070 live handles", () => native.count(), (x) => typeof x === "number");
}
