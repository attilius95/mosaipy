// Types of the `mosaipy` module that the tablet app passes to mini apps
// (implementation: tablet/src/modules.ts). This file is the public contract of the
// mini-app API, served at /mosaipy.d.ts.
//
// The tablet app is a fixed base: new needs are solved with the generic primitives below,
// or with the `native` bridge to all of Android, not with a new version of the app.
//
// Rules for every mini app:
// - Whatever a mini app contains (camera passwords, tokens, report URLs) reaches every screen
//   it is shown on, as readable code: show it only on screens you paired yourself, from a
//   code read on the tablet.
// - Stop timers, loops and listeners in the cleanup of your useEffect. When the mini app
//   changes, the base releases the native resources, but a JS loop still alive would keep
//   calling them.
// - setTimeout/setInterval/requestAnimationFrame inside a mini app belong to it:
//   they are cancelled automatically when the mini app changes; at most 2000 active
//   setTimeout and 100 active setInterval (minimum interval 16 ms). An error inside a timer,
//   a callback or an event listener stops the mini app (error screen, new attempt after
//   60 s), not the app.
// - Errors in Promises without .catch don't stop the mini app: they reach the
//   account as "unhandled promise rejection: ..." (info.error). Handle them yourself anyway
//   (try/catch with await).
// - Videos fall back to the software decoder when the hardware ones are exhausted
//   (cheap tablets with several cameras); messages.listen/publish of a mini app that has
//   already been closed do nothing.
// - Android 5 (the compat APK): every time the camera is opened (a <Video> with a camera://
//   url, or android.hardware.Camera through the bridge) Android leaks 2 AudioFlinger sessions,
//   which are freed only when the app restarts. It is an Android system bug: avoid opening
//   and closing the camera in a loop.
//
// Allowed imports: react, react/jsx-runtime, react-native, mosaipy, mosaipy/native,
// expo-location, expo-battery, expo-device, react-native-webview.
//
// The WebView loads only http(s), about:, data: and blob: pages within its originWhitelist
// (compared by scheme, host and port; "*.example.com" = that domain and its subdomains; no
// port = the scheme's default, so write "http://192.168.1.20:8080" or "http://192.168.1.20:*"
// for another one). The check is on the pages the view navigates to: iframes inside a page are
// up to that page. A navigation the check can't decide within a quarter of a second (the
// mini app's JavaScript busy) is not loaded. Other links (tel:, market:, intent:...) and addresses with "user:password@" are not
// opened, and window.open / target=_blank stay in the same view. To open another app, use
// mosaipy.open; for a camera with a password, the mosaipy video and http functions.
// A page in the WebView never gets the tablet's camera or microphone (getUserMedia is
// refused): what a page or something it embeds would film can't be seen on the
// screen. The tablet's camera is shown with mosaipy's Video and "camera://back" / "camera://front".

declare module "mosaipy" {
  // ================================================================ video

  /** Status events of a <Video>, in `onStatus`. */
  type VideoStatus =
    /** Connecting / buffering. */
    | "loading"
    /** Playing (live stream connected, or file playing). */
    | "live"
    /** No new frame for `params.frozenMs` (12 s): the stream is restarted. Only with motion/follow. */
    | "frozen"
    /** An error; `detail` has the cause. The player retries (see params.retry). */
    | "error"
    /** The video ended (an RTSP stream that "ends" has dropped and is retried). */
    | "ended"
    /** The video size is known: `detail` is "WIDTHxHEIGHT". */
    | "size";

  type MotionEvent = {
    /**
     * Share of the picture that moved, 0..1. 0 = everything still again (sent once after
     * motion). -1 only for `grid` events.
     */
    level: number;
    /** Bounding box of the motion, as fractions of the video (only when level >= threshold). */
    x?: number;
    y?: number;
    w?: number;
    h?: number;
    /** true: the whole scene changed (camera turned, light switched): the background restarts. */
    scene?: boolean;
    /** With params.grid: the raw 64x36 grey frame, base64 (one byte per point). */
    grid?: string;
    gridWidth?: number;
    gridHeight?: number;
  };

