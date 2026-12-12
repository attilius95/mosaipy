// The screen's key: an Ed25519 pair made at first start, in Android's keystore-backed
// SecureStore. It is its identity: as long as the key exists, the server recognises it even
// after a restart. Clearing the app data = a new screen, to pair again.
// Same signature as the server (version 2): "mosaipy-2" \n HOST \n METHOD \n PATH \n
// sha256(body) \n TIMESTAMP \n NONCE. The host is the server this tablet talks to: a request
// signed for one server is worth nothing on another.

import * as ed from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import AsyncStorage from "@react-native-async-storage/async-storage";

ed.etc.sha512Sync = (...m) => sha512(ed.etc.concatBytes(...m));
ed.etc.sha512Async = async (...m) => ed.etc.sha512Sync!(...m);

// The SecureStore key of the screen's private key. It must not change: a new name would mean
// a new identity, and every tablet would have to be paired again after the update.
const KEY_PRIVATE_KEY = "mosaipy.device-key";

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (s: string) => {
  const b = new Uint8Array(s.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return b;
};

let cached: { privateKey: Uint8Array; publicKey: string } | null = null;

// When the key first failed to be read (see keyPair).
const KEY_UNREADABLE_SINCE = "mosaipy.key-unreadable-since";
const GIVE_UP_MS = 24 * 3600_000;
const GIVE_UP_TRIES = 2000;

// Set once the key has been made (or read): from then on a key that reads as missing is a
// storage fault like any other, not a first start.
const KEY_MADE = "mosaipy.key-made";

export async function keyPair() {
  if (cached) return cached;
  // A key that can't be read: on Android 5-6 the keystore can lose the key that encrypts it,
  // and then nothing brings it back. But a read can also fail once and work the next time:
  // a new identity means a new screen, wiped and to be paired again, so it is made only after
  // the key has stayed unreadable for a day. Until then the error goes up (the heartbeat
  // retries) and the screen keeps its pairing.
  // The same when the read gives nothing (or not a key) on a tablet that had one: some
  // storages answer "nothing there" instead of failing.
  let saved: string | null = null;
  try {
    saved = await SecureStore.getItemAsync(KEY_PRIVATE_KEY);
    if (!saved || saved.length !== 64) {
      // Not known whether there was one (the app's storage can't be read either): as if there was.
      const made = await AsyncStorage.getItem(KEY_MADE).then((x) => x === "1", () => true);
      if (made) throw new Error("the screen's key reads as missing");
    }
    await AsyncStorage.removeItem(KEY_UNREADABLE_SINCE).catch(() => {});
  } catch (e) {
    // A day by the wall clock is not enough: a tablet without a clock battery can jump ahead
    // by years. The failed reads are counted too (one per heartbeat, about every 30 s): a day
    // of them takes a day of the tablet actually running.
    let f: { since: number; tries: number } = { since: 0, tries: 0 };
    try {
      const x = JSON.parse((await AsyncStorage.getItem(KEY_UNREADABLE_SINCE)) || "null");
      if (x && typeof x.since === "number" && typeof x.tries === "number") f = x;
    } catch {}
    f = { since: f.since || Date.now(), tries: f.tries + 1 };
    await AsyncStorage.setItem(KEY_UNREADABLE_SINCE, JSON.stringify(f)).catch(() => {});
    if (Date.now() - f.since < GIVE_UP_MS || f.tries < GIVE_UP_TRIES) throw e;
    try { await SecureStore.deleteItemAsync(KEY_PRIVATE_KEY); } catch {}
    await AsyncStorage.removeItem(KEY_UNREADABLE_SINCE).catch(() => {});
    saved = null;
  }
  if (!saved || saved.length !== 64) {
    saved = hex(await Crypto.getRandomBytesAsync(32));
    await SecureStore.setItemAsync(KEY_PRIVATE_KEY, saved);
  }
  // Also on a tablet updated from a version without the mark.
  AsyncStorage.setItem(KEY_MADE, "1").catch(() => {});
  const privateKey = fromHex(saved);
  cached = { privateKey, publicKey: hex(await ed.getPublicKeyAsync(privateKey)) };
  return cached;
}

// Seconds to add to the tablet's clock to get the server time. A tablet without a clock
// battery (or never synchronised) can be days behind: the server accepts only signatures
// within a minute, so the time is taken from its response (Date).
let offset = 0;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Sat, 05 Dec 2026 10:00:00 GMT" by hand: Hermes in React Native 0.72 isn't reliable with Date.parse. */
function parseDate(x: string): number {
  const m = /(\d{1,2}) (\w{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2})/.exec(x);
  if (m && MONTHS.indexOf(m[2]) >= 0) return Date.UTC(+m[3], MONTHS.indexOf(m[2]), +m[1], +m[4], +m[5], +m[6]);
  return Date.parse(x);
}
export function syncClock(serverDate: string | null) {
  const d = serverDate ? parseDate(serverDate) : NaN;
  if (!Number.isFinite(d)) return;
  const s = Math.round((d - Date.now()) / 1000);
  // Date has one-second resolution, and there's latency: below 10 s it isn't corrected.
  offset = Math.abs(s) > 10 ? s : 0;
}
export const clockOffset = () => offset;

export async function sign(method: string, path: string, body: string, host: string) {
  const { privateKey } = await keyPair();
  const ts = String(Math.floor(Date.now() / 1000) + offset);
  const nonce = hex(await Crypto.getRandomBytesAsync(16));
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, body);
  const message = ["mosaipy-2", host.toLowerCase(), method.toUpperCase(), path, digest, ts, nonce].join("\n");
  const raw = await ed.signAsync(utf8(message), privateKey);
  return { "x-ts": ts, "x-nonce": nonce, "x-signature": base64url(raw), "x-sig": "2" };
}

// TextEncoder and btoa are deliberately not used here: on React Native 0.72 (the APK for
// Android 5.0 to 7.1.0) Hermes doesn't have them, and signing would fail only on old tablets.
export function utf8(text: string) {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      c = 0x10000 + ((c - 0xd800) << 10) + (text.charCodeAt(++i) - 0xdc00);
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return new Uint8Array(out);
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function base64url(b: Uint8Array) {
  let s = "";
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    s += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63];
    if (i + 1 < b.length) s += ALPHABET[(n >> 6) & 63];
    if (i + 2 < b.length) s += ALPHABET[n & 63];
  }
  return s;
}

export async function forget() {
  cached = null;
  // The mark first: a key deleted with the mark left behind would count as lost for a day.
  await AsyncStorage.removeItem(KEY_MADE);
  await SecureStore.deleteItemAsync(KEY_PRIVATE_KEY);
}
