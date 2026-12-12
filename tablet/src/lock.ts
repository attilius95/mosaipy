// Runs before anything else (index.js), so before any mini app: the functions the tablet
// talks to its server with become read-only. Mini apps run in the same JavaScript as the
// tablet: without this, one could replace fetch (or XMLHttpRequest's methods, which fetch
// uses) and keep the heartbeat from ever hearing "unpaired" or a new command.
//
// Only functions are locked, never other properties: React Native sets those on each
// request, and they must stay writable.
//
// This makes it harder, not impossible: a mini app runs in the same JavaScript as the tablet
// and can reach its native modules. It runs with the tablet's own powers (see SECURITY.md);
// "signed only" decides which code that is.

function lockMethods(proto: any) {
  for (let p = proto; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const name of Object.getOwnPropertyNames(p)) {
      const d = Object.getOwnPropertyDescriptor(p, name);
      if (!d || !d.configurable || typeof d.value !== "function" || name === "constructor") continue;
      try { Object.defineProperty(p, name, { value: d.value, writable: false, configurable: false, enumerable: d.enumerable }); } catch {}
    }
  }
}

function lockGlobal(name: string) {
  const g: any = globalThis;
  const value = g[name];
  if (value === undefined) return;
  try { Object.defineProperty(g, name, { value, writable: false, configurable: false, enumerable: true }); } catch {}
}

/** The originals, for the tablet's own requests (api.ts). */
export const original = { fetch: (globalThis as any).fetch as typeof fetch };

if (!__DEV__) {
  for (const name of ["fetch", "XMLHttpRequest", "Headers", "Request", "Response", "AbortController", "FormData", "Blob"]) lockGlobal(name);
  try { lockMethods((globalThis as any).XMLHttpRequest?.prototype); } catch {}
  try { lockMethods((globalThis as any).AbortController?.prototype); } catch {}
  // What fetch hands back and reads with: a mini app can't change how answers are parsed.
  for (const name of ["Response", "Request", "Headers"]) try { lockMethods((globalThis as any)[name]?.prototype); } catch {}
  try { Object.freeze(JSON); } catch {}
}