  type VideoParams = {
    /** Analysis step, ms (default 600). */
    stepMs?: number;
    /** Grey difference that makes a point "changed" (default 24). */
    pixelDiff?: number;
    /** Edge difference that makes a changed point "real" (default 14). */
    edgeDiff?: number;
    /** Ignore pure light changes by checking edges (default true). */
    edges?: boolean;
    /** Points the edge zone grows by (default 2, 0..8). */
    grow?: number;
    /** Points that change more often than this (0..1) are ignored: clocks, trees (default 0.2). */
    maxActivity?: number;
    /** Changed neighbours a point needs to count (default 2). */
    neighbors?: number;
    /** Share of the picture above which it's a scene change, not motion (default 0.5). */
    sceneChange?: number;
    /** Background adaptation where there's motion (default 0.02). */
    backgroundSlow?: number;
    /** Background adaptation elsewhere (default 0.1). */
    backgroundFast?: number;
    /** Identical frames for this long = frozen stream, restarted (default 12000). */
    frozenMs?: number;
    /** Maximum zoom of `follow` (default 2.2). */
    maxZoom?: number;
    /** After this long without motion `follow` zooms back out (default 5000). */
    returnMs?: number;
    /** Send the raw 64x36 grey grid in onMotion at every step. */
    grid?: boolean;
    /** Send onMotion at every step, even without motion. */
    always?: boolean;
    /** RTSP over UDP instead of TCP. */
    udp?: boolean;
    /** Connection/read timeout, ms (RTSP default 8000, HTTP default 15000). */
    timeoutMs?: number;
    /** Retry after an error (default true). */
    retry?: boolean;
    /** Delay before retrying, ms (default 5000). */
    retryMs?: number;
    /** Small buffers also for non-RTSP sources (RTSP always has them). */
    lowLatency?: boolean;
    /** Snapshot size and JPEG quality (defaults 320, 180, 55). */
    snapshotWidth?: number;
    snapshotHeight?: number;
    snapshotQuality?: number;
    /** Requested camera preview size (defaults 1280x720; the closest supported is used). */
    width?: number;
    height?: number;
    /** Force the TextureView surface (needed to read frames, clip, zoom). */
    texture?: boolean;
  };

  type VideoProps = {
    /**
     * Any source: rtsp:// (credentials in the URL: rtsp://user:password@host:554/path),
     * http(s) (mp4, HLS .m3u8, DASH .mpd), a downloaded file (files.path(name)),
     * "camera://back" or "camera://front" (the tablet's camera).
     */
    url: string;
    /** Fill the box, cropping the edges (default: fit). */
    fill?: boolean;
    /** Video clipped to a circle. */
    circle?: boolean;
    /** Frame analysis on the tablet (about twice a second): calls onMotion. Implied by onMotion. */
    motion?: boolean;
    /** Digital zoom that follows the motion. */
    follow?: boolean;
    /** Share of the picture that must change to count as motion (default 0.015). */
    threshold?: number;
    style?: any;
    onStatus?: (e: { status: VideoStatus; detail: string }) => void;
    onMotion?: (e: MotionEvent) => void;
    /** Changing this number requests a frame (JPEG base64) in onSnapshot. */
    snapshot?: number;
    /** `n` is the snapshot number that was requested. */
    onSnapshot?: (e: { n: number; jpeg: string }) => void;
    /** Play the source's audio (default false). */
    audio?: boolean;
    /** 0..1 (default 1). */
    volume?: number;
    /** Loop the video. */
    loop?: boolean;
    paused?: boolean;
    /** The analysis and video numbers. */
    params?: VideoParams;
    /** Manual digital zoom; centre (x, y) as fractions of the video. null = none. */
    zoom?: { scale: number; x?: number; y?: number } | null;
    /** Changing the number seeks the video to those milliseconds. */
    seekTo?: number;
    /** A name to control it with video(name). */
    name?: string;
  };
  /** The native video player (Media3): live streams, files, HLS/DASH, the tablet's camera. */
  export function Video(props: VideoProps): any;

