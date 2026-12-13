// Compiling a mini app on the server, for whoever writes it from an MCP client
// (deploy_miniapp). Same rules as the command line (tools/mosaipy.mjs, EXTERNALS and build
// options): a single file, CommonJS, ES2016, and only the modules the APK provides are left
// out of the bundle.
//
// The source comes from outside: no import may read server files. Every path that is not
// in EXTERNALS is refused before esbuild could look for it on disk.

import { readFileSync, readdirSync } from "node:fs";
import { fork } from "node:child_process";

// Keep identical to EXTERNALS in tools/mosaipy.mjs: it is the contract with the APK.

// The worker runs code that comes from accounts (esbuild plugins are not allowed, but it is
// still the least trusted process): it gets the environment without the server's settings
// and secrets (SMTP password, API keys).
export function workerEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!/^MOSAIPY_|SECRET|PASS|TOKEN|KEY|RESEND|SMTP/i.test(k)) out[k] = v;
  return out;
}
export const EXTERNALS = [
  "react", "react/jsx-runtime", "react-native",
  "mosaipy", "mosaipy/native", "expo-location", "expo-battery", "expo-device", "react-native-webview",
];
const MAX_SOURCE = 1024 * 1024;
const MAX_DEPTH = 400;
const TIMEOUT_MS = 8_000;
// Real memory (RSS) of the compile process and of esbuild together: past this, killed. The
// limits on the source (nesting, chains) can't foresee every input; this one doesn't depend
// on the input. Read from /proc (Linux, the container); elsewhere only the time limit holds.
const MAX_RSS_BYTES = 320 * 1024 * 1024;
// Compile time each account may use per hour: two accounts compiling heavy sources
// back to back can't keep the slots busy for everyone else.
const SECONDS_PER_HOUR = 60;
// Few at a time: one compile can take hundreds of MB inside esbuild.
const MAX_PARALLEL = 2;

/** How deeply the source is nested, counting brackets (linear; strings included, never mind). */
function nestingDepth(s) {
  let d = 0, max = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 40 || c === 91 || c === 123) { if (++d > max) max = d; }
    else if ((c === 41 || c === 93 || c === 125) && d > 0) d--;
  }
  return max;
}

/** RSS in bytes of a process and all its descendants (Linux /proc); null where unknown. */
function treeRss(root) {
  try {
    const parent = new Map();
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const stat = readFileSync(`/proc/${d}/stat`, "utf8");
        parent.set(Number(d), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
      } catch {}
    }
    const tree = new Set([root]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [pid, pp] of parent) if (tree.has(pp) && !tree.has(pid)) { tree.add(pid); grew = true; }
    }
    let total = 0;
    for (const pid of tree) {
      try { total += Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] || 0) * 1024; } catch {}
    }
    return total;
  } catch {
    return null;
  }
}

/** Kills a process and its descendants (esbuild's own process included). */
function killTree(root) {
  try {
    const kids = [];
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const stat = readFileSync(`/proc/${d}/stat`, "utf8");
        if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === root) kids.push(Number(d));
      } catch {}
    }
    for (const k of kids) killTree(k);
  } catch {}
  try { process.kill(root, "SIGKILL"); } catch {}
}

/** Compiles in a separate process with a time limit: a crash or a hang stays there. */
function inChildProcess(source) {
  return new Promise((resolve, reject) => {
    const child = fork(new URL("./compile-worker.mjs", import.meta.url), [], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: ["--max-old-space-size=256"],
      // esbuild is a separate (Go) program: Node's limit doesn't reach it. A soft cap for its
      // heap; the hard one is the container's memory limit.
      env: { ...workerEnv(), GOMEMLIMIT: "384MiB" },
    });
    let done = false;
    const finish = (f) => { if (!done) { done = true; clearTimeout(timer); clearInterval(watch); killTree(child.pid); try { child.kill("SIGKILL"); } catch {} f(); } };
    const timer = setTimeout(() => finish(() => reject(userError("compile took too long"))), TIMEOUT_MS);
    const watch = setInterval(() => {
      const rss = treeRss(child.pid);
      if (rss != null && rss > MAX_RSS_BYTES) finish(() => reject(userError("compile used too much memory")));
    }, 100);
    child.once("message", (r) => finish(() => (r.code !== undefined ? resolve(r.code) : reject(userError(r.error || "compile error")))));
    child.once("exit", () => finish(() => reject(userError("compile error"))));
    child.once("error", () => finish(() => reject(userError("compile error"))));
    child.send(source);
  });
}

