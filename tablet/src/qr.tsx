// The QR code drawn with Views: no SVG, no extra native module.
import qrcode from "qrcode-generator";
import { useMemo } from "react";
import { View } from "react-native";

export function QR({ text, size }: { text: string; size: number }) {
  const matrix = useMemo(() => {
    const q = qrcode(0, "M");
    q.addData(text);
    q.make();
    const n = q.getModuleCount();
    return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c)));
  }, [text]);
  const n = matrix.length + 8; // four modules of margin per side
  const m = size / n;
  return (
    <View style={{ width: size, height: size, backgroundColor: "#fff", padding: m * 4, borderRadius: 12 }}>
      {matrix.map((row, r) => (
        <View key={r} style={{ flexDirection: "row", height: m }}>
          {row.map((dark, c) => (
            <View key={c} style={{ width: m, height: m, backgroundColor: dark ? "#000" : "#fff" }} />
          ))}
        </View>
      ))}
    </View>
  );
}
