// The screen.
//
//   start → (first time) set up the tablet → announce → code + QR until it is paired
//         → paired: shows the assigned mini app, and every 30 seconds asks whether it changed.
//
// Without network it shows the last mini app it had. The hidden menu opens by tapping the
// top-left corner seven times; if the account set a PIN, it asks for it.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator, AppState, Modal, PermissionsAndroid, Platform, ScrollView, StatusBar, StyleSheet,
  Text, TextInput, View, useWindowDimensions, type Permission,
} from "react-native";
import * as Battery from "expo-battery";
import * as Device from "expo-device";
import Kiosk, { type KioskStatus } from "../modules/kiosk";
import { WifiPanel } from "./wifi";
import { Pressable, onRemoteKey } from "./focus";
import { mayRun, pinned, signedOnlyCommand, unpinHere } from "./publisher";
import * as SecureStore from "expo-secure-store";
import { clearLastBundle, drainBundleCache,
  DEFAULT_SERVER, KEY_ALWAYS_CONFIRM, KEY_LAST_BUNDLE, KEY_LAST_COMMAND, KEY_SCREEN_ID, KEY_SERVER, announce, bundle, changeServer, halt, heartbeat, isHalted, lastLocal, allowedServer, savedId, serverUrl, storageProblem, type Answer, type Heartbeat,
} from "./api";
import { clockOffset, forget, keyPair } from "./identity";
import { decide } from "./pairing";
import type { Held } from "./pairing";

import { MiniApp } from "./miniapp";
import { ScreenContext, deliverMessage, queueMessage, resetMiniapp, miniappStatus } from "./modules";
import { QR } from "./qr";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { t } from "./i18n";
// The texts, under a name no local variable hides (the heartbeat loop has its own "t").
const text = t;

// Stored keys: an updated tablet must not ask to be set up again, nor lose the hidden menu's
// PIN. These strings must not change.
const KEY_SET_UP = "mosaipy.set-up";
// When the setup was last done: for the first 30 minutes after it, a screen not paired yet may
// change server from the menu (a self-hosted server), even online. Wiped with everything else.
const KEY_SET_UP_AT = "mosaipy.set-up-at";
// The boot clock at the setup (Kiosk.bootClock): the 30 minutes are counted on it too.
const KEY_SET_UP_CLOCK = "mosaipy.set-up-clock";
const FRESH_SETUP_MS = 30 * 60_000;
const KEY_PROTECTION = "mosaipy.protection";

// The real version is the installed APK's (app.json -> versionName).
const VERSION: string = (() => {
  try {
    return (Kiosk.version() as any).versionName || "?";
  } catch (e) {
    return "?";
  }
})();
const BRAND = "#1b4fd8";
const BRAND_DARK = "#0f2f8f";

type Shown = { hash: string; code: string; round: number } | null;

