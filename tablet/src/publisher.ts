// "Signed only": a screen that runs only mini apps signed by one publisher key, the one on
// its owner's computer (tools/mosaipy.mjs). Then neither someone who takes over the account
// nor someone who takes over the server can push code to it: they can't sign.
//
//   mosaipy signed-only <screen> on   the command line sends {on, pub, ts, sig} as a command
//   mosaipy signed-only <screen> off  the same, signed by the key already pinned
//
// The command is signed for this tablet's own key (not the id the server gives it): a
// command made for one screen does nothing on another. The first "on" must be signed by the
// key it pins (whoever sends it holds it). After that, any change must be signed by the
// pinned key and be newer than the last one accepted: an old "off" sent again does nothing.
//
// The pin outlives a wipe asked by the server ("not paired"): whoever controls the server
// could otherwise unpair the screen, have it wiped and pair it again without the pin. It goes
// only with a signed "off" or from the hidden menu, by someone in front of the tablet.
//
// A bundle is "signed" when its signer is the pinned key and the signature covers
// "mosaipy-bundle-2", its SHA-256 (checked against the code anyway), the mini app's name and
// the time it was signed. The tablet never runs a version of a name older than one it has
// already accepted: an old version with a known defect can't be sent back.

import * as ed from "@noble/ed25519";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { utf8 } from "./identity";

const KEY_PUBLISHER = "mosaipy.publisher";
const KEY_SIGNATURE_PREFIX = "mosaipy.signature.";
// { name: signing time } of the newest signed version accepted for each name. Kept by a wipe
// asked by the server, like the pin (Wipe.kt).
const KEY_SEEN = "mosaipy.publisher-seen";

type Pin = { pub: string; ts: number };

const fromHex = (s: string) => {
  const b = new Uint8Array(s.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return b;
};
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function fromBase64url(s: string): Uint8Array | null {
  const out: number[] = [];
  let buf = 0, bits = 0;
  for (const ch of s) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) return null;
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) { bits -= 8; out.push((buf >> bits) & 255); }
  }
  return new Uint8Array(out);
}
const isHexKey = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);

async function verify(sig: string, message: string, pub: string): Promise<boolean> {
  try {
    const s = fromBase64url(sig);
    return !!s && s.length === 64 && isHexKey(pub) && (await ed.verifyAsync(s, utf8(message), fromHex(pub)));
  } catch {
    return false;
  }
}

let cached: Pin | null | undefined;
export async function pinned(): Promise<Pin | null> {
  if (cached !== undefined) return cached;
  try {
    const x = JSON.parse((await AsyncStorage.getItem(KEY_PUBLISHER)) || "null");
    cached = x && isHexKey(x.pub) && typeof x.ts === "number" ? x : null;
  } catch {
    cached = null;
  }
  return cached ?? null;
}

/** A "signed-only:<json>" command, for the screen whose key is `screenKey`. Returns what happened. */
export async function signedOnlyCommand(json: string, screenKey: string): Promise<string> {
  let c: any;
  try { c = JSON.parse(json); } catch { return "invalid"; }
  if (!c || typeof c.on !== "boolean" || !isHexKey(c.pub) || typeof c.ts !== "number" || typeof c.sig !== "string") return "invalid";
  const message = ["mosaipy-signed-only-2", screenKey, c.on ? "1" : "0", c.pub, String(c.ts)].join("\n");
  const current = await pinned();
  if (current) {
    if (c.ts <= current.ts) return "old";
    if (!(await verify(c.sig, message, current.pub))) return "not signed by the pinned key";
  } else {
    if (!c.on) return "not on";
    if (!(await verify(c.sig, message, c.pub))) return "bad signature";
  }
  const next = c.on ? { pub: c.pub, ts: c.ts } : null;
  if (next) await AsyncStorage.setItem(KEY_PUBLISHER, JSON.stringify(next));
  else await AsyncStorage.multiRemove([KEY_PUBLISHER, KEY_SEEN]).catch(() => {});
  cached = next;
  return c.on ? "on" : "off";
}

/** From the hidden menu, by someone at the tablet (with the PIN, if there is one). */
export async function unpinHere(): Promise<void> {
  await AsyncStorage.multiRemove([KEY_PUBLISHER, KEY_SEEN]).catch(() => {});
  cached = null;
}

/** "2.<ts>.<signature>" as the server passes it on: [ts, signature] or null. */
function parseSig(sig?: string | null): [number, string] | null {
  const m = /^2\.(\d{1,16})\.([A-Za-z0-9_-]{86})$/.exec(String(sig || ""));
  return m ? [Number(m[1]), m[2]] : null;
}

async function seen(): Promise<Record<string, number>> {
  try {
    const x = JSON.parse((await AsyncStorage.getItem(KEY_SEEN)) || "{}");
    return x && typeof x === "object" ? x : {};
  } catch {
    return {};
  }
}

/**
 * May the mini app with this hash and name run? Always, without a pinned key. With one: only
 * if it comes signed by it, for this name, and not older than the newest version of that name
 * already accepted. The signature is kept, so the same mini app runs again offline.
 */
export async function mayRun(hash: string, name: string, sig?: string | null, signer?: string | null): Promise<boolean> {
  const p = await pinned();
  if (!p) return true;
  const check = async (s: string | null | undefined, n: string) => {
    const x = parseSig(s);
    if (!x) return false;
    const [ts, raw] = x;
    if (!(await verify(raw, ["mosaipy-bundle-2", hash, n, String(ts)].join("\n"), p.pub))) return false;
    const all = await seen();
    if (typeof all[n] === "number" && ts < all[n]) return false;
    if (all[n] !== ts) {
      all[n] = ts;
      await AsyncStorage.setItem(KEY_SEEN, JSON.stringify(all)).catch(() => {});
    }
    return true;
  };
  if (signer === p.pub && (await check(sig, name))) {
    await AsyncStorage.setItem(KEY_SIGNATURE_PREFIX + hash, JSON.stringify({ sig, name })).catch(() => {});
    return true;
  }
  // Seen and checked before (offline start, or the server left the signature out).
  try {
    const kept = JSON.parse((await AsyncStorage.getItem(KEY_SIGNATURE_PREFIX + hash)) || "null");
    return !!kept && typeof kept.name === "string" && (await check(kept.sig, kept.name));
  } catch {
    return false;
  }
}
