// Pressable with a visible focus: on a television or a TV stick there is no touchscreen,
// only the remote's arrows and OK, and the button that OK will press has to stand out. On a
// touchscreen Android gives focus to nothing while it is touched, so tablets look the same.
//
// Where the focus is comes from React Native's own remote events ("onHWKeyEvent": focus and
// blur with the view's tag), which work on every version we build; onFocus/onBlur on a view
// don't fire on React Native 0.72 (the Android 5 APK).

import { forwardRef, useEffect, useRef, useState } from "react";
import { DeviceEventEmitter, Pressable as RNPressable, findNodeHandle, type PressableProps, type View } from "react-native";

const FOCUSED = { borderWidth: 4, borderColor: "#ffd34d", transform: [{ scale: 1.04 }] } as const;

let focusedTag = -1;
const watchers = new Set<() => void>();
type RemoteEvent = { eventType?: string; tag?: number; eventKeyAction?: number };
const remoteListeners = new Set<(e: RemoteEvent) => void>();
DeviceEventEmitter.addListener("onHWKeyEvent", (e: RemoteEvent) => {
  if (e?.eventType === "focus" && typeof e.tag === "number") { focusedTag = e.tag; watchers.forEach((w) => w()); }
  else if (e?.eventType === "blur" && e.tag === focusedTag) { focusedTag = -1; watchers.forEach((w) => w()); }
  remoteListeners.forEach((l) => { try { l(e); } catch {} });
});

/** The remote's keys as React Native reports them ("select", "menu", "up"...), key up only. */
export function onRemoteKey(f: (key: string) => void): () => void {
  const l = (e: RemoteEvent) => { if (e?.eventKeyAction === 1 && typeof e.eventType === "string") f(e.eventType); };
  remoteListeners.add(l);
  return () => { remoteListeners.delete(l); };
}

export const Pressable = forwardRef<View, PressableProps>(function Pressable(props, ref) {
  const [focused, setFocused] = useState(false);
  const own = useRef<View | null>(null);
  useEffect(() => {
    const check = () => {
      let tag: number | null = null;
      try { tag = own.current ? findNodeHandle(own.current) : null; } catch {}
      setFocused(tag != null && tag === focusedTag);
    };
    watchers.add(check);
    return () => { watchers.delete(check); };
  }, []);
  const { style, onFocus, onBlur } = props;
  return (
    <RNPressable
      {...props}
      ref={(v) => {
        own.current = v;
        if (typeof ref === "function") ref(v);
        else if (ref) ref.current = v;
      }}
      onFocus={(e) => { setFocused(true); onFocus?.(e); }}
      onBlur={(e) => { setFocused(false); onBlur?.(e); }}
      style={(state) => [typeof style === "function" ? style(state) : style, focused && FOCUSED]}
    />
  );
});