  type VideoState = {
    /** Position, ms. */
    ms: number;
    /** Duration, ms (-1 = live / unknown). */
    duration: number;
    bufferMs: number;
    playing: boolean;
    state: "buffering" | "ready" | "ended" | "idle";
    width: number;
    height: number;
  };
  /** Commands to a <Video name="...">. Each one returns the state after the command. */
  export function video(name: string): {
    status(): Promise<VideoState | { state: "camera" | "idle" } | { error: string }>;
    seek(ms: number): Promise<VideoState | { error: string }>;
    pause(): Promise<VideoState | { error: string }>;
    resume(): Promise<VideoState | { error: string }>;
    /** Playback speed (1 = normal). */
    speed(value: number): Promise<VideoState | { error: string }>;
    /** 0..1 (heard only with the `audio` prop). */
    volume(value: number): Promise<VideoState | { error: string }>;
    /** Reconnects / reopens the source. */
    restart(): Promise<VideoState | { error: string }>;
  };

  /** An Android View built through the bridge, inside the layout (maps, PDF, SDK views). */
  export function NativeView(props: { object: Handle | number; style?: any }): any;

  // ================================================================ sound and speech

  /** Audio streams (Android volume channels). "call" is the same as "voice". */
  type AudioStream = "music" | "alarm" | "notification" | "ring" | "system" | "voice" | "call";

  type SpeakOptions = {
    /** BCP 47 tag (default: the tablet's language, else "en-US"). Use a full tag ("it-IT", "en-US"): on Android 5 the Pico engine crashes with languages without a country ("eng"). */
    language?: string;
    /** 1 = normal. */
    rate?: number;
    /** 1 = normal. */
    pitch?: number;
    /** Default "alarm". */
    stream?: AudioStream;
    /** Append to what is being said instead of interrupting it. */
    queue?: boolean;
    /** Id echoed in the "speech" events (default "mosaipy"). */
    id?: string;
    /** On the alarm stream, raise its volume to at least 80% first (default true). */
    raiseVolume?: boolean;
  };

  export const sound: {
    /** A tone without files: "alarm" = siren, "alert" = two beeps, "beep". On the alarm stream, volume raised to 80%. ms 100..30000. */
    tone(type?: "alarm" | "alert" | "beep", ms?: number): boolean;
    /**
     * Speaks the text (the tablet's text-to-speech). The second argument is a language tag
     * (default: the tablet's own language) or the options. Events {type:"speech"} in `events`.
     */
    speak(text: string, language?: string | SpeakOptions): boolean;
    /** Stops speaking. */
    stopSpeaking(): void;
    /** Language tags the voice can speak (empty until speech has started once). */
    languages(): string[];
    /** Plays a file or a URL; returns an id. Events {type:"audio", id, state} in `events`. */
    play(source: string, options?: { stream?: AudioStream; volume?: number; loop?: boolean }): number;
    /** Stops a sound, or all of them without an id. */
    stop(id?: number): void;
    /** Volume of a stream, 0..1; with `level` (0..1) it sets it first. -1 = unavailable. */
    volume(stream?: AudioStream, level?: number): number;
    /** Noise level over `ms` (needs RECORD_AUDIO). rms and peak 0..1. */
    microphone(ms?: number): Promise<{ rms: number; peak: number; db: number } | { error: string }>;
  };

  // ================================================================ the bridge

  /**
   * A Java object held by the tablet. Pass it back as it is (or {h}); a bare number is a
   * number, not a handle (except in NativeView and native.release).
   */
  type Handle = { h: number; class: string; text: string; enum?: string };

  /** The special objects of the bridge, usable wherever an object is expected. */
  type SpecialObject =
    /** The application Context ("application" is an alias). */
    | "context"
    | "application"
    /** The current Activity. */
    | "activity"
    /** The ReactContext. */
    | "react"
    /** The calling Thread. */
    | "thread"
    /** Looper.getMainLooper(). */
    | "mainLooper"
    /** The accessibility service instance, if enabled in Android settings. */
    | "accessibility"
    /** The notification listener instance, if notification access is enabled. */
    | "notifications";