export default function App() {
  const [id, setId] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [beat, setBeat] = useState<Heartbeat | null>(null);
  // The server says "not paired" without naming the pairing this tablet holds: it does not
  // know it any more (pairing.ts). Nothing is deleted; the pairing code is shown again.
  const [orphan, setOrphan] = useState(false);
  // The mini app assigned was refused: not signed by this screen's publisher key (publisher.ts).
  const [refused, setRefused] = useState(false);
  const [shown, setShown] = useState<Shown>(null);
  // What the tablet is doing right now, said at once on the screen (a new mini app being
  // downloaded, a restart...): whoever changed something from the phone sees it was received.
  const [busy, setBusy] = useState<string | null>(null);
  const busyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const say = (text: string | null, ms = 0) => {
    if (busyTimer.current) clearTimeout(busyTimer.current);
    setBusy(text);
    if (text && ms) busyTimer.current = setTimeout(() => setBusy(null), ms);
  };
  const [network, setNetwork] = useState<"ok" | "down" | "server" | "waiting">("waiting");
  const [setUp, setSetUp] = useState<boolean | null>(null);
  const [menu, setMenu] = useState(false);
  const miniappError = useRef<string | null>(null);
  useEffect(() => {
    stopMiniapp = () => setShown(null);
    return () => { stopMiniapp = null; };
  }, []);
  // Accept or Decline tapped on a pairing request from another network: sent with the next
  // heartbeat, which starts right away (kick).
  const answer = useRef<Answer | null>(null);
  const [answered, setAnswered] = useState<string | null>(null);
  const kick = useRef<(() => void) | null>(null);
  const shownRef = useRef<Shown>(null);
  // The native watchdog (Watchdog.kt): if JS doesn't say "alive" for 90 s, the app reopens.
  useEffect(() => {
    const t = setInterval(() => { try { Kiosk.alive?.(); } catch {} }, 5000);
    try { Kiosk.alive?.(); } catch {}
    return () => clearInterval(t);
  }, []);
  // Safe mode: after repeated restarts, no mini app for a while.
  const [safe, setSafe] = useState(() => { try { return (Kiosk.safeModeMs?.() || 0) > 0; } catch { return false; } });
  useEffect(() => {
    if (!safe) return;
    const t = setTimeout(() => setSafe(false), Math.max(1000, (() => { try { return Kiosk.safeModeMs?.() || 0; } catch { return 0; } })()));
    return () => clearTimeout(t);
  }, [safe]);
  // Safe mode applies to the mini app that was freezing (the last one shown): if the account
  // assigns another one, it is shown right away.
  const [culprit, setCulprit] = useState<string | null>(null);
  useEffect(() => { if (safe) AsyncStorage.getItem(KEY_LAST_BUNDLE).then((x) => setCulprit(x || "?")).catch(() => setCulprit("?")); }, []);
  const blocked = safe && !!shown && (culprit === null || culprit === "?" || culprit === shown.hash);
  const withMiniapp = !!(shown && !blocked && (beat?.paired ?? true));
  const blockedRef = useRef(false);
  blockedRef.current = blocked;
  // No mini app to show (removed by the account, screen unpaired): stop whatever the
  // previous one left on (audio, service, sensors...).
  useEffect(() => { if (!withMiniapp) resetMiniapp(); }, [withMiniapp]);
  shownRef.current = shown;
  const { width, height } = useWindowDimensions();
  const upd = useUpdates();

  // Full screen and always on, every time it comes back to the foreground.
  useEffect(() => {
    const take = () => {
      try {
        Kiosk.fullScreen();
        if (Kiosk.status().deviceOwner) Kiosk.lock();
      } catch {}
    };
    take();
    const s = AppState.addEventListener("change", (x) => x === "active" && take());
    return () => s.remove();
  }, []);

  useEffect(() => {
    (async () => {
      // A wipe that didn't finish (power cut, crash): it starts again before anything of the
      // old owner can run.
      const w = await wipeInProgress();
      if (w) { await forgetOwner(w.next, !!w.keepPublisher); return; }
      AsyncStorage.getItem(KEY_SET_UP).then((v) => setSetUp(v === "1"));
      // Without network at start: the last mini app, right away.
      lastLocal().then(async (u) => { if (u && !isHalted() && (await mayRun(u.hash, "")) && !isHalted()) setShown((m) => m || { ...u, round: 0 }); });
    })();
  }, []);

  // The size as it is now: the heartbeat loop keeps the first info() it got, so it reads this.
  const size = useRef({ width, height });
  size.current = { width, height };
  const info = useCallback(async () => {
    let battery: number | undefined;
    let charging: boolean | undefined;
    try {
      battery = await Battery.getBatteryLevelAsync();
      const st = await Battery.getBatteryStateAsync();
      charging = st === Battery.BatteryState.CHARGING || st === Battery.BatteryState.FULL;
    } catch {}
    let freeStorageMb: number | undefined;
    try { const sp = Kiosk.storageSpace?.(); if (sp && typeof sp.free === "number") freeStorageMb = Math.round(sp.free / 1048576); } catch {}
    // What it is, for the account's list: "tv", "tablet" or "phone" (TV sticks count as tv).
    let kind: string | undefined;
    try {
      const type = await Device.getDeviceTypeAsync();
      kind = type === Device.DeviceType.TV || /^AFT/i.test(Device.modelName || "") ? "tv" : type === Device.DeviceType.PHONE ? "phone" : type === Device.DeviceType.TABLET ? "tablet" : undefined;
    } catch {}
    const offset = clockOffset();
    if (alwaysConfirm === undefined) alwaysConfirm = (await AsyncStorage.getItem(KEY_ALWAYS_CONFIRM).catch(() => null)) === "1";
    return {
      confirmPairing: alwaysConfirm,
      // What the account must know: the mini app stopped by safe mode, storage running out.
      safeMode: blockedRef.current || undefined,
      freeStorageMb,
      clockOffset: offset || undefined,
      kind,
      model: Device.modelName || undefined,
      brand: Device.manufacturer || undefined,
      android: Device.osVersion || undefined,
      appVersion: VERSION,
      // The mini app actually on the screen: the account sees when a change has arrived.
      shown: (!blockedRef.current && shownRef.current?.hash) || undefined,
      width: Math.round(size.current.width),
      height: Math.round(size.current.height),
      battery,
      charging,
      error:
        miniappError.current ||
        (blockedRef.current ? t("safeModeReport") : undefined) ||
        storageProblem() ||
        undefined,
      miniappStatus: miniappStatus(),
      // Runs only mini apps signed by its publisher key (publisher.ts).
      signedOnly: (await pinned()) ? true : undefined,
    };
  }, []);

  // The loop: announce if needed, then heartbeats. Five seconds while waiting to be paired,
  // thirty afterwards. A 401 means the server doesn't know us any more: announce again.
  useEffect(() => {
    if (!setUp) return;
    let alive = true;
    let t: ReturnType<typeof setTimeout>;
    let myId = id;
    let running = false;
    let again = false;
    let refused = 0;
    let unpairedSeen = 0;
    let badBundle = 0;
    let gotCommand = false;
    kick.current = () => {
      if (running) again = true;
      else { clearTimeout(t); round(); }
    };

    const round = async () => {
      running = true;
      let wait = 30_000;
      const offsetBefore = clockOffset();
      try {
        if (!myId) {
          const a = await announce(await info());
          myId = a.id;
          if (!alive) return;
          setId(a.id);
          setCode(a.code);
        }
        const sent = answer.current;
        if (lastCommand === undefined) lastCommand = await AsyncStorage.getItem(KEY_LAST_COMMAND).catch(() => null);
        const b = await heartbeat(myId, await info(), sent, lastCommand);
        if (answer.current === sent) answer.current = null;
        if (!alive) return;
        // "Not paired" on a paired tablet means wiping everything: it has to be said twice,
        // ten seconds apart, before anything happens (a glitch on the server, a bad answer). Checked before
        // anything else in the answer is taken, commands included.
        // An answer without a plain true/false "paired" (an empty body, an error page turned
        // into JSON by a proxy) says nothing: skipped, never read as "not paired".
        if (typeof b?.paired !== "boolean") throw UNSURE;
        const step = decide(await heldPairing(), protection.paired, b);
        if (step === "wipe") {
          if (++unpairedSeen < 2) throw UNSURE;
          // Removed from its account (or paired by another one while it was away): nothing of
          // the previous owner may stay for the next one (or keep running for the old one).
          // Wipe and start again as a new screen. Before "not paired" is saved: forgetOwner
          // marks the wipe first, so a crash halfway through finishes it at the next start.
          await forgetOwner(undefined, true);
          return;
        } else unpairedSeen = 0;
        // The server does not know this pairing (a database brought back from a backup): the
        // tablet keeps what it has, its PIN included, and shows the code to be paired again.
        const lost = step === "orphan";
        if (step === "hold") await holdPairing({ id: String(b.pairing), owner: String(b.owner) });
        if (alive) setOrphan(lost);
        // A command already run (the server resends it until it sees the ack) is not run again.
        // The id is saved before running it: "restart" ends the process.
        if (b.command && b.commandId) {
          if (b.commandId === lastCommand) b.command = null;
          else {
            lastCommand = b.commandId;
            let saved = true;
            await AsyncStorage.setItem(KEY_LAST_COMMAND, b.commandId).catch(() => { saved = false; });
            // Not saved (storage full or broken): a restart would come back without knowing it
            // ran it, run it again, and never get to the ack. Skipped: the next heartbeat acks
            // it (lastCommand is in memory) and the server stops sending it.
            if (!saved && b.command === "restart") b.command = null;
          }
        }
        refused = 0;
        gotCommand = !!b.command;
        setNetwork("ok");
        setBeat(b);
        // PIN and pairing stay on the tablet: without network (or after an offline restart)
        // the hidden menu stays protected by the PIN the account had set.
        if (!lost) await saveProtection(b.paired, b.pin || "");
        setCode(b.code);
        if (b.command === "restart") { say(text("restarting"), 8000); Kiosk.restart(); }
        if (b.command === "update") { say(text("updating"), 15000); upd.installNow(); }
        // "message:<json>": a message from the account to the mini app (mosaipy.messages.listen).
        // With a new mini app in the same heartbeat, the message is for the new one: queued
        // until it starts, not handed to the one about to go away.
        if (typeof b.command === "string" && b.command.startsWith("message:")) {
          const switching = !!b.miniapp && shownRef.current?.hash !== b.miniapp.hash;
          (switching ? queueMessage : deliverMessage)(b.command.slice(8));
          say(text("messageIn"), 2500);
        }
        // "signed-only:<json>": pin (or unpin) the publisher key, checked on the tablet.
        if (typeof b.command === "string" && b.command.startsWith("signed-only:")) {
          const r = await signedOnlyCommand(b.command.slice(12), (await keyPair()).publicKey);
          // A fresh start once pinned: a mini app loaded before may have changed shared
          // functions (fetch, storage) that would otherwise stay as it left them.
          if (r === "on") Kiosk.restart();
          if (r === "off") { miniappError.current = null; setShown(null); }
        }
        if (b.command === "reload") {
          say(text("reloading"), 2500);
          miniappError.current = null;
          setShown((m) => (m ? { ...m, round: m.round + 1 } : m));
        }
        if (!b.paired) {
          wait = 5_000;
          miniappError.current = null;
          setShown(null);
        } else if (!b.miniapp) {
          setShown(null);
          // Removed by the account: it must not come back at the next start without network.
          await clearLastBundle(() => alive).catch(() => {});
        } else {
          const hash = b.miniapp.hash;
          if (shownRef.current?.hash !== hash) {
            // A screen in "signed only": nothing runs that its publisher key didn't sign.
            if (!(await mayRun(hash, String(b.miniapp.name || ""), b.miniapp.sig, b.miniapp.signer))) {
              setShown(null);
              setRefused(true);
              miniappError.current = "not signed by this screen's publisher key: not run";
              throw UNSURE;
            }
            setRefused(false);
            const name = String(b.miniapp.name || "");
            say(text("downloadingApp", { name }));
            let code: string;
            try { code = await bundle(myId, hash, () => alive); } catch (e) { say(null); throw e; }
            badBundle = 0;
            miniappError.current = null;
            say(text("startingApp", { name }), 3000);
            if (alive && !isHalted()) setShown({ hash, code, round: 0 });
          }
        }
      } catch (e: any) {
        // The tablet is wiping itself: this loop is over.
        if (e?.halted || isHalted()) { running = false; return; }
        if (e === UNSURE) {
          wait = 10_000;
        } else if (/does not match its hash/.test(String(e?.message))) {
          // The server sends a mini app that is not the one it named: not a network problem.
          // Said to the account in the heartbeat, and asked again less and less often.
          miniappError.current = String(e.message);
          badBundle++;
          wait = Math.min(15_000 * Math.pow(2, badBundle - 1), 1_800_000);
        } else if (e?.status === 401 && clockOffset() !== offsetBefore) {
          // Rejected because of the clock, which is now corrected: retry the same heartbeat.
          wait = 1_000;
        } else if (e?.status === 401) {
          // Announce again; if the server keeps refusing, wait longer each time (up to 5 min).
          myId = null;
          refused++;
          wait = Math.min(2_000 * Math.pow(2, refused - 1), 300_000);
        } else {
          // In the device log (adb logcat ReactNativeJS): the screen only says "not responding".
          console.warn(`[mosaipy] heartbeat failed: ${String(e?.message || e).slice(0, 200)}`);
          // "Down" (and with it the Wi-Fi page in the hidden menu) only when the server can't
          // be reached at all: an answer, even an error (5xx, 429), means the network works.
          setNetwork(typeof e?.status === "number" ? "server" : "down");
          wait = 15_000;
        }
      }
      running = false;
      if (isHalted()) return;
      if (again) { again = false; wait = 0; }
      // A command came: more may be queued behind it on the server, ask again soon.
      if (gotCommand && wait > 2_000) wait = 2_000;
      gotCommand = false;
      if (alive) t = setTimeout(round, wait);
    };

    (async () => {
      if (!myId) myId = await savedId();
      if (myId) setId(myId);
      round();
    })();
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setUp]);

  // Seven taps in three seconds in the top-left corner.
  const taps = useRef<number[]>([]);
  // With a TV remote: OK pressed 7 times within 5 seconds, or the menu key 3 times within 3.
  const keys = useRef<{ select: number[]; menu: number[] }>({ select: [], menu: [] });
  // Televisions only: elsewhere a USB keyboard or a barcode scanner sends Enter too.
  const [isTv, setIsTv] = useState(false);
  useEffect(() => { Device.getDeviceTypeAsync().then((x) => setIsTv(x === Device.DeviceType.TV || /^AFT/i.test(Device.modelName || ""))).catch(() => {}); }, []);
  useEffect(() => onRemoteKey((key) => {
    if (!isTv) return;
    if (key !== "select" && key !== "menu") return;
    const now = Date.now();
    const list = (keys.current[key] = [...keys.current[key].filter((x) => now - x < (key === "menu" ? 3000 : 5000)), now]);
    if (list.length >= (key === "menu" ? 3 : 7)) {
      keys.current = { select: [], menu: [] };
      setMenu(true);
    }
  }), [isTv]);
  const corner = () => {
    const now = Date.now();
    taps.current = [...taps.current.filter((x) => now - x < 3000), now];
    if (taps.current.length >= 7) {
      taps.current = [];
      setMenu(true);
    }
  };

  if (setUp === null) return <View style={s.background} />;
  if (!setUp) {
    return (
      <Setup
        done={async () => {
          await AsyncStorage.setItem(KEY_SET_UP, "1");
          await AsyncStorage.setItem(KEY_SET_UP_AT, String(Date.now())).catch(() => {});
          try { await AsyncStorage.setItem(KEY_SET_UP_CLOCK, JSON.stringify(Kiosk.bootClock?.() ?? null)); } catch {}
          setSetUp(true);
        }}
      />
    );
  }

  let content;
  if (shown && !blocked && (beat?.paired ?? true)) {
    content = (
      <ScreenContext.Provider value={{ name: beat?.name || "", code: code || "" }}>
        <MiniApp
          key={`${shown.hash}:${shown.round}`}
          code={shown.code}
          hash={shown.hash}
          onError={(e) => (miniappError.current = String(e?.message || e).slice(0, 200))}
        />
      </ScreenContext.Provider>
    );
  } else if (beat?.paired) {
    content = (
      <View style={[s.center, s.blue]}>
        <Logo size={88} />
        <Text style={[s.title, { marginTop: 24 }]}>{beat.name || t("paired")}</Text>
        <Text style={[s.blueText, { textAlign: "center", maxWidth: 560 }]}>{t(blocked ? "safeMode" : refused ? "unsignedRefused" : "noMiniapp")}</Text>
      </View>
    );
  } else {
    const pending = beat?.confirm && beat.confirm.id !== answered ? beat.confirm : null;
    content = (
      <Waiting
        code={code}
        network={network}
        orphan={orphan}
        confirm={pending}
        answer={(accept) => {
          if (!pending) return;
          answer.current = { id: pending.id, accept };
          setAnswered(pending.id);
          kick.current?.();
        }}
      />
    );
  }

  return (
    <View style={s.background}>
      <StatusBar hidden />
      {content}
      {(network === "down" || network === "server") && shown ? <View style={s.dot} /> : null}
      {beat?.paired && beat.coming ? <Coming name={beat.coming} /> : null}
      {busy ? <Busy text={busy} /> : null}
      <UpdateNotice upd={upd} />
      <Pressable onPress={corner} style={s.corner} />
      <Menu
        visible={menu}
        close={() => setMenu(false)}
        // Not recognised by the server: the menu stays as it was while paired, PIN included.
        pin={beat && !orphan ? beat.pin || null : protection.pin}
        paired={beat && !orphan ? beat.paired : protection.paired}
        online={network !== "down"}
        code={code}
        reload={() => setShown((m) => (m ? { ...m, round: m.round + 1 } : m))}
        update={(trusted) => upd.installNow(true, trusted)}
        setupAgain={async () => {
          await AsyncStorage.removeItem(KEY_SET_UP);
          setMenu(false);
          setSetUp(false);
        }}
      />
    </View>
  );
}

