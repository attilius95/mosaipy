// The web dashboard (/account), email sign-in (/auth/*) and the session APIs (/api/*), used
// by both the dashboard and the management app for iOS and Android.
//
//   POST /auth/code    { email, lang }                                  -> sends the code
//   POST /auth/verify  { email, code, client: "web"|"app", device }      -> session
//   POST /auth/logout
//   GET  /api/me, POST /api/tokens, DELETE /api/sessions/:id, DELETE /api/account
//   POST /api/reauth/code, POST /api/reauth { code }
//   /api/<account route>   the same routes as the command line (account.mjs)
//
// The dashboard uses an HttpOnly cookie; each of its calls carries `x-requested-with:
// mosaipy`, which another site cannot add without a CORS permission that does not exist
// here. The app uses `Authorization: Bearer`.

import { readFileSync } from "node:fs";
import { storeLinks } from "./site.mjs";
import { STUDIO_HOST } from "./studio.mjs";
import { db, now } from "./db.mjs";
import {
  normalizeEmail, sendCode, verifyCode, accountForEmail, newSession, sessionFromToken, revokeSession, listSessions, tooManyFailures, hasFailed, knownNetwork, failureKey,
  SIGN_IN, LINK, isReview, deviceName, LIFETIMES,
  mailboxTaken,
} from "./auth.mjs";
import { accountRoutes, listKeys, revokeKey, isOldestKey } from "./account.mjs";
import { json, sendError, parseJson, clientIp as realClientIp, overLimit, overNetLimit, network, wideNetwork } from "./util.mjs";
import { LANGS, langOf } from "./i18n.mjs";

// For the caps in this file: an IPv6 address counts for its /64.
const clientIp = (req) => network(realClientIp(req));

// A session counts as "recent" for 15 minutes after sign-in or after confirming with a new
// code (POST /api/reauth). Creating credentials that last, inviting a key and deleting the
// account need a recent session: a stolen cookie is not enough.
export const REAUTH_SECONDS = 900;
export const isRecent = (s) => now() - s.created <= REAUTH_SECONDS;
export const REAUTH_ERROR = { error: "confirm with a new code first", reauth: true };

// ---------------------------------------------------------------- texts

const en = {
  impostor: "This app calls itself “{client}”, but it sends you back to {host}, which is not {brand}'s address. If you did not start this from {brand} yourself, do not allow it.",
  impostorSelf: "This app calls itself “{client}”, but Mosaipy never asks for access from this page: it was registered by someone else, and it sends you back to {host}. If you did not set it up yourself, do not allow it.",
  impostorLetters: "The name of this app, “{client}”, is written with letters from outside the Latin alphabet. Such letters can be used to imitate a name you know. It sends you back to {host}: if you do not recognise that address, do not allow it.",
  unverifiedApp: "Unverified app",
  confirmTitle: "Confirm it's you",
  confirmText: "We sent a code to {email}. Enter it to continue.",
  signIn: "Sign in",
  signInText: "Manage your screens from anywhere. We'll email you a code: no password needed.",
  emailLabel: "Email",
  emailPlaceholder: "you@example.com",
  sendCode: "Send code",
  codeSent: "We sent an 8-digit code to {email}. It is valid for 10 minutes.",
  codeLabel: "Code",
  enter: "Sign in",
  changeEmail: "Use another email",
  resendCode: "Send a new code",
  wrongCode: "Wrong or expired code.",
  signupsClosed: "This server opens new accounts on request. Mosaipy is open source: you can run your own server, or ask for access to this one.",
  signOut: "Sign out",
  screens: "Screens",
  miniapps: "Mini apps",
  account: "Account",
  ai: "AI",
  online: "Online",
  offline: "Offline",
  lastSeen: "Last seen {t}",
  battery: "Battery {n}%",
  charging: "charging",
  shows: "Shows",
  nothing: "Nothing",
  reload: "Reload",
  restart: "Restart app",
  updateApp: "Update app",
  rename: "Rename",
  pin: "PIN",
  pinText: "4-8 digits. It protects the hidden menu on the tablet. Leave empty to remove it.",
  unpair: "Remove",
  confirmUnpair: "Remove {name} from your account? It goes back to the pairing code.",
  addScreen: "Add screen",
  addScreenFromLink: "This code came from a link. Add it only if the tablet is in front of you and shows this same code: otherwise you would add someone else's screen to your account, and it would get the mini apps you send it.",
  addScreenText: "Install Mosaipy on the tablet (mosaipy.com/apk), then type the code it shows. The code changes every minute.",
  confirmOnScreen: "On the tablet, now enter the number {check}. It asks because this device is not on its network, or the tablet always asks.",
  screenCode: "Screen code",
  name: "Name",
  add: "Add",
  noScreens: "No screens yet. Add your first tablet.",
  safeMode: "Safe mode",
  freeStorage: "{n} MB free",
  clockOffset: "Clock off by {n}",
  noMiniapps: "No mini apps yet. Your AI can write one for you (see the AI tab), or use the command-line tool.",
  studio: "Studio",
  studioIntro: "Mini apps from the community, reviewed before they are published. Added ones don't count toward your limit.",
  studioAdd: "Add",
  studioAdded: "Added",
  studioAddedLong: "Added: you find it among your mini apps.",
  studioConfirm: "Add \"{name}\" from Studio to your mini apps?",
  studioAll: "All of Studio",
  version: "v{n}",
  usedBy: "On {n} screens",
  usedBy1: "On 1 screen",
  delete: "Delete",
  confirmDelete: "Delete the mini app {name}? Screens showing it go blank.",
  email: "Email",
  sessions: "Signed-in devices",
  thisDevice: "this device",
  lastUsed: "used {t}",
  revoke: "Sign out",
  apiKeys: "API keys",
  apiKeysText: "For scripts and MCP clients that don't support sign-in. Keep them secret.",
  newApiKey: "Create API key",
  keyName: "Key name",
  keyCreated: "Copy this key now: it won't be shown again.",
  copy: "Copy",
  copied: "Copied",
  deleteAccount: "Delete account",
  deleteAccountText: "Deletes your account and mini apps, and unpairs all screens. This cannot be undone.",
  confirmDeleteAccount: "Type DELETE to confirm.",
  signInAgain: "For safety, sign in again and then delete the account.",
  aiTitle: "Connect your AI",
  aiText: "Mosaipy has an MCP server: your AI assistant can see your screens, change what they show and write new mini apps for you.",
  aiClaude: "In your AI assistant, add a connector (an “MCP server”) with this address, then sign in with your email. You'll usually find it under Settings → Connectors or Integrations.",
  aiOthers: "Other MCP clients: use the same URL. If the client can't sign in, create an API key and send it as a Bearer token.",
  aiTry: "Then try: “What do my screens show?”",
  cli: "Command line",
  cliText: "Link the Mosaipy command-line tool to this account: generate a code, then run",
  generateInvite: "Generate code",
  signedOnly: "signed mini apps only",
  phoneApp: "Mosaipy on your phone",
  phoneAppText: "Manage your screens and pair new tablets with the camera.",
  inviteExpires: "Valid for 10 minutes.",
  language: "Language",
  error: "Something went wrong.",
  offlineRetry: "No connection. Retrying…",
  sessionTypes: { web: "Browser", app: "Mobile app", api: "API key", mcp: "AI (MCP)", cli: "Command line" },
  justNow: "just now",
  minutesAgo: "{n} min ago",
  hoursAgo: "{n} h ago",
  daysAgo: "{n} days ago",
  connectTitle: "Connect to Mosaipy",
  connectError: "This link is not valid",
  connectText: "{client} wants to manage your Mosaipy screens and mini apps.",
  connectRedirect: "You will be sent back to {host}.",
  allow: "Allow",
  deny: "Deny",
  sent: "Sent: the screen gets it within 30 seconds.",
  save: "Save",
  cancel: "Cancel",
  mobileApp: "Mobile app",
  tabletApp: "App for tablets",
  search: "Search",
};