  /**
   * A value passed to Java. Plain JSON values are converted to the parameter type
   * (numbers to int/long/float/double, strings to String/CharSequence/char/Uri/long, arrays to
   * Java arrays). Special objects:
   *   {h: n}                     a handle
   *   {"$": i}                   the result of step i (in a sequence)
   *   {special: SpecialObject}   a special object
   *   {base64: "..."}            a byte[]
   *   {classOf: "java.lang.String"}  a Class
   *   {array: "int", values: [...]}  a typed Java array
   *   {type: "long", value: 5}   a value with an exact Java type (see native.typed)
   *   {map: {k: v}}              a HashMap<String, Object>
   */
  type JavaValue = any;

  /**
   * A raw bridge request (native.java / javaAsync / javaUi). Values in args are JavaValue.
   * Answers are {v: value}; the helpers unwrap them and throw on {error}.
   *   {op: "static", class, name, args?, types?}   static method
   *   {op: "new", class, args?, types?}            constructor
   *   {op: "method", object, name, args?, types?}  instance method
   *   {op: "get", class | object, name}            read a field
   *   {op: "set", class | object, name, args: [value]}  write a field
   *   {op: "class", class}                         a Class object
   *   {op: "implement", interfaces, ...ImplementOptions}
   *   {op: "receiver", actions, ...ReceiverOptions}
   *   {op: "values", object}                       content of a collection (see native.values)
   *   {op: "release", object: id | id[]}           releases handles, streams, receivers
   *   {op: "releaseAll"} / {op: "reset"}           releases everything
   *   {op: "sequence", steps: Request[]}           several steps; {"$": i} = result of step i
   *   {op: "loadDex", paths, libraryPath?}
   *   {op: "thread", request}                      (see native.thread)
   *   {op: "stream", object, chunk?, text?}        (see native.stream)
   *   {op: "reply", call, value}                   answer to a waiting listener call
   *   {op: "count"}                                live handles
   * Common keys: `types` = exact parameter types ("int", "java.lang.String", "byte[]"...),
   * `ui: true` = run on the main thread, `timeoutMs` = how long to wait for the main thread
   * (default 15000).
   */
  type Request = { op: string; [key: string]: any };

  type ImplementOptions = {
    /** Fixed values returned to Java, by method name. */
    returns?: Record<string, JavaValue>;
    /**
     * ms: Java waits for the value returned by fn (also a Promise). Return {original: true}
     * to run the original method (for a class). On the main thread at most 2 s; never when
     * the call comes from a synchronous native.java on the JS thread.
     */
    waitMs?: number;
    /** Wait for JS only for these methods. */
    waitFor?: string[];
    /** Only these methods become events. */
    methods?: string[];
    /** At most one event every so many ms, per method. */
    everyMs?: number;
    /** Arguments as handles (default true); false = only their JSON form. */
    handles?: boolean;
    /** For a class: also run the original method after the event (default true). */
    super?: boolean;
    /** For a class: constructor arguments and (optional) exact types. */
    constructorArgs?: JavaValue[];
    constructorTypes?: string[];
  };

  type ReceiverOptions = {
    /** Data schemes for the IntentFilter (e.g. "package"). */
    schemes?: string[];
    categories?: string[];
    priority?: number;
    /** Permission the sender must hold. */
    permission?: string;
    /**
     * Receive broadcasts from other apps (default false: system and own app only). On Android
     * 13+ some system broadcasts (e.g. DownloadManager.ACTION_DOWNLOAD_COMPLETE, and the
     * sticky value of BATTERY_CHANGED) arrive only with exported: true.
     */
    exported?: boolean;
    /** Parcelable extras (UsbDevice, BluetoothDevice, Tag...) as handles, plus `intent`. Default false. */
    handles?: boolean;
  };

  type BroadcastEvent = { action: string; data: string | null; extras: Record<string, any>; intent?: Handle };

