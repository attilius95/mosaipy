// The screen's three calls to the server: announce, heartbeat, bundle.
import { original } from "./lock";
import * as Crypto from "expo-crypto";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Kiosk from "../modules/kiosk";
import { keyPair, sign, syncClock } from "./identity";

export const DEFAULT_SERVER = process.env.EXPO_PUBLIC_SERVER || "https://hub.mosaipy.com";

// Stored keys: changing them later would make updated tablets forget their server, their
// screen id and their cached mini apps.
export const KEY_SERVER = "mosaipy.server";
export const KEY_SCREEN_ID = "mosaipy.screen-id";
/** Prefix of the cached mini app bundles, followed by the bundle hash. */
export const KEY_BUNDLE_PREFIX = "mosaipy.bundle.";
/** Hash of the last mini app shown (also used by safe mode). */
export const KEY_LAST_BUNDLE = "mosaipy.last-bundle";
/** Id of the last command received: sent back as ack, and never run twice. */
export const KEY_LAST_COMMAND = "mosaipy.last-command";
/** "1": every pairing waits for Accept on this tablet, even from its own network (hidden menu). */
export const KEY_ALWAYS_CONFIRM = "mosaipy.always-confirm";

let base: string | null = null;
export async function serverUrl(): Promise<string> {
  if (!base) {
    const saved = await AsyncStorage.getItem(KEY_SERVER);
    // Checked again at every start, not only when it is typed in the menu: an address that
    // got there some other way and is not allowed (plain http on the internet, say) is
    // dropped, and the tablet goes back to the default server.
    if (saved && !allowedServer(saved)) await AsyncStorage.removeItem(KEY_SERVER);
    base = (saved && allowedServer(saved) ? saved : DEFAULT_SERVER).replace(/\/$/, "");
  }
  return base!;
}

/** A server address the tablet may switch to: https, or http only on this device or the local network. */
export function allowedServer(url: string): boolean {
  // No URL class here: React Native 0.72's (the Android 5 build) lacks most of it.
  const m = /^(https?):\/\/([a-z0-9.-]+)(:\d{1,5})?\/?$/i.exec(url.trim());
  if (!m) return false;
  if (m[1].toLowerCase() === "https") return true;
  // Plain http only to this device or a private address written as numbers: a name like
  // "10.example.com" is on the internet.
  const h = m[2].toLowerCase();
  const n = "(25[0-5]|2[0-4]\\d|1?\\d?\\d)";
  const ip = new RegExp(`^(127\\.${n}\\.${n}\\.${n}|10\\.${n}\\.${n}\\.${n}|192\\.168\\.${n}\\.${n}|172\\.(1[6-9]|2\\d|3[01])\\.${n}\\.${n})$`);
  return h === "localhost" || ip.test(h);
}


/** Changing server (hidden menu) = another identity on the server side: the id is fetched again. */
export async function changeServer(next: string | null) {
  if (next) await AsyncStorage.setItem(KEY_SERVER, next.trim());
  else await AsyncStorage.removeItem(KEY_SERVER);
  await AsyncStorage.removeItem(KEY_SCREEN_ID);
  base = null;
}

/**
 * The host of a server address as the server receives it in Host: lower case, with the port
 * only when it is not the default one for the scheme (fetch leaves those out).
 */
export function hostOf(server: string): string {
  const m = /^(https?):\/\/([^/?#]+)/i.exec(server.trim());
  if (!m) return "";
  const scheme = m[1].toLowerCase();
  let host = m[2].toLowerCase().replace(/^[^@]*@/, "");
  if ((scheme === "https" && host.endsWith(":443")) || (scheme === "http" && host.endsWith(":80"))) host = host.replace(/:\d+$/, "");
  return host;
}

// Set when the tablet starts wiping itself (forgetOwner): from then on nothing goes to the
// server and no answer is taken, not even one to a request sent before. Otherwise a heartbeat
// still on its way could save "paired", the PIN or the mini app back, or announce the new key
// to the old server.
let halted = false;
export function halt() { halted = true; }
export const isHalted = () => halted;
const HALTED = () => Object.assign(new Error("halted"), { halted: true });

async function call(method: string, path: string, data?: unknown, id?: string) {
  if (halted) throw HALTED();
  const body = data === undefined ? "" : JSON.stringify(data);
  const server = await serverUrl();
  const headers: Record<string, string> = { "content-type": "application/json", ...(await sign(method, path, body, hostOf(server))) };
  if (id) headers["x-screen"] = id;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const r = await original.fetch(server + path, { method, headers, body: body || undefined, signal: controller.signal });
    if (halted) throw HALTED();
    // The server time only from responses that don't go through a cache (not from the bundle).
    if (path !== "/screen/bundle" && !path.startsWith("/screen/bundle/")) {
      try { syncClock(r.headers.get("date")); } catch {}
    }
    if (!r.ok) throw Object.assign(new Error(`${r.status}`), { status: r.status });
    return r;
  } finally {
    clearTimeout(timeout);
  }
}

export type Announce = { id: string; code: string; paired: boolean };
export type Heartbeat = {
  paired: boolean;
  /** The id of this pairing and a tag of its account; when not paired, the pairing that ended (pairing.ts). */
  pairing?: string;
  owner?: string;
  unpaired?: string;
  code: string;
  expires?: number;
  name?: string | null;
  pin?: string | null;
  command?: string | null;
  commandId?: string | null;
  coming?: string | null;
  miniapp?: { id: string; name: string; hash: string; version: number; sig?: string | null; signer?: string | null } | null;
  /** A pairing request from another network, waiting for Accept on this screen. */
  confirm?: { id: string; by: string; check?: string; expires: number } | null;
};
export type Answer = { id: string; accept: boolean };

export async function announce(info: object): Promise<Announce> {
  const { publicKey } = await keyPair();
  const r = await call("POST", "/screen/announce", { key: publicKey, info });
  const a = (await r.json()) as Announce;
  if (halted) throw HALTED();
  await AsyncStorage.setItem(KEY_SCREEN_ID, a.id);
  return a;
}

export async function savedId() {
  return AsyncStorage.getItem(KEY_SCREEN_ID);
}

export async function heartbeat(id: string, info: object, confirm?: Answer | null, ack?: string | null): Promise<Heartbeat> {
  // ack: the id of the last command this screen has (null if none): the server keeps a
  // command until it comes back here, so a lost response does not lose it.
  const r = await call("POST", "/screen/heartbeat", confirm ? { info, confirm, ack: ack ?? null } : { info, ack: ack ?? null }, id);
  const b = (await r.json()) as Heartbeat;
  if (halted) throw HALTED();
  return b;
}

/** true if `code` is exactly the mini app the server named: its hash is the SHA-256 of the code. */
async function matches(code: string, hash: string): Promise<boolean> {
  try {
    return (await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, code)).toLowerCase() === hash;
  } catch {
    return false;
  }
}