const it = {
  impostor: "Questa app si chiama «{client}», ma ti rimanda a {host}, che non è un indirizzo di {brand}. Se non l'hai avviata tu da {brand}, non autorizzarla.",
  impostorSelf: "Questa app si chiama «{client}», ma Mosaipy non chiede mai l'accesso da questa pagina: l'ha registrata qualcun altro, e ti rimanda a {host}. Se non l'hai configurata tu, non autorizzarla.",
  impostorLetters: "Il nome di questa app, «{client}», è scritto con lettere che non sono dell'alfabeto latino. Lettere così possono servire a imitare un nome che conosci. Ti rimanda a {host}: se non riconosci questo indirizzo, non autorizzarla.",
  unverifiedApp: "App non verificata",
  confirmTitle: "Conferma che sei tu",
  confirmText: "Abbiamo mandato un codice a {email}. Scrivilo per continuare.",
  signIn: "Accedi",
  signInText: "Gestisci i tuoi schermi da ovunque. Ti mandiamo un codice via email: nessuna password.",
  emailLabel: "Email",
  emailPlaceholder: "tu@esempio.it",
  sendCode: "Manda il codice",
  codeSent: "Abbiamo mandato un codice di 8 cifre a {email}. Vale 10 minuti.",
  codeLabel: "Codice",
  enter: "Entra",
  changeEmail: "Usa un'altra email",
  resendCode: "Manda un nuovo codice",
  wrongCode: "Codice sbagliato o scaduto.",
  signupsClosed: "Questo server apre nuovi account su richiesta. Mosaipy è open source: puoi installare il tuo server, oppure chiedere l'accesso a questo.",
  signOut: "Esci",
  screens: "Schermi",
  miniapps: "Mini app",
  account: "Account",
  ai: "AI",
  online: "In linea",
  offline: "Spento",
  lastSeen: "Visto {t}",
  battery: "Batteria {n}%",
  charging: "in carica",
  shows: "Mostra",
  nothing: "Niente",
  reload: "Ricarica",
  restart: "Riavvia l'app",
  updateApp: "Aggiorna l'app",
  rename: "Rinomina",
  pin: "PIN",
  pinText: "Da 4 a 8 cifre. Protegge il menu nascosto del tablet. Lascia vuoto per toglierlo.",
  unpair: "Rimuovi",
  confirmUnpair: "Rimuovere {name} dal tuo account? Torna al codice di abbinamento.",
  addScreen: "Aggiungi schermo",
  addScreenFromLink: "Questo codice arriva da un link. Aggiungilo solo se il tablet è davanti a te e mostra lo stesso codice: altrimenti aggiungeresti al tuo account lo schermo di qualcun altro, che riceverebbe le mini app che gli mandi.",
  addScreenText: "Installa Mosaipy sul tablet (mosaipy.com/apk), poi scrivi il codice che mostra. Il codice cambia ogni minuto.",
  confirmOnScreen: "Ora sul tablet inserisci il numero {check}. Lo chiede perché questo dispositivo non è sulla sua rete, o perché il tablet chiede sempre.",
  screenCode: "Codice dello schermo",
  name: "Nome",
  add: "Aggiungi",
  noScreens: "Ancora nessuno schermo. Aggiungi il tuo primo tablet.",
  safeMode: "Modalità sicura",
  freeStorage: "{n} MB liberi",
  clockOffset: "Orologio sfasato di {n}",
  noMiniapps: "Ancora nessuna mini app. La tua AI può scriverne una per te (vedi la scheda AI), oppure usa la riga di comando.",
  studio: "Studio",
  studioIntro: "Mini app della community, controllate prima di essere pubblicate. Quelle aggiunte non contano nel tuo limite.",
  studioAdd: "Aggiungi",
  studioAdded: "Aggiunta",
  studioAddedLong: "Aggiunta: la trovi tra le tue mini app.",
  studioConfirm: "Aggiungere \"{name}\" da Studio alle tue mini app?",
  studioAll: "Tutto Studio",
  version: "v{n}",
  usedBy: "Su {n} schermi",
  usedBy1: "Su 1 schermo",
  delete: "Elimina",
  confirmDelete: "Eliminare la mini app {name}? Gli schermi che la mostrano restano vuoti.",
  email: "Email",
  sessions: "Dispositivi collegati",
  thisDevice: "questo dispositivo",
  lastUsed: "usato {t}",
  revoke: "Scollega",
  apiKeys: "Chiavi API",
  apiKeysText: "Per script e client MCP che non sanno fare l'accesso. Tienile segrete.",
  newApiKey: "Crea chiave API",
  keyName: "Nome della chiave",
  keyCreated: "Copia la chiave adesso: non verrà più mostrata.",
  copy: "Copia",
  copied: "Copiato",
  deleteAccount: "Elimina l'account",
  deleteAccountText: "Elimina l'account e le mini app e scollega tutti gli schermi. Non si può annullare.",
  confirmDeleteAccount: "Scrivi DELETE per confermare.",
  signInAgain: "Per sicurezza, esci, rientra e poi elimina l'account.",
  aiTitle: "Collega la tua AI",
  aiText: "Mosaipy ha un server MCP: il tuo assistente AI può vedere i tuoi schermi, cambiare cosa mostrano e scrivere nuove mini app per te.",
  aiClaude: "Nel tuo assistente AI aggiungi un connettore (un “server MCP”) con questo indirizzo, poi accedi con la tua email. Di solito lo trovi in Impostazioni → Connettori o Integrazioni.",
  aiOthers: "Altri client MCP: usa lo stesso indirizzo. Se il client non sa fare l'accesso, crea una chiave API e mandala come token Bearer.",
  aiTry: "Poi prova: «Cosa mostrano i miei schermi?»",
  cli: "Riga di comando",
  cliText: "Collega lo strumento a riga di comando di Mosaipy a questo account: genera un codice, poi esegui",
  generateInvite: "Genera codice",
  signedOnly: "solo mini app firmate",
  phoneApp: "Mosaipy sul telefono",
  phoneAppText: "Gestisci gli schermi e abbina nuovi tablet con la fotocamera.",
  inviteExpires: "Vale 10 minuti.",
  language: "Lingua",
  error: "Qualcosa è andato storto.",
  offlineRetry: "Nessuna connessione. Riprovo…",
  sessionTypes: { web: "Browser", app: "App per telefono", api: "Chiave API", mcp: "AI (MCP)", cli: "Riga di comando" },
  justNow: "adesso",
  minutesAgo: "{n} min fa",
  hoursAgo: "{n} h fa",
  daysAgo: "{n} giorni fa",
  connectTitle: "Collega a Mosaipy",
  connectError: "Questo link non è valido",
  connectText: "{client} vuole gestire i tuoi schermi e le tue mini app Mosaipy.",
  connectRedirect: "Poi tornerai su {host}.",
  allow: "Consenti",
  deny: "Rifiuta",
  sent: "Inviato: lo schermo lo riceve entro 30 secondi.",
  save: "Salva",
  cancel: "Annulla",
  mobileApp: "App per telefono",
  tabletApp: "App per tablet",
  search: "Cerca",
};

