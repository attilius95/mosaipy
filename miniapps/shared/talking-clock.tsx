// Talking clock: at the chosen hours the tablet says the time out loud, with special
// phrases for good morning, lunch, dinner and night. The chosen hours (24 boxes) live in
// the tablet's storage. Where the tablet app has no sound.speak, it stays silent.
import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { storage, sound } from "mosaipy";

// Where the chosen hours are kept on the tablet.
const HOURS_KEY = "talking-clock.hours";
const DEFAULT_HOURS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23];

type Language = "en" | "it" | "es" | "fr" | "de";
const DAYS: Record<Language, string[]> = {
  en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  it: ["domenica", "lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato"],
  es: ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"],
  fr: ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"],
  de: ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"],
};

/** The phrase to say at hour h (0-23). */
export function phrase(h: number, weekday: number, l: Language): string {
  const day = DAYS[l][weekday];
  if (l === "it") {
    const plain = h === 0 ? "È mezzanotte" : h === 1 ? "È l'una" : `Sono le ${h}`;
    if (h === 8) return `Buongiorno! Oggi è ${day}. Sono le 8`;
    if (h === 12) return "Sono le 12, è ora di pranzare";
    if (h === 20) return "Sono le 20, è ora di cenare";
    if (h === 23) return "Sono le 23, è ora di andare a dormire";
    return plain;
  }
  if (l === "es") {
    const plain = h === 1 ? "Es la una" : `Son las ${h}`;
    if (h === 8) return `¡Buenos días! Hoy es ${day}. Son las 8`;
    if (h === 12) return "Son las 12, es hora de comer";
    if (h === 20) return "Son las 20, es hora de cenar";
    if (h === 23) return "Son las 23, es hora de ir a dormir";
    return plain;
  }
  if (l === "fr") {
    const plain = h === 0 ? "Il est minuit" : h === 1 ? "Il est une heure" : `Il est ${h} heures`;
    if (h === 8) return `Bonjour ! Nous sommes ${day}. Il est 8 heures`;
    if (h === 12) return "Il est midi, c'est l'heure de déjeuner";
    if (h === 20) return "Il est 20 heures, c'est l'heure de dîner";
    if (h === 23) return "Il est 23 heures, c'est l'heure d'aller dormir";
    return plain;
  }
  if (l === "de") {
    const plain = `Es ist ${h} Uhr`;
    if (h === 8) return `Guten Morgen! Heute ist ${day}. Es ist 8 Uhr`;
    if (h === 12) return "Es ist 12 Uhr, Zeit zum Mittagessen";
    if (h === 20) return "Es ist 20 Uhr, Zeit zum Abendessen";
    if (h === 23) return "Es ist 23 Uhr, Zeit schlafen zu gehen";
    return plain;
  }
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const plain = h === 0 ? "It's midnight" : h === 12 ? "It's noon" : `It's ${h12} ${h < 12 ? "a.m." : "p.m."}`;
  if (h === 8) return `Good morning! Today is ${day}. It's 8 a.m.`;
  if (h === 12) return "It's noon, time for lunch";
  if (h === 20) return "It's 8 p.m., time for dinner";
  if (h === 23) return "It's 11 p.m., time to go to bed";
  return plain;
}

export const tabletLanguage: Language = (() => {
  try {
    const l = Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2);
    return (["en", "it", "es", "fr", "de"].indexOf(l) >= 0 ? l : "en") as Language;
  } catch (e) {
    return "en";
  }
})();

/** The chosen hours (read from and saved on the tablet) and the announcement at each of them. */
export function useTalkingClock() {
  const [hours, setHours] = useState<number[]>(DEFAULT_HOURS);
  const hoursRef = useRef(hours);
  hoursRef.current = hours;
  const spoken = useRef(-1);

  useEffect(() => {
    if (!storage) return;
    storage
      .get(HOURS_KEY)
      .then((v) => {
        if (v) setHours(JSON.parse(v));
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const id = setInterval(() => {
      const d = new Date();
      // In the first 20 seconds of the hour, only once.
      if (d.getMinutes() !== 0 || d.getSeconds() > 20) return;
      const h = d.getHours();
      if (spoken.current === h || hoursRef.current.indexOf(h) < 0) return;
      spoken.current = h;
      if (sound && sound.speak) {
        if (sound.tone) sound.tone("alert", 400);
        const speak = sound.speak;
        setTimeout(() => speak(phrase(h, d.getDay(), tabletLanguage), tabletLanguage), 700);
      }
    }, 5000);
    return () => clearInterval(id);
  }, []);

  const toggle = (h: number) => {
    const next = hours.indexOf(h) >= 0 ? hours.filter((x) => x !== h) : hours.concat([h]).sort((a, b) => a - b);
    setHours(next);
    if (storage) storage.set(HOURS_KEY, JSON.stringify(next)).catch(() => {});
  };
  const preview = (h: number) => {
    if (sound && sound.speak) sound.speak(phrase(h, new Date().getDay(), tabletLanguage), tabletLanguage);
  };
  return { hours, toggle, preview };
}

const TITLE: Record<Language, [string, string]> = {
  en: ["Talking clock", "Tap an hour to turn it on or off · hold to hear it"],
  it: ["Ore parlanti", "Tocca un'ora per accenderla o spegnerla · tieni premuto per sentirla"],
  es: ["Hora hablada", "Toca una hora para activarla · mantén pulsado para oírla"],
  fr: ["Horloge parlante", "Touchez une heure pour l'activer · maintenez pour l'entendre"],
  de: ["Sprechende Uhr", "Stunde antippen zum Ein-/Ausschalten · gedrückt halten zum Anhören"],
};

/** The 24 boxes: on = the tablet speaks at that hour. Holding one plays its phrase. */
export function HourGrid(props: { hours: number[]; toggle: (h: number) => void; preview: (h: number) => void; width: number; title?: boolean }) {
  const side = Math.floor((props.width - 4) / 6) - 4;
  const [t1, t2] = TITLE[tabletLanguage];
  return (
    <View>
      {props.title !== false ? <Text style={s.title}>{t1}</Text> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {Array.from({ length: 24 }, (_, h) => {
          const on = props.hours.indexOf(h) >= 0;
          return (
            <TouchableOpacity
              key={h}
              onPress={() => props.toggle(h)}
              onLongPress={() => props.preview(h)}
              style={[s.box, { width: side, height: side * 0.8 }, on ? s.boxOn : null]}
            >
              <Text style={[s.number, on ? { color: "#fff" } : null]}>{h}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
      <Text style={s.note}>{t2}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  title: { color: "#9fb2dc", fontSize: 12, fontWeight: "700", textTransform: "uppercase", letterSpacing: 1, marginBottom: 8 },
  box: { margin: 2, borderRadius: 8, borderWidth: 1, borderColor: "#2b3b66", alignItems: "center", justifyContent: "center" },
  boxOn: { backgroundColor: "#1b4fd8", borderColor: "#1b4fd8" },
  number: { color: "#7f8db0", fontSize: 14, fontWeight: "700" },
  note: { color: "#7f8db0", fontSize: 10, marginTop: 6 },
});
