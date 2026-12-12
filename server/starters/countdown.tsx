// Countdown: days, hours and minutes to the next New Year. Another date and title can be set
// with a message from the account: {"date": "2027-06-01T09:00", "title": "Opening day"}.
import { useEffect, useState } from "react";
import { View, Text, StyleSheet } from "react-native";
import { useNow, useScreen, messages, storage } from "mosaipy";

const TEXTS: Record<string, { newYear: string; units: [string, string, string, string]; done: string }> = {
  en: { newYear: "New Year", units: ["days", "hours", "minutes", "seconds"], done: "It's today!" },
  it: { newYear: "Capodanno", units: ["giorni", "ore", "minuti", "secondi"], done: "È oggi!" },
  es: { newYear: "Año Nuevo", units: ["días", "horas", "minutos", "segundos"], done: "¡Es hoy!" },
  fr: { newYear: "Nouvel An", units: ["jours", "heures", "minutes", "secondes"], done: "C'est aujourd'hui !" },
  de: { newYear: "Neujahr", units: ["Tage", "Stunden", "Minuten", "Sekunden"], done: "Heute ist es so weit!" },
};
const language = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2); } catch { return "en"; }
})();
const T = TEXTS[language] || TEXTS.en;
const KEY = "countdown.target";

/** "2027-06-01" or "2027-06-01T09:00", read as local time (Date.parse would read it as UTC). */
function parseLocal(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(s);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)).getTime() : NaN;
}

export default function Countdown() {
  const now = useNow(1000);
  const { width, height } = useScreen();
  const [target, setTarget] = useState<{ at: number; title: string } | null>(null);
  useEffect(() => {
    storage.get(KEY).then((x) => { try { if (x) setTarget(JSON.parse(x)); } catch {} }).catch(() => {});
    return messages.listen((data: any) => {
      const at = typeof data?.date === "string" ? parseLocal(data.date) : NaN;
      const next = Number.isFinite(at) ? { at, title: String(data?.title || "").slice(0, 60) } : null;
      setTarget(next);
      storage.set(KEY, next ? JSON.stringify(next) : "").catch(() => {});
    });
  }, []);
  const newYear = new Date(now.getFullYear() + 1, 0, 1).getTime();
  const at = target && target.at > now.getTime() - 86_400_000 ? target.at : newYear;
  const title = target && at === target.at ? target.title || "" : T.newYear;
  const left = Math.max(0, Math.floor((at - now.getTime()) / 1000));
  const parts = [Math.floor(left / 86400), Math.floor(left / 3600) % 24, Math.floor(left / 60) % 60, left % 60];
  const size = Math.min(width * 0.12, height * 0.2);
  return (
    <View style={s.screen}>
      {title ? <Text style={[s.title, { fontSize: Math.max(18, size * 0.4) }]}>{title}</Text> : null}
      {left === 0 ? (
        <Text style={[s.number, { fontSize: size }]}>{T.done}</Text>
      ) : (
        <View style={s.row}>
          {parts.map((n, i) => (
            <View key={i} style={[s.cell, { minWidth: size * 1.4 }]}>
              <Text style={[s.number, { fontSize: size }]}>{i === 0 ? n : (n < 10 ? "0" : "") + n}</Text>
              <Text style={[s.unit, { fontSize: Math.max(12, size * 0.18) }]}>{T.units[i]}</Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#0b1020", alignItems: "center", justifyContent: "center", padding: 24 },
  title: { color: "#c9d6fb", fontWeight: "600", marginBottom: 24, textAlign: "center" },
  row: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center" },
  cell: { alignItems: "center", marginHorizontal: 8, marginVertical: 8 },
  number: { color: "#ffffff", fontWeight: "200", fontVariant: ["tabular-nums"] },
  unit: { color: "#7f8db0", textTransform: "uppercase", letterSpacing: 1.5, marginTop: 4 },
});
