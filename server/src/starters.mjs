// The mini apps a new account finds ready: something to put on a screen right after pairing
// it, before writing (or asking an AI for) one's own. They are deletable like any other; they
// don't count toward a free account's limit (miniapps.starter = 1) until the account uploads
// its own version under the same name.
//
// Sources in ../starters, compiled once at startup with the same compiler as MCP deploys.
// Off unless MOSAIPY_STARTERS=1.

import { readFileSync } from "node:fs";
import { db, now, newId, saveBundle } from "./db.mjs";
import { env } from "./env.mjs";
import { compileMiniapp } from "./compile.mjs";
import { studioApp, studioBundle, localized } from "./studio.mjs";

// The Studio mini apps a new account starts with, when this server has the Studio catalog.
const STUDIO_STARTERS = ["clock", "weather", "welcome", "countdown", "mosaic"];

// File, then the name in each language (the account's language when it is opened).
const STARTERS = [
  ["clock", { en: "Clock", it: "Orologio", es: "Reloj", fr: "Horloge", de: "Uhr" }],
  ["weather", { en: "Weather", it: "Meteo", es: "El tiempo", fr: "Météo", de: "Wetter" }],
  ["welcome", { en: "Welcome", it: "Benvenuto", es: "Bienvenida", fr: "Bienvenue", de: "Willkommen" }],
  ["countdown", { en: "Countdown", it: "Conto alla rovescia", es: "Cuenta atrás", fr: "Compte à rebours", de: "Countdown" }],
  ["mosaic", { en: "Mosaic", it: "Mosaico", es: "Mosaico", fr: "Mosaïque", de: "Mosaik" }],
];

// Off by default: new accounts find the mini apps in Studio instead (studio.mjs).
// MOSAIPY_STARTERS=1 gives them again (a self-hosted server without the Studio catalog).
const enabled = env("MOSAIPY_STARTERS", "0") === "1";
let ready = null;

/** Compiles the starters (once): [{ names, code }]. */
function compiled() {
  if (!ready) {
    ready = (async () => {
      const out = [];
      for (const [file, names] of STARTERS) {
        try {
          const source = readFileSync(new URL(`../starters/${file}.tsx`, import.meta.url), "utf8");
          const code = await compileMiniapp(source);
          out.push({ names, code });
        } catch (e) {
          console.error(`[mosaipy] starter ${file}: ${e.message}`);
        }
      }
      return out;
    })();
  }
  return ready;
}
// Compiled right away, so the first account doesn't wait for it.
if (enabled) compiled().catch(() => {});

/** Gives a new account the starter mini apps, in its language. Never throws. */
export async function giveStarters(account, lang) {
  if (!enabled) return;
  try {
    // From Studio, when the catalog has them (the reviewed, nicer versions); otherwise the
    // ones in ../starters.
    const fromStudio = STUDIO_STARTERS.map((id) => studioApp(id)).filter(Boolean)
      .map((app) => ({ names: Object.fromEntries(["en", "it", "es", "fr", "de"].map((l) => [l, localized(app.name, l)])), code: studioBundle(app) }))
      .filter((x) => x.code);
    const list = fromStudio.length ? fromStudio : await compiled();
    const add = db.prepare(
      "INSERT INTO miniapps (id, account_id, name, hash, size, version, created, updated, starter) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 1)",
    );
    const exists = db.prepare("SELECT 1 FROM miniapps WHERE account_id = ? AND name = ?");
    const alive = db.prepare("SELECT 1 FROM accounts WHERE id = ?");
    if (!alive.get(account)) return;
    for (const s of list) {
      const name = s.names[lang] || s.names.en;
      if (exists.get(account, name)) continue;
      // Saved again each time: if every account deleted its copy, the file went with the last.
      const { hash, size } = saveBundle(s.code);
      add.run(newId(), account, name, hash, size, now(), now());
    }
  } catch (e) {
    console.error(`[mosaipy] starters: ${e.message}`);
  }
}