  /**
   * The BRIDGE to all of Android (Java reflection). Examples:
   *   native.get("android.os.Build", "MODEL")
   *   const am = native.method("context", "getSystemService", "audio")
   *   native.implement(["android.hardware.SensorEventListener"], (method, args) => ...)
   *   native.implement(["android.bluetooth.BluetoothGattCallback"], ...)   // abstract class
   * Also importable as the module "mosaipy/native".
   */
  export const native: {
    /** The bridge exists. */
    available: boolean;
    /** The raw native module (MosaipyKiosk). Internal, may change. */
    module: any;
    /** Same as mosaipy.events. */
    events(fn: (e: AndroidEvent) => void): () => void;
    /** A raw request, synchronous, on the JS thread (quick things only). */
    java(request: Request): any;
    /** A raw request off the JS thread (network, files, Bluetooth...). */
    javaAsync(request: Request): Promise<any>;
    /** A raw request on Android's main thread (views, window, some system APIs). */
    javaUi(request: Request): Promise<any>;
    static(cls: string, name: string, ...args: JavaValue[]): any;
    "new"(cls: string, ...args: JavaValue[]): any;
    method(object: Handle | SpecialObject | number, name: string, ...args: JavaValue[]): any;
    /** A field: of a class (a name with a dot, e.g. "android.os.Build") or of an object. */
    get(objectOrClass: Handle | SpecialObject | string, name: string): any;
    /**
     * Content of arrays, lists, maps, Bundles, Iterators, SparseArrays, Cursors (all rows).
     * For Cursors of providers that forbid some columns (e.g. DownloadManager on Android 7+)
     * query only the columns you need.
     */
    values(object: Handle): any;
    /** Releases handles (closing what they hold) and streams. */
    release(...objects: (Handle | number)[]): void;
    /** A value with the exact Java type: typed("long", 5), typed("float", 0.5). */
    typed(type: string, value: any): { type: string; value: any };
    /**
     * A Java listener: interfaces, or an abstract or concrete class as the first
     * name. Every call reaches fn(method, args). The third argument is either the fixed
     * return values {method: value} or the options. Events: {type:"java", proxy, method, args, call?}.
     */
    implement(classes: string[], fn: (method: string, args: any[]) => any, options?: ImplementOptions | Record<string, JavaValue>): Handle & { detach(): void };
    /**
     * Listens to Android broadcasts. Events: {type:"broadcast", receiver, action, data, extras, intent?}.
     * Before Android 13 any installed app can send to these receivers: like links and NFC tags,
     * what arrives is untrusted input.
     */
    receiver(actions: string[], fn: (e: BroadcastEvent) => void, options?: ReceiverOptions): Handle & { detach(): void };
    /** Several steps in one call; {"$": i} = result of step i. Returns every step's result. */
    sequence(steps: Request[], ui?: boolean): any[];
    /** A class as an object (also from a loaded library). */
    class(name: string): Handle;
    /** Loads a Java library (.dex/.jar/.apk, downloaded with files.download): its classes are then used by name. */
    loadDex(paths: string | string[], libraryPath?: string): Handle;
    /** A request on its own thread (blocking things: accept, connect, read). Resolves with its value. */
    thread(request: Request): Promise<any>;
    /**
     * Reads an InputStream in chunks on its own thread. fn gets base64 (or text
     * with {text: true}); at the end fn(null, error?). chunk = max bytes per call (default 8192).
     */
    stream(stream: Handle, fn: (data: string | null, error?: string) => void, options?: { chunk?: number; text?: boolean }): { id: number; close(): void };
    /** Live handles (to spot leaks). */
    count(): number;
  };