const es = {
  impostor: "Esta app se llama «{client}», pero te devuelve a {host}, que no es una dirección de {brand}. Si no la has iniciado tú desde {brand}, no la autorices.",
  impostorSelf: "Esta app se llama «{client}», pero Mosaipy nunca pide acceso desde esta página: la ha registrado otra persona, y te devuelve a {host}. Si no la has configurado tú, no la autorices.",
  impostorLetters: "El nombre de esta app, «{client}», está escrito con letras que no son del alfabeto latino. Letras así pueden servir para imitar un nombre que conoces. Te devuelve a {host}: si no reconoces esa dirección, no la autorices.",
  unverifiedApp: "App no verificada",
  confirmTitle: "Confirma que eres tú",
  confirmText: "Hemos enviado un código a {email}. Escríbelo para continuar.",
  signIn: "Iniciar sesión",
  signInText: "Gestiona tus pantallas desde cualquier lugar. Te enviamos un código por correo: sin contraseña.",
  emailLabel: "Correo",
  emailPlaceholder: "tu@ejemplo.com",
  sendCode: "Enviar código",
  codeSent: "Hemos enviado un código de 8 cifras a {email}. Es válido 10 minutos.",
  codeLabel: "Código",
  enter: "Entrar",
  changeEmail: "Usar otro correo",
  resendCode: "Enviar un código nuevo",
  wrongCode: "Código incorrecto o caducado.",
  signupsClosed: "Este servidor abre cuentas nuevas bajo petición. Mosaipy es de código abierto: puedes instalar tu propio servidor o pedir acceso a este.",
  signOut: "Salir",
  screens: "Pantallas",
  miniapps: "Mini apps",
  account: "Cuenta",
  ai: "IA",
  online: "En línea",
  offline: "Apagada",
  lastSeen: "Vista {t}",
  battery: "Batería {n}%",
  charging: "cargando",
  shows: "Muestra",
  nothing: "Nada",
  reload: "Recargar",
  restart: "Reiniciar la app",
  updateApp: "Actualizar la app",
  rename: "Renombrar",
  pin: "PIN",
  pinText: "De 4 a 8 cifras. Protege el menú oculto de la tableta. Déjalo vacío para quitarlo.",
  unpair: "Quitar",
  confirmUnpair: "¿Quitar {name} de tu cuenta? Vuelve al código de vinculación.",
  addScreen: "Añadir pantalla",
  addScreenFromLink: "Este código viene de un enlace. Añádelo solo si la tableta está delante de ti y muestra el mismo código: si no, añadirías a tu cuenta la pantalla de otra persona, que recibiría las mini apps que le envíes.",
  addScreenText: "Instala Mosaipy en la tableta (mosaipy.com/apk) y escribe el código que muestra. El código cambia cada minuto.",
  confirmOnScreen: "Ahora introduce en la tableta el número {check}. Lo pide porque este dispositivo no está en su red, o porque la tableta lo pide siempre.",
  screenCode: "Código de la pantalla",
  name: "Nombre",
  add: "Añadir",
  noScreens: "Aún no hay pantallas. Añade tu primera tableta.",
  safeMode: "Modo seguro",
  freeStorage: "{n} MB libres",
  clockOffset: "Reloj desfasado {n}",
  noMiniapps: "Aún no hay mini apps. Tu IA puede escribir una por ti (mira la pestaña IA), o usa la línea de comandos.",
  studio: "Studio",
  studioIntro: "Mini apps de la comunidad, revisadas antes de publicarse. Las que añades no cuentan para tu límite.",
  studioAdd: "Añadir",
  studioAdded: "Añadida",
  studioAddedLong: "Añadida: la encuentras entre tus mini apps.",
  studioConfirm: "¿Añadir \"{name}\" de Studio a tus mini apps?",
  studioAll: "Todo Studio",
  version: "v{n}",
  usedBy: "En {n} pantallas",
  usedBy1: "En 1 pantalla",
  delete: "Eliminar",
  confirmDelete: "¿Eliminar la mini app {name}? Las pantallas que la muestran se quedan vacías.",
  email: "Correo",
  sessions: "Dispositivos conectados",
  thisDevice: "este dispositivo",
  lastUsed: "usado {t}",
  revoke: "Cerrar sesión",
  apiKeys: "Claves API",
  apiKeysText: "Para scripts y clientes MCP que no admiten inicio de sesión. Mantenlas en secreto.",
  newApiKey: "Crear clave API",
  keyName: "Nombre de la clave",
  keyCreated: "Copia la clave ahora: no se volverá a mostrar.",
  copy: "Copiar",
  copied: "Copiado",
  deleteAccount: "Eliminar la cuenta",
  deleteAccountText: "Elimina la cuenta y las mini apps y desvincula todas las pantallas. No se puede deshacer.",
  confirmDeleteAccount: "Escribe DELETE para confirmar.",
  signInAgain: "Por seguridad, cierra sesión, vuelve a entrar y luego elimina la cuenta.",
  aiTitle: "Conecta tu IA",
  aiText: "Mosaipy tiene un servidor MCP: tu asistente de IA puede ver tus pantallas, cambiar lo que muestran y escribir nuevas mini apps.",
  aiClaude: "En tu asistente de IA, añade un conector (un “servidor MCP”) con esta dirección y luego inicia sesión con tu correo. Suele estar en Ajustes → Conectores o Integraciones.",
  aiOthers: "Otros clientes MCP: usa la misma URL. Si el cliente no admite inicio de sesión, crea una clave API y envíala como token Bearer.",
  aiTry: "Luego prueba: «¿Qué muestran mis pantallas?»",
  cli: "Línea de comandos",
  cliText: "Vincula la herramienta de línea de comandos de Mosaipy a esta cuenta: genera un código y ejecuta",
  generateInvite: "Generar código",
  signedOnly: "solo mini apps firmadas",
  phoneApp: "Mosaipy en el móvil",
  phoneAppText: "Gestiona las pantallas y vincula tabletas nuevas con la cámara.",
  inviteExpires: "Válido 10 minutos.",
  language: "Idioma",
  error: "Algo ha salido mal.",
  offlineRetry: "Sin conexión. Reintentando…",
  sessionTypes: { web: "Navegador", app: "App móvil", api: "Clave API", mcp: "IA (MCP)", cli: "Línea de comandos" },
  justNow: "ahora",
  minutesAgo: "hace {n} min",
  hoursAgo: "hace {n} h",
  daysAgo: "hace {n} días",
  connectTitle: "Conectar con Mosaipy",
  connectError: "Este enlace no es válido",
  connectText: "{client} quiere gestionar tus pantallas y mini apps de Mosaipy.",
  connectRedirect: "Después volverás a {host}.",
  allow: "Permitir",
  deny: "Rechazar",
  sent: "Enviado: la pantalla lo recibe en 30 segundos.",
  save: "Guardar",
  cancel: "Cancelar",
  mobileApp: "App móvil",
  tabletApp: "App para tabletas",
  search: "Buscar",
};

