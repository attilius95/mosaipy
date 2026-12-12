// Clock: the time, large, and the date under it. Readable from across the room.
import { View, Text, StyleSheet } from "react-native";
import { useNow, useScreen } from "mosaipy";

const pad = (n: number) => (n < 10 ? "0" + n : String(n));

export default function Clock() {
  const now = useNow(1000);
  const { width, height } = useScreen();
  const size = Math.min(width * 0.28, height * 0.45);
  const date = (() => {
    try { return now.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" }); } catch { return now.toDateString(); }
  })();
  return (
    <View style={s.screen}>
      <Text style={[s.time, { fontSize: size }]}>
        {pad(now.getHours())}<Text style={{ opacity: now.getSeconds() % 2 ? 0.35 : 1 }}>:</Text>{pad(now.getMinutes())}
      </Text>
      <Text style={[s.date, { fontSize: Math.max(16, size * 0.18) }]}>{date}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#05070d", alignItems: "center", justifyContent: "center" },
  time: { color: "#f4f6fb", fontWeight: "200", fontVariant: ["tabular-nums"] },
  date: { color: "#8a94ad", marginTop: 8, textTransform: "capitalize" },
});