/** Thrown inside the heartbeat round to wait and ask again before acting. */
const UNSURE = new Error("unsure");

// Set by App: takes the mini app off the screen (forgetOwner calls it before wiping).
let stopMiniapp: (() => void) | null = null;

// The last command id received (undefined until read from storage).
let lastCommand: string | null | undefined;
// Every pairing waits for Accept here, even from this tablet's network (undefined until read).
let alwaysConfirm: boolean | undefined;

// ---------------------------------------------------------------- updates

type Available = { version: string; url: string; sha256: string };
let updating = false;
const EVERY = 6 * 3600 * 1000;

/**
 * Every 6 hours (and at start) /apk.json is checked: if there's an APK with a higher
 * versionCode than ours, for our Android family, it's an update. A Device Owner updates on
 * its own; the others show a notice with a button, because Android wants a manual
 * confirmation. The "update" command from the account does the same right away.
 */
function useUpdates() {
  const [available, setAvailable] = useState<Available | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const check = useCallback(async (): Promise<Available | null> => {
    try {
      const base = await serverUrl();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      const j = await fetch(`${base}/apk.json`, { headers: { "cache-control": "no-cache" }, signal: controller.signal })
        .then((r) => r.json())
        .finally(() => clearTimeout(timer));
      // Stay on the same family as the installed APK: the compat one (React Native 0.72)
      // updates with the compat one, the modern one with the modern one. So even Android
      // 7.1.0, which the site sends to the compat build, doesn't jump to the modern one at
      // the first update.
      const rn = (Platform as any).constants?.reactNativeVersion;
      const compat = rn ? Number(rn.minor) < 80 : Number(Platform.Version) < 25;
      const entry = compat ? j.compat : j;
      const mine = Kiosk.version().versionCode;
      const next = entry && Number(entry.versionCode) > mine
        ? {
            version: entry.version,
            sha256: entry.sha256 || "",
            url: `${base}/apk/${compat ? "compat" : "modern"}`,
          }
        : null;
      setAvailable(next);
      return next;
    } catch {
      return null;
    }
  }, []);

  // One update at a time: two downloads into the same file would mix the APKs. A module-level
  // flag, not the state, so the timer, the account's command and the button all see it at once.
  // fromMenu: started from the hidden menu, past the PIN. From the notice on a paired screen,
  // Android's settings (to allow installs) are not opened: they lead out of the kiosk.
  const install = useCallback(async (d: Available, fromMenu = false) => {
    if (updating) return;
    if (!fromMenu && protection.paired) {
      let allowed = true;
      try { allowed = Kiosk.canInstallPackages ? Kiosk.canInstallPackages() : true; } catch {}
      if (!allowed) return setResult("permissionMenu");
    }
    updating = true;
    setBusy(true);
    setResult(null);
    try {
      setResult(await Kiosk.installUpdate(d.url, d.sha256));
    } catch (e: any) {
      setResult(`error: ${e?.message || e}`);
    } finally {
      updating = false;
      setBusy(false);
    }
  }, []);

  // trusted: from the hidden menu opened with the PIN (or on an unpaired screen).
  const installNow = useCallback(async (evenIfNone = false, trusted = false) => {
    const d = await check();
    if (d) install(d, trusted);
    else if (evenIfNone) setResult("upToDate");
  }, [check, install]);

  useEffect(() => {
    const round = async () => {
      const d = await check();
      let owner = false;
      try {
        owner = Kiosk.status().deviceOwner;
      } catch {}
      if (d && owner) install(d);
    };
    round();
    const t = setInterval(round, EVERY);
    return () => clearInterval(t);
  }, [check, install]);

  return { available, result, busy, install, installNow, closeResult: () => setResult(null) };
}