const fr = {
  impostor: "Cette app s’appelle « {client} », mais elle vous renvoie vers {host}, qui n’est pas une adresse de {brand}. Si vous ne l’avez pas lancée vous-même depuis {brand}, ne l’autorisez pas.",
  impostorSelf: "Cette app s’appelle « {client} », mais Mosaipy ne demande jamais l’accès depuis cette page : quelqu’un d’autre l’a enregistrée, et elle vous renvoie vers {host}. Si vous ne l’avez pas configurée vous-même, ne l’autorisez pas.",
  impostorLetters: "Le nom de cette app, « {client} », est écrit avec des lettres qui ne sont pas de l’alphabet latin. De telles lettres peuvent servir à imiter un nom que vous connaissez. Elle vous renvoie vers {host} : si vous ne reconnaissez pas cette adresse, ne l’autorisez pas.",
  unverifiedApp: "Application non vérifiée",
  confirmTitle: "Confirmez que c'est vous",
  confirmText: "Nous avons envoyé un code à {email}. Saisissez-le pour continuer.",
  signIn: "Se connecter",
  signInText: "Gérez vos écrans où que vous soyez. Nous vous envoyons un code par e-mail : pas de mot de passe.",
  emailLabel: "E-mail",
  emailPlaceholder: "vous@exemple.fr",
  sendCode: "Envoyer le code",
  codeSent: "Nous avons envoyé un code à 8 chiffres à {email}. Il est valable 10 minutes.",
  codeLabel: "Code",
  enter: "Se connecter",
  changeEmail: "Utiliser un autre e-mail",
  resendCode: "Envoyer un nouveau code",
  wrongCode: "Code erroné ou expiré.",
  signupsClosed: "Ce serveur ouvre de nouveaux comptes sur demande. Mosaipy est open source : vous pouvez installer votre propre serveur ou demander l'accès à celui-ci.",
  signOut: "Se déconnecter",
  screens: "Écrans",
  miniapps: "Mini apps",
  account: "Compte",
  ai: "IA",
  online: "En ligne",
  offline: "Hors ligne",
  lastSeen: "Vu {t}",
  battery: "Batterie {n} %",
  charging: "en charge",
  shows: "Affiche",
  nothing: "Rien",
  reload: "Recharger",
  restart: "Redémarrer l'app",
  updateApp: "Mettre à jour l'app",
  rename: "Renommer",
  pin: "PIN",
  pinText: "4 à 8 chiffres. Il protège le menu caché de la tablette. Laissez vide pour le retirer.",
  unpair: "Retirer",
  confirmUnpair: "Retirer {name} de votre compte ? Il revient au code d'association.",
  addScreen: "Ajouter un écran",
  addScreenFromLink: "Ce code vient d’un lien. Ajoutez-le seulement si la tablette est devant vous et affiche ce même code : sinon vous ajouteriez à votre compte l’écran de quelqu’un d’autre, qui recevrait les mini apps que vous lui envoyez.",
  addScreenText: "Installez Mosaipy sur la tablette (mosaipy.com/apk), puis saisissez le code affiché. Le code change chaque minute.",
  confirmOnScreen: "Saisissez maintenant le numéro {check} sur la tablette. Elle le demande car cet appareil n’est pas sur son réseau, ou parce qu’elle le demande toujours.",
  screenCode: "Code de l'écran",
  name: "Nom",
  add: "Ajouter",
  noScreens: "Aucun écran pour l'instant. Ajoutez votre première tablette.",
  safeMode: "Mode sans échec",
  freeStorage: "{n} Mo libres",
  clockOffset: "Horloge décalée de {n}",
  noMiniapps: "Aucune mini app pour l'instant. Votre IA peut en écrire une pour vous (voir l'onglet IA), ou utilisez la ligne de commande.",
  studio: "Studio",
  studioIntro: "Des mini apps de la communauté, vérifiées avant publication. Celles que vous ajoutez ne comptent pas dans votre limite.",
  studioAdd: "Ajouter",
  studioAdded: "Ajoutée",
  studioAddedLong: "Ajoutée : vous la trouvez parmi vos mini apps.",
  studioConfirm: "Ajouter « {name} » de Studio à vos mini apps ?",
  studioAll: "Tout Studio",
  version: "v{n}",
  usedBy: "Sur {n} écrans",
  usedBy1: "Sur 1 écran",
  delete: "Supprimer",
  confirmDelete: "Supprimer la mini app {name} ? Les écrans qui l'affichent deviennent vides.",
  email: "E-mail",
  sessions: "Appareils connectés",
  thisDevice: "cet appareil",
  lastUsed: "utilisé {t}",
  revoke: "Déconnecter",
  apiKeys: "Clés API",
  apiKeysText: "Pour les scripts et les clients MCP qui ne gèrent pas la connexion. Gardez-les secrètes.",
  newApiKey: "Créer une clé API",
  keyName: "Nom de la clé",
  keyCreated: "Copiez la clé maintenant : elle ne sera plus affichée.",
  copy: "Copier",
  copied: "Copié",
  deleteAccount: "Supprimer le compte",
  deleteAccountText: "Supprime le compte et les mini apps, et dissocie tous les écrans. Action irréversible.",
  confirmDeleteAccount: "Tapez DELETE pour confirmer.",
  signInAgain: "Par sécurité, déconnectez-vous, reconnectez-vous, puis supprimez le compte.",
  aiTitle: "Connectez votre IA",
  aiText: "Mosaipy a un serveur MCP : votre assistant IA peut voir vos écrans, changer ce qu'ils affichent et écrire de nouvelles mini apps.",
  aiClaude: "Dans votre assistant IA, ajoutez un connecteur (un « serveur MCP ») avec cette adresse, puis connectez-vous avec votre e-mail. En général : Paramètres → Connecteurs ou Intégrations.",
  aiOthers: "Autres clients MCP : utilisez la même URL. Si le client ne gère pas la connexion, créez une clé API et envoyez-la comme jeton Bearer.",
  aiTry: "Puis essayez : « Qu'affichent mes écrans ? »",
  cli: "Ligne de commande",
  cliText: "Reliez l'outil en ligne de commande de Mosaipy à ce compte : générez un code, puis lancez",
  generateInvite: "Générer un code",
  signedOnly: "mini apps signées uniquement",
  phoneApp: "Mosaipy sur votre téléphone",
  phoneAppText: "Gérez vos écrans et associez de nouvelles tablettes avec l’appareil photo.",
  inviteExpires: "Valable 10 minutes.",
  language: "Langue",
  error: "Une erreur s'est produite.",
  offlineRetry: "Pas de connexion. Nouvel essai…",
  sessionTypes: { web: "Navigateur", app: "App mobile", api: "Clé API", mcp: "IA (MCP)", cli: "Ligne de commande" },
  justNow: "à l'instant",
  minutesAgo: "il y a {n} min",
  hoursAgo: "il y a {n} h",
  daysAgo: "il y a {n} jours",
  connectTitle: "Se connecter à Mosaipy",
  connectError: "Ce lien n'est pas valide",
  connectText: "{client} souhaite gérer vos écrans et mini apps Mosaipy.",
  connectRedirect: "Vous serez ensuite renvoyé vers {host}.",
  allow: "Autoriser",
  deny: "Refuser",
  sent: "Envoyé : l'écran le reçoit dans les 30 secondes.",
  save: "Enregistrer",
  cancel: "Annuler",
  mobileApp: "App mobile",
  tabletApp: "App pour tablettes",
  search: "Rechercher",
};

