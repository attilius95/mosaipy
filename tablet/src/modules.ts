// What a mini app finds when it does `import`. It is the CONTRACT with mini apps: it must
// match miniapps/mosaipy.d.ts and the list of external modules in tools/mosaipy.mjs.
//
// The APK is a BASE that isn't updated for new needs: here there are generic
// primitives (network, audio, speech, display, sensors, files, intents, commands) and the
// BRIDGE to all of Android (`native`), which calls any Java class on the tablet by name.
// A new function is written in the mini app (or in miniapps/common), not here.

import * as React from "react";
import * as JsxRuntime from "react/jsx-runtime";
import * as ReactNative from "react-native";
import * as Location from "expo-location";
import * as Battery from "expo-battery";
import * as WebView from "react-native-webview";
import { createContext, useContext, useEffect, useState } from "react";
import { useWindowDimensions } from "react-native";
import * as Device from "expo-device";
import Kiosk, { NativeVideoView, NativeHostView, listenEvents } from "../modules/kiosk";
import { originMatcher } from "./origins";

/** The tablet's language as a full tag ("it-IT"): the speech engine on Android 5 needs the country. */
const LANGUAGE_TAG = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || "en-US";
  } catch {
    return "en-US";
  }
})();
import AsyncStorage from "@react-native-async-storage/async-storage";

export const ScreenContext = createContext({ name: "", code: "" });

/** The current time, updated every `everyMs`, aligned to the second. */
function useNow(everyMs = 1000) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const tick = () => {
      setNow(new Date());
      t = setTimeout(tick, everyMs - (Date.now() % Math.min(everyMs, 1000)));
    };
    t = setTimeout(tick, everyMs - (Date.now() % Math.min(everyMs, 1000)));
    return () => clearTimeout(t);
  }, [everyMs]);
  return now;
}

function useScreen() {
  const { width, height } = useWindowDimensions();
  const c = useContext(ScreenContext);
  return { width, height, landscape: width > height, ...c };
}

