// Mosaipy Studio: the library of reviewed mini apps (github.com/…/mosaipy-studio), browsable
// at $MOSAIPY_STUDIO_HOST (studio.mosaipy.com) and from the dashboard, the phone app, the
// command line and MCP.
//
// The catalog is built by the Studio repository (tools/build.mjs) and published into
// $MOSAIPY_DATA/studio/: catalog.json, bundles/<sha256>.js, screenshots/<app>/<n>.png. This
// server only serves it and copies a mini app into an account when asked: what reaches the
// tablets is the bundle compiled from the reviewed source.

import { readFileSync, statSync, existsSync, createReadStream } from "node:fs";
import { pipeline } from "node:stream";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DATA_DIR, db, now, newId, saveBundle } from "./db.mjs";
import { env } from "./env.mjs";

export const STUDIO_DIR = join(DATA_DIR, "studio");
export const STUDIO_HOST = String(env("MOSAIPY_STUDIO_HOST", "")).toLowerCase();
const LANGS = ["en", "it", "es", "fr", "de"];

let cache = { mtime: 0, apps: [] };
/** The catalog's apps (re-read when the file changes); [] without a catalog. */
export function studioApps() {
  const file = join(STUDIO_DIR, "catalog.json");
  try {
    const m = statSync(file).mtimeMs;
    if (m !== cache.mtime) {
      const j = JSON.parse(readFileSync(file, "utf8"));
      const apps = Array.isArray(j?.apps) ? j.apps.filter((a) => a && /^[a-z0-9-]{1,60}$/.test(a.id) && /^[0-9a-f]{64}$/.test(a.hash)) : [];
      cache = { mtime: m, apps };
    }
  } catch {
    cache = { mtime: 0, apps: [] };
  }
  return cache.apps;
}

export const studioApp = (id) => studioApps().find((a) => a.id === id) || null;
export const localized = (x, lang) => (x && typeof x === "object" ? x[lang] || x.en || "" : String(x || ""));

/** The compiled code of a catalog app, checked against its hash; null if missing or altered. */
export function studioBundle(app) {
  try {
    const code = readFileSync(join(STUDIO_DIR, "bundles", `${app.hash}.js`), "utf8");
    return createHash("sha256").update(code).digest("hex") === app.hash ? code : null;
  } catch {
    return null;
  }
}

// Words people may look for, by category, in the five languages: "bar" finds the menu,
// "pioggia" the weather, "sveglia" the clocks.
const SYNONYMS = {
  clock: "clock clocks time hour hours alarm watch orologio orologi ora ore orario sveglia tempo reloj relojes hora horloge horloges heure réveil uhr uhren zeit wecker",
  weather: "weather forecast rain sun temperature meteo tempo previsioni pioggia sole temperatura clima tiempo lluvia previsión météo pluie soleil prévisions wetter regen sonne vorhersage",
  signage: "sign signage board welcome notice poster display cartello cartelli insegna avviso benvenuto vetrina bacheca cartel letrero bienvenida affichage panneau accueil schild willkommen anzeige",
  shop: "shop store restaurant bar cafe café menu prices queue ticket negozio negozi ristorante bar caffè menù prezzi coda turno eliminacode tienda restaurante precios turno commerce boutique restaurant prix file geschäft laden restaurant preise warteschlange",
  office: "office reception meeting desk work ufficio reception riunione scrivania lavoro oficina reunión bureau réunion büro besprechung",
  home: "home family notes reminders kitchen casa famiglia note promemoria cucina hogar familia notas maison famille notes rappels zuhause familie notizen küche",
  cameras: "camera cameras cctv security surveillance video rtsp telecamera telecamere videosorveglianza sicurezza cámara cámaras vigilancia caméra surveillance kamera kameras überwachung",
  fun: "fun art decoration colours colors game relax svago arte decorazione colori gioco ocio arte colores juego loisirs art couleurs jeu freizeit kunst farben spiel",
};