const de = {
  impostor: "Diese App nennt sich „{client}“, schickt dich aber zu {host} zurück, das keine Adresse von {brand} ist. Wenn du sie nicht selbst über {brand} gestartet hast, erlaube sie nicht.",
  impostorSelf: "Diese App nennt sich „{client}“, aber Mosaipy fragt nie über diese Seite nach Zugriff: Jemand anderes hat sie registriert, und sie schickt dich zu {host} zurück. Wenn du sie nicht selbst eingerichtet hast, erlaube sie nicht.",
  impostorLetters: "Der Name dieser App, „{client}“, ist mit Buchstaben geschrieben, die nicht zum lateinischen Alphabet gehören. Solche Buchstaben können dazu dienen, einen bekannten Namen nachzuahmen. Sie schickt dich zu {host} zurück: Wenn du diese Adresse nicht kennst, erlaube sie nicht.",
  unverifiedApp: "Nicht verifizierte App",
  confirmTitle: "Bestätige, dass du es bist",
  confirmText: "Wir haben einen Code an {email} geschickt. Gib ihn ein, um fortzufahren.",
  signIn: "Anmelden",
  signInText: "Verwalte deine Bildschirme von überall. Wir schicken dir einen Code per E-Mail: kein Passwort nötig.",
  emailLabel: "E-Mail",
  emailPlaceholder: "du@beispiel.de",
  sendCode: "Code senden",
  codeSent: "Wir haben einen 8-stelligen Code an {email} geschickt. Er ist 10 Minuten gültig.",
  codeLabel: "Code",
  enter: "Anmelden",
  changeEmail: "Andere E-Mail verwenden",
  resendCode: "Neuen Code senden",
  wrongCode: "Falscher oder abgelaufener Code.",
  signupsClosed: "Dieser Server eröffnet neue Konten auf Anfrage. Mosaipy ist Open Source: Du kannst deinen eigenen Server betreiben oder Zugang zu diesem anfragen.",
  signOut: "Abmelden",
  screens: "Bildschirme",
  miniapps: "Mini-Apps",
  account: "Konto",
  ai: "KI",
  online: "Online",
  offline: "Offline",
  lastSeen: "Zuletzt {t}",
  battery: "Akku {n} %",
  charging: "lädt",
  shows: "Zeigt",
  nothing: "Nichts",
  reload: "Neu laden",
  restart: "App neu starten",
  updateApp: "App aktualisieren",
  rename: "Umbenennen",
  pin: "PIN",
  pinText: "4–8 Ziffern. Schützt das versteckte Menü auf dem Tablet. Leer lassen, um sie zu entfernen.",
  unpair: "Entfernen",
  confirmUnpair: "{name} aus deinem Konto entfernen? Er zeigt wieder den Kopplungscode.",
  addScreen: "Bildschirm hinzufügen",
  addScreenFromLink: "Dieser Code stammt aus einem Link. Füge ihn nur hinzu, wenn das Tablet vor dir liegt und denselben Code zeigt: Sonst fügst du deinem Konto den Bildschirm einer anderen Person hinzu, die dann die Mini-Apps bekommt, die du schickst.",
  addScreenText: "Installiere Mosaipy auf dem Tablet (mosaipy.com/apk) und gib den angezeigten Code ein. Der Code ändert sich jede Minute.",
  confirmOnScreen: "Gib jetzt auf dem Tablet die Zahl {check} ein. Es fragt, weil dieses Gerät nicht in seinem Netzwerk ist oder weil es immer fragt.",
  screenCode: "Bildschirmcode",
  name: "Name",
  add: "Hinzufügen",
  noScreens: "Noch keine Bildschirme. Füge dein erstes Tablet hinzu.",
  safeMode: "Abgesicherter Modus",
  freeStorage: "{n} MB frei",
  clockOffset: "Uhr weicht um {n} ab",
  noMiniapps: "Noch keine Mini-Apps. Deine KI kann eine für dich schreiben (siehe Tab KI), oder nutze die Kommandozeile.",
  studio: "Studio",
  studioIntro: "Mini-Apps aus der Community, vor der Veröffentlichung geprüft. Hinzugefügte zählen nicht zu deinem Limit.",
  studioAdd: "Hinzufügen",
  studioAdded: "Hinzugefügt",
  studioAddedLong: "Hinzugefügt: du findest sie bei deinen Mini-Apps.",
  studioConfirm: "„{name}“ aus Studio zu deinen Mini-Apps hinzufügen?",
  studioAll: "Ganz Studio",
  version: "v{n}",
  usedBy: "Auf {n} Bildschirmen",
  usedBy1: "Auf 1 Bildschirm",
  delete: "Löschen",
  confirmDelete: "Die Mini-App {name} löschen? Bildschirme, die sie zeigen, werden leer.",
  email: "E-Mail",
  sessions: "Angemeldete Geräte",
  thisDevice: "dieses Gerät",
  lastUsed: "benutzt {t}",
  revoke: "Abmelden",
  apiKeys: "API-Schlüssel",
  apiKeysText: "Für Skripte und MCP-Clients ohne Anmeldung. Halte sie geheim.",
  newApiKey: "API-Schlüssel erstellen",
  keyName: "Name des Schlüssels",
  keyCreated: "Kopiere den Schlüssel jetzt: Er wird nicht wieder angezeigt.",
  copy: "Kopieren",
  copied: "Kopiert",
  deleteAccount: "Konto löschen",
  deleteAccountText: "Löscht das Konto und die Mini-Apps und entkoppelt alle Bildschirme. Kann nicht rückgängig gemacht werden.",
  confirmDeleteAccount: "Gib DELETE ein, um zu bestätigen.",
  signInAgain: "Melde dich zur Sicherheit ab und wieder an, und lösche dann das Konto.",
  aiTitle: "Verbinde deine KI",
  aiText: "Mosaipy hat einen MCP-Server: Dein KI-Assistent kann deine Bildschirme sehen, ändern, was sie zeigen, und neue Mini-Apps schreiben.",
  aiClaude: "Füge in deinem KI-Assistenten einen Konnektor (einen „MCP-Server“) mit dieser Adresse hinzu und melde dich mit deiner E-Mail an. Meist unter Einstellungen → Konnektoren oder Integrationen.",
  aiOthers: "Andere MCP-Clients: dieselbe URL. Wenn der Client keine Anmeldung kann, erstelle einen API-Schlüssel und sende ihn als Bearer-Token.",
  aiTry: "Dann probiere: „Was zeigen meine Bildschirme?“",
  cli: "Kommandozeile",
  cliText: "Verbinde das Mosaipy-Kommandozeilen-Tool mit diesem Konto: Erzeuge einen Code und führe dann aus",
  generateInvite: "Code erzeugen",
  signedOnly: "nur signierte Mini-Apps",
  phoneApp: "Mosaipy auf dem Handy",
  phoneAppText: "Bildschirme verwalten und neue Tablets mit der Kamera koppeln.",
  inviteExpires: "10 Minuten gültig.",
  language: "Sprache",
  error: "Etwas ist schiefgelaufen.",
  offlineRetry: "Keine Verbindung. Neuer Versuch…",
  sessionTypes: { web: "Browser", app: "Mobile App", api: "API-Schlüssel", mcp: "KI (MCP)", cli: "Kommandozeile" },
  justNow: "gerade eben",
  minutesAgo: "vor {n} Min.",
  hoursAgo: "vor {n} Std.",
  daysAgo: "vor {n} Tagen",
  connectTitle: "Mit Mosaipy verbinden",
  connectError: "Dieser Link ist ungültig",
  connectText: "{client} möchte deine Mosaipy-Bildschirme und Mini-Apps verwalten.",
  connectRedirect: "Danach geht es zurück zu {host}.",
  allow: "Erlauben",
  deny: "Ablehnen",
  sent: "Gesendet: Der Bildschirm erhält es innerhalb von 30 Sekunden.",
  save: "Speichern",
  cancel: "Abbrechen",
  mobileApp: "Mobile App",
  tabletApp: "App für Tablets",
  search: "Suchen",
};