/** The tablet's location, every ten minutes. null until available (or without permission). */
function useLocation() {
  const [p, setP] = useState<{ latitude: number; longitude: number } | null>(null);
  useEffect(() => {
    let alive = true;
    const read = async () => {
      try {
        const { granted } = await Location.requestForegroundPermissionsAsync();
        if (!granted) return;
        // Without `mayShowUserSettingsDialog: false`, getCurrentPosition opens Google's
        // "location accuracy" dialog: on a screen hanging on a wall there's nobody to close
        // it, and it stays on top of the mini app forever.
        const enabled = await Location.hasServicesEnabledAsync();
        const x =
          (await Location.getLastKnownPositionAsync()) ||
          (enabled ? await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Low, mayShowUserSettingsDialog: false }) : null);
        if (alive && x) setP({ latitude: x.coords.latitude, longitude: x.coords.longitude });
      } catch {}
    };
    read();
    const t = setInterval(read, 600_000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  return p;
}

function useBattery() {
  const level = Battery.useBatteryLevel();
  const state = Battery.useBatteryState();
  return { level, charging: state === Battery.BatteryState.CHARGING || state === Battery.BatteryState.FULL };
}

/**
 * The local network, for mini apps that talk to devices and services: a real TCP socket
 * (open / refused / timeout) and an RTSP question. Without the native functions it answers
 * "unavailable" instead of breaking.
 */
const network = {
  tcp: (host: string, port: number, ms = 1500) =>
    Kiosk.tcp ? Kiosk.tcp(host, port, ms) : Promise.resolve({ result: "unavailable", ms: 0 }),
  rtsp: (host: string, port = 554, path = "/", ms = 3000) =>
    Kiosk.rtsp ? Kiosk.rtsp(host, port, path, ms) : Promise.resolve("unavailable"),
  localAddresses: (): string[] => (Kiosk.localAddresses ? Kiosk.localAddresses() : []),
  /** IP -> MAC of the devices seen recently (empty from Android 10 on). */
  arp: (): { ip: string; mac: string }[] => (Kiosk.arp ? Kiosk.arp() : []),
  scan: (prefix: string, ports: number[], ms = 600) =>
    Kiosk.scan ? Kiosk.scan(prefix, ports, ms) : Promise.resolve(null),
  rtspProbe: (host: string, port: number, path: string, user: string, passwords: string[], ms = 4000) =>
    Kiosk.rtspProbe ? Kiosk.rtspProbe(host, port, path, user, passwords, ms) : Promise.resolve({ ok: false, unavailable: true }),
  /**
   * HTTP without limits: {url, method, headers, text|base64, type, ms,
   * user, password (Basic or Digest), ignoreCertificates, response: "text"|"base64"}.
   */
  http: async (o: object) => { if (!Kiosk.http) throw unavailable("network.http"); return JSON.parse(await Kiosk.http(JSON.stringify(o))); },
  /** UDP: {host, port, text|base64, broadcast, group, localPort, listenMs}. */
  udp: async (o: object) => { if (!Kiosk.udp) throw unavailable("network.udp"); return JSON.parse(await Kiosk.udp(JSON.stringify(o))); },
  /** Raw TCP: {host, port, text|base64, waitMs, end, tls}. */
  exchange: async (o: object) => { if (!Kiosk.tcpExchange) throw unavailable("network.exchange"); return JSON.parse(await Kiosk.tcpExchange(JSON.stringify(o))); },
  wifi: () => (Kiosk.wifi ? Kiosk.wifi() : null),
  /**
   * A WebSocket with the app's HTTP client (modern roots on Android 5-7.0 too,
   * headers, self-signed certificates). Same shape as the browser's WebSocket.
   */
  WebSocket: null as any,
  /** Signed ONVIF (SOAP) call; `body` is the content of <s:Body>. */
  onvif: (url: string, user: string, password: string, body: string, ms = 4000) =>
    Kiosk.onvif ? Kiosk.onvif(url, user, password, body, ms) : Promise.resolve({ status: 0, text: "", error: "unavailable" }),
};

// ------------------------------------------------------------------ native events

type Listener = (e: any) => void;
const listeners = new Set<Listener>();
let detachAll: (() => void) | null = null;
/** All events coming from Android ({type: "java"|"broadcast"|"sensor"|"audio"|"speech"|...}). */
function events(fn: Listener): () => void {
  listeners.add(fn);
  // An error in a mini app's listener stops the mini app (as in a timer), it doesn't vanish.
  if (!detachAll) detachAll = listenEvents((e) => listeners.forEach((f) => { try { f(e); } catch (x) { asyncError(x); } }));
  return () => { listeners.delete(fn); };
}

const unavailable = (what: string) => new Error(`${what}: not available on this tablet`);
function json(r: string) {
  const x = JSON.parse(r);
  if (x && x.error !== undefined && !("v" in x) && !("status" in x) && !("replies" in x)) throw new Error(x.error);
  return "v" in x ? x.v : x;
}

/**
 * The BRIDGE to Android: any Java class and method on the tablet.
 *   native.static("android.os.Build", ...)  (see Bridge.kt for the full format).
 * Objects come back as handles {h, class, text}: pass them back as they are.
 * Handles live until released (native.release).
 */
const native = {
  available: !!Kiosk.java,
  /** The raw native module, for those who know what they're doing. */
  module: Kiosk,
  events,
  java: (r: object) => { if (!Kiosk.java) throw unavailable("native"); return json(Kiosk.java(JSON.stringify(r))); },
  /** Off the JS thread: for slow things (network, files, Bluetooth...). */
  javaAsync: async (r: object) => { if (!Kiosk.javaAsync) throw unavailable("native"); return json(await Kiosk.javaAsync(JSON.stringify(r))); },
  /** On Android's main thread (views, window, some system APIs). */
  javaUi: async (r: object) => { if (!Kiosk.javaUi) throw unavailable("native"); return json(await Kiosk.javaUi(JSON.stringify(r))); },
  static: (cls: string, name: string, ...args: any[]) => native.java({ op: "static", class: cls, name, args }),
  new: (cls: string, ...args: any[]) => native.java({ op: "new", class: cls, args }),
  method: (object: any, name: string, ...args: any[]) => native.java({ op: "method", object: ref(object), name, args }),
  get: (objectOrClass: any, name: string) =>
    typeof objectOrClass === "string" && objectOrClass.indexOf(".") > 0
      ? native.java({ op: "get", class: objectOrClass, name })
      : native.java({ op: "get", object: ref(objectOrClass), name }),
  values: (object: any) => native.java({ op: "values", object: ref(object) }),
  release: (...objects: any[]) => native.java({ op: "release", object: objects.map((o) => (o && o.h) || o) }),
  /** A value with the exact Java type: native.typed("long", 5), native.typed("float", 0.5). */
  typed: (type: string, value: any) => ({ type, value }),
  /**
   * A Java listener: interfaces and also an abstract or concrete class as the
   * first name (BluetoothGattCallback, ScanCallback, NetworkCallback...). Every call reaches
   * `fn(method, args)`. The third argument is either fixed return values {method: value}
   * or the options {returns, waitMs, waitFor, methods, everyMs, handles, super,
   * constructorArgs, constructorTypes}. With `waitMs` whatever `fn` returns (even a
   * Promise) goes back to Java as the method's return value.
   */
  implement: (classes: string[], fn: (method: string, args: any[]) => any, options?: Record<string, any>) => {
    const keys = ["returns", "waitMs", "waitFor", "methods", "everyMs", "handles", "super", "constructorArgs", "constructorTypes"];
    const o = options && Object.keys(options).some((k) => keys.indexOf(k) >= 0) ? options : { returns: options };
    const p = native.java({ op: "implement", interfaces: classes, ...o });
    const detach = events((e) => {
      if (e.type !== "java" || e.proxy !== p.h || e.error) return;
      let r: any;
      try { r = fn(e.method, e.args); } catch {}
      if (typeof e.call === "number") {
        Promise.resolve(r).then(
          (v) => { try { native.java({ op: "reply", call: e.call, value: v === undefined ? null : v }); } catch {} },
          () => {},
        );
      }
    });
    return { ...p, detach: () => { detach(); try { native.release(p); } catch {} } };
  },
  /**
   * Listens to Android broadcasts (battery, network, USB, screen on...). options:
   * {schemes, categories, priority, permission, exported, handles (extras as objects)}.
   */
  receiver: (actions: string[], fn: (e: { action: string; data: string | null; extras: any; intent?: any }) => void, options: Record<string, any> = {}) => {
    const r = native.java({ op: "receiver", actions, ...options });
    const detach = events((e) => { if (e.type === "broadcast" && e.receiver === r.h) fn(e); });
    return { ...r, detach: () => { detach(); try { native.release(r); } catch {} } };
  },
  /** Several steps in one call: {"$": i} is the result of step i (objects live between steps). */
  sequence: (steps: object[], ui = false) => native.java({ op: "sequence", steps, ui }),
  /** A class as an object (also from a loaded library). */
  class: (name: string) => native.java({ op: "class", class: name }),
  /**
   * Loads a Java library (.dex/.jar/.apk already downloaded with files.download):
   * then its classes are used by name with static/new/implement.
   */
  loadDex: (paths: string | string[], libraryPath?: string) =>
    native.java({ op: "loadDex", paths: Array.isArray(paths) ? paths : [paths], libraryPath }),
  /** Any request on its own thread (blocking things: accept, connect, read). */
  thread: (request: object): Promise<any> => new Promise((resolve, reject) => {
    let id = -1;
    const queue: any[] = [];
    const finish = (e: any) => { detach(); if (e.error !== undefined && !("v" in e)) reject(new Error(e.error)); else resolve(e.v); };
    const detach = events((e) => { if (e.type === "thread") { if (id < 0) queue.push(e); else if (e.id === id) finish(e); } });
    try { id = native.java({ op: "thread", request }); } catch (x) { detach(); reject(x); return; }
    const already = queue.find((e) => e.id === id);
    if (already) finish(already);
  }),
  /**
   * Reads an InputStream (socket, Bluetooth, USB, process) on its own thread.
   * fn receives the data (base64, or text with {text: true}); at the end fn(null, error?).
   */
  stream: (stream: any, fn: (data: string | null, error?: string) => void, options: { chunk?: number; text?: boolean } = {}) => {
    const id = native.java({ op: "stream", object: { h: ref(stream) }, ...options });
    const detach = events((e) => {
      if (e.type !== "stream" || e.id !== id) return;
      if (e.end) { detach(); fn(null, e.error); } else fn(e.text !== undefined ? e.text : e.base64);
    });
    return { id, close: () => { detach(); try { native.java({ op: "release", object: id }); } catch {} } };
  },
  /** How many handles are alive (to spot leaks). */
  count: (): number => native.java({ op: "count" }),
};
function ref(o: any) {
  return typeof o === "string" ? o : o && typeof o.h === "number" ? o.h : o;
}

// Mini-app storage keys. The prefix must not change: updated tablets would lose what their
// mini apps saved (camera credentials among others).
const STORAGE_PREFIX = "mosaipy.storage.";

/**
 * Storage that stays ON THE TABLET: settings and passwords a mini app must not send to
 * anyone (for example a device's credentials). It never goes to the server.
 */
const storage = {
  /** The saved keys starting with `prefix` (for example "device."). */
  list: async (prefix = "") => {
    const all = await AsyncStorage.getAllKeys();
    const p = `${STORAGE_PREFIX}${prefix}`;
    return all.filter((k) => k.startsWith(p)).map((k) => k.slice(STORAGE_PREFIX.length));
  },
  get: (key: string) => AsyncStorage.getItem(`${STORAGE_PREFIX}${key}`),
  set: (key: string, value: string) => AsyncStorage.setItem(`${STORAGE_PREFIX}${key}`, value),
  remove: (key: string) => AsyncStorage.removeItem(`${STORAGE_PREFIX}${key}`),
};

/**
 * <Video url="rtsp://user:password@ip:port/path" fill onStatus={...} />: the video player
 *. With an older APK it shows a label.
 */
type Motion = { level: number; x?: number; y?: number; w?: number; h?: number; scene?: boolean; grid?: string; gridWidth?: number; gridHeight?: number };
function Video(props: {
  url: string;
  fill?: boolean;
  circle?: boolean;
  motion?: boolean;
  follow?: boolean;
  threshold?: number;
  style?: any;
  onStatus?: (e: { status: string; detail: string }) => void;
  onMotion?: (e: Motion) => void;
  /** Changing this number requests a small picture, which arrives in onSnapshot. */
  snapshot?: number;
  onSnapshot?: (e: { n: number; jpeg: string }) => void;
  /** Stream/video audio, volume 0..1, loop, paused. */
  audio?: boolean;
  volume?: number;
  loop?: boolean;
  paused?: boolean;
  /** The detection and video numbers (see VideoView.kt). */
  params?: Record<string, any>;
  /** Manual digital zoom {scale, x, y}. */
  zoom?: { scale: number; x?: number; y?: number } | null;
  /** Changing the number seeks the video to those milliseconds. */
  seekTo?: number;
  /** A name to control it with video(name) (position, pause, speed...). */
  name?: string;
}) {
  if (!NativeVideoView) {
    return React.createElement(
      ReactNative.View,
      { style: [{ backgroundColor: "#000", alignItems: "center", justifyContent: "center" }, props.style] },
      React.createElement(ReactNative.Text, { style: { color: "#fff" } }, "Video not available"),
    );
  }
  return React.createElement(NativeVideoView, {
    url: props.url,
    fill: !!props.fill,
    circle: !!props.circle,
    motion: !!(props.motion || props.onMotion),
    follow: !!props.follow,
    threshold: typeof props.threshold === "number" ? props.threshold : 0.015,
    style: [{ backgroundColor: "#000" }, props.style],
    onStatus: (e: any) => props.onStatus && props.onStatus(e.nativeEvent),
    onMotion: (e: any) => props.onMotion && props.onMotion(e.nativeEvent),
    snapshot: props.snapshot || 0,
    onSnapshot: (e: any) => props.onSnapshot && props.onSnapshot(e.nativeEvent),
    audio: !!props.audio,
    volume: typeof props.volume === "number" ? props.volume : 1,
    loop: !!props.loop,
    paused: !!props.paused,
    params: props.params ? JSON.stringify(props.params) : "",
    zoom: props.zoom ? JSON.stringify(props.zoom) : "",
    seekTo: typeof props.seekTo === "number" ? props.seekTo : -1,
    name: props.name || "",
  });
}

/** Commands to a <Video name="...">: status (ms, duration, playing), seek, pause... */
function video(name: string) {
  const c = (o: object) => (Kiosk.videoCommand ? Kiosk.videoCommand(name, JSON.stringify(o)) : Promise.reject(unavailable("video")));
  return {
    status: () => c({ action: "status" }),
    seek: (ms: number) => c({ action: "seek", ms }),
    pause: () => c({ action: "pause" }),
    resume: () => c({ action: "resume" }),
    speed: (value: number) => c({ action: "speed", value }),
    volume: (value: number) => c({ action: "volume", value }),
    restart: () => c({ action: "restart" }),
  };
}

/**
 * <NativeView object={handle} style={...} /> puts any Android View built
 * through the bridge in the layout (map, PDF, an SDK's view, SurfaceView).
 */
function NativeView(props: { object: any; style?: any }) {
  if (!NativeHostView) {
    return React.createElement(ReactNative.View, { style: props.style },
      React.createElement(ReactNative.Text, { style: { color: "#888" } }, "Not available"));
  }
  return React.createElement(NativeHostView, { handle: ref(props.object) || 0, style: props.style, collapsable: false });
}

/** An rtsp:// URL with encoded credentials. */
function cameraUrl(c: { ip: string; port: number; path: string; user?: string; password?: string }) {
  const cred = c.user ? `${encodeURIComponent(c.user)}:${encodeURIComponent(c.password || "")}@` : "";
  return `rtsp://${cred}${c.ip}:${c.port}${c.path}`;
}

/** An alarm sound ("alarm" = siren, "alert", "beep"), without an audio file. */
const sound = {
  tone: (type: "alarm" | "alert" | "beep" = "beep", ms = 1500): boolean => (Kiosk.tone ? Kiosk.tone(type, ms) : false),
  /**
   * Speaks the text. The second argument is the language ("it-IT") or the options
   * {language, rate, pitch, stream, queue, id, raiseVolume}.
   */
  // Without a language the tablet's own language is used, whichever form is called.
  speak: (text: string, language?: string | Record<string, any>): boolean => {
    const options = typeof language === "object" && language ? language : language ? { language } : {};
    if (Kiosk.speakWith) return Kiosk.speakWith(text, JSON.stringify(options));
    return Kiosk.speak ? Kiosk.speak(text, (options as any).language || LANGUAGE_TAG) : false;
  },
  /** Silences the voice. */
  stopSpeaking: () => { if (Kiosk.stopSpeaking) Kiosk.stopSpeaking(); },
  languages: (): string[] => (Kiosk.voiceLanguages ? Kiosk.voiceLanguages() : []),
  /** Plays a file or a URL (mp3, radio...). {stream, volume, loop}. Returns an id. */
  play: (source: string, options: Record<string, any> = {}): number => {
    if (!Kiosk.play) throw unavailable("sound.play");
    return Kiosk.play(source, JSON.stringify(options));
  },
  /** Stops a sound (or all of them without an id). */
  stop: (id = 0) => { if (Kiosk.stopAudio) Kiosk.stopAudio(id); },
  /** Volume of a stream ("music", "alarm", "notification", "ring"), 0..1; with level it changes it. */
  volume: (stream = "music", level = -1): number => (Kiosk.volume ? Kiosk.volume(stream, level) : -1),
  /** How much noise there is (needs the RECORD_AUDIO permission): {rms, peak, db}. */
  microphone: (ms = 1000) => (Kiosk.microphone ? Kiosk.microphone(ms) : Promise.resolve({ error: "unavailable" })),
};

/** The tablet's display. */
const display = {
  /** 0..1, or -1 to go back to the system's. */
  brightness: (v: number) => (Kiosk.brightness ? Kiosk.brightness(v) : false),
  keepOn: (on: boolean) => (Kiosk.keepScreenOn ? Kiosk.keepScreenOn(on) : false),
  turnOn: () => (Kiosk.screenOn ? Kiosk.screenOn() : false),
  /** Really turns it off only as Device Owner; otherwise false (the light can be dimmed). */
  turnOff: () => (Kiosk.screenOff ? Kiosk.screenOff() : false),
  rebootTablet: () => (Kiosk.rebootDevice ? Kiosk.rebootDevice() : false),
  restartApp: () => Kiosk.restart(),
};

/** Sensors (5 light, 8 proximity, 1 accelerometer, ...). */
const sensors = {
  list: (): { type: number; name: string; vendor: string }[] => (Kiosk.sensors ? Kiosk.sensors() : []),
  listen: (type: number, fn: (values: number[]) => void, everyMs = 500) => {
    if (!Kiosk.listenSensor) return () => {};
    const id = Kiosk.listenSensor(type, everyMs);
    if (!id) return () => {};
    const detach = events((e) => { if (e.type === "sensor" && e.id === id) fn(e.values); });
    return () => { detach(); Kiosk.stopSensor!(id); };
  },
};

/** Android permissions ("CAMERA", "RECORD_AUDIO", "ACCESS_FINE_LOCATION", ...). */
const permissions = {
  check: (names: string[]): Record<string, boolean> => (Kiosk.permissions ? Kiosk.permissions(names) : {}),
  request: (names: string[]) => (Kiosk.requestPermissions ? Kiosk.requestPermissions(names) : false),
};

/** Files in the mini apps' folder (video, audio, images to use offline). */
const files = {
  dir: () => (Kiosk.filesDir ? Kiosk.filesDir() : ""),
  /** The absolute path, to use as url in <Video> or sound.play. */
  path: (name: string) => (Kiosk.filePath ? Kiosk.filePath(name) : ""),
  download: (url: string, name: string, sha256 = "") =>
    Kiosk.download ? Kiosk.download(url, name, sha256) : Promise.resolve({ ok: false, error: "unavailable" }),
  read: (name: string, base64 = false) => (Kiosk.readFile ? Kiosk.readFile(name, base64) : Promise.resolve(null)),
  write: (name: string, data: string, base64 = false, append = false) =>
    Kiosk.writeFile ? Kiosk.writeFile(name, data, base64, append) : Promise.resolve(false),
  list: (sub = "") => (Kiosk.listFiles ? Kiosk.listFiles(sub) : []),
  remove: (name: string) => (Kiosk.removeFile ? Kiosk.removeFile(name) : false),
  space: () => (Kiosk.storageSpace ? Kiosk.storageSpace() : null),
  /** A content:// URI of the file, to hand to other apps (viewers, printing). */
  uri: (name: string): string => {
    const pkg = native.method("context", "getPackageName");
    const r = native.sequence([
      { op: "new", class: "java.io.File", args: [files.path(name)] },
      // The app's FileProvider authority: <package>.files (see the manifest).
      { op: "static", class: "androidx.core.content.FileProvider", name: "getUriForFile",
        args: [{ special: "context" }, `${pkg}.files`, { $: 0 }] },
      { op: "method", object: { $: 1 }, name: "toString" },
    ]);
    try { native.release(r[0], r[1]); } catch {}
    return r[2];
  },
};

/** Apps, intents and system commands. */
const system = {
  /** An Intent: {action, data, type, package, class, categories, extras, flags}. */
  open: (intent: Record<string, any>) => (Kiosk.openIntent ? Kiosk.openIntent(JSON.stringify(intent)) : false),
  broadcast: (intent: Record<string, any>) => (Kiosk.sendBroadcast ? Kiosk.sendBroadcast(JSON.stringify(intent)) : false),
  apps: (): { package: string; name: string; class: string }[] => (Kiosk.apps ? Kiosk.apps() : []),
  shell: (command: string[], ms = 10000) =>
    Kiosk.shell ? Kiosk.shell(command, ms) : Promise.resolve({ code: -1, stdout: "", stderr: "unavailable", timedOut: false }),
  /** Installs another APK (Android's confirmation, or silently as Device Owner). */
  installApk: (url: string, sha256: string) =>
    Kiosk.installApk ? Kiosk.installApk(url, sha256) : Kiosk.installUpdate(url, sha256),
  device: () => ({ manufacturer: Device.manufacturer, model: Device.modelName, android: Device.osVersion, api: Device.platformApiLevel }),
  /**
   * The foreground service (persistent notification) that keeps the process
   * alive: {title, text, types: ["media"|"device"|"location"|"camera"|"microphone"|"projection"]}.
   */
  service: {
    start: (o: { title?: string; text?: string; types?: string[]; channel?: string } = {}) =>
      Kiosk.foregroundService ? Kiosk.foregroundService(JSON.stringify(o)) : false,
    stop: () => (Kiosk.foregroundService ? Kiosk.foregroundService("") : false),
  },
  /**
   * The activity lifecycle as events: "result" (startActivityForResult),
   * "intent" (NFC, USB attached, links), "foreground", "background".
   */
  activity: (fn: (e: { event: string; [k: string]: any }) => void) => events((e) => { if (e.type === "activity") fn(e); }),
  /**
   * The app's physical keys (remote, keyboard, D-pad, volume, HID readers) as
   * events to `fn`. `consume`: KeyEvent codes not to pass on to Android (e.g. 24/25 volume).
   * Returns the function to stop.
   */
  keys: (fn: (e: { code: number; action: number; repeat: number; char: number }) => void, consume: number[] = []) => {
    if (!Kiosk.keys) return () => {};
    Kiosk.keys(true, consume);
    const detach = events((e) => { if (e.type === "key" && e.source === "window") fn(e); });
    return () => { detach(); try { Kiosk.keys!(false, []); } catch {} };
  },
  /**
   * The generic accessibility service (enabled from Android settings).
   * keys: {type:"key"} events from the whole tablet; events: {type:"accessibility"}.
   * Returns true if it is enabled. The instance through the bridge: special object
   * "accessibility". Other apps' notifications (notification access): {type:"notification"}.
   */
  accessibility: (o: { keys?: boolean; events?: boolean } = {}) => (Kiosk.accessibility ? Kiosk.accessibility(!!o.keys, !!o.events) : false),
  /** Opens an activity and waits for its result (camera, file picker, settings...). */
  startForResult: (intent: Record<string, any>, requestCode = 7000 + Math.floor(Math.random() * 1000)): Promise<{ requestCode: number; resultCode: number; data: string | null; intent?: any }> =>
    new Promise((resolve, reject) => {
      const detach = events((e) => { if (e.type === "activity" && e.event === "result" && e.requestCode === requestCode) { detach(); resolve(e); } });
      native.javaUi({ op: "sequence", steps: [
        { op: "get", class: "expo.modules.kiosk.Device", name: "INSTANCE" },
        { op: "method", object: { $: 0 }, name: "intentFromJson", args: [JSON.stringify(intent)] },
        { op: "method", object: "activity", name: "startActivityForResult", args: [{ $: 1 }, requestCode] },
      ] }).catch((x) => { detach(); reject(x); });
    }),
};

// ------------------------------------------------------------------ server <-> mini app

const messageListeners = new Set<(data: any) => void>();
// Messages that arrived while the mini app wasn't listening yet: it gets them as soon as it listens.
let pendingMessages: any[] = [];
/** App.tsx: a "message:..." command that arrived with the heartbeat. */
/** A message for the mini app about to start (it came in the same heartbeat as the switch). */
export function queueMessage(text: string) {
  let data: any = text;
  try { data = JSON.parse(text); } catch {}
  nextAppMessages = [...nextAppMessages, data].slice(-20);
}
// Messages that came with a mini app switch: for the mini app about to start, not for the
// one still running (and not mixed with what that one never read).
let nextAppMessages: any[] = [];

export function deliverMessage(text: string) {
  let data: any = text;
  try { data = JSON.parse(text); } catch {}
  if (messageListeners.size === 0) { pendingMessages = [...pendingMessages, data].slice(-20); return; }
  messageListeners.forEach((f) => { try { f(data); } catch {} });
}

/**
 * The mini app's timers: setTimeout, setInterval and requestAnimationFrame that evaluate()
 * passes to it instead of the global ones. They are all tracked: when the mini app changes
 * they are cancelled (even those the mini app forgot), and a cap prevents thousands of
 * timers from starving the screen's JavaScript. An error inside a timer stops the mini app
 * (shown by the boundary), not the whole app.
 */
const MAX_TIMEOUTS = 2000;
const MAX_INTERVALS = 100;
const activeTimeouts = new Set<any>();
const activeIntervals = new Set<any>();
const activeFrames = new Set<number>();
let onAsyncError: ((e: any) => void) | null = null;
/** miniapp.tsx: who receives the errors born outside rendering (timers, callbacks). */
export function setMiniappErrorHandler(fn: ((e: any) => void) | null) { onAsyncError = fn; }
export function asyncError(e: any) {
  if (onAsyncError) { try { onAsyncError(e); } catch {} return true; }
  return false;
}
const guarded = (fn: any, args: any[]) => {
  if (typeof fn !== "function") return;
  try { fn(...args); } catch (e) { asyncError(e); }
};
export function stopTimers() {
  activeTimeouts.forEach((x) => clearTimeout(x));
  activeIntervals.forEach((x) => clearInterval(x));
  activeFrames.forEach((x) => { try { cancelAnimationFrame(x); } catch {} });
  activeTimeouts.clear();
  activeIntervals.clear();
  activeFrames.clear();
}
export const MINIAPP_TIMERS = {
  setTimeout: (fn: any, ms?: number, ...a: any[]) => {
    if (activeTimeouts.size >= MAX_TIMEOUTS) throw new Error(`too many active setTimeout (max ${MAX_TIMEOUTS})`);
    const id: any = setTimeout(() => { activeTimeouts.delete(id); guarded(fn, a); }, ms);
    activeTimeouts.add(id);
    return id;
  },
  // clearTimeout and clearInterval are interchangeable (as in the browser): remove from both.
  clearTimeout: (id: any) => { activeTimeouts.delete(id); activeIntervals.delete(id); clearTimeout(id); clearInterval(id); },
  setInterval: (fn: any, ms?: number, ...a: any[]) => {
    if (activeIntervals.size >= MAX_INTERVALS) throw new Error(`too many active setInterval (max ${MAX_INTERVALS})`);
    const id: any = setInterval(() => guarded(fn, a), Math.max(16, Number(ms) || 0));
    activeIntervals.add(id);
    return id;
  },
  clearInterval: (id: any) => { activeTimeouts.delete(id); activeIntervals.delete(id); clearTimeout(id); clearInterval(id); },
  requestAnimationFrame: (fn: any) => {
    const id = requestAnimationFrame((t) => { activeFrames.delete(id); guarded(fn, [t]); });
    activeFrames.add(id);
    return id;
  },
  cancelAnimationFrame: (id: number) => { activeFrames.delete(id); cancelAnimationFrame(id); },
};

// Every mini app (and every restart) has its own "generation": a call coming from a mini
// app already closed (one of its async loops doing a last round) no longer touches anything.
let generation = 0;
export const currentGeneration = () => generation;

/**
 * miniapp.tsx, before every mini app (and every new attempt): everything goes back clean,
 * native (handles, listeners, sounds, sensors, websockets, views) and JS (listeners).
 */
/** keepMessages: a new mini app starting gets the messages queued for it (see queueMessage). */
export function resetMiniapp(keepMessages: boolean | "same" = false) {
  generation++;
  stopTimers();
  listeners.clear();
  messageListeners.clear();
  // A new mini app starting gets only the messages meant for it; what the previous one never
  // read goes with it.
  // "same": the same mini app will run again (after an error): its messages wait for it.
  if (keepMessages !== "same") {
    pendingMessages = keepMessages ? nextAppMessages : [];
    nextAppMessages = [];
  }
  published = "";
  try { if (Kiosk.reset) Kiosk.reset(); } catch {}
}
let published = "";
/** App.tsx: what the mini app wants the account to know, in the heartbeat. */
export function miniappStatus() { return published || undefined; }

/**
 * Messages from the account to the mini app (`mosaipy message <screen> <json>`), at the next
 * heartbeat (within 30 s); and a short mini app status the account sees in "info".
 */
const messages = {
  listen: (fn: (data: any) => void) => {
    messageListeners.add(fn);
    const old = pendingMessages;
    pendingMessages = [];
    old.forEach((d) => { try { fn(d); } catch {} });
    return () => { messageListeners.delete(fn); };
  },
  publish: (status: any) => { published = (typeof status === "string" ? status : JSON.stringify(status)).slice(0, 2000); },
};

/** The messages seen by a mini app: silent once its generation is over. */
export function messagesFor(g: number) {
  return {
    listen: (fn: (data: any) => void) => (g === generation ? messages.listen(fn) : () => {}),
    publish: (status: any) => { if (g === generation) messages.publish(status); },
  };
}

/** The APK version: for mini apps that want to know what's available. */
const apk = (() => {
  try { const v = Kiosk.version(); return { version: v.versionName, code: v.versionCode, base: !!Kiosk.java }; }
  catch { return { version: "", code: 0, base: false }; }
})();

// Base64 without atob/btoa (Hermes in React Native 0.72 doesn't have them).
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0);
    s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < b.length ? B64[(n >> 6) & 63] : "=") + (i + 2 < b.length ? B64[n & 63] : "=");
  }
  return s;
}
function fromBase64(t: string): Uint8Array {
  const clean = t.replace(/[^A-Za-z0-9+/]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let j = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const n = (B64.indexOf(clean[i]) << 18) | (B64.indexOf(clean[i + 1]) << 12) | ((B64.indexOf(clean[i + 2]) & 63) << 6) | (B64.indexOf(clean[i + 3]) & 63);
    if (j < out.length) out[j++] = (n >> 16) & 255;
    if (j < out.length && i + 2 < clean.length) out[j++] = (n >> 8) & 255;
    if (j < out.length && i + 3 < clean.length) out[j++] = n & 255;
  }
  return out;
}

