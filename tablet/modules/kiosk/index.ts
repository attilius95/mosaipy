import { requireNativeModule, requireNativeView } from "expo";

export type KioskStatus = {
  deviceOwner: boolean;
  defaultLauncher: boolean;
  overlay: boolean;
  overlayNeeded: boolean;
  batteryNeeded: boolean;
  batteryExempt: boolean;
  locked: boolean;
  android: number;
};

type Kiosk = {
  status(): KioskStatus;
  fullScreen(): boolean;
  lock(): boolean;
  unlock(): boolean;
  requestOverlay(): boolean;
  requestBatteryExemption(): boolean;
  chooseLauncher(): boolean;
  openAppSettings(): boolean;
  deviceOwnerCommand(): string;
  version(): { versionCode: number; versionName: string };
  installUpdate(url: string, sha256: string): Promise<string>;
  installApk?(url: string, sha256: string): Promise<string>;
  canInstallPackages?(): boolean;
  removeInstalledApps?(): number;
  wipeWebData?(): boolean;
  resetDevicePolicies?(): boolean;
  tcp(host: string, port: number, ms: number): Promise<{ result: string; ms: number }>;
  rtsp(host: string, port: number, path: string, ms: number): Promise<string>;
  localAddresses(): string[];
  arp(): { ip: string; mac: string }[];
  scan(prefix: string, ports: number[], ms: number): Promise<{ ip: string; ports: string[] }[]>;
  rtspProbe(host: string, port: number, path: string, user: string, passwords: string[], ms: number): Promise<any>;
  tone(type: string, ms: number): boolean;
  speak(text: string, language: string): boolean;
  onvif(url: string, user: string, password: string, body: string, ms: number): Promise<{ status: number; text: string; error?: string }>;
  openSettings(): void;
  /** Only the Wi-Fi page: out of lock task, but the kiosk restrictions stay (no debugging, no safe boot). */
  openWifi?(): boolean;
  /** Wipes the tablet natively at the next start, then restarts (Wipe.kt). */
  wipe?(next: string | null, keepPublisher?: boolean): boolean;
  /** true if the app may add Wi-Fi networks itself (Device Owner, or Android before 10). */
  wifiCanConfigure?(): boolean;
  wifiScan?(): Promise<{ ssid: string; security: string; level: number; connected: boolean }[]>;
  wifiConnect?(ssid: string, password: string, security: string): Promise<{ ok: boolean; error?: string }>;
  wifiCurrent?(): string | null;
  /** Time since boot (ms) and an id of this boot: a clock the network can't move. */
  bootClock?(): { elapsed: number; boot: string };
  restart(): boolean;
  // The native bridge: everything in JSON (see Bridge.kt, Device.kt, OpenNetwork.kt).
  java?(request: string): string;
  javaAsync?(request: string): Promise<string>;
  javaUi?(request: string): Promise<string>;
  http?(json: string): Promise<string>;
  udp?(json: string): Promise<string>;
  tcpExchange?(json: string): Promise<string>;
  wifi?(): any;
  volume?(stream: string, level: number): number;
  play?(source: string, options: string): number;
  stopAudio?(id: number): void;
  speakWith?(text: string, options: string): boolean;
  stopSpeaking?(): void;
  voiceLanguages?(): string[];
  microphone?(ms: number): Promise<any>;
  brightness?(v: number): boolean;
  keepScreenOn?(on: boolean): boolean;
  screenOn?(): boolean;
  screenOff?(): boolean;
  rebootDevice?(): boolean;
  sensors?(): any[];
  listenSensor?(type: number, everyMs: number): number;
  stopSensor?(id: number): void;
  permissions?(names: string[]): Record<string, boolean>;
  requestPermissions?(names: string[]): boolean;
  openIntent?(json: string): boolean;
  sendBroadcast?(json: string): boolean;
  apps?(): any[];
  shell?(command: string[], ms: number): Promise<any>;
  filesDir?(): string;
  filePath?(name: string): string;
  download?(url: string, name: string, sha256: string): Promise<any>;
  readFile?(name: string, base64: boolean): Promise<string | null>;
  writeFile?(name: string, data: string, base64: boolean, append: boolean): Promise<boolean>;
  listFiles?(sub: string): any[];
  removeFile?(name: string): boolean;
  storageSpace?(): any;
  // Lifecycle, cleanup, views.
  reset?(): boolean;
  ws?(json: string): number;
  wsSend?(id: number, data: string, base64: boolean): boolean;
  wsClose?(id: number, code: number, reason: string): boolean;
  foregroundService?(json: string): boolean;
  videoCommand?(name: string, json: string): Promise<any>;
  alive?(): boolean;
  keys?(enabled: boolean, consume: number[]): boolean;
  safeModeMs?(): number;
  accessibility?(keys: boolean, events: boolean): boolean;
};

const nativeModule = requireNativeModule<Kiosk>("MosaipyKiosk");
export default nativeModule;

/**
 * Native events (onEvent) as JS objects. Expo 52+ has addListener on the module; Expo 49
 * (the Android 5 APK) wants an EventEmitter built on the module.
 */
export function listenEvents(fn: (e: any) => void): () => void {
  const handler = (x: any) => {
    try { fn(JSON.parse(x && x.json ? x.json : "{}")); } catch {}
  };
  const m: any = nativeModule;
  let sub: any = null;
  try {
    if (typeof m.emit === "function" && typeof m.addListener === "function") sub = m.addListener("onEvent", handler);
    else {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { EventEmitter } = require("expo-modules-core");
      sub = new EventEmitter(m).addListener("onEvent", handler);
    }
  } catch {}
  return () => { try { sub && sub.remove(); } catch {} };
}

/** Hosts an Android View built through the bridge (handle). */
export const NativeHostView: any = (() => {
  try {
    requireNativeModule("MosaipyNativeView");
    return requireNativeView("MosaipyNativeView");
  } catch {
    return null;
  }
})();

/** The native video view (Media3, any source). Used through mosaipy's <Video>. */
export const NativeVideoView: any = (() => {
  try {
    return requireNativeView("MosaipyKiosk");
  } catch {
    return null;
  }
})();