const TEXTS = { en, it, es, fr, de };
/** The dashboard texts in a language; missing entries fall back to English. */
export const dashboardTexts = (l) => ({ ...en, ...(TEXTS[l] || {}) });

// ---------------------------------------------------------------- page

const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
let template = null;

export function dashboardPage(req, res) {
  if (!template) template = readFileSync(new URL("../static/account.html", import.meta.url), "utf8");
  const l = langOf(req);
  const data = { lang: l, langs: LANGS, texts: dashboardTexts(l), stores: storeLinks(), studio: STUDIO_HOST ? `https://${STUDIO_HOST}` : "" };
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "content-security-policy": `default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:${STUDIO_HOST ? ` https://${STUDIO_HOST}` : ""}; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  res.end(
    template
      .replaceAll("{{lang}}", l)
      .replaceAll("{{title}}", escapeHtml(data.texts.signIn))
      .replace("{{data}}", JSON.stringify(data).replace(/</g, "\\u003c")),
  );
}

// ---------------------------------------------------------------- session

// In production "__Host-": https only, this host only, no subdomain can write it.
const isLocal = (req) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(String(req.headers.host || ""));
const cookieName = (req) => (isLocal(req) ? "mps" : "__Host-mps");
function readCookie(req) {
  const name = cookieName(req).replace(/[-]/g, "\\-");
  const m = String(req.headers.cookie || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null; // a malformed cookie is no cookie
  }
}
function cookie(req, value, maxAge) {
  return `${cookieName(req)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isLocal(req) ? "" : "; Secure"}`;
}
// Dashboard and app calls carry this header: an HTML form on another site cannot add it,
// and without CORS neither can fetch.
const fromDashboard = (req) => req.headers["x-requested-with"] === "mosaipy";

/**
 * The session of whoever calls /api or /oauth/approve. The cookie counts only with the
 * dashboard header; Bearer for the app and API keys. Never MCP tokens: those only open /mcp.
 */
export function requestSession(req, webOnly = false, res = null) {
  const auth = String(req.headers.authorization || "");
  if (auth.startsWith("Bearer ") && !webOnly) return sessionFromToken(auth.slice(7).trim(), ["app", "api"]);
  const c = readCookie(req);
  if (c && fromDashboard(req)) {
    const s = sessionFromToken(c, ["web"]);
    // The session slides with use, and so must the cookie, or the browser drops it after
    // 30 days even for someone who signs in every day. Once a day is enough.
    if (s && res && now() - s.last_used > 86400 && !res.headersSent) res.setHeader("set-cookie", cookie(req, c, LIFETIMES.web));
    return s;
  }
  return null;
}

