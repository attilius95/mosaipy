// Advent calendar: 24 boxes (the past ones open, today's lit up), countdown to Christmas,
// falling snow. On 25 December: "Merry Christmas!".
// The tablet's language, English as the fallback. Written to run on Android 5 too
// (React Native 0.72): no recent JS APIs, only Animated with the native driver.
import { useEffect, useMemo, useRef } from "react";
import { Animated, Easing, StyleSheet, Text, View } from "react-native";
import { useNow, useScreen } from "mosaipy";

const TEXTS = {
  en: { title: "Advent calendar", daysLeft: (g: number) => (g === 1 ? "1 day to Christmas" : `${g} days to Christmas`), christmas: "Merry Christmas!", eve: "Christmas Eve", outside: (g: number) => `${g} days to Christmas` },
  it: { title: "Calendario dell'Avvento", daysLeft: (g: number) => (g === 1 ? "Manca 1 giorno a Natale" : `Mancano ${g} giorni a Natale`), christmas: "Buon Natale!", eve: "Vigilia di Natale", outside: (g: number) => `Mancano ${g} giorni a Natale` },
  es: { title: "Calendario de Adviento", daysLeft: (g: number) => (g === 1 ? "Falta 1 día para Navidad" : `Faltan ${g} días para Navidad`), christmas: "¡Feliz Navidad!", eve: "Nochebuena", outside: (g: number) => `Faltan ${g} días para Navidad` },
  fr: { title: "Calendrier de l'Avent", daysLeft: (g: number) => (g === 1 ? "Plus que 1 jour avant Noël" : `Plus que ${g} jours avant Noël`), christmas: "Joyeux Noël !", eve: "Réveillon de Noël", outside: (g: number) => `Encore ${g} jours avant Noël` },
  de: { title: "Adventskalender", daysLeft: (g: number) => (g === 1 ? "Noch 1 Tag bis Weihnachten" : `Noch ${g} Tage bis Weihnachten`), christmas: "Frohe Weihnachten!", eve: "Heiligabend", outside: (g: number) => `Noch ${g} Tage bis Weihnachten` },
};
const language = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2);
  } catch (e) {
    return "en";
  }
})() as keyof typeof TEXTS;
const T = TEXTS[language] || TEXTS.en;

// One surprise per box, always the same for the same day.
// Only Unicode 6 emoji (in colour since Android 4.4): newer ones (🧦 🧸 🦌 🪵) become empty
// squares on old tablets, and the old symbols (⭐ ⛄ ❄️ ☕) come out in black and white.
const SURPRISES = ["🌟", "🎁", "🍪", "🔔", "🎄", "🍬", "🍫", "🐧", "👼", "🎀", "🍊", "🎶", "🍰", "🍭", "🎈", "🍩", "🎺", "🐻", "🍵", "💝", "🌲", "🎉", "🎊", "🎅"];

// ------------------------------------------------------------------ the snow