  /**
   * Every event coming from Android, by `type`:
   *   "java"          {proxy, method, args, call?} or {proxy, method, error}   (native.implement)
   *   "broadcast"     {receiver, action, data, extras, intent?}                (native.receiver)
   *   "sensor"        {id, sensor, values, accuracy}                           (sensors.listen)
   *   "audio"         {id, state: "playing"|"ended"|"error", detail?}          (sound.play)
   *   "speech"        {id, state: "start"|"done"|"error", detail?}             (sound.speak)
   *   "thread"        {id, v} or {id, error}                                    (native.thread)
   *   "stream"        {id, base64|text} and at the end {id, end: true, error?} (native.stream)
   *   "ws"            {id, state: "open"|"message"|"closed"|"error", text|base64, code, reason, protocol, error}
   *   "activity"      {event: "result", requestCode, resultCode, data, intent?}
   *                   {event: "intent", action, data, intent}  (NFC, USB attached, mosaipy:// links)
   *                   {event: "foreground"} / {event: "background"}
   *                   A mosaipy:// link or an NFC tag comes from whoever is near the tablet
   *                   or wrote the link: treat it as untrusted input, like a form field.
   *   "service"       {state: "active"|"error", error?}                        (system.service)
   *   "key"           {code, action, repeat?, char?, source: "window"|"accessibility"}
   *   "accessibility" {state: "active"} or {eventType, package, class, text}
   *   "notification"  {state: "posted"|"removed", package, id, key, title, text}
   */
  type AndroidEvent = { type: string; [key: string]: any };
  export function events(fn: (e: AndroidEvent) => void): () => void;

  // ================================================================ device

  /** The tablet's display. */
  export const display: {
    /** Window brightness 0..1, or -1 to go back to the system's. */
    brightness(v: number): boolean;
    /** Keep the screen on (the app does it by default; reset after every mini app). */
    keepOn(on: boolean): boolean;
    /** Wakes the screen up. */
    turnOn(): boolean;
    /** Turns the screen off: only as Device Owner, otherwise false (dim it instead). */
    turnOff(): boolean;
    /** Reboots the tablet: Device Owner on Android 7+ only, otherwise false. */
    rebootTablet(): boolean;
    /** Restarts the Mosaipy app. */
    restartApp(): boolean;
  };
  /** Sensors (android.hardware.Sensor types: 1 accelerometer, 5 light, 8 proximity...). */
  export const sensors: {
    list(): { type: number; name: string; vendor: string }[];
    /** At most one call every `everyMs` (default 500). Returns the function to stop. */
    listen(type: number, fn: (values: number[]) => void, everyMs?: number): () => void;
  };
  /** Android permissions ("CAMERA", "RECORD_AUDIO" or full names). */
  export const permissions: {
    check(names: string[]): Record<string, boolean>;
    /** Shows Android's dialog; read the answer later with check(). */
    request(names: string[]): boolean;
  };
  /** Files in the mini apps' folder (inside the app; names are relative to it). */
  export const files: {
    /** The folder's absolute path. */
    dir(): string;
    /** Absolute path of a file, usable as a <Video> url or in sound.play. */
    path(name: string): string;
    /** Downloads a URL (even large); with sha256 the file is checked. */
    download(url: string, name: string, sha256?: string): Promise<{ ok: true; bytes: number; path: string; sha256: string } | { ok: false; error: string }>;
    /** null if the file doesn't exist. */
    read(name: string, base64?: boolean): Promise<string | null>;
    write(name: string, data: string, base64?: boolean, append?: boolean): Promise<boolean>;
    /** The content of a sub-folder (default the root); `modified` is epoch ms. */
    list(sub?: string): { name: string; bytes: number; directory: boolean; modified: number }[];
    /** Deletes a file or a folder (recursively). */
    remove(name: string): boolean;
    space(): { free: number; total: number } | null;
    /** A content:// URI to hand to other apps. */
    uri(name: string): string;
  };
  /**
   * An Intent as JSON. extras: strings, numbers, booleans, string arrays; {"int": n},
   * {"long": n}, {"float": n} to force the type.
   */
  type IntentJson = {
    action?: string; data?: string; type?: string; package?: string; class?: string;
    categories?: string[]; extras?: Record<string, any>; flags?: number;
  };
  /** Apps, intents and system commands. */
  export const system: {
    /** startActivity. */
    open(intent: IntentJson): boolean;
    /** sendBroadcast. */
    broadcast(intent: IntentJson): boolean;
    /** The launchable apps. */
    apps(): { package: string; name: string; class: string }[];
    /** Runs a program (no root). code -1 + timedOut on timeout (default 10000 ms). */
    shell(command: string[], ms?: number): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>;
    /**
     * Installs another APK: with Android's confirmation, or silently as Device Owner (then
     * sha256 is required). Result: "installing" | "confirm" | "permission" | "checksum" | "error: ...".
     */
    installApk(url: string, sha256: string): Promise<string>;
    device(): { manufacturer: string | null; model: string | null; android: string | null; api: number | null };
    /** The foreground service (persistent notification) that keeps the process alive. */
    service: {
      /**
       * Starts or updates it. Types whose permission is missing are dropped; "media" is the
       * fallback. "projection" needs the screen-capture consent first (startForResult).
       */
      start(o?: { title?: string; text?: string; channel?: string; types?: ("media" | "device" | "location" | "camera" | "microphone" | "projection")[] }): boolean;
      stop(): boolean;
    };
    /** The activity's events ("result", "intent", "foreground", "background"). Returns the function to stop. */
    activity(fn: (e: { type: "activity"; event: "result" | "intent" | "foreground" | "background"; [k: string]: any }) => void): () => void;
    /**
     * The generic accessibility service (enabled in Android settings): keys of the
     * whole tablet ({type:"key", source:"accessibility"}) and accessibility events
     * ({type:"accessibility"}). Returns true if it is enabled. The instance through the
     * bridge: special object "accessibility". Other apps' notifications (notification access):
     * {type:"notification"} events, instance "notifications".
     */
    accessibility(o?: { keys?: boolean; events?: boolean }): boolean;
    /**
     * The app's physical keys (remote, D-pad, volume, HID readers). `consume` =
     * KeyEvent codes not passed on to Android (e.g. 24/25 volume). Returns the function to stop.
     */
    keys(fn: (e: { code: number; action: number; repeat: number; char: number }) => void, consume?: number[]): () => void;
    /** Opens an activity and waits for its result. */
    startForResult(intent: IntentJson, requestCode?: number): Promise<{ requestCode: number; resultCode: number; data: string | null; intent?: Handle }>;
  };