function langFrom(req, d) {
  return LANGS.includes(d?.lang) ? d.lang : langOf(req);
}

// The language a sign-in code was asked in, per email, while the code lives: the account
// opened by /auth/verify gets it (its starter mini apps' names, its emails), even from a
// client that sends the language only with the code request.
const codeLang = new Map();
const rememberLang = (email, lang) => {
  codeLang.set(email, { lang, until: Date.now() + 600_000 });
  if (codeLang.size > 10_000) for (const [k, v] of codeLang) if (v.until < Date.now()) codeLang.delete(k);
};
const langFor = (req, d, email) => {
  if (LANGS.includes(d?.lang)) return d.lang;
  const r = codeLang.get(email);
  return r && r.until > Date.now() ? r.lang : langOf(req);
};

// ---------------------------------------------------------------- routes

/** /auth/*. true if it answered. */
export async function authRoutes(req, res, path, body) {
  if (req.method !== "POST") return false;
  // No sign-in "on behalf of" another site (login CSRF): the header is required.
  if (!fromDashboard(req)) return sendError(res, 403, "missing x-requested-with: mosaipy"), true;
  const d = parseJson(body);
  if (path === "/auth/code") {
    if (!d) return sendError(res, 400, "invalid JSON"), true;
    const email = normalizeEmail(d.email);
    if (!email) return sendError(res, 400, "invalid email address"), true;
    // Per network and per email+network pair: whoever requests codes for someone else's
    // email from another network does not use up the real person's.
    const ip = clientIp(req);
    // Also per /48: whoever holds one (often free with a server) has 65,536 /64s.
    if (overNetLimit("code-net", ip, 20, 60, 3600) || overLimit(`code-email-ip:${email}:${network(ip)}`, 5, 3600)) {
      return sendError(res, 429, "too many codes requested, try again later"), true;
    }
    // The per-email cap is shared: if others used it up, a network that has not got a code
    // wrong for this email today still receives 2 an hour (the exempt requester).
    // Past the shared cap: 2 an hour for each clean /56, and never more than 20 an hour in all
    // (no email bombing from many networks).
    // A network that already signed in to this email has its own allowance (5 an hour, from
    // code-email-ip above): requests from elsewhere can't lock the owner out.
    if (!knownNetwork(email, ip) && overLimit(`code-email:${email}`, 10, 3600) && (hasFailed(email, ip) || overLimit(`code-email-clean:${email}:${wideNetwork(realClientIp(req))}`, 2, 3600) || overLimit(`code-email-max:${email}`, 10, 3600))) {
      return sendError(res, 429, "too many codes requested, try again later"), true;
    }
    await sendCode(email, SIGN_IN, langFrom(req, d), null, ip);
    rememberLang(email, langFrom(req, d));
    return json(res, 200, { ok: true }), true;
  }
  if (path === "/auth/verify") {
    if (!d) return sendError(res, 400, "invalid JSON"), true;
    // Per address, per /48, and per /48 in a day across all emails: guessing codes for many
    // emails at once has a ceiling too, not only each email on its own.
    const vnet = network(clientIp(req), 48);
    if (overNetLimit("verify", clientIp(req), 60, 200, 600) || overLimit(`verify-day:${vnet}`, 1000, 86400)) {
      return sendError(res, 429, "too many attempts, try again later"), true;
    }
    const email = normalizeEmail(d.email);
    if (email && tooManyFailures(email, clientIp(req))) return sendError(res, 429, "too many wrong codes, try again tomorrow"), true;
    if (!email || !verifyCode(email, SIGN_IN, d.code, clientIp(req))) return sendError(res, 401, "wrong or expired code"), true;
    const found = accountForEmail(email, langFor(req, d, email));
    // Checked only after a right code: nobody learns which emails have an account here.
    if (!found) return sendError(res, 403, "signups closed: this server opens new accounts by invitation"), true;
    const { account, isNew } = found;
    const app = d.client === "app";
    const name = deviceName(String(d.device || ""), req.headers["user-agent"]);
    const s = newSession(account, app ? "app" : "web", { name });
    if (app) return json(res, 200, { ok: true, token: s.token, account: { email, new: isNew } }), true;
    res.setHeader("set-cookie", cookie(req, s.token, 30 * 86400));
    return json(res, 200, { ok: true, account: { email, new: isNew } }), true;
  }
  if (path === "/auth/logout") {
    const auth = String(req.headers.authorization || "");
    const t = auth.startsWith("Bearer ") ? auth.slice(7).trim() : readCookie(req);
    const s = t ? sessionFromToken(t, ["web", "app"]) : null;
    if (s) db.prepare("DELETE FROM sessions WHERE hash = ?").run(s.hash);
    res.setHeader("set-cookie", cookie(req, "", 0));
    return json(res, 200, { ok: true }), true;
  }
  return false;
}