// The local copies of mini apps live in files (up to 4 MB: AsyncStorage on Android reads values
// past ~2 MB badly). Every copy is checked against its hash before it runs. Copies saved by
// older versions in AsyncStorage are still read once, then moved.
const BUNDLE_DIR = ".mosaipy/bundles";
const bundleFile = (hash: string) => `${BUNDLE_DIR}/${hash}.js`;
async function readLocal(hash: string): Promise<string | null> {
  try {
    const f = Kiosk.readFile ? await Kiosk.readFile(bundleFile(hash), false) : null;
    if (f) return f;
  } catch {}
  try { return await AsyncStorage.getItem(`${KEY_BUNDLE_PREFIX}${hash}`); } catch { return null; }
}
let cacheTail = Promise.resolve();

function inCache<T>(work: () => Promise<T>): Promise<T> {
  const result = cacheTail.then(work);
  cacheTail = result.then(() => {}, () => {});
  return result;
}

// After halt(), the JS wipe must wait for native writes already in flight.
export const drainBundleCache = () => cacheTail;

export function clearLastBundle(active: () => boolean) {
  return inCache(async () => {
    if (!halted && active()) await AsyncStorage.removeItem(KEY_LAST_BUNDLE);
  });
}

async function prune(hash: string) {
  try {
    for (const f of Kiosk.listFiles ? Kiosk.listFiles(BUNDLE_DIR) : []) {
      if (!f.name.endsWith(`${hash}.js`)) Kiosk.removeFile?.(f.name);
    }
  } catch {}

  const old = (await AsyncStorage.getAllKeys()).filter((k) =>
    k.startsWith(KEY_BUNDLE_PREFIX)
  );
  if (!halted && old.length) await AsyncStorage.multiRemove(old);
}

// Called only inside inCache. A cache hit may live solely in AsyncStorage.
async function remember(hash: string, active: () => boolean, download?: string) {
  if (halted || !active()) throw HALTED();

  try {
    if (download !== undefined) {
      if (
        !Kiosk.writeFile ||
        !(await Kiosk.writeFile(bundleFile(hash), download, false, false))
      ) {
        throw new Error("bundle write failed");
      }

      if (halted || !active()) throw HALTED();
    }

    // Publish the new pointer before removing the previous offline copy.
    await AsyncStorage.setItem(KEY_LAST_BUNDLE, hash);

    if (halted || !active()) throw HALTED();

    storageWarning = null;

    // Cleanup is best effort. A failure here must not invalidate the new copy.
    if (download !== undefined) await prune(hash).catch(() => {});
  } catch (e: any) {
    if (halted || !active()) throw HALTED();

    storageWarning = `storage: the mini app could not be saved on the tablet (${String(e?.message || e).slice(0, 80)})`;
  }

  if (halted || !active()) throw HALTED();
}

/** The mini app's code, with a local copy: a screen without network shows the last one. */
export async function bundle(
  id: string,
  hash: string,
  active: () => boolean = () => true,
): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("invalid mini app hash");

  // Keep the local read, verification and pointer update together.
  const local = await inCache(async () => {
    if (halted || !active()) throw HALTED();

    const code = await readLocal(hash);
    if (!code || !(await matches(code, hash))) return null;

    await remember(hash, active);
    return code;
  });

  if (halted || !active()) throw HALTED();
  if (local !== null) return local;

  // Network operations stay outside the storage queue.
  const code = await (
    await call("GET", `/screen/bundle/${hash}`, undefined, id)
  ).text();

  // Only the code the account assigned runs.
  if (!(await matches(code, hash))) {
    throw new Error("the mini app downloaded does not match its hash");
  }

  await inCache(() => remember(hash, active, code));

  return code;
}
let storageWarning: string | null = null;
/** A storage problem on the tablet, to report to the account (null = all good). */
export const storageProblem = () => storageWarning;

export async function lastLocal(): Promise<{ hash: string; code: string } | null> {
  const hash = await AsyncStorage.getItem(KEY_LAST_BUNDLE);
  const code = hash && (await readLocal(hash));
  return hash && code && (await matches(code, hash)) ? { hash, code } : null;
}