  // ================================================================ account and app

  /** Messages from the account (`mosaipy message <screen> <json>`, delivered within 30 s) and a short status shown in the account. */
  export const messages: {
    /** Messages that arrived before listening are delivered at once (the last 20). Returns the function to stop. */
    listen(fn: (data: any) => void): () => void;
    /** A short status (string or JSON, max 2000 characters) sent with every heartbeat (info.miniappStatus). */
    publish(status: any): void;
  };
  /** The installed APK: version name, versionCode, and `base` (always true). */
  export const apk: { version: string; code: number; base: boolean };
  /** Base64 without atob/btoa (missing on Android 5's Hermes). */
  export const base64: { encode(b: Uint8Array): string; decode(t: string): Uint8Array };
  /** The current time, updated every `everyMs` (default 1000), aligned to the second. */
  export function useNow(everyMs?: number): Date;
  /** Screen size, and the name and pairing code given by the account. */
  export function useScreen(): { width: number; height: number; landscape: boolean; name: string; code: string };
  /** The tablet's location, every 10 minutes; null without permission or until available. */
  export function useLocation(): { latitude: number; longitude: number } | null;
  /** level 0..1 (-1 if unknown). */
  export function useBattery(): { level: number; charging: boolean };
  /** Storage on the tablet: it never goes to the server. For settings and passwords. */
  export const storage: {
    /** The keys starting with `prefix`. */
    list(prefix?: string): Promise<string[]>;
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    remove(key: string): Promise<void>;
  };

  // ================================================================ network

  type WebSocketLike = {
    readyState: number; protocol: string; url: string;
    onopen: ((e: any) => void) | null;
    onmessage: ((e: { data: string | ArrayBuffer }) => void) | null;
    onclose: ((e: { code: number; reason: string }) => void) | null;
    onerror: ((e: { message: string }) => void) | null;
    send(data: string | ArrayBuffer | Uint8Array): boolean;
    close(code?: number, reason?: string): void;
  };

