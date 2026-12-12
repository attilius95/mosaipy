// Christmas tree: three tiers of branches, a pulsing star, lights that turn on in turn,
// falling snow, presents underneath and "Happy Holidays" in the tablet's language. Only View
// and Animated with the native driver: it runs on Android 5 too (React Native 0.72).
import { useEffect, useMemo, useRef } from "react";
import { Animated, Easing, StyleSheet, Text, View } from "react-native";
import { useScreen } from "mosaipy";

const GREETINGS: Record<string, string> = {
  en: "Happy Holidays",
  it: "Buone Feste",
  es: "Felices Fiestas",
  fr: "Joyeuses Fêtes",
  de: "Frohe Festtage",
};
const language = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2);
  } catch (e) {
    return "en";
  }
})();
const GREETING = GREETINGS[language] || GREETINGS.en;

const COLORS = ["#ff4d4d", "#ffd84d", "#4dd2ff", "#ff8cf0", "#7dff7a", "#ffffff"];
// A fixed pseudo-random number per index: same lights and same flakes at every start.
const r = (i: number, k: number) => ((Math.sin(i * 12.9898 + k * 78.233) * 43758.5453) % 1 + 1) % 1;

function Flake({ i, width, height }: { i: number; width: number; height: number }) {
  const y = useRef(new Animated.Value(0)).current;
  const d = useMemo(() => ({ left: r(i, 1) * width, size: 3 + r(i, 2) * 5, duration: 8000 + r(i, 3) * 8000, delay: r(i, 4) * 8000, alpha: 0.35 + r(i, 5) * 0.5 }), [i, width]);
  useEffect(() => {
    const a = Animated.loop(
      Animated.sequence([
        Animated.delay(d.delay),
        Animated.timing(y, { toValue: 1, duration: d.duration, easing: Easing.linear, useNativeDriver: true }),
        Animated.timing(y, { toValue: 0, duration: 0, useNativeDriver: true }),
      ]),
    );
    a.start();
    return () => a.stop();
  }, [d]);
  return (
    <Animated.View
      pointerEvents="none"
      style={{
        position: "absolute", top: -10, left: d.left, width: d.size, height: d.size, borderRadius: d.size,
        backgroundColor: "#fff", opacity: d.alpha,
        transform: [{ translateY: y.interpolate({ inputRange: [0, 1], outputRange: [0, height + 20] }) }],
      }}
    />
  );
}

function Light({ x, y, size, color, delay }: { x: number; y: number; size: number; color: string; delay: number }) {
  const v = useRef(new Animated.Value(0.25)).current;
  useEffect(() => {
    const a = Animated.loop(
      Animated.sequence([
        Animated.delay(delay),
        Animated.timing(v, { toValue: 1, duration: 500, useNativeDriver: true }),
        Animated.timing(v, { toValue: 0.25, duration: 900, useNativeDriver: true }),
        Animated.delay(1200 - delay / 3),
      ]),
    );
    a.start();
    return () => a.stop();
  }, []);
  return (
    <Animated.View
      style={{
        position: "absolute", left: x - size / 2, top: y - size / 2, width: size, height: size, borderRadius: size,
        backgroundColor: color, opacity: v, elevation: 4,
      }}
    />
  );
}

function Star({ size }: { size: number }) {
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const a = Animated.loop(
      Animated.sequence([
        Animated.timing(v, { toValue: 1, duration: 1300, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
        Animated.timing(v, { toValue: 0, duration: 1300, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
      ]),
    );
    a.start();
    return () => a.stop();
  }, []);
  return (
    <Animated.Text
      style={{
        fontSize: size,
        textAlign: "center",
        transform: [{ scale: v.interpolate({ inputRange: [0, 1], outputRange: [0.92, 1.12] }) }],
        opacity: v.interpolate({ inputRange: [0, 1], outputRange: [0.85, 1] }),
      }}
    >
      🌟
    </Animated.Text>
  );
}

export default function Tree() {
  const { width, height, landscape } = useScreen();
  const h = height * (landscape ? 0.62 : 0.5); // height of the branches
  const w = h * 0.82; // width of the base

  // Three tiers: each one a triangle made with the borders of a View.
  const tiers = [
    { top: 0, base: w * 0.55, tall: h * 0.36 },
    { top: h * 0.24, base: w * 0.78, tall: h * 0.4 },
    { top: h * 0.52, base: w, tall: h * 0.48 },
  ];

  // The lights: on slanted lines inside each tier.
  const lights = useMemo(() => {
    const out: { x: number; y: number; color: string; delay: number }[] = [];
    let k = 0;
    tiers.forEach((p, pi) => {
      const rows = pi + 2;
      for (let f = 0; f < rows; f++) {
        const yRel = 0.35 + (f / rows) * 0.6;
        const y = p.top + p.tall * yRel;
        const half = (p.base / 2) * yRel * 0.85;
        const n = 3 + pi;
        for (let j = 0; j < n; j++) {
          const x = w / 2 - half + (2 * half * (j + 0.5)) / n + (r(k, 7) - 0.5) * 8;
          out.push({ x, y, color: COLORS[k % COLORS.length], delay: Math.floor(r(k, 9) * 1800) });
          k++;
        }
      }
    });
    return out;
  }, [w, h]);

  const lightSize = Math.max(8, w * 0.035);
  const flakes = useMemo(() => Array.from({ length: 40 }, (_, i) => i), []);

  return (
    <View style={s.background}>
      {flakes.map((i) => (
        <Flake key={i} i={i} width={width} height={height} />
      ))}
      <Text style={[s.greeting, { fontSize: Math.min(width, height) * 0.07 }]}>{GREETING}</Text>
      <View style={{ alignItems: "center" }}>
        <Star size={w * 0.16} />
        <View style={{ width: w, height: h, marginTop: -w * 0.03 }}>
          {tiers.map((p, i) => (
            <View
              key={i}
              style={{
                position: "absolute",
                top: p.top,
                left: (w - p.base) / 2,
                width: 0,
                height: 0,
                borderLeftWidth: p.base / 2,
                borderRightWidth: p.base / 2,
                borderBottomWidth: p.tall,
                borderLeftColor: "transparent",
                borderRightColor: "transparent",
                borderBottomColor: i === 1 ? "#1e7a45" : i === 0 ? "#2a9455" : "#17663a",
              }}
            />
          ))}
          {lights.map((l, i) => (
            <Light key={i} x={l.x} y={l.y} size={lightSize} color={l.color} delay={l.delay} />
          ))}
        </View>
        <View style={{ width: w * 0.14, height: h * 0.1, backgroundColor: "#6b3e1f", borderBottomLeftRadius: 6, borderBottomRightRadius: 6 }} />
        <Text style={{ fontSize: w * 0.1, marginTop: -w * 0.07, letterSpacing: w * 0.02 }}>🎁 🎁 🎁</Text>
      </View>
      <View style={[s.snow, { height: height * 0.08 }]} />
    </View>
  );
}

const s = StyleSheet.create({
  background: { flex: 1, backgroundColor: "#0b1a2e", alignItems: "center", justifyContent: "center", overflow: "hidden" },
  greeting: { color: "#fff6e0", fontWeight: "700", marginBottom: 6, textShadowColor: "#ffd84d66", textShadowRadius: 18 },
  snow: { position: "absolute", left: -20, right: -20, bottom: -10, backgroundColor: "#e8eef8", borderTopLeftRadius: 400, borderTopRightRadius: 400, opacity: 0.9 },
});