/** /api/*: the session has already been checked. */
export function apiRoutes(req, res, path, body, s) {
  const M = req.method;
  const sub = path.slice(4) || "/";
  let m;
  if (M === "GET" && sub === "/me") {
    const a = db.prepare("SELECT id, email, created FROM accounts WHERE id = ?").get(s.account_id);
    const screens = db.prepare("SELECT COUNT(*) AS n FROM screens WHERE account_id = ?").get(s.account_id).n;
    return json(res, 200, { id: a.id, email: a.email, created: a.created, screens, session: s.id, sessions: [...listSessions(s.account_id), ...listKeys(s.account_id)] });
  }
  // API keys are for scripts: they don't create other keys, revoke sessions, invite keys or
  // delete the account.
  if (s.type === "api" && (sub === "/tokens" || sub.startsWith("/sessions/") || sub === "/account" || sub.startsWith("/reauth") || sub === "/account/invite" || sub.startsWith("/account/keys"))) {
    return sendError(res, 403, "not allowed with an API key");
  }
  // The store-review account signs in with a fixed code that reviewers know: it can't mint
  // long-lived credentials (API keys, invites for new keys).
  if (M === "POST" && (sub === "/tokens" || sub === "/account/invite")) {
    const a = db.prepare("SELECT email FROM accounts WHERE id = ?").get(s.account_id);
    if (a?.email && isReview(a.email)) return sendError(res, 403, "not allowed on the review account");
  }
  // An invite brings a new key into the account: it is worth as much as an API key.
  if (M === "POST" && sub === "/account/invite" && !isRecent(s)) return json(res, 403, REAUTH_ERROR);
  // Confirm with a new code: the session becomes "recent" again for 15 minutes.
  if (M === "POST" && sub === "/reauth/code") {
    const a = db.prepare("SELECT email FROM accounts WHERE id = ?").get(s.account_id);
    if (!a?.email) return sendError(res, 400, "this account has no email");
    // Only a session of the account gets here: its own cap, not the one strangers can fill.
    if (overLimit(`reauth:${s.account_id}`, 5, 3600)) return sendError(res, 429, "too many codes requested, try again later");
    return sendCode(a.email, SIGN_IN, langFrom(req, parseJson(body)), null, clientIp(req), { trusted: true }).then(() => json(res, 200, { ok: true, email: a.email }));
  }
  if (M === "POST" && sub === "/reauth") {
    const a = db.prepare("SELECT email FROM accounts WHERE id = ?").get(s.account_id);
    if (!a?.email) return sendError(res, 400, "this account has no email");
    if (tooManyFailures(a.email, clientIp(req))) return sendError(res, 429, "too many wrong codes, try again tomorrow");
    if (!verifyCode(a.email, SIGN_IN, (parseJson(body) || {}).code, clientIp(req))) return sendError(res, 401, "wrong or expired code");
    db.prepare("UPDATE sessions SET created = ? WHERE hash = ?").run(now(), s.hash);
    return json(res, 200, { ok: true });
  }
  if (M === "POST" && sub === "/tokens") {
    if (!isRecent(s)) return json(res, 403, REAUTH_ERROR);
    const d = parseJson(body) || {};
    if (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE account_id = ? AND type = 'api'").get(s.account_id).n >= 20) return sendError(res, 413, "too many API keys");
    const k = newSession(s.account_id, "api", { name: String(d.name || "API key").slice(0, 60) });
    return json(res, 200, { id: k.id, token: k.token });
  }
  // A command-line key (id k...): signed in by email, so the account always has a way back in.
  if ((m = sub.match(/^\/sessions\/(k[0-9a-f]{16})$/)) && M === "DELETE") {
    return revokeKey(s.account_id, m[1]) ? json(res, 200, { ok: true }) : sendError(res, 404, "unknown key");
  }
  if ((m = sub.match(/^\/sessions\/([0-9a-f]{16})$/)) && M === "DELETE") {
    return revokeSession(s.account_id, m[1]) ? json(res, 200, { ok: true }) : sendError(res, 404, "unknown session");
  }
  if (M === "DELETE" && sub === "/account") {
    // A stolen cookie is not enough to delete everything: a recent sign-in is required.
    if (!isRecent(s)) return json(res, 403, REAUTH_ERROR);
    return accountRoutes(req, res, body, { account: s.account_id }, "/account");
  }
  // The key-only routes stay with keys.
  if (sub === "/account/join" || sub.startsWith("/account/email")) return sendError(res, 404, "not found");
  return accountRoutes(req, res, body, { account: s.account_id }, sub);
}

const MAILBOX_TAKEN = "another free account already uses this mailbox (an address with + or dots is the same mailbox): sign in to that account, or use its address";
/**
 * From the command line (account signed with a key): give the account an email.
 *   POST /account/email { email }                 -> sends the code
 *   POST /account/email/confirm { email, code }
 * If the email already has an empty account (opened from the dashboard and never used), that
 * one goes away; if it has screens or mini apps, stop: two full accounts are not merged with
 * a code.
 */
export async function accountEmailRoutes(req, res, path, body, who) {
  if (req.method !== "POST" || (path !== "/account/email" && path !== "/account/email/confirm")) return false;
  const d = parseJson(body) || {};
  const email = normalizeEmail(d.email);
  if (!email) return sendError(res, 400, "invalid email address"), true;
  // Only the account's oldest key gives it an email: the email opens the dashboard, which can
  // remove any key, so a key brought in with an invite must not be able to add its own.
  if (who.key && !isOldestKey(who)) return sendError(res, 403, "only the account's oldest key can add an email"), true;
  if (path === "/account/email") {
    const current = db.prepare("SELECT email FROM accounts WHERE id = ?").get(who.account)?.email;
    if (current && current !== email) return sendError(res, 409, "this account already has an email"), true;
    if (mailboxTaken(who.account, email)) return sendError(res, 409, MAILBOX_TAKEN), true;
    // A separate count from sign-in codes: linking can't use up the real owner's sign-ins.
    // Also per network: accounts are free to open with a key, and each one could otherwise
    // send its own 10 an hour to any address, from our domain. Same caps as /auth/code.
    const ip = clientIp(req);
    if (overLimit(`code-link:${email}`, 5, 3600) || overLimit(`code-account:${who.account}`, 10, 3600) ||
      overNetLimit("code-net", ip, 20, 60, 3600)) {
      return sendError(res, 429, "too many codes requested, try again later"), true;
    }
    await sendCode(email, LINK, langFrom(req, d), who.account, clientIp(req));
    return json(res, 200, { ok: true }), true;
  }
  // path === "/account/email/confirm"
  if (overLimit(`verify-account:${who.account}`, 20, 600)) return sendError(res, 429, "too many attempts, try again later"), true;
  if (tooManyFailures(failureKey(email, LINK), clientIp(req))) return sendError(res, 429, "too many wrong codes, try again tomorrow"), true;
  // An account that already has an email does not change it from a key: a key that came in
  // with an invite must not be able to lock the owner out.
  const current = db.prepare("SELECT email FROM accounts WHERE id = ?").get(who.account)?.email;
  if (current && current !== email) return sendError(res, 409, "this account already has an email"), true;
  // Checked again here: two accounts can ask for codes before either confirms.
  if (mailboxTaken(who.account, email)) return sendError(res, 409, MAILBOX_TAKEN), true;
  const row = verifyCode(email, LINK, d.code, clientIp(req));
  if (!row || row.account_id !== who.account) return sendError(res, 401, "wrong or expired code"), true;
  const other = db.prepare("SELECT id FROM accounts WHERE email = ?").get(email);
  if (other && other.id !== who.account) {
    const full =
      db.prepare("SELECT COUNT(*) AS n FROM screens WHERE account_id = ?").get(other.id).n +
      db.prepare("SELECT COUNT(*) AS n FROM miniapps WHERE account_id = ? AND starter = 0").get(other.id).n;
    if (full) return sendError(res, 409, "this email already has another account with screens or mini apps"), true;
    db.prepare("DELETE FROM accounts WHERE id = ?").run(other.id);
  }
  db.prepare("UPDATE accounts SET email = ? WHERE id = ?").run(email, who.account);
  return json(res, 200, { ok: true, email }), true;
}