/** Lower case, no accents, letters and digits only: "Météo" and "meteo" are the same word. */
export const normalize = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Everything an app can be found by: its names and descriptions in every language, its category, the category's words, its author. */
export function searchText(app) {
  const parts = [app.id, app.category, SYNONYMS[app.category] || "", app.author?.name || ""];
  for (const l of LANGS) parts.push(localized(app.name, l), localized(app.description, l));
  return [...new Set(normalize(parts.join(" ")).split(" "))].join(" ");
}

/** A catalog app as clients see it: one language, no internal fields. */
export function studioView(app, lang, base = "") {
  return {
    id: app.id,
    name: localized(app.name, lang),
    description: localized(app.description, lang),
    settings: app.settings ? localized(app.settings, lang) : null,
    category: app.category,
    author: app.author?.name || "",
    uses: app.uses || [],
    version: app.version,
    screenshots: (app.screenshots || []).map((s) => `${base}/${s}`),
    // For the search in the apps (see searchScore in the Studio page and the phone app).
    search: searchText(app),
  };
}

/**
 * Copies a catalog app into an account, named in the account's language. Library apps don't
 * count toward a free account's limit (miniapps.starter = 1), like the ones a new account
 * starts with. Returns { miniapp } or { error, status }.
 */
export function addFromStudio(account, id) {
  const app = studioApp(id);
  if (!app) return { status: 404, error: "no such mini app in Studio" };
  const code = studioBundle(app);
  if (!code) return { status: 503, error: "this mini app isn't available right now" };
  const lang = db.prepare("SELECT lang FROM accounts WHERE id = ?").get(account)?.lang || "en";
  const name = localized(app.name, LANGS.includes(lang) ? lang : "en").slice(0, 60) || app.id;
  const existing = db.prepare("SELECT id, starter FROM miniapps WHERE account_id = ? AND name = ?").get(account, name);
  if (existing && !existing.starter) return { status: 409, error: `you already have a mini app called "${name}": rename or delete it first` };
  const { hash, size } = saveBundle(code);
  let mid;
  if (existing) {
    mid = existing.id;
    db.prepare("UPDATE miniapps SET hash = ?, size = ?, version = version + 1, updated = ?, sig = NULL, signer = NULL, studio = ? WHERE id = ?").run(hash, size, now(), app.id, mid);
  } else {
    if (db.prepare("SELECT COUNT(*) AS n FROM miniapps WHERE account_id = ?").get(account).n >= 300) return { status: 413, error: "too many mini apps" };
    mid = newId();
    db.prepare("INSERT INTO miniapps (id, account_id, name, hash, size, version, created, updated, starter, studio) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 1, ?)").run(mid, account, name, hash, size, now(), now(), app.id);
  }
  return { miniapp: db.prepare("SELECT id, name, version, size FROM miniapps WHERE id = ?").get(mid) };
}

/** Serves a screenshot: /screenshots/<app>/<n>.png. true if it answered. */
export function serveStudioScreenshot(res, path) {
  const m = path.match(/^\/screenshots\/([a-z0-9-]{1,60})\/(\d{1,2})\.png$/);
  if (!m) return false;
  const file = join(STUDIO_DIR, "screenshots", m[1], `${m[2]}.png`);
  if (!existsSync(file)) return false;
  res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=86400" });
  // pipeline closes the file even when the client leaves halfway (.pipe() would leave it open).
  pipeline(createReadStream(file), res, () => {});
  return true;
}

/**
 * Mini apps added from Studio before their origin was recorded (schema 4): recognised by
 * name, among the account's starter copies. Runs once at startup; cheap when there are none.
 */
export function backfillStudioOrigins() {
  try {
    const rows = db.prepare("SELECT id, name FROM miniapps WHERE starter = 1 AND studio IS NULL").all();
    if (!rows.length) return;
    const byName = new Map();
    for (const app of studioApps()) for (const l of LANGS) byName.set(localized(app.name, l), app.id);
    const set = db.prepare("UPDATE miniapps SET studio = ? WHERE id = ?");
    for (const r of rows) if (byName.has(r.name)) set.run(byName.get(r.name), r.id);
  } catch {}
}