  export const network: {
    /** Tries a TCP port. */
    tcp(host: string, port: number, ms?: number): Promise<{ result: "open" | "refused" | "timeout" | "unreachable" | string; ms: number }>;
    /** The tablet's IPv4 addresses. */
    localAddresses(): string[];
    /** IP -> MAC of the devices seen recently. Empty from Android 10. */
    arp(): { ip: string; mac: string }[];
    /** Scans a /24 network (prefix "192.168.1") in parallel: the addresses with at least one port that answered; `ports` = the open ones. */
    scan(prefix: string, ports: number[], ms?: number): Promise<{ ip: string; ports: string[] }[] | null>;
    /**
     * Full HTTP. Basic/Digest (MD5, SHA-256) with user/password, self-signed
     * (the password answers only the address given, not where a redirect leads; Basic only if
     * the device asks for it, and never over http to a device that asked for Digest before),
     * certificates with ignoreCertificates, binary bodies and responses, total time limit.
     * Defaults: ms 15000, totalMs ms*4, maxBytes 50 MB, method GET (POST with a body),
     * type application/octet-stream, response "text", followRedirects true.
     * On failure: {status: 0, error, ms}.
     */
    http(o: {
      url: string; method?: string; headers?: Record<string, string>; text?: string; base64?: string; body?: string; type?: string;
      ms?: number; totalMs?: number; maxBytes?: number; user?: string; password?: string; ignoreCertificates?: boolean;
      response?: "text" | "base64"; followRedirects?: boolean;
    }): Promise<{ status: number; headers?: Record<string, string>; allHeaders?: Record<string, string[]>; text?: string; base64?: string; truncated?: boolean; url?: string; error?: string; ms: number }>;
    /** UDP with broadcast and multicast (SSDP, mDNS, Wake-on-LAN, smart devices). Listens `listenMs` for up to `max` replies (default 100); `repeat` sends 1..10 times. */
    udp(o: { host?: string; port?: number; text?: string; base64?: string; broadcast?: boolean; group?: string; localPort?: number; listenMs?: number; max?: number; repeat?: number; response?: "text" | "base64" }): Promise<{ replies: { from: string; port: number; text?: string; base64?: string }[]; error?: string }>;
    /** Raw TCP: sends and reads the reply for `waitMs` (default 1500) or until `end` (printers, projectors, control units, Modbus). */
    exchange(o: { host: string; port: number; text?: string; base64?: string; ms?: number; waitMs?: number; end?: string; tls?: boolean; ignoreCertificates?: boolean; response?: "text" | "base64" }): Promise<{ text?: string; base64?: string; error?: string }>;
    /** The Wi-Fi in use (the SSID needs the location permission from Android 8). rssi in dBm, level 0..4. */
    wifi(): { enabled: boolean; ssid?: string; bssid?: string; rssi?: number; level?: number; mbps?: number; ip?: string } | null;
    /** Native WebSocket (browser shape) with headers, and modern root certificates on Android 5. */
    WebSocket: {
      new (url: string, protocols?: string | string[], options?: { headers?: Record<string, string>; ignoreCertificates?: boolean; pingMs?: number }): WebSocketLike;
    };
    /** @deprecated use network.exchange (RTSP OPTIONS/DESCRIBE by hand). */
    rtsp(host: string, port?: number, path?: string, ms?: number): Promise<string>;
    /**
     * @deprecated use network.exchange. Tries the passwords one by one on an RTSP DESCRIBE:
     * {ok: true, index, sdp, auth: "none"|"digest"|"basic"} | {ok: false, response | error | exhausted | unavailable}.
     */
    rtspProbe(host: string, port: number, path: string, user: string, passwords: string[], ms?: number): Promise<any>;
    /** @deprecated use network.http (build the signed SOAP in the mini app). `body` is the content of <s:Body>. */
    onvif(url: string, user: string, password: string, body: string, ms?: number): Promise<{ status: number; text: string; error?: string }>;
  };
  /** An rtsp:// URL with encoded credentials: rtsp://user:password@ip:port/path. */
  export function cameraUrl(c: { ip: string; port: number; path: string; user?: string; password?: string }): string;
}

declare module "mosaipy/native" {
  import { native } from "mosaipy";
  export = native;
}
