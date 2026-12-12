// The pages of studio.mosaipy.com: the list of mini apps and one page each (see studio.mjs).

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { studioApps, studioApp, studioBundle, localized, serveStudioScreenshot, STUDIO_DIR, searchText, normalize } from "./studio.mjs";
import { env } from "./env.mjs";

// The order of the categories on the page and in the apps (the Studio repository's list).
const CATEGORY_ORDER = ["clock", "weather", "signage", "shop", "office", "home", "cameras", "fun"];

/** The categories present in the catalog, in order, named in `lang`: [{ id, name }]. */
export function studioCategories(apps, lang) {
  const T = TEXTS[lang] || TEXTS.en;
  const present = new Set(apps.map((a) => a.category));
  return CATEGORY_ORDER.filter((c) => present.has(c)).concat([...present].filter((c) => !CATEGORY_ORDER.includes(c))).map((id) => ({ id, name: T.cat[id] || id }));
}

const LANG_NAMES = { en: "English", it: "Italiano", es: "Español", fr: "Français", de: "Deutsch" };

const TEXTS = {
  en: { live: "Try it live", liveNote: "Live preview in your browser: the time is real, the location is Rome. Messages from the account can be tried below.", sendMsg: "Send a message to the mini app", send: "Send", fullScreen: "Full screen", title: "Mosaipy Studio", sub: "Mini apps for your screens, reviewed before they're published. Pick one, look at it, add it to your account.", search: "Search", all: "All", add: "Add to my account", back: "All mini apps", uses: "What it uses", nothing: "Only the screen: no network, no data.", setup: "How to set it up", by: "by", none: "No mini apps match.", source: "Source code", contribute: "Made one? Share it", phone: "Or from the Mosaipy app on your phone", empty: "The library is being filled: come back soon.",
    cat: { clock: "Clocks", weather: "Weather", shop: "Shops", office: "Office", home: "Home", cameras: "Cameras", signage: "Signage", fun: "Fun" },
    use: { network: "Internet", location: "The tablet's location", camera: "The camera", microphone: "The microphone", files: "Files on the tablet", storage: "Saves its settings", messages: "Messages from your account", sound: "Sound", bluetooth: "Bluetooth", native: "Android functions", install: "Installs apps" } },
  it: { live: "Provala dal vivo", liveNote: "Anteprima dal vivo nel browser: l'ora è quella vera, la posizione è Roma. Qui sotto puoi provare i messaggi dall'account.", sendMsg: "Manda un messaggio alla mini app", send: "Invia", fullScreen: "Schermo intero", title: "Mosaipy Studio", sub: "Mini app per i tuoi schermi, controllate prima di essere pubblicate. Scegline una, guardala, aggiungila al tuo account.", search: "Cerca", all: "Tutte", add: "Aggiungi al mio account", back: "Tutte le mini app", uses: "Cosa usa", nothing: "Solo lo schermo: niente rete, nessun dato.", setup: "Come si configura", by: "di", none: "Nessuna mini app corrisponde.", source: "Codice sorgente", contribute: "Ne hai fatta una? Condividila", phone: "Oppure dall'app Mosaipy sul telefono", empty: "La libreria si sta riempiendo: torna presto.",
    cat: { clock: "Orologi", weather: "Meteo", shop: "Negozi", office: "Ufficio", home: "Casa", cameras: "Telecamere", signage: "Cartelli", fun: "Svago" },
    use: { network: "Internet", location: "La posizione del tablet", camera: "La fotocamera", microphone: "Il microfono", files: "File sul tablet", storage: "Salva le sue impostazioni", messages: "Messaggi dal tuo account", sound: "Il suono", bluetooth: "Bluetooth", native: "Funzioni di Android", install: "Installa app" } },
  es: { live: "Pruébala en vivo", liveNote: "Vista previa en vivo en el navegador: la hora es la real, la ubicación es Roma. Abajo puedes probar los mensajes de la cuenta.", sendMsg: "Envía un mensaje a la mini app", send: "Enviar", fullScreen: "Pantalla completa", title: "Mosaipy Studio", sub: "Mini apps para tus pantallas, revisadas antes de publicarse. Elige una, mírala y añádela a tu cuenta.", search: "Buscar", all: "Todas", add: "Añadir a mi cuenta", back: "Todas las mini apps", uses: "Qué usa", nothing: "Solo la pantalla: sin red ni datos.", setup: "Cómo se configura", by: "de", none: "Ninguna mini app coincide.", source: "Código fuente", contribute: "¿Has hecho una? Compártela", phone: "O desde la app Mosaipy en el móvil", empty: "La biblioteca se está llenando: vuelve pronto.",
    cat: { clock: "Relojes", weather: "Tiempo", shop: "Tiendas", office: "Oficina", home: "Casa", cameras: "Cámaras", signage: "Carteles", fun: "Ocio" },
    use: { network: "Internet", location: "La ubicación de la tableta", camera: "La cámara", microphone: "El micrófono", files: "Archivos en la tableta", storage: "Guarda sus ajustes", messages: "Mensajes de tu cuenta", sound: "Sonido", bluetooth: "Bluetooth", native: "Funciones de Android", install: "Instala apps" } },
  fr: { live: "Essayez-la en direct", liveNote: "Aperçu en direct dans le navigateur : l'heure est réelle, la position est Rome. Vous pouvez essayer les messages du compte ci-dessous.", sendMsg: "Envoyer un message à la mini app", send: "Envoyer", fullScreen: "Plein écran", title: "Mosaipy Studio", sub: "Des mini apps pour vos écrans, relues avant d'être publiées. Choisissez-en une, regardez-la, ajoutez-la à votre compte.", search: "Rechercher", all: "Toutes", add: "Ajouter à mon compte", back: "Toutes les mini apps", uses: "Ce qu'elle utilise", nothing: "Seulement l'écran : ni réseau ni données.", setup: "Comment la configurer", by: "par", none: "Aucune mini app ne correspond.", source: "Code source", contribute: "Vous en avez créé une ? Partagez-la", phone: "Ou depuis l'app Mosaipy sur votre téléphone", empty: "La bibliothèque se remplit : revenez bientôt.",
    cat: { clock: "Horloges", weather: "Météo", shop: "Commerces", office: "Bureau", home: "Maison", cameras: "Caméras", signage: "Affichage", fun: "Loisirs" },
    use: { network: "Internet", location: "La position de la tablette", camera: "La caméra", microphone: "Le micro", files: "Fichiers sur la tablette", storage: "Enregistre ses réglages", messages: "Messages de votre compte", sound: "Le son", bluetooth: "Bluetooth", native: "Fonctions Android", install: "Installe des apps" } },
  de: { live: "Live ausprobieren", liveNote: "Live-Vorschau im Browser: Die Uhrzeit ist echt, der Ort ist Rom. Unten kannst du Nachrichten vom Konto ausprobieren.", sendMsg: "Nachricht an die Mini-App senden", send: "Senden", fullScreen: "Vollbild", title: "Mosaipy Studio", sub: "Mini-Apps für deine Bildschirme, vor der Veröffentlichung geprüft. Wähle eine aus, sieh sie dir an, füge sie deinem Konto hinzu.", search: "Suchen", all: "Alle", add: "Zu meinem Konto hinzufügen", back: "Alle Mini-Apps", uses: "Was sie nutzt", nothing: "Nur den Bildschirm: kein Netz, keine Daten.", setup: "So wird sie eingerichtet", by: "von", none: "Keine Mini-App passt.", source: "Quellcode", contribute: "Selbst eine gebaut? Teile sie", phone: "Oder aus der Mosaipy-App auf dem Handy", empty: "Die Bibliothek füllt sich gerade: schau bald wieder vorbei.",
    cat: { clock: "Uhren", weather: "Wetter", shop: "Geschäfte", office: "Büro", home: "Zuhause", cameras: "Kameras", signage: "Beschilderung", fun: "Freizeit" },
    use: { network: "Internet", location: "Den Standort des Tablets", camera: "Die Kamera", microphone: "Das Mikrofon", files: "Dateien auf dem Tablet", storage: "Speichert ihre Einstellungen", messages: "Nachrichten aus deinem Konto", sound: "Ton", bluetooth: "Bluetooth", native: "Android-Funktionen", install: "Installiert Apps" } },
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const REPO = /^https:\/\/[^\s"<>]+$/.test(env("MOSAIPY_STUDIO_REPO", "")) ? env("MOSAIPY_STUDIO_REPO").replace(/\/+$/, "") : "";
const HUB = (env("MOSAIPY_BASE", "") || "").replace(/\/+$/, "");

const STYLE = `
:root{color-scheme:light;--bg:#fff;--soft:#fafafa;--border:#e4e4e7;--text:#18181b;--muted:#52525b;--faint:#a1a1aa;--accent:#1b4fd8;--accent-soft:#eef2fd}
*{box-sizing:border-box}body{margin:0;font:16px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:var(--bg);color:var(--text);-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}
.wrap{max-width:1120px;margin:0 auto;padding:0 20px}
header{border-bottom:1px solid var(--border)}header .wrap{display:flex;align-items:center;gap:12px;height:64px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;color:var(--text);font-size:18px}.brand img{width:32px;height:32px;border-radius:8px}
.brand span{color:var(--accent)}.spacer{flex:1}.langs{font-size:14px;color:var(--muted)}.langs a,.langs b{margin-left:10px}.langs .short{display:none}
@media (max-width:640px){.langs .full{display:none}.langs .short{display:inline}.langs a,.langs b{margin-left:8px}}
.hero{padding:44px 0 20px}.hero h1{font-size:clamp(28px,5vw,40px);line-height:1.15;margin:0 0 10px;letter-spacing:-.02em}.hero p{color:var(--muted);margin:0;max-width:640px;font-size:17px}
.tools{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:24px 0}
.catsec{margin:8px 0 30px}.catsec h2{font-size:20px;margin:0 0 14px;letter-spacing:-.01em}.catsec h2 span{font-size:14px;color:var(--muted);font-weight:500;margin-left:4px}
.chips{display:flex;gap:8px;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none;flex:1 1 100%;padding-bottom:2px}.chips::-webkit-scrollbar{display:none}.chip{flex:0 0 auto}
.tools input{flex:1 1 100%;min-width:0;font:inherit;padding:10px 14px;border:1px solid var(--border);border-radius:10px;background:var(--soft)}
.chip{font:inherit;font-size:14px;padding:7px 14px;border-radius:999px;border:1px solid var(--border);background:#fff;color:var(--muted);cursor:pointer}
.chip.on{background:var(--text);border-color:var(--text);color:#fff}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:20px;padding-bottom:4px}
.card{display:block;border:1px solid var(--border);border-radius:16px;overflow:hidden;background:#fff;color:var(--text);transition:transform .15s,box-shadow .15s}
.card:hover{transform:translateY(-2px);box-shadow:0 10px 24px #0000000f}
.card img{display:block;width:100%;aspect-ratio:16/10;object-fit:cover;background:var(--soft)}
.card .body{padding:14px 16px 16px}.card h3{margin:0 0 4px;font-size:17px}.card p{margin:0;color:var(--muted);font-size:14px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.tag{display:inline-block;margin-top:10px;font-size:12px;font-weight:600;color:var(--accent);background:var(--accent-soft);padding:3px 10px;border-radius:999px}
.empty{color:var(--muted);padding:40px 0;text-align:center}
.detail{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);gap:36px;padding:32px 0 56px}
@media (max-width:820px){.detail{grid-template-columns:1fr}}
.live{position:relative;width:100%;aspect-ratio:16/10.8;border-radius:16px;overflow:hidden;border:1px solid var(--border);background:#111;margin-bottom:8px}.live iframe{position:absolute;inset:0;width:100%;height:100%;border:0}
.shots img{display:block;width:100%;border-radius:16px;border:1px solid var(--border);margin-bottom:14px}
.side h1{margin:0 0 4px;font-size:30px;letter-spacing:-.02em}.by{color:var(--faint);font-size:14px;margin-bottom:14px}
.side p{color:var(--muted);margin:0 0 18px}.side h2{font-size:15px;margin:22px 0 8px}
.side ul{margin:0;padding-left:18px;color:var(--muted)}.side code{font-size:13px;background:var(--soft);padding:2px 6px;border-radius:6px;word-break:break-word;overflow-wrap:anywhere;white-space:normal}
.btn{display:block;text-align:center;background:var(--accent);color:#fff;font-weight:600;padding:13px 18px;border-radius:10px;margin:8px 0}
.btn.secondary{background:#fff;color:var(--text);border:1px solid var(--border)}
.note{font-size:13px;color:var(--faint);text-align:center}
footer{border-top:1px solid var(--border);padding:24px 0;color:var(--faint);font-size:14px}footer .wrap{display:flex;flex-wrap:wrap;gap:16px}
`;

function shell(l, title, body, langLinks) {
  return `<!doctype html><html lang="${l}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(TEXTS[l].sub)}"><link rel="icon" href="/favicon.svg"><meta name="theme-color" content="#ffffff">
<style>${STYLE}</style></head><body>
<header><div class="wrap"><a class="brand" href="/?lang=${l}"><img src="/icon-192.png" alt="">Mosaipy <span>Studio</span></a><span class="spacer"></span><span class="langs">${langLinks}</span></div></header>
${body}
<footer><div class="wrap"><a href="https://mosaipy.com/?lang=${l}">mosaipy.com</a>${REPO ? `<a href="${esc(REPO)}">GitHub</a><a href="${esc(REPO)}/blob/main/CONTRIBUTING.md">${esc(TEXTS[l].contribute)}</a>` : ""}</div></footer>
</body></html>`;
}

/** The pages of the Studio host. true if it answered. */
export function studioSite(req, res, path, l, page) {
  const T = TEXTS[l] || TEXTS.en;
  const langLinks = (p) => Object.keys(LANG_NAMES).map((x) => ((n) => (x === l ? `<b>${n}</b>` : `<a href="${p}?lang=${x}" hreflang="${x}">${n}</a>`))(`<span class="full">${LANG_NAMES[x]}</span><span class="short">${x.toUpperCase()}</span>`)).join("");
  if (path === "/robots.txt") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("User-agent: *\nAllow: /\n");
    return true;
  }
  if (path === "/catalog.json") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
    res.end(JSON.stringify({ apps: studioApps().map((a) => ({ id: a.id, name: a.name, description: a.description, settings: a.settings, category: a.category, author: a.author?.name || "", uses: a.uses, version: a.version, screenshots: a.screenshots })) }));
    return true;
  }
  if (serveStudioScreenshot(res, path)) return true;

  // The live preview: the player (built by the Studio repository) and one page per app.
  if (path === "/player.js") {
    try {
      const js = readFileSync(join(STUDIO_DIR, "player.js"));
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" });
      res.end(js);
      return true;
    } catch {
      return false;
    }
  }
  const play = path.match(/^\/play\/([a-z0-9-]{1,60})\/?$/);
  if (play) {
    const a = studioApp(play[1]);
    const code = a ? studioBundle(a) : null;
    if (!code) return false;
    const name = localized(a.name, l);
    // The bundle goes in the page as JSON ("<" escaped, so it can't close the tag).
    const data = JSON.stringify(code).replace(/</g, "\\u003c");
    const html = `<!doctype html><html lang="${l}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(name)} · ${esc(T.title)}</title>
<style>html,body{margin:0;height:100%;background:#0b0d12;color:#e9ecf3;font:15px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}#root{display:flex;align-items:center;justify-content:center;height:calc(100% - 64px)}.stage{position:relative;overflow:hidden;display:flex;box-shadow:0 10px 40px #0008}.err{color:#ff9a9a;padding:24px}
form{display:flex;gap:8px;height:48px;padding:8px;box-sizing:border-box;max-width:720px;margin:0 auto}input{flex:1;min-width:0;border-radius:10px;border:1px solid #333a48;background:#161a22;color:inherit;padding:0 12px;font:inherit}button{border:0;border-radius:10px;background:#1b4fd8;color:#fff;font:inherit;font-weight:600;padding:0 16px}</style></head>
<body><div id="root"></div><form id="send"><input placeholder="${esc(T.sendMsg)}" aria-label="${esc(T.sendMsg)}"><button>${esc(T.send)}</button></form>
<script id="bundle" type="application/json">${data}</script><script src="/player.js"></script></body></html>`;
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      // Catalog code runs here: in a page of its own, shown inside a sandboxed frame on the
      // app's page (no cookies, no storage of the site). It may reach https services (weather).
      "content-security-policy": "default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'unsafe-inline'; img-src https: data: blob:; media-src https: blob:; connect-src https:; font-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
    });
    res.end(html);
    return true;
  }

  const m = path.match(/^\/app\/([a-z0-9-]{1,60})\/?$/);
  if (m) {
    const a = studioApp(m[1]);
    if (!a) return false;
    const name = localized(a.name, l);
    const uses = (a.uses || []).filter((u) => u !== "storage");
    const addUrl = HUB ? `${HUB}/account?lang=${l}#studio=${a.id}` : `/account?lang=${l}#studio=${a.id}`;
    const body = `<main class="wrap"><p style="margin:20px 0 0"><a href="/?lang=${l}">← ${esc(T.back)}</a></p>
<div class="detail"><div class="shots">${existsSync(join(STUDIO_DIR, "player.js")) ? `<div class="live"><iframe src="/play/${esc(a.id)}?lang=${l}&embed=1" sandbox="allow-scripts allow-forms" loading="lazy" title="${esc(T.live)}: ${esc(name)}"></iframe></div>
<p class="note" style="margin:0 0 6px">${esc(T.liveNote)} <a href="/play/${esc(a.id)}?lang=${l}">${esc(T.fullScreen)} ↗</a></p>` : ""}${(a.screenshots || []).map((s, i) => `<img src="/${esc(s)}" alt="${esc(name)} ${i + 1}">`).join("")}</div>
<div class="side"><h1>${esc(name)}</h1><div class="by">${esc(T.by)} ${esc(a.author?.name || "")} · <span class="tag" style="margin:0">${esc(T.cat[a.category] || a.category)}</span></div>
<p>${esc(localized(a.description, l))}</p>
<a class="btn" href="${esc(addUrl)}">${esc(T.add)}</a><div class="note">${esc(T.phone)}</div>
<h2>${esc(T.uses)}</h2>${uses.length ? `<ul>${uses.map((u) => `<li>${esc(T.use[u] || u)}</li>`).join("")}</ul>` : `<p>${esc(T.nothing)}</p>`}
${a.settings ? `<h2>${esc(T.setup)}</h2><p><code>${esc(localized(a.settings, l))}</code></p>` : ""}
${REPO ? `<a class="btn secondary" href="${esc(REPO)}/tree/main/apps/${esc(a.id)}">${esc(T.source)}</a>` : ""}
</div></div></main>`;
    page(res, shell(l, `${name} · ${T.title}`, body, langLinks(`/app/${a.id}`)));
    return true;
  }

  if (path === "/" || path === "") {
    const apps = studioApps();
    // Grouped by category, in a fixed order: the library will grow.
    const cats = CATEGORY_ORDER.filter((c) => apps.some((a) => a.category === c)).concat([...new Set(apps.map((a) => a.category))].filter((c) => !CATEGORY_ORDER.includes(c)));
    const card = (a) => {
      const name = localized(a.name, l), desc = localized(a.description, l);
      return `<a class="card" href="/app/${esc(a.id)}?lang=${l}" data-cat="${esc(a.category)}" data-text="${esc(searchText(a))}" data-name="${esc(normalize(name))}">
<img src="/${esc((a.screenshots || [])[0] || "")}" alt="" loading="lazy"><div class="body"><h3>${esc(name)}</h3><p>${esc(desc)}</p></div></a>`;
    };
    const sections = cats.map((c) => {
      const list = apps.filter((a) => a.category === c);
      return `<section class="catsec" data-cat="${esc(c)}"><h2>${esc(T.cat[c] || c)} <span>${list.length}</span></h2><div class="grid">${list.map(card).join("\n")}</div></section>`;
    }).join("\n");
    const body = `<main class="wrap"><section class="hero"><h1>${esc(T.title)}</h1><p>${esc(T.sub)}</p></section>
${apps.length ? `<div class="tools"><input id="q" type="search" placeholder="${esc(T.search)}" aria-label="${esc(T.search)}">
<div class="chips"><button class="chip on" data-cat="">${esc(T.all)}</button>${cats.map((c) => `<button class="chip" data-cat="${esc(c)}">${esc(T.cat[c] || c)}</button>`).join("")}</div></div>
<div id="grid">${sections}</div><div class="grid" id="results" hidden></div><p class="empty" id="none" hidden>${esc(T.none)}</p>` : `<p class="empty">${esc(T.empty)}</p>`}
</main>
<script>
(function () {
  var q = document.getElementById("q"), cat = "", cards = [].slice.call(document.querySelectorAll("#grid .card")), none = document.getElementById("none");
  var grid = document.getElementById("grid"), results = document.getElementById("results");
  if (!q) return;
  // The same search as the phone app: no accents or case, every language, category words,
  // a typo forgiven, the closest first.
  function norm(x) { return String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }
  function near(a, b) {
    if (Math.abs(a.length - b.length) > 1) return false;
    var i = 0, j = 0, edits = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { i++; j++; continue; }
      if (++edits > 1) return false;
      if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
    }
    return edits + (a.length - i) + (b.length - j) <= 1;
  }
  function score(query, text, name) {
    var all = norm(query).split(" ").filter(Boolean), long = all.filter(function (w) { return w.length > 2; });
    var words = long.length ? long : all, tokens = text.split(" "), total = 0;
    for (var k = 0; k < words.length; k++) {
      var w = words[k], best = 0;
      for (var n = 0; n < tokens.length; n++) {
        var t = tokens[n];
        if (t === w) best = Math.max(best, 3);
        else if (t.indexOf(w) === 0) best = Math.max(best, 2);
        else if (w.length >= 4 && t.indexOf(w) > 0) best = Math.max(best, 1.5);
        else if (w.length >= 5 && (near(w, t) || near(w, t.slice(0, w.length)))) best = Math.max(best, 1);
      }
      if (!best) return 0;
      total += best;
    }
    if (name.indexOf(norm(query)) >= 0) total += 3;
    return total;
  }
  function filter() {
    var t = q.value.trim();
    if (!t) {
      results.hidden = true; grid.hidden = false;
      var shown = 0;
      cards.forEach(function (c) { var ok = !cat || c.dataset.cat === cat; c.hidden = !ok; if (ok) shown++; });
      document.querySelectorAll(".catsec").forEach(function (sec) { sec.hidden = !sec.querySelector(".card:not([hidden])"); });
      none.hidden = shown > 0;
      return;
    }
    var found = cards.map(function (c) { return { c: c, s: (!cat || c.dataset.cat === cat) ? score(t, c.dataset.text, c.dataset.name) : 0 }; })
      .filter(function (x) { return x.s > 0; }).sort(function (a, b) { return b.s - a.s; });
    results.innerHTML = "";
    found.forEach(function (x) { var n = x.c.cloneNode(true); n.hidden = false; results.appendChild(n); });
    grid.hidden = true; results.hidden = false; none.hidden = found.length > 0;
  }
  q.addEventListener("input", filter);
  document.querySelectorAll(".chip").forEach(function (b) {
    b.addEventListener("click", function () {
      cat = b.dataset.cat;
      document.querySelectorAll(".chip").forEach(function (x) { x.classList.toggle("on", x === b); });
      filter();
    });
  });
})();
</script>`;
    page(res, shell(l, `${T.title} · ${T.sub.split(".")[0]}`, body, langLinks("/")));
    return true;
  }
  return false;
}
