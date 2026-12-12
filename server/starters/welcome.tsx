// Welcome: a greeting that follows the time of day, and today's date. For an entrance, a
// reception desk, a shop window. The text can be changed with a message from the account:
// {"text": "Welcome to the Rossi bakery"} (an empty text goes back to the greeting).
import { useEffect, useState } from "react";
import { View, Text, StyleSheet } from "react-native";
import { useNow, useScreen, messages, storage } from "mosaipy";

const GREETINGS: Record<string, [string, string, string, string]> = {
  en: ["Good morning", "Good afternoon", "Good evening", "Welcome"],
  it: ["Buongiorno", "Buon pomeriggio", "Buonasera", "Benvenuti"],
  es: ["Buenos días", "Buenas tardes", "Buenas noches", "Bienvenidos"],
  fr: ["Bonjour", "Bon après-midi", "Bonsoir", "Bienvenue"],
  de: ["Guten Morgen", "Guten Tag", "Guten Abend", "Willkommen"],
};
const language = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2); } catch { return "en"; }
})();
const G = GREETINGS[language] || GREETINGS.en;
const KEY = "welcome.text";

export default function Welcome() {
  const now = useNow(30_000);
  const { width, height } = useScreen();
  const [custom, setCustom] = useState("");
  useEffect(() => {
    storage.get(KEY).then((x) => setCustom(x || "")).catch(() => {});
    return messages.listen((data: any) => {
      const text = typeof data?.text === "string" ? data.text.slice(0, 120) : "";
      setCustom(text);
      storage.set(KEY, text).catch(() => {});
    });
  }, []);
  const h = now.getHours();
  const greeting = h >= 5 && h < 12 ? G[0] : h >= 12 && h < 18 ? G[1] : G[2];
  const date = (() => {
    try { return now.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" }); } catch { return now.toDateString(); }
  })();
  const big = Math.min(width * 0.09, height * 0.16);
  return (
    <View style={s.screen}>
      <Text style={[s.small, { fontSize: Math.max(16, big * 0.35) }]}>{custom ? greeting : G[3]}</Text>
      <Text style={[s.big, { fontSize: big }]}>{custom || greeting}</Text>
      <View style={s.line} />
      <Text style={[s.small, { fontSize: Math.max(14, big * 0.3) }]}>{date}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#1b4fd8", alignItems: "center", justifyContent: "center", padding: 32 },
  big: { color: "#ffffff", fontWeight: "700", textAlign: "center", letterSpacing: -0.5 },
  small: { color: "#c9d6fb", textAlign: "center", textTransform: "capitalize" },
  line: { width: 64, height: 3, borderRadius: 2, backgroundColor: "#ffffff55", marginVertical: 24 },
});