// No "bundle": esbuild opens no file. Only the source is transformed (TSX -> CommonJS
// ES2016), then the remaining require() calls are checked: fixed names only, and only among
// EXTERNALS. A computed require (require("x" + n)) or an import() is refused. A mini app is
// a single file, so it loses nothing compared to the command line.
let running = 0;
// One compile at a time per account: the slots are shared by the whole server, and one
// account must not be able to hold all of them.
const busy = new Set();
// Compile milliseconds used per account in the current hour.
const spent = new Map();
setInterval(() => spent.clear(), 3600_000).unref();
export async function compileMiniapp(source, owner = null) {
  if (!source.trim()) throw userError("empty source");
  if (source.length > MAX_SOURCE) throw userError("source too large (max 1 MB)");
  if (owner && busy.has(owner)) throw userError("another compile of yours is still running, try again in a moment");
  if (owner && (spent.get(owner) || 0) > SECONDS_PER_HOUR * 1000) throw userError("too much compiling this hour, try again later");
  if (running >= MAX_PARALLEL) throw userError("the server is busy compiling, try again in a moment");
  running++;
  if (owner) busy.add(owner);
  const started = Date.now();
  try {
    if (nestingDepth(source) > MAX_DEPTH) throw userError(`code nested too deeply (max ${MAX_DEPTH} levels)`);
    // The other nesting checks (operator chains, JSX) run in the child process, under its
    // time limit: whatever they cost, they can't hold up the server.
    const code = await inChildProcess(source);
    checkRequires(code);
    if (!/module\.exports|exports\.default|__export\(/.test(code)) throw userError("the mini app must have an export default component");
    return code;
  } finally {
    running--;
    if (owner) { busy.delete(owner); spent.set(owner, (spent.get(owner) || 0) + Date.now() - started); }
  }
}

/**
 * The require() and import() calls of the compiled code, in linear time: the word is found
 * with indexOf and only a short piece after it is looked at (no regular expression that
 * backtracks over attacker-chosen text). A "require(" inside a string is refused too: rare,
 * and the error says why.
 */
function checkRequires(code) {
  const ident = /[\w$]/;
  for (const word of ["import(", "import ("]) {
    let i = code.indexOf(word);
    while (i >= 0) {
      if (i === 0 || !ident.test(code[i - 1])) throw userError("dynamic import() is not available in a mini app");
      i = code.indexOf(word, i + 1);
    }
  }
  let i = code.indexOf("require");
  while (i >= 0) {
    const before = i === 0 ? "" : code[i - 1];
    if (!ident.test(before) && before !== ".") {
      const after = code.slice(i + 7, i + 7 + 140);
      const isCall = /^\s{0,8}\(/.test(after);
      if (isCall) {
        const m = /^\s{0,8}\(\s{0,8}(["'`])([\w@/.-]{1,100})\1\s{0,8}\)/.exec(after);
        if (!m) throw userError("require() must name a module directly: a mini app can import only " + EXTERNALS.join(", "));
        if (!EXTERNALS.includes(m[2])) throw userError(`import "${m[2]}" is not available: a mini app can import only ${EXTERNALS.join(", ")}`);
      }
    }
    i = code.indexOf("require", i + 7);
  }
}
/** An error whose message is safe and useful to show to the caller. */
const userError = (m) => Object.assign(new Error(m), { userFacing: true });

let docs = null;
/** The declarations of the `mosaipy` module (copy of miniapps/mosaipy.d.ts in static/). */
export function miniappDocs() {
  if (docs === null) {
    try {
      docs = readFileSync(new URL("../static/mosaipy.d.ts", import.meta.url), "utf8");
    } catch {
      docs = "Documentation not available on this server.";
    }
  }
  return docs;
}