function Flake({ width, height, i }: { width: number; height: number; i: number }) {
  const y = useRef(new Animated.Value(0)).current;
  const x = useRef(new Animated.Value(0)).current;
  // Fixed values per flake: position, size, speed, sway.
  const d = useMemo(() => {
    const r = (k: number) => ((Math.sin(i * 9301 + k * 49297) + 1) / 2) % 1;
    return { left: r(1) * width, size: 3 + r(2) * 6, duration: 7000 + r(3) * 9000, delay: r(4) * 9000, sway: 10 + r(5) * 25, alpha: 0.4 + r(6) * 0.5 };
  }, [width, i]);

  useEffect(() => {
    const fall = Animated.loop(
      Animated.sequence([
        Animated.delay(d.delay),
        Animated.timing(y, { toValue: 1, duration: d.duration, easing: Easing.linear, useNativeDriver: true }),
        Animated.timing(y, { toValue: 0, duration: 0, useNativeDriver: true }),
      ]),
    );
    const swing = Animated.loop(
      Animated.sequence([
        Animated.timing(x, { toValue: 1, duration: 2200, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
        Animated.timing(x, { toValue: 0, duration: 2200, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
      ]),
    );
    fall.start();
    swing.start();
    return () => {
      fall.stop();
      swing.stop();
    };
  }, [d]);

  return (
    <Animated.View
      pointerEvents="none"
      style={{
        position: "absolute",
        top: -12,
        left: d.left,
        width: d.size,
        height: d.size,
        borderRadius: d.size / 2,
        backgroundColor: "#ffffff",
        opacity: d.alpha,
        transform: [
          { translateY: y.interpolate({ inputRange: [0, 1], outputRange: [0, height + 24] }) },
          { translateX: x.interpolate({ inputRange: [0, 1], outputRange: [-d.sway, d.sway] }) },
        ],
      }}
    />
  );
}

// ------------------------------------------------------------------ today's box

function Today({ children, style }: { children: any; style: any }) {
  const glow = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const a = Animated.loop(
      Animated.sequence([
        Animated.timing(glow, { toValue: 1, duration: 1400, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
        Animated.timing(glow, { toValue: 0, duration: 1400, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
      ]),
    );
    a.start();
    return () => a.stop();
  }, []);
  return (
    <Animated.View style={[style, { transform: [{ scale: glow.interpolate({ inputRange: [0, 1], outputRange: [1, 1.07] }) }] }]}>
      {children}
    </Animated.View>
  );
}

// ------------------------------------------------------------------ the calendar

export default function Christmas() {
  const now = useNow(60000);
  const { width, height, landscape } = useScreen();

  const year = now.getMonth() === 11 && now.getDate() > 26 ? now.getFullYear() + 1 : now.getFullYear();
  const christmas = new Date(year, 11, 25);
  const msToChristmas = christmas.getTime() - now.getTime();
  const daysToChristmas = Math.ceil(msToChristmas / 86400000);
  const inDecember = now.getMonth() === 11;
  const day = inDecember ? now.getDate() : 0; // outside December: all closed
  const isChristmas = inDecember && (day === 25 || day === 26);

  const columns = landscape ? 8 : 4;
  const rows = 24 / columns;
  const gap = Math.min(width, height) * 0.018;
  const topArea = height * (landscape ? 0.27 : 0.22);
  const side = Math.min((width * 0.92 - gap * (columns - 1)) / columns, (height - topArea - height * 0.06 - gap * (rows - 1)) / rows);
  const u = Math.min(width, height) / 100;

  const flakes = useMemo(() => Array.from({ length: 45 }, (_, i) => i), []);

  return (
    <View style={s.background}>
      {flakes.map((i) => (
        <Flake key={i} i={i} width={width} height={height} />
      ))}

      <View style={{ height: topArea, alignItems: "center", justifyContent: "center" }}>
        <Text style={[s.title, { fontSize: u * (isChristmas ? 9 : 6) }]}>{isChristmas ? `🎄 ${T.christmas} 🎄` : T.title}</Text>
        {!isChristmas ? (
          <Text style={[s.subtitle, { fontSize: u * 3.2 }]}>
            {day === 24 ? `✨ ${T.eve} ✨` : inDecember ? T.daysLeft(daysToChristmas) : T.outside(daysToChristmas)}
          </Text>
        ) : null}
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", width: side * columns + gap * (columns - 1) + 1 }}>
        {SURPRISES.map((surprise, k) => {
          const n = k + 1;
          const open = n < day || isChristmas;
          const today = n === day && !isChristmas;
          const base = { width: side, height: side, marginRight: (k + 1) % columns ? gap : 0, marginBottom: gap, borderRadius: side * 0.16 };
          if (today) {
            return (
              <Today key={n} style={[base, s.today]}>
                <Text style={{ fontSize: side * 0.42 }}>{surprise}</Text>
                <Text style={[s.todayNumber, { fontSize: side * 0.16 }]}>{n}</Text>
              </Today>
            );
          }
          return (
            <View key={n} style={[base, open ? s.open : n % 2 ? s.closedRed : s.closedGreen]}>
              {open ? (
                <Text style={{ fontSize: side * 0.36, opacity: 0.9 }}>{surprise}</Text>
              ) : (
                <>
                  <View style={[s.ribbonV, { width: side * 0.1 }]} />
                  <View style={[s.ribbonH, { height: side * 0.1 }]} />
                  <Text style={[s.number, { fontSize: side * 0.34 }]}>{n}</Text>
                </>
              )}
            </View>
          );
        })}
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  background: { flex: 1, backgroundColor: "#0b1a2e", alignItems: "center", overflow: "hidden" },
  title: { color: "#fff6e0", fontWeight: "700", letterSpacing: 0.5, textAlign: "center" },
  subtitle: { color: "#f6c76b", marginTop: 6, fontVariant: ["tabular-nums"], textAlign: "center" },
  closedRed: { backgroundColor: "#b3262e", alignItems: "center", justifyContent: "center", overflow: "hidden" },
  closedGreen: { backgroundColor: "#1f6b45", alignItems: "center", justifyContent: "center", overflow: "hidden" },
  ribbonV: { position: "absolute", top: 0, bottom: 0, backgroundColor: "#f6c76b", opacity: 0.55 },
  ribbonH: { position: "absolute", left: 0, right: 0, backgroundColor: "#f6c76b", opacity: 0.55 },
  number: { color: "#ffffff", fontWeight: "800", textShadowColor: "#0006", textShadowRadius: 4, textShadowOffset: { width: 0, height: 1 } },
  open: { backgroundColor: "#ffffff14", borderWidth: 1, borderColor: "#ffffff22", alignItems: "center", justifyContent: "center" },
  today: { backgroundColor: "#f6c76b", alignItems: "center", justifyContent: "center", borderWidth: 3, borderColor: "#fff6e0", elevation: 10 },
  todayNumber: { color: "#7a1d22", fontWeight: "800", marginTop: 2 },
});
