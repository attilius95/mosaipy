// The throwaway process that compiles one mini app (see compile.mjs): if esbuild dies (for
// example on source nested beyond reason) this process dies, not the server.
import { transform } from "esbuild";

const MAX_JSX_DEPTH = 300;

/** How deeply JSX tags nest (linear; strings and comments included, never mind). */
function jsxDepth(s) {
  let d = 0, max = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c !== 60) {
      // "/>" closes a tag that opened.
      if (c === 47 && s.charCodeAt(i + 1) === 62 && d > 0) d--;
      continue;
    }
    const n = s.charCodeAt(i + 1);
    if (n === 47) { if (d > 0) d--; } // "</"
    else if ((n >= 65 && n <= 90) || (n >= 97 && n <= 122) || n === 62) { if (++d > max) max = d; } // "<a", "<>"
  }
  return max;
}

const MAX_CHAIN = 300;

/**
 * Long chains that nest without brackets and blow esbuild's stack (and memory): unary
 * operators ("!!!!...", "- - - ..."), arrows ("a => b => c => ..."), ternaries
 * ("a ? b ? c ? ..."). No real mini app has hundreds in a row. One pass, linear: a regular
 * expression for the same thing was polynomial on crafted input.
 */
function longChain(s) {
  let unary = 0, arrows = 0, ternaries = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") continue;
    if (c === "=" && s[i + 1] === ">") {
      if (++arrows >= MAX_CHAIN) return true;
      unary = 0; ternaries = 0; i++;
      continue;
    }
    if (c === "!" || c === "~" || c === "+" || c === "-" || c === "?") {
      if (++unary >= MAX_CHAIN) return true;
      if (c === "?" && ++ternaries >= MAX_CHAIN) return true;
      continue;
    }
    unary = 0;
    // Between arrows: names and parentheses ("a => (b) => c"); between "?": names and dots.
    const word = /[\w$]/.test(c);
    if (!(word || c === "(" || c === ")")) arrows = 0;
    if (!(word || c === ".")) ternaries = 0;
  }
  return false;
}

const tooNested = (source) => jsxDepth(source) > MAX_JSX_DEPTH || longChain(source);

process.once("message", async (source) => {
  try {
    if (tooNested(source)) return process.send({ error: "code nested too deeply" }, () => process.exit(0));
    const r = await transform(source, { loader: "tsx", format: "cjs", platform: "neutral", target: "es2016", jsx: "automatic", minify: true, sourcefile: "index.tsx", logLevel: "silent" });
    process.send({ code: r.code }, () => process.exit(0));
  } catch (e) {
    const lines = (e.errors || []).slice(0, 5).map((x) => `${x.location ? `line ${x.location.line}:${x.location.column} ` : ""}${x.text}`);
    process.send({ error: lines.length ? `compile error:\n${lines.join("\n")}` : "compile error" }, () => process.exit(0));
  }
});
