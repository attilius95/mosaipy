// Choosing a Wi-Fi network from inside the app (hidden menu of a screen not paired yet and
// without network). Android's settings would give whoever is in front of the tablet much
// more than a network list (see WifiSetup.kt): here there's only the list, a password and
// "Connect".

import { useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Pressable } from "./focus";
import Kiosk from "../modules/kiosk";
import { t } from "./i18n";

type Net = { ssid: string; security: "open" | "wpa" | "wpa3" | "wep" | "enterprise"; level: number; connected: boolean };

const BRAND = "#1b4fd8";
const bars = (n: number) => "▂▄▆█".slice(0, Math.max(1, Math.min(4, n + 1)));

export function WifiPanel({ back }: { back: () => void }) {
  const [nets, setNets] = useState<Net[] | null>(null);
  const [chosen, setChosen] = useState<Net | null>(null);
  const [other, setOther] = useState(false);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const scan = async () => {
    setNets(null);
    try {
      // The first scan often returns what Android had cached: a second one a moment later.
      const first = ((await Kiosk.wifiScan?.()) ?? []) as Net[];
      if (first.length) setNets(first);
      await new Promise((r) => setTimeout(r, 3000));
      setNets(((await Kiosk.wifiScan?.()) ?? first) as Net[]);
    } catch {
      setNets([]);
    }
  };
  useEffect(() => { scan(); }, []);

  const connect = async () => {
    const ssid = chosen ? chosen.ssid : name.trim();
    if (!ssid) return;
    setBusy(true);
    setMessage(t("wifiConnecting", { ssid }));
    try {
      const r = (await Kiosk.wifiConnect?.(ssid, password, chosen ? chosen.security : password ? "wpa" : "open")) as { ok: boolean; error?: string } | undefined;
      if (!r?.ok) { setMessage(t("wifiFailed", { error: r?.error || "?" })); return; }
      // Connected for Android; give it a few seconds to get an address, then say so.
      for (let i = 0; i < 15; i++) {
        await new Promise((ok) => setTimeout(ok, 1000));
        if (Kiosk.wifiCurrent?.() === ssid) { setMessage(t("wifiConnected", { ssid })); setPassword(""); return; }
      }
      setMessage(t("wifiFailed", { error: "timeout" }));
    } catch (e) {
      setMessage(t("wifiFailed", { error: String((e as Error)?.message || e) }));
    } finally {
      setBusy(false);
    }
  };

  // A network picked (or "other network"): its password, Connect.
  if (chosen || other) {
    const needsPassword = chosen ? chosen.security !== "open" : true;
    return (
      <View>
        <Text style={st.title}>{chosen ? chosen.ssid : t("wifiOther")}</Text>
        {!chosen ? <TextInput value={name} onChangeText={setName} placeholder={t("wifiName")} autoCapitalize="none" autoCorrect={false} style={st.field} /> : null}
        {needsPassword ? (
          <TextInput value={password} onChangeText={setPassword} placeholder={t("wifiPassword", { ssid: chosen ? chosen.ssid : name.trim() })} secureTextEntry autoCapitalize="none" autoCorrect={false} style={st.field} />
        ) : null}
        {message ? <Text style={st.note}>{message}</Text> : null}
        <Pressable style={[st.button, busy && { opacity: 0.5 }]} disabled={busy} onPress={connect}><Text style={st.buttonText}>{t("wifiConnect")}</Text></Pressable>
        <Pressable style={st.plain} onPress={() => { setChosen(null); setOther(false); setName(""); setPassword(""); setMessage(""); }}><Text style={st.plainText}>{t("back")}</Text></Pressable>
      </View>
    );
  }

  return (
    <View>
      <Text style={st.title}>Wi-Fi</Text>
      {nets === null ? (
        <View style={st.row}><ActivityIndicator color={BRAND} /><Text style={st.note}>  {t("wifiLooking")}</Text></View>
      ) : nets.length === 0 ? (
        <Text style={st.note}>{t("wifiNone")}</Text>
      ) : (
        <ScrollView style={{ maxHeight: 320 }}>
          {nets.map((n) => (
            <Pressable key={n.ssid} style={st.net} onPress={() => { setChosen(n); setMessage(""); }} disabled={n.security === "enterprise"}>
              <Text style={[st.netName, n.security === "enterprise" && { opacity: 0.4 }]} numberOfLines={1}>{n.connected ? "✓ " : ""}{n.ssid}</Text>
              <Text style={st.netMeta}>{n.security === "open" ? "" : "🔒 "}{bars(n.level)}</Text>
            </Pressable>
          ))}
        </ScrollView>
      )}
      <Pressable style={st.plain} onPress={() => { setOther(true); setMessage(""); }}><Text style={st.plainText}>{t("wifiOther")}</Text></Pressable>
      <Pressable style={st.plain} onPress={scan}><Text style={st.plainText}>{t("wifiRefresh")}</Text></Pressable>
      <Pressable style={st.button} onPress={back}><Text style={st.buttonText}>{t("back")}</Text></Pressable>
    </View>
  );
}

const st = StyleSheet.create({
  title: { color: "#101828", fontSize: 18, fontWeight: "700", marginBottom: 8 },
  note: { color: "#54617a", fontSize: 14, lineHeight: 20, marginTop: 8 },
  row: { flexDirection: "row", alignItems: "center", marginVertical: 12 },
  net: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: "#eef1f6" },
  netName: { color: "#101828", fontSize: 16, flexShrink: 1 },
  netMeta: { color: "#54617a", fontSize: 14, marginLeft: 12 },
  field: { backgroundColor: "#f1f4f9", color: "#101828", borderRadius: 8, padding: 12, fontSize: 16, marginTop: 8, borderWidth: 1, borderColor: "#dde4ef" },
  button: { backgroundColor: BRAND, borderRadius: 10, paddingVertical: 12, paddingHorizontal: 18, alignItems: "center", marginTop: 12 },
  buttonText: { color: "#fff", fontSize: 15, fontWeight: "600" },
  plain: { paddingVertical: 12, alignItems: "center" },
  plainText: { color: BRAND, fontSize: 15, fontWeight: "600" },
});
