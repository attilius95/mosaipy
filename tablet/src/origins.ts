// Which pages a mini app's WebView may open (see SafeWebView in modules.ts). On its own
// file so that it can be tested (test/tablet/origins.test.mjs).

// The origins are compared as origins, not as text: scheme, host and port, read from the URL.
// An address with "user@" in it is refused (https://example.com:x@evil.com/ is evil.com), and
// "*.example.com" matches example.com and its subdomains only.
type Origin = { scheme: string; host: string; port: string };
export function originOf(url: string): Origin | null {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(url);
  // "@" (user:password@host), "\\" (which browsers read as "/") and "%" (an escaped
  // character) have no place in a plain host: such an address is refused outright.
  if (!m || /[@\\%]/.test(m[2])) return null;
  // Only what a host is made of: letters, digits, dots and dashes, or an IPv6 in brackets.
  const h = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d+))?$/i.exec(m[2]);
  return h ? { scheme: m[1].toLowerCase(), host: h[1].toLowerCase(), port: h[2] || "" } : null;
}
const DEFAULT_PORT: Record<string, string> = { http: "80", https: "443", ws: "80", wss: "443" };
export function originMatcher(pattern: string): (url: string) => boolean {
  const p = pattern.trim().toLowerCase();
  if (p === "*") return () => true;
  if (p === "about:blank") return (u) => u === "about:blank";
  if (/^(data|blob|about):\*?$/.test(p)) return (u) => u.toLowerCase().startsWith(p.replace(/\*$/, ""));
  const m = /^([a-z][a-z0-9+.-]*):\/\/(\[[^\]]+\]|[^:/]+)(?::(\d+|\*))?\/?\*?$/.exec(p);
  if (!m) return () => false;
  const [, scheme, host, port] = m;
  return (url) => {
    const o = originOf(url);
    if (!o || o.scheme !== scheme) return false;
    // No port in the pattern: the scheme's own (https://camera.lan is not https://camera.lan:8443),
    // like the WebView's own originWhitelist. Any host ("https://*") keeps any port.
    if (port && port !== "*" && o.port !== port) return false;
    if (host === "*") return true;
    if (!port && o.port && o.port !== DEFAULT_PORT[scheme]) return false;
    if (host.startsWith("*.")) return o.host === host.slice(2) || o.host.endsWith(host.slice(1));
    return o.host === host;
  };
}
