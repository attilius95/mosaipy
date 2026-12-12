// Runs a mini app's code and shows its component.
//
// The code arrives as CommonJS (built by esbuild in tools/mosaipy.mjs or on the server): it
// gets a `require` that knows only the modules of modules.ts. It runs in the app's same JS
// engine, so a mini app is trusted code, written by the account owner. An error, though,
// must not turn the screen off: the boundary below catches it, reports it to the server with
// the heartbeat, and after a minute it tries again.

import { Component, type ReactNode, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { MODULES, MINIAPP_TIMERS, messagesFor, stopTimers, currentGeneration, setMiniappErrorHandler, resetMiniapp } from "./modules";
import { t } from "./i18n";

export function evaluate(code: string): React.ComponentType {
  const module = { exports: {} as any };
  // This mini app's "mosaipy" module has its messages bound to its generation.
  const g = currentGeneration();
  const mosaipy = Object.assign({}, MODULES.mosaipy as object, { messages: messagesFor(g) });
  const require = (name: string) => {
    if (name === "mosaipy") return mosaipy;
    if (name in MODULES) return MODULES[name];
    throw new Error(t("missingModule", { name }));
  };
  // The mini app's timers (see MINIAPP_TIMERS) shadow the global ones inside its code.
  const T = MINIAPP_TIMERS;
  // eslint-disable-next-line no-new-func
  new Function(
    "require", "module", "exports", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame",
    code,
  )(require, module, module.exports, T.setTimeout, T.clearTimeout, T.setInterval, T.clearInterval, T.requestAnimationFrame, T.cancelAnimationFrame);
  const C = module.exports.default ?? module.exports;
  if (typeof C !== "function") throw new Error(t("noComponent"));
  return C;
}

type State = { error: Error | null };

// Errors outside rendering (in a timer, a callback, an event): in React Native they reach
// the global handler, which in a production app closes it. If a mini app is running, the
// error is its own: the boundary stops it, like a render error.
let activeBoundary: Boundary | null = null;
const EU: any = (globalThis as any).ErrorUtils;
const previousHandler = EU?.getGlobalHandler?.();
try {
  EU?.setGlobalHandler?.((e: any, fatal?: boolean) => {
    if (activeBoundary) { activeBoundary.take(e); return; }
    previousHandler?.(e, fatal);
  });
} catch {}

// A rejected Promise that nobody handles: the mini app keeps going (it isn't necessarily
// broken), but the account learns about it in the heartbeat, like the other errors.
try {
  const H: any = (globalThis as any).HermesInternal;
  H?.enablePromiseRejectionTracker?.({
    allRejections: true,
    onUnhandled: (_id: number, reason: any) => {
      if (!activeBoundary) return;
      const text = String(reason?.message || reason).slice(0, 180);
      try { activeBoundary.props.onError(new Error(`unhandled promise rejection: ${text}`)); } catch {}
    },
    onHandled: () => {},
  });
} catch {}

export class Boundary extends Component<{ boundaryKey: string; onError: (e: Error) => void; retry?: () => void; children: ReactNode }, State> {
  state: State = { error: null };
  private t?: ReturnType<typeof setTimeout>;
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidMount() {
    activeBoundary = this;
    setMiniappErrorHandler((e) => this.take(e));
  }
  /** An error born outside rendering: same fate. */
  take(e: any) {
    const err = e instanceof Error ? e : new Error(String(e?.message || e));
    if (this.state.error) return;
    this.setState({ error: err });
    this.componentDidCatch(err);
  }
  componentDidCatch(e: Error) {
    // The stopped mini app's timers, listeners and native resources (audio, sensors, sockets)
    // must not keep running for the minute until the retry.
    stopTimers();
    try { resetMiniapp("same"); } catch {}
    this.props.onError(e);
    clearTimeout(this.t);
    // The new attempt re-runs the mini app's code (retry): the timers it had started while
    // loading were stopped, and must start again.
    this.t = setTimeout(() => { resetMiniapp(); this.props.retry?.(); this.setState({ error: null }); }, 60_000);
  }
  componentDidUpdate(before: { boundaryKey: string }) {
    if (before.boundaryKey !== this.props.boundaryKey && this.state.error) this.setState({ error: null });
  }
  componentWillUnmount() {
    clearTimeout(this.t);
    if (activeBoundary === this) { activeBoundary = null; setMiniappErrorHandler(null); }
  }
  render() {
    if (this.state.error) {
      return (
        <View style={{ flex: 1, backgroundColor: "#1a0b0b", alignItems: "center", justifyContent: "center", padding: 32 }}>
          <Text style={{ color: "#ff8a8a", fontSize: 20, marginBottom: 12 }}>{t("stopped")}</Text>
          <Text style={{ color: "#d9b3b3", fontSize: 14, textAlign: "center" }}>{this.state.error.message}</Text>
          <Text style={{ color: "#8a6a6a", fontSize: 12, marginTop: 16 }}>{t("retrying")}</Text>
        </View>
      );
    }
    return this.props.children;
  }
}

export function MiniApp({ code, hash, onError }: { code: string; hash: string; onError: (e: Error) => void }) {
  // Every mini app (and every reload) starts clean: no sounds, listeners, handles or views
  // left by the previous one. The cleanup happens in an effect, not during render: React
  // first runs all the cleanups of the old mini app, then the effects of the new one. So the
  // old cleanups still find their handles, and the reset comes after them.
  const [ready, setReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = () => setAttempt((x) => x + 1);
  useEffect(() => { resetMiniapp(true); setReady(true); }, []);
  const outcome = useMemo(() => {
    if (!ready) return null;
    try {
      return { C: evaluate(code), error: null };
    } catch (e: any) {
      return { C: null, error: e as Error };
    }
  }, [hash, ready, attempt]);
  if (!outcome) return null;
  if (!outcome.C) {
    return <Boundary boundaryKey={hash} onError={onError} retry={retry}><Throw error={outcome.error!} /></Boundary>;
  }
  const C = outcome.C;
  return (
    <Boundary boundaryKey={hash} onError={onError} retry={retry}>
      <C key={attempt} />
    </Boundary>
  );
}

function Throw({ error }: { error: Error }): ReactNode {
  throw error;
}