function UpdateNotice({ upd }: { upd: ReturnType<typeof useUpdates> }) {
  const message =
    upd.busy ? t("updateDownloading")
    : upd.result === "permission" ? t("updatePermission")
    : upd.result === "permissionMenu" ? t("updatePermissionMenu")
    : upd.result === "checksum" ? t("updateChecksum")
    : upd.result === "upToDate" ? t("updateNone")
    : upd.result?.startsWith("error") ? `${t("updateFailed")} ${upd.result.slice(7)}`
    : null;
  if (!upd.available && !message) return null;
  return (
    <View style={s.notice} pointerEvents="box-none">
      <View style={s.noticeCard}>
        <Text style={s.noticeText}>
          {message || t("updateAvailable", { v: upd.available!.version })}
        </Text>
        {upd.available && !upd.busy ? (
          <Pressable style={s.noticeButton} onPress={() => upd.install(upd.available!)}>
            <Text style={s.buttonText}>{t("updateInstall")}</Text>
          </Pressable>
        ) : null}
        {!upd.available && message && !upd.busy ? (
          <Pressable style={s.noticeButton} onPress={upd.closeResult}>
            <Text style={s.buttonText}>OK</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- coming up

/** The "Coming up: …" pill: a mini app is being prepared for this screen. */
function Coming({ name }: { name: string }) {
  const [dots, setDots] = useState(1);
  useEffect(() => {
    const t = setInterval(() => setDots((p) => (p % 3) + 1), 600);
    return () => clearInterval(t);
  }, []);
  return (
    <View style={s.coming} pointerEvents="none">
      <View style={s.comingPill}>
        <View style={s.comingDot} />
        <Text style={s.comingText}>{t("coming", { name })}{".".repeat(dots)}</Text>
      </View>
    </View>
  );
}

/** What the tablet is doing (downloading a mini app, restarting...), at the bottom. */
function Busy({ text }: { text: string }) {
  return (
    <View style={[s.coming, { top: undefined, bottom: 24 }]} pointerEvents="none">
      <View style={[s.comingPill, { backgroundColor: "#12151cdd" }]}>
        <ActivityIndicator color="#ffffff" size="small" />
        <Text style={s.comingText}>{text}</Text>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- brand

/** The logo's mosaic, made of Views: four tiles, two solid and two translucent. */
function Logo({ size = 56 }: { size?: number }) {
  const t = size * 0.24;
  const g = size * 0.094;
  const tile = (o: number) => ({ width: t, height: t, borderRadius: t * 0.22, backgroundColor: `rgba(255,255,255,${o})` });
  return (
    <View style={{ width: size, height: size, borderRadius: size * 0.22, backgroundColor: BRAND_DARK, alignItems: "center", justifyContent: "center" }}>
      <View style={{ flexDirection: "row", gap: g }}><View style={tile(0.92)} /><View style={tile(0.38)} /></View>
      <View style={{ flexDirection: "row", gap: g, marginTop: g }}><View style={tile(0.38)} /><View style={tile(0.92)} /></View>
    </View>
  );
}

// ---------------------------------------------------------------- waiting

/**
 * What the QR holds: the server's own /app/<code> page. For the hosted server that page is on
 * mosaipy.com, the domain the management app opens directly; a self-hosted server keeps its
 * pairing codes to itself.
 */
function pairingLink(base: string, code: string): string {
  const b = (base || "https://hub.mosaipy.com").replace(/\/+$/, "");
  return /^https:\/\/hub\.mosaipy\.com$/i.test(b) ? `https://mosaipy.com/app/${code}` : `${b}/app/${code}`;
}

/**
 * The confirmation from another network: whoever stands at the tablet types the three digits
 * the device that asked is showing. A random tap can't accept (1 in 1000, and a wrong number
 * declines); Decline stays the big, easy button.
 */
function CheckPad({ check, answer }: { check: string; answer: (accept: boolean) => void }) {
  const [typed, setTyped] = useState("");
  // Smaller keys on a phone-sized screen: the pad, the slots and Decline must fit in height.
  const { height } = useWindowDimensions();
  const keyH = height < 640 ? 42 : 54;
  const press = (d: string) => {
    const next = (typed + d).slice(0, 3);
    setTyped(next);
    if (next.length === 3) answer(next === check);
  };
  const key = (label: string, f: () => void, light = true) => (
    <Pressable key={label} onPress={f} style={[s.padKey, { height: keyH }, light ? s.accept : s.decline]} accessibilityRole="button">
      <Text style={[s.answerText, { color: light ? "#173ea5" : "#fff", fontSize: 24 }]}>{label}</Text>
    </Pressable>
  );
  return (
    <>
      <Text style={[s.blueText, { marginTop: 20, textAlign: "center" }]}>{t("confirmCheck")}</Text>
      <View style={{ flexDirection: "row", gap: 12, marginTop: 14 }}>
        {[0, 1, 2].map((i) => (
          <View key={i} style={[s.padSlot, { height: keyH + 8 }]}><Text style={[s.answerText, { fontSize: 30 }]}>{typed[i] || " "}</Text></View>
        ))}
      </View>
      <View style={{ width: 3 * 76 + 2 * 10, flexDirection: "row", flexWrap: "wrap", gap: 10, marginTop: 16 }}>
        {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => key(d, () => press(d)))}
        {/* "←", not "⌫": Android 5's font has no glyph for the erase symbol. */}
        {key("←", () => setTyped((x) => x.slice(0, -1)), false)}
        {key("0", () => press("0"))}
      </View>
      <Pressable onPress={() => answer(false)} style={[s.answer, s.decline, { marginTop: 18, minWidth: 240 }]} accessibilityRole="button">
        <Text style={s.answerText}>{t("confirmDecline")}</Text>
      </Pressable>
    </>
  );
}

type WaitingProps = {
  code: string | null;
  network: string;
  confirm?: Heartbeat["confirm"];
  answer: (accept: boolean) => void;
  orphan?: boolean;
};
function Waiting({ code, network, confirm, answer, orphan }: WaitingProps) {
  const { width, height } = useWindowDimensions();
  const landscape = width > height;
  // Sized on both sides: a phone in portrait (320 x 530 points) must show the QR, the text and
  // the code without cutting any of them.
  const size = Math.min(landscape ? height * 0.6 : Math.min(width * 0.6, height * 0.32), 420);
  const compact = Math.min(width, height) < 500;
  // The code on one line: 9 characters and their spacing within the column's width.
  const column = Math.min(landscape ? width - size - 96 : width - 48, 460);
  const codeSize = Math.max(22, Math.min(54, Math.floor(column / 9 / 0.62) - 10));
  const [base, setBase] = useState("");
  useEffect(() => {
    serverUrl().then(setBase);
  }, []);
  // Someone typed this screen's code from another network: nothing happens until a person
  // here says yes. Declining (or doing nothing for two minutes) also changes the code.
  if (confirm) {
    return (
      <ScrollView style={s.blue} contentContainerStyle={[s.scrollCenter, compact && { padding: 16 }]}>
        <View style={{ maxWidth: 560, alignItems: "center", paddingHorizontal: compact ? 0 : 24 }}>
          <Logo size={compact ? 40 : 56} />
          <Text style={[s.title, { marginTop: compact ? 12 : 24, textAlign: "center" }, compact && { fontSize: 24 }]}>{t("confirmTitle")}</Text>
          <Text style={[s.blueText, { textAlign: "center", fontSize: 18, lineHeight: 26 }]}>{t("confirmText", { by: confirm.by })}</Text>
          {confirm.check ? (
            <CheckPad key={confirm.id} check={confirm.check} answer={answer} />
          ) : (
            <View style={{ flexDirection: "row", gap: 16, marginTop: 32 }}>
              <Pressable onPress={() => answer(false)} style={[s.answer, s.decline]} accessibilityRole="button">
                <Text style={s.answerText}>{t("confirmDecline")}</Text>
              </Pressable>
              <Pressable onPress={() => answer(true)} style={[s.answer, s.accept]} accessibilityRole="button">
                <Text style={[s.answerText, { color: "#173ea5" }]}>{t("confirmAccept")}</Text>
              </Pressable>
            </View>
          )}
        </View>
      </ScrollView>
    );
  }
  return (
    <ScrollView style={s.blue} contentContainerStyle={[s.scrollCenter, { flexDirection: landscape ? "row" : "column", gap: compact ? 16 : 48 }, compact && { padding: 16 }]}>
      {/* The QR leads to the management app's page (download the app, then pair): whoever
          scans it with the camera without having the app knows what to do. When the app is
          installed, the same address opens it (universal link). */}
      {code ? (
        <QR text={pairingLink(base, code)} size={size} />
      ) : (
        <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center", borderRadius: 16, backgroundColor: "#ffffff22", gap: 16 }}>
          <ActivityIndicator color="#ffffff" size="large" />
          <Text style={[s.blueText, { textAlign: "center", paddingHorizontal: 16 }]}>{network === "down" ? t("noNetwork") : t("preparingCode")}</Text>
        </View>
      )}
      <View style={{ alignItems: landscape ? "flex-start" : "center", maxWidth: 460 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginBottom: compact ? 10 : 20 }}>
          <Logo size={44} />
          <Text style={s.brandName}>Mosaipy</Text>
        </View>
        <Text style={[s.title, { textAlign: landscape ? "left" : "center" }, compact && { fontSize: 24 }]}>{t("pairTitle")}</Text>
        {orphan ? (
          <View style={[s.serverWarning, { marginTop: 0, marginBottom: 14 }]}>
            <Text style={s.serverWarningText}>{t("orphanNotice")}</Text>
          </View>
        ) : null}
        <Text style={[s.blueText, { textAlign: landscape ? "left" : "center" }]}>{t("pairText")}</Text>
        <Text style={[s.code, { fontSize: codeSize, letterSpacing: codeSize > 40 ? 6 : 3 }, compact && { marginVertical: 12 }]} numberOfLines={1} adjustsFontSizeToFit>
          {code || "····-····"}
        </Text>
        {/* Not the usual server: said on the screen, so that a server someone else set (the
            menu of an unpaired tablet has no PIN) does not go unnoticed. */}
        {base && !/^https:\/\/hub\.mosaipy\.com$/i.test(base) ? (
          <View style={s.serverWarning}>
            <Text style={s.serverWarningText}>{t("serverWarning", { server: base.replace(/^https?:\/\//i, "") })}</Text>
          </View>
        ) : null}
        {network === "down" || network === "server" ? <Text style={[s.blueText, { color: "#ffd59e" }]}>{t("serverDown")}</Text> : null}
      </View>
    </ScrollView>
  );
}

// ---------------------------------------------------------------- setup

// The permissions requested from whoever sets up the tablet: all the "dangerous" ones a
// mini app may use (local network, calendar, contacts, Bluetooth...). The second number is
// the Android version where the permission starts to exist.
const PERMISSIONS: [string, number, number?][] = [
  ["android.permission.CAMERA", 23],
  ["android.permission.RECORD_AUDIO", 23],
  ["android.permission.ACCESS_FINE_LOCATION", 23],
  ["android.permission.ACCESS_COARSE_LOCATION", 23],
  ["android.permission.READ_CALENDAR", 23],
  ["android.permission.WRITE_CALENDAR", 23],
  ["android.permission.READ_CONTACTS", 23],
  ["android.permission.READ_EXTERNAL_STORAGE", 23, 32],
  ["android.permission.BLUETOOTH_SCAN", 31],
  ["android.permission.BLUETOOTH_CONNECT", 31],
  ["android.permission.BLUETOOTH_ADVERTISE", 31],
  ["android.permission.POST_NOTIFICATIONS", 33],
  ["android.permission.NEARBY_WIFI_DEVICES", 33],
  ["android.permission.READ_MEDIA_IMAGES", 33],
  ["android.permission.READ_MEDIA_VIDEO", 33],
  ["android.permission.READ_MEDIA_AUDIO", 33],
];

function Setup({ done }: { done: () => void }) {
  const [status, setStatus] = useState<KioskStatus | null>(null);
  const [perms, setPerms] = useState<{ granted: number; total: number } | null>(null);
  const [asked, setAsked] = useState(false);
  const [missing, setMissing] = useState<Record<string, boolean>>({});

  const permissionList = () => {
    const v = Number(Platform.Version);
    return PERMISSIONS.filter(([, from, to]) => v >= from && (!to || v <= to)).map(([p]) => p as Permission);
  };

  // The status is read again from Android every time we come back here from the settings:
  // it's the only way to know whether "Allow" had an effect.
  const refresh = async () => {
    try {
      setStatus(Kiosk.status());
    } catch {}
    const list = permissionList();
    let granted = 0;
    for (const p of list) if (await PermissionsAndroid.check(p)) granted++;
    setPerms({ granted, total: list.length });
  };
  useEffect(() => {
    refresh();
    const s2 = AppState.addEventListener("change", (x) => x === "active" && refresh());
    return () => s2.remove();
  }, []);

  const allPermissions = !!perms && perms.granted === perms.total;
  const requestPermissions = async () => {
    // The second time Android no longer shows the questions for permissions denied with
    // "Don't ask again": then the app's page opens, where they are turned on by hand.
    if (asked) Kiosk.openAppSettings();
    else await PermissionsAndroid.requestMultiple(permissionList());
    setAsked(true);
    refresh();
  };

  /** If the tablet doesn't have the page, say so instead of doing nothing. */
  const attempt = (key: string, f: () => boolean) => () => {
    let ok = false;
    try {
      ok = f();
    } catch {}
    setMissing((x) => ({ ...x, [key]: !ok }));
  };

  const Item = ({ ok, title, text, action, label, itemKey }: {
    ok?: boolean; title: string; text: string; action?: () => void; label?: string; itemKey?: string;
  }) => (
    <View style={[s.item, ok && s.itemDone]}>
      <View style={{ flex: 1 }}>
        <Text style={s.itemTitle}>{title}</Text>
        <Text style={s.itemText}>{text}</Text>
        {itemKey && missing[itemKey] && !ok ? <Text style={s.itemWarning}>{t("notAvailable")}</Text> : null}
      </View>
      {ok ? (
        <View style={s.done}><View style={s.doneCheck} /><Text style={s.doneText}>{t("done")}</Text></View>
      ) : action ? (
        <Pressable style={s.button} onPress={action}><Text style={s.buttonText}>{label}</Text></Pressable>
      ) : null}
    </View>
  );

  let command = "";
  try {
    command = Kiosk.deviceOwnerCommand();
  } catch {}

  return (
    <ScrollView style={{ flex: 1, backgroundColor: "#f5f7fb" }} contentContainerStyle={{ paddingBottom: 32 }}>
      <StatusBar hidden />
      <View style={[s.blue, { padding: 32, paddingTop: 40 }]}>
        <View style={{ maxWidth: 760, alignSelf: "center", width: "100%" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 20 }}>
            <Logo size={44} />
            <Text style={s.brandName}>Mosaipy</Text>
          </View>
          <Text style={s.title}>{t("setup")}</Text>
          <Text style={s.blueText}>{t("setupText")}</Text>
        </View>
      </View>
      <View style={{ padding: 24, maxWidth: 760, alignSelf: "center", width: "100%" }}>
        <Item
          ok={allPermissions}
          title={t("permissions")}
          text={perms && asked && !allPermissions ? t("permissionsDenied", { n: perms.total - perms.granted }) : t("permissionsText")}
          action={requestPermissions}
          label={asked ? t("openSettings") : t("grant")}
        />
        {status?.overlayNeeded ? (
          <Item itemKey="overlay" ok={status.overlay} title={t("reopen")} text={t("reopenText")} action={attempt("overlay", () => Kiosk.requestOverlay())} label={t("allow")} />
        ) : null}
        {status?.batteryNeeded ? (
          <Item itemKey="battery" ok={status.batteryExempt} title={t("alwaysOn")} text={t("alwaysOnText")} action={attempt("battery", () => Kiosk.requestBatteryExemption())} label={t("allow")} />
        ) : null}
        <Item itemKey="home" ok={status?.defaultLauncher} title={t("home")} text={t("homeText")} action={attempt("home", () => Kiosk.chooseLauncher())} label={t("choose")} />
        <View style={[s.item, status?.deviceOwner && s.itemDone, { flexDirection: "column", alignItems: "stretch" }]}>
          <Text style={s.itemTitle}>{t("fullLock")}</Text>
          <Text style={s.itemText}>{status?.deviceOwner ? t("fullLockActive") : t("fullLockText")}</Text>
          {!status?.deviceOwner && command ? <Text style={s.command} selectable>{command}</Text> : null}
        </View>
        <Pressable style={[s.button, { marginTop: 24, paddingVertical: 18 }]} onPress={done}>
          <Text style={[s.buttonText, { fontSize: 18 }]}>{t("continue")}</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

// ---------------------------------------------------------------- hidden menu

// The menu protection, saved on the tablet (SecureStore) so it holds without network and
// across reboots: whether the screen is paired, its PIN, and the wrong attempts so far.
// Until it has been read (and if reading fails) the tablet counts as paired with no known PIN:
// the menu then offers only harmless options.
// The lockout after wrong PINs is kept as the time left, counted on a clock that moving the
// tablet's date doesn't change (performance.now); after a restart the whole wait starts again.
const protection = { loaded: false, paired: true, pin: null as string | null, wrong: 0, lockLeftMs: 0 };
let lockedUntilMono = 0;
const storeProtection = () => {
  protection.lockLeftMs = Math.max(0, lockedUntilMono - performance.now());
  const { loaded, ...stored } = protection;
  return SecureStore.setItemAsync(KEY_PROTECTION, JSON.stringify(stored)).catch(() => {});
};
// Set when the tablet wipes itself (forgetOwner), removed once it is paired again. With a
// broken secure storage, it tells a tablet that was just wiped from one whose state got lost:
// otherwise the first would count as "paired, PIN unknown", be told "not paired" and wipe
// itself again, every few seconds, forever.
const KEY_WIPED = "mosaipy.wiped";
// Whether the protection state has ever been written. A tablet never paired used to write it
// only on a change, so at its second start it found nothing, took itself for "paired, PIN
// unknown" and wiped itself when the server said "not paired".
let protectionStored = false;
const wipedBefore = () => AsyncStorage.getItem(KEY_WIPED).then((x) => x === "1").catch(() => false);
SecureStore.getItemAsync(KEY_PROTECTION).catch(() => null).then(async (x) => {
  try {
    // Nothing saved: a new tablet, unless it already has a screen id (then the secure storage
    // lost it, for example a broken keystore): stay "paired, PIN unknown" until the server
    // says, unless the tablet wiped itself since (then it is not paired).
    const known = !x && !!(await AsyncStorage.getItem(KEY_SCREEN_ID).catch(() => null)) && !(await wipedBefore());
    const p = x ? JSON.parse(x) : { paired: known };
    protection.paired = !!p.paired;
    protection.pin = p.pin || null;
    protection.wrong = Number(p.wrong) || 0;
    protection.lockLeftMs = Math.min(Number(p.lockLeftMs) || 0, 3_840_000);
    lockedUntilMono = performance.now() + protection.lockLeftMs;
    protectionStored = !!x;
    protection.loaded = true;
  } catch {}
}).catch(() => {});
async function saveProtection(paired: boolean, pin: string) {
  if (isHalted()) return;
  const next = { paired, pin: pin || null };
  if (next.paired === protection.paired && next.pin === protection.pin && protectionStored) return;
  Object.assign(protection, next);
  protectionStored = true;
  // Written before anything else happens: a restart right after must find the new state.
  await storeProtection();
  if (paired) await AsyncStorage.removeItem(KEY_WIPED).catch(() => {});
}

// The pairing this tablet holds (pairing.ts): the id the server gave it and the account's tag.
// Goes with a wipe, like everything else of the account.
const KEY_PAIRING = "mosaipy.pairing";
let held: Held | undefined;
async function heldPairing(): Promise<Held> {
  if (held !== undefined) return held;
  try {
    const x = JSON.parse((await AsyncStorage.getItem(KEY_PAIRING)) || "null");
    held = x && typeof x.id === "string" && typeof x.owner === "string" ? { id: x.id, owner: x.owner } : null;
  } catch {
    // Not readable right now: asked again at the next heartbeat, which decides nothing meanwhile.
    throw UNSURE;
  }
  return held;
}
async function holdPairing(next: NonNullable<Held>) {
  if (isHalted()) return;
  await AsyncStorage.setItem(KEY_PAIRING, JSON.stringify(next));
  held = next;
}

/**
 * The tablet left its account (unpaired from the dashboard or moved to another one): the
 * mini apps' storage and files, the cached mini apps, the PIN and the screen's key are
 * deleted, then the app restarts and shows a new pairing code. Only the server address and
 * "the tablet is set up" stay.
 */
/**
 * Wipes what belongs to the account (and to the server): mini apps, their files and data,
 * the screen's key. `nextServer`: switching server, which counts as a new owner too (a server
 * set by someone else must not get what the previous one had); null = back to the default.
 */
const KEY_WIPING = "mosaipy.wiping";
async function wipeInProgress(): Promise<{ next?: string | null; tries: number; keepPublisher?: boolean } | null> {
  try {
    const x = await AsyncStorage.getItem(KEY_WIPING);
    return x ? JSON.parse(x) : null;
  } catch { return null; }
}
// `keepPublisher`: asked by the server (unpaired), not at the tablet: the "signed only" pin
// stays (see publisher.ts). Changing server or setting up again from the menu removes it.
async function forgetOwner(nextServer?: string | null, keepPublisher = false) {
  // In native code where the app has it: marked, the process ends (and the mini app with it),
  // and the wipe runs at the next start before any JavaScript (Wipe.kt). The steps below stay
  // for a tablet whose native module lacks it, and to finish a wipe begun by them.
  if (Kiosk.wipe) {
    halt();
    try { stopMiniapp?.(); } catch {}
    const before = await wipeInProgress();
    const next = nextServer !== undefined ? nextServer : before?.next;
    Kiosk.wipe(next === undefined ? null : next ?? "", keepPublisher && before?.keepPublisher !== false);
    return;
  }
  // Marked before anything else, and removed only at the end: if the tablet dies halfway,
  // it finishes the wipe at the next start (see the startup effect in App).
  // Nothing more goes to the server or comes from it (heartbeats already on their way included).
  halt();
  const before = await wipeInProgress();
  const tries = (before?.tries || 0) + 1;
  if (before && before.next !== undefined && nextServer === undefined) nextServer = before.next;
  if (before && before.keepPublisher === false) keepPublisher = false;
  await AsyncStorage.setItem(KEY_WIPING, JSON.stringify({ next: nextServer, tries, keepPublisher })).catch(() => {});
  // The mini app stops first (unmounted, timers and listeners gone): running while its data
  // goes, it could write some of it back.
  try { stopMiniapp?.(); } catch {}
  try { resetMiniapp(); } catch {}
  await new Promise((r) => setTimeout(r, 300));
  await drainBundleCache();
  try {
    const keep = new Set(nextServer === undefined ? [KEY_SET_UP, KEY_SERVER, KEY_ALWAYS_CONFIRM, KEY_WIPING, KEY_SET_UP_AT, KEY_SET_UP_CLOCK] : [KEY_SET_UP, KEY_ALWAYS_CONFIRM, KEY_WIPING, KEY_SET_UP_AT, KEY_SET_UP_CLOCK]);
    if (keepPublisher) { keep.add("mosaipy.publisher"); keep.add("mosaipy.publisher-seen"); }
    const keys = (await AsyncStorage.getAllKeys()).filter((k) => !keep.has(k));
    await AsyncStorage.multiRemove(keys);
  } catch {}
  try {
    for (const f of Kiosk.listFiles ? Kiosk.listFiles("") : []) Kiosk.removeFile?.(f.name);
  } catch {}
  // Apps a mini app installed silently as Device Owner, which were not on the tablet before.
  // If these native steps crashed the app three times in a row, they are skipped: a tablet
  // stuck restarting would be worse (the rest of the wipe still happens).
  if (tries <= 3) {
    try { Kiosk.removeInstalledApps?.(); } catch {}
    try { Kiosk.wipeWebData?.(); } catch {}
    try { Kiosk.resetDevicePolicies?.(); } catch {}
  }
  // The key goes before the server changes: the new server must never see the old identity.
  try { await forget(); } catch {}
  if (nextServer !== undefined) await changeServer(nextServer).catch(() => {});
  Object.assign(protection, { paired: false, pin: null, wrong: 0, lockLeftMs: 0 });
  lockedUntilMono = 0;
  await storeProtection();
  await AsyncStorage.setItem(KEY_WIPED, "1").catch(() => {});
  await AsyncStorage.removeItem(KEY_WIPING).catch(() => {});
  // Cookies and web storage are cleared on the main thread: give it a moment.
  await new Promise((r) => setTimeout(r, 800));
  Kiosk.restart();
}

// Wrong PINs: after 5, growing waits (1, 2, 4... minutes, up to about an hour). The count is
// saved, so restarting the tablet doesn't give new attempts.
function pinAttempt(attempt: string, pin: string): boolean {
  if (performance.now() < lockedUntilMono) return false;
  if (attempt === pin) {
    protection.wrong = 0;
    lockedUntilMono = 0;
    storeProtection();
    return true;
  }
  protection.wrong++;
  if (protection.wrong >= 5) lockedUntilMono = performance.now() + 60_000 * Math.pow(2, Math.min(protection.wrong - 5, 6));
  storeProtection();
  return false;
}

/** In the hidden menu: the "signed only" pin, and removing it (by someone at the tablet). */
// Removing it takes the PIN of a paired screen, or the 30 minutes after the setup: after a wipe
// asked by the server (unpaired, no PIN) someone passing by can't take it off.
function SignedOnlyItem({ close, canRemove }: { close: () => void; canRemove: boolean }) {
  const [pub, setPub] = useState<string | null>(null);
  useEffect(() => { pinned().then((p) => setPub(p?.pub || null)); }, []);
  if (!pub) return null;
  return (
    <>
      <Text style={[s.itemText, { marginTop: 12 }]}>{t("signedOnlyOn", { key: pub.slice(0, 16) })}</Text>
      {canRemove ? (
        <Pressable style={s.menuButton} onPress={async () => { await unpinHere(); close(); Kiosk.restart(); }}>
          <Text style={s.buttonText}>{t("signedOnlyRemove")}</Text>
        </Pressable>
      ) : null}
    </>
  );
}

/** The "always ask before pairing" switch: kept across unpairing, like the server. */
function Always() {
  const [on, setOn] = useState<boolean>(!!alwaysConfirm);
  return (
    <Pressable
      style={[s.menuButton, !on && { backgroundColor: "#eef2fa" }]}
      onPress={() => {
        const next = !on;
        alwaysConfirm = next;
        setOn(next);
        AsyncStorage.setItem(KEY_ALWAYS_CONFIRM, next ? "1" : "0").catch(() => {});
      }}
      accessibilityRole="switch"
      accessibilityState={{ checked: on }}
    >
      <Text style={[s.buttonText, !on && { color: "#101828" }]}>{`${t("confirmAlways")}: ${t(on ? "yes" : "no")}`}</Text>
    </Pressable>
  );
}

function Menu({ visible, close, pin, paired, online, code, reload, setupAgain, update }: {
  visible: boolean; close: () => void; pin: string | null; paired: boolean; online: boolean; code: string | null; reload: () => void; setupAgain: () => void; update: (trusted: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState("");
  const [server, setServer] = useState("");
  const [wifi, setWifi] = useState(false);
  const [status, setStatus] = useState<KioskStatus | null>(null);

  useEffect(() => {
    if (!visible) {
      setOpen(false);
      setWifi(false);
      setAttempt("");
      return;
    }
    if (!pin) setOpen(true);
    serverUrl().then(setServer);
    try {
      setStatus(Kiosk.status());
    } catch {}
    // The menu closes by itself: a tablet left with the menu open is no longer a kiosk.
    const t = setTimeout(close, 120_000);
    return () => clearTimeout(t);
  }, [visible]);

  // Opened while the PIN was not known yet (right after a restart) or the screen was not
  // paired: if either changes while it is open, it closes. Otherwise the PIN arriving would
  // turn an open menu into the full one (unlock, Android settings, server) without asking it.
  const openedWith = useRef({ pin, paired, online });
  useEffect(() => {
    if (visible) openedWith.current = { pin, paired, online };
  }, [visible]);
  useEffect(() => {
    const w = openedWith.current;
    if (visible && (w.pin !== pin || w.paired !== paired || w.online !== online)) close();
  }, [pin, paired, online]);
  // "online" here means "not known to be offline": right after a start, before the first
  // answer, the screen counts as online (a restart is not a way to get the offline menu).
  // What leads out of the kiosk (unlock, Android settings, setup): with the account's PIN, or
  // on a screen not paired, without network, in the 30 minutes after the setup. Without
  // network later on, only the Wi-Fi page, with the kiosk's restrictions on (no debugging,
  // no safe boot): whoever cuts the Wi-Fi of a screen waiting to be paired can't plant anything.
  const offline = !paired && !online;
  // Another server, on a screen not paired yet: someone passing by could point it to a relay of
  // their own and, once the owner pairs it, see and steer everything it gets. So only with the
  // PIN or in the 30 minutes after the setup; without network, only back to the default.
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    if (!visible) return;
    // Both clocks must agree: the wall clock (which a fake time server on the network could
    // move back) and the time since boot, in the same boot (which nobody near the tablet can).
    AsyncStorage.multiGet([KEY_SET_UP_AT, KEY_SET_UP_CLOCK]).then(([[, x], [, c]]) => {
      const at = Number(x) || 0;
      const wall = at > 0 && Date.now() - at >= 0 && Date.now() - at < FRESH_SETUP_MS;
      let boot = false;
      try {
        const then = JSON.parse(c || "null");
        const nowClock = Kiosk.bootClock?.();
        boot = !!then && !!nowClock && !!then.boot && then.boot === nowClock.boot &&
          nowClock.elapsed - then.elapsed >= 0 && nowClock.elapsed - then.elapsed < FRESH_SETUP_MS;
      } catch {}
      setFresh(wall && boot);
    }).catch(() => setFresh(false));
  }, [visible]);
  const outOfKiosk = !!pin || (offline && fresh);
  const wifiOnly = offline && !outOfKiosk;
  // Another server: with the PIN or in the fresh window only. "No network" alone is not
  // enough (pulling a cable makes it): then the only change allowed is back to the default.
  const canChangeServer = !!pin || (!paired && fresh);
  const canResetServer = !canChangeServer && !paired && offline && server.trim().replace(/\/$/, "") !== DEFAULT_SERVER.replace(/\/$/, "");

  const B = ({ t: text, f }: { t: string; f: () => void }) => (
    <Pressable style={s.menuButton} onPress={f}><Text style={s.buttonText}>{text}</Text></Pressable>
  );

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={close}>
      <View style={s.veil}>
        <View style={s.card}>
          {!open ? (
            <>
              <Text style={s.itemTitle}>PIN</Text>
              <TextInput
                value={attempt}
                onChangeText={(x) => setAttempt(x.replace(/\D/g, "").slice(0, 12))}
                keyboardType="number-pad"
                secureTextEntry
                autoFocus
                style={s.field}
              />
              {/* Checked only on OK: checking at each digit would tell how long the PIN is. */}
              <B t="OK" f={() => {
                const ok = !!pin && pinAttempt(attempt, pin);
                setAttempt("");
                if (ok) setOpen(true);
              }} />
              <B t={t("cancel")} f={close} />
            </>
          ) : wifi ? (
            <ScrollView><WifiPanel back={() => setWifi(false)} /></ScrollView>
          ) : (
            <ScrollView>
              <Text style={s.itemTitle}>{t("screen")} {code}</Text>
              <Text style={s.itemText}>
                {status ? `Android API ${status.android} · ${status.deviceOwner ? "Device Owner" : t("standard")} · ${status.locked ? t("locked") : t("unlocked")} · Home ${status.defaultLauncher ? t("yes") : t("no")}` : ""}
              </Text>
              <B t={t("reload")} f={() => { reload(); close(); }} />
              <B t={t("checkUpdates")} f={() => { update(!paired || !!pin); close(); }} />
              {/* On a paired screen without a PIN, anyone passing by can open this menu: what
                  leads out of the kiosk (unlock, Android settings, setup, another server) needs
                  a PIN set from the account. */}
              {!paired || pin ? (
                <>
                  {outOfKiosk ? (
                    <>
                      <B t={status?.locked ? t("unlock") : t("lock")} f={() => { status?.locked ? Kiosk.unlock() : Kiosk.lock(); close(); }} />
                      <B t={t("setupAgain")} f={setupAgain} />
                    </>
                  ) : null}
                  {!paired ? <Always /> : null}
                  <SignedOnlyItem close={close} canRemove={(paired && !!pin) || fresh} />
                  {outOfKiosk ? (
                    <B t={t("androidSettings")} f={() => { Kiosk.unlock(); Kiosk.openSettings(); close(); }} />
                  ) : wifiOnly ? (
                    <B t={t("wifiSettings")} f={() => {
                      // Where the app can add the network itself, from its own screen; elsewhere
                      // (no Device Owner, Android 10+) Android's settings.
                      if (Kiosk.wifiCanConfigure?.()) setWifi(true);
                      else { Kiosk.openWifi?.(); close(); }
                    }} />
                  ) : (
                    <Text style={[s.itemText, { marginTop: 12 }]}>{t("unpairedLocked")}</Text>
                  )}
                  <Text style={[s.itemText, { marginTop: 16 }]}>{t("server")}</Text>
                  {canChangeServer ? (
                    <>
                      <TextInput value={server} onChangeText={setServer} autoCapitalize="none" autoCorrect={false} style={s.field} />
                      {/^http:\/\//i.test(server.trim()) ? <Text style={[s.itemText, { color: "#b42318" }]}>{t("serverInsecure")}</Text> : null}
                      <B t={t("useServer")} f={async () => {
                        if (!allowedServer(server)) return;
                        // Another server = another owner: nothing of this one goes along.
                        await forgetOwner(server.trim().replace(/\/$/, "") === DEFAULT_SERVER.replace(/\/$/, "") ? null : server);
                      }} />
                    </>
                  ) : (
                    <>
                      <Text style={s.itemText}>{server.replace(/^https?:\/\//i, "")}</Text>
                      {canResetServer ? (
                        <>
                          <B t={t("useDefaultServer", { server: DEFAULT_SERVER.replace(/^https?:\/\//i, "") })} f={async () => {
                            // Without a PIN (anyone can get here by cutting the network): the
                            // "signed only" pin stays, as after a wipe asked by the server.
                            await forgetOwner(null, true);
                          }} />
                          <Text style={s.itemText}>{t("otherServerLocked")}</Text>
                        </>
                      ) : null}
                    </>
                  )}
                </>
              ) : (
                <>
                  {/* Paired, no PIN, and the network is gone (a new Wi-Fi password): the Wi-Fi
                      page only, with the kiosk's restrictions on. Otherwise a tablet set up as
                      Device Owner would need a factory reset to get back online. */}
                  {!online ? (
                    <B t={t("wifiSettings")} f={() => {
                      if (Kiosk.wifiCanConfigure?.()) setWifi(true);
                      else { Kiosk.openWifi?.(); close(); }
                    }} />
                  ) : null}
                  <Text style={[s.itemText, { marginTop: 16 }]}>{t("serverPin")}</Text>
                </>
              )}
              <B t={t("close")} f={close} />
            </ScrollView>
          )}
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  background: { flex: 1, backgroundColor: "#05070d" },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32 },
  // The same, inside a ScrollView: grows with its content instead of being held to the screen's
  // height (flex: 1 there would center an overflowing content off the top of a small screen).
  scrollCenter: { flexGrow: 1, alignItems: "center", justifyContent: "center", padding: 32 },
  blue: { backgroundColor: BRAND },
  brandName: { color: "#fff", fontSize: 28, fontWeight: "700", letterSpacing: -0.5 },
  title: { color: "#fff", fontSize: 30, fontWeight: "700", marginBottom: 12 },
  blueText: { color: "#c9d6fb", fontSize: 16, lineHeight: 23 },
  serverWarning: { backgroundColor: "#b42318", borderRadius: 12, paddingVertical: 14, paddingHorizontal: 18, marginTop: 8, maxWidth: 520 },
  serverWarningText: { color: "#fff", fontSize: 18, fontWeight: "700", lineHeight: 25 },
  padKey: { width: 76, height: 54, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  padSlot: { width: 52, height: 62, borderRadius: 10, borderWidth: 2, borderColor: "#c9d6fb", alignItems: "center", justifyContent: "center" },
  answer: { minWidth: 160, paddingVertical: 16, paddingHorizontal: 28, borderRadius: 10, alignItems: "center" },
  accept: { backgroundColor: "#fff" },
  decline: { borderWidth: 1, borderColor: "#c9d6fb" },
  answerText: { color: "#fff", fontSize: 18, fontWeight: "600" },
  text: { color: "#54617a", fontSize: 16, lineHeight: 23, textAlign: "center" },
  code: { color: "#fff", fontSize: 54, fontWeight: "300", letterSpacing: 6, marginVertical: 20, fontVariant: ["tabular-nums"] },
  corner: { position: "absolute", top: 0, left: 0, width: 90, height: 90 },
  dot: { position: "absolute", bottom: 10, right: 10, width: 8, height: 8, borderRadius: 4, backgroundColor: "#f0a35e" },
  item: { flexDirection: "row", alignItems: "center", backgroundColor: "#fff", borderRadius: 12, padding: 16, marginBottom: 10, gap: 16, borderWidth: 1, borderColor: "#dde4ef" },
  coming: { position: "absolute", left: 0, right: 0, top: 18, alignItems: "center" },
  comingPill: { flexDirection: "row", alignItems: "center", backgroundColor: "#0f2f8fe6", borderRadius: 999, paddingVertical: 8, paddingHorizontal: 18, borderWidth: 1, borderColor: "#ffffff33", elevation: 6 },
  comingText: { color: "#ffffff", fontSize: 15, fontWeight: "600" },
  comingDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: "#7ea2ff", marginRight: 10 },
  notice: { position: "absolute", left: 0, right: 0, bottom: 20, alignItems: "center" },
  noticeCard: { flexDirection: "row", alignItems: "center", gap: 14, backgroundColor: "#ffffff", borderRadius: 14, paddingVertical: 10, paddingLeft: 18, paddingRight: 10, maxWidth: 640, elevation: 6 },
  noticeText: { color: "#101828", fontSize: 15, flexShrink: 1 },
  noticeButton: { backgroundColor: BRAND, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 16 },
  itemDone: { borderColor: "#b7e4c7", backgroundColor: "#f3fbf5" },
  itemWarning: { color: "#b45309", fontSize: 14, marginTop: 6 },
  done: { flexDirection: "row", alignItems: "center", backgroundColor: "#dcf5e3", borderRadius: 10, paddingVertical: 12, paddingHorizontal: 16 },
  // A check mark drawn with two borders: no emoji or icon font, so it looks the same on Android 5.
  doneCheck: { width: 7, height: 13, borderRightWidth: 2.5, borderBottomWidth: 2.5, borderColor: "#14803c", transform: [{ rotate: "45deg" }], marginRight: 10, marginTop: -3 },
  doneText: { color: "#14803c", fontSize: 15, fontWeight: "700" },
  command: { fontFamily: "monospace", fontSize: 12, color: "#101828", backgroundColor: "#eef2fa", borderRadius: 6, padding: 10, marginTop: 10 },
  itemTitle: { color: "#101828", fontSize: 17, fontWeight: "600", marginBottom: 4 },
  itemText: { color: "#54617a", fontSize: 14, lineHeight: 20 },
  button: { backgroundColor: BRAND, borderRadius: 10, paddingVertical: 12, paddingHorizontal: 18, alignItems: "center" },
  buttonDisabled: { backgroundColor: "#9aa7c2" },
  buttonText: { color: "#fff", fontSize: 15, fontWeight: "600" },
  menuButton: { backgroundColor: BRAND, borderRadius: 10, paddingVertical: 14, alignItems: "center", marginTop: 10 },
  veil: { flex: 1, backgroundColor: "#0008", alignItems: "center", justifyContent: "center", padding: 24 },
  card: { backgroundColor: "#fff", borderRadius: 16, padding: 24, width: "100%", maxWidth: 480, maxHeight: "90%" },
  field: { backgroundColor: "#f1f4f9", color: "#101828", borderRadius: 8, padding: 12, fontSize: 16, marginTop: 8, borderWidth: 1, borderColor: "#dde4ef" },
});
