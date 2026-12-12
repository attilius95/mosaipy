// Full-screen clock: big time, the date below in the tablet's language.
// With the talking clock: at the chosen hours it says the time out loud (good morning,
// lunch, dinner, night). The 📢 button at the bottom right opens the 24 boxes to pick the hours.
import { useState } from "react";
import { View, Text, StyleSheet, TouchableOpacity } from "react-native";
import { useNow, useScreen } from "mosaipy";
import { HourGrid, useTalkingClock } from "../shared/talking-clock";

const pad2 = (n: number) => String(n).padStart(2, "0");

export default function Clock() {
  const now = useNow(1000);
  const { width, height } = useScreen();
  const side = Math.min(width, height * 1.6);
  const seconds = now.getSeconds();
  const talking = useTalkingClock();
  const [open, setOpen] = useState(false);
  const gridWidth = Math.min(360, width - 32);

  return (
    <View style={styles.background}>
      <Text style={[styles.time, { fontSize: side * 0.26 }]}>
        {pad2(now.getHours())}
        <Text style={{ opacity: seconds % 2 ? 0.35 : 1 }}>:</Text>
        {pad2(now.getMinutes())}
      </Text>
      <Text style={[styles.date, { fontSize: side * 0.05 }]}>
        {now.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })}
      </Text>
      <View style={[styles.bar, { width: side * 0.6 }]}>
        <View style={[styles.fill, { width: `${(seconds / 59) * 100}%` }]} />
      </View>
      {open ? (
        <View style={[styles.panel, { width: gridWidth + 24 }]}>
          <HourGrid hours={talking.hours} toggle={talking.toggle} preview={talking.preview} width={gridWidth} />
        </View>
      ) : null}
      <TouchableOpacity onPress={() => setOpen(!open)} style={[styles.button, open ? { backgroundColor: "#1b4fd8" } : null]}>
        <Text style={{ fontSize: 24 }}>📢</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  background: { flex: 1, backgroundColor: "#05070d", alignItems: "center", justifyContent: "center" },
  time: { color: "#f4f6fb", fontWeight: "200", fontVariant: ["tabular-nums"], letterSpacing: -2 },
  date: { color: "#8a94ad", marginTop: 8, textTransform: "capitalize" },
  bar: { height: 3, backgroundColor: "#1a2033", borderRadius: 2, marginTop: 40, overflow: "hidden" },
  fill: { height: 3, backgroundColor: "#1b4fd8" },
  panel: { position: "absolute", right: 16, bottom: 80, backgroundColor: "#0f1830", borderRadius: 14, padding: 12, borderWidth: 1, borderColor: "#1c2a4d" },
  button: { position: "absolute", right: 16, bottom: 16, width: 52, height: 52, borderRadius: 26, backgroundColor: "#0f1830", alignItems: "center", justifyContent: "center" },
});