/** Native WebSocket with the browser's shape. */
class MosaipyWebSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = 0;
  protocol = "";
  url: string;
  onopen: ((e: any) => void) | null = null;
  onmessage: ((e: { data: any }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  private id!: number;
  private detach: () => void;
  constructor(url: string, protocols?: string | string[], options: { headers?: Record<string, string>; ignoreCertificates?: boolean; pingMs?: number } = {}) {
    if (!Kiosk.ws) throw unavailable("network.WebSocket");
    this.url = url;
    const queue: any[] = [];
    let ready = false;
    this.detach = events((e) => { if (e.type === "ws") { if (!ready) queue.push(e); else if (e.id === this.id) this.event(e); } });
    try { this.id = Kiosk.ws(JSON.stringify({ url, protocols: protocols ? ([] as string[]).concat(protocols) : [], ...options })); }
    catch (e) { this.detach(); throw e; }
    ready = true;
    queue.filter((e) => e.id === this.id).forEach((e) => this.event(e));
  }
  private event(e: any) {
    if (e.state === "open") { this.readyState = 1; this.protocol = e.protocol || ""; this.onopen && this.onopen({}); }
    else if (e.state === "message") {
      let data: any = e.text;
      if (e.base64 !== undefined) {
        data = fromBase64(e.base64).buffer;
      }
      this.onmessage && this.onmessage({ data });
    } else if (e.state === "closed" || e.state === "error") {
      if (e.state === "error") this.onerror && this.onerror({ message: e.error });
      this.readyState = 3; this.detach();
      this.onclose && this.onclose({ code: e.code || 1006, reason: e.reason || e.error || "" });
    }
  }
  send(data: string | ArrayBuffer | Uint8Array) {
    if (typeof data === "string") return Kiosk.wsSend!(this.id, data, false);
    return Kiosk.wsSend!(this.id, toBase64(data instanceof Uint8Array ? data : new Uint8Array(data)), true);
  }
  close(code = 1000, reason = "") { this.readyState = 2; Kiosk.wsClose!(this.id, code, reason); }
}
network.WebSocket = MosaipyWebSocket;

const Mosaipy = {
  useNow, useScreen, useLocation, useBattery, network, storage, Video, video, NativeView, sound,
  native, display, sensors, permissions, files, system, messages, apk, events,
  base64: { encode: toBase64, decode: fromBase64 },
  cameraUrl,
};

// The WebView mini apps get. The library hands any link it does not load (market:, tel:,
// intent:, mosaipy:...) to Android, which opens another app: a remote page shown on the
// screen could leave the kiosk that way. Here a page navigates only to http(s), about:,
// data: and blob:, within the mini app's originWhitelist; everything else is just not
// opened. A mini app that wants to open another app does it itself (mosaipy.open).
const WEB_SCHEMES = /^(https?|about|data|blob):/i;
const SafeWebView = React.forwardRef<unknown, any>(function SafeWebView(props, ref) {
  const { originWhitelist, onShouldStartLoadWithRequest, ...rest } = props;
  const allowed = ["about:blank", ...((originWhitelist as string[] | undefined) || ["http://*", "https://*"])].map(originMatcher);
  return React.createElement(WebView.default as any, {
    ...rest,
    ref,
    // window.open and target=_blank go through another path (a new window) that the check
    // below does not see: with one window only, they load here and are checked.
    setSupportMultipleWindows: false,
    originWhitelist: ["*"],
    onShouldStartLoadWithRequest: (e: { url: string }) => {
      if (!WEB_SCHEMES.test(e.url) || !allowed.some((ok) => ok(e.url))) return false;
      return onShouldStartLoadWithRequest ? onShouldStartLoadWithRequest(e) : true;
    },
  });
});

export const MODULES: Record<string, unknown> = {
  react: React,
  "react/jsx-runtime": JsxRuntime,
  "react-native": ReactNative,
  mosaipy: Mosaipy,
  "mosaipy/native": native,
  "expo-device": Device,
  "expo-location": Location,
  "expo-battery": Battery,
  // Web pages, panels, MJPEG/HLS streams, dashboards, maps, charts: anything with a URL.
  "react-native-webview": { ...WebView, default: SafeWebView, WebView: SafeWebView },
};
