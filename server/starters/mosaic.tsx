// Mosaic: square tiles in the Mosaipy blues that change, one at a time, every second. A quiet
// screen for when there's nothing to show.
import { useEffect, useState } from "react";
import { View, StyleSheet } from "react-native";
import { useScreen } from "mosaipy";

const COLORS = ["#1b4fd8", "#2f63ea", "#0f2f8f", "#6e89d1", "#c9d6fb", "#173ea5", "#05070d"];
const pick = () => COLORS[Math.floor(Math.random() * COLORS.length)];

export default function Mosaic() {
  const { width, height } = useScreen();
  const side = Math.max(48, Math.min(width, height) / 5);
  const cols = Math.ceil(width / side), rows = Math.ceil(height / side);
  const [tiles, setTiles] = useState<string[]>(() => Array.from({ length: cols * rows }, pick));
  useEffect(() => {
    setTiles((t) => (t.length === cols * rows ? t : Array.from({ length: cols * rows }, pick)));
    const id = setInterval(() => {
      setTiles((t) => {
        const next = t.slice();
        for (let k = 0; k < Math.max(1, Math.floor(next.length / 12)); k++) next[Math.floor(Math.random() * next.length)] = pick();
        return next;
      });
    }, 1000);
    return () => clearInterval(id);
  }, [cols, rows]);
  return (
    <View style={s.screen}>
      {tiles.map((c, i) => (
        <View key={i} style={{ width: side, height: side, padding: side * 0.06 }}>
          <View style={{ flex: 1, borderRadius: side * 0.18, backgroundColor: c }} />
        </View>
      ))}
    </View>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, flexDirection: "row", flexWrap: "wrap", backgroundColor: "#05070d", overflow: "hidden" },
});
