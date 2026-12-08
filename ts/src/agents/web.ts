// Serves the Arqen Agents web page (src/agents/web/) from the agents server. Only the files listed below can ever be
// served (no paths are built from the request), so path tricks like "/../" or encoded slashes simply don't match.
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("./web/", import.meta.url));

/** Content Security Policy: our own files only; the page talks only to this server. Wallet icons are data: URLs. */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

interface WebFile {
  file: string;
  type: string;
  cache: string;
}
const HTML: WebFile = { file: "index.html", type: "text/html; charset=utf-8", cache: "no-store" };
const FILES: ReadonlyMap<string, WebFile> = new Map([
  ["/", HTML],
  ["/index.html", HTML],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8", cache: "no-cache" }],
  ["/app.css", { file: "app.css", type: "text/css; charset=utf-8", cache: "no-cache" }],
  ["/logo.svg", { file: "logo.svg", type: "image/svg+xml", cache: "public, max-age=86400" }],
]);
export const WEB_PATHS: readonly string[] = [...FILES.keys()];

const cache = new Map<string, Buffer>();
const body = (file: string) => {
  let b = cache.get(file);
  if (!b) {
    b = readFileSync(DIR + file);
    cache.set(file, b);
  }
  return b;
};

/** Writes the page or one of its files and returns true; returns false (writes nothing) for any other path. */
export function serveWeb(pathname: string, res: ServerResponse): boolean {
  const f = FILES.get(pathname);
  if (!f) return false;
  const b = body(f.file);
  res.writeHead(200, {
    "content-type": f.type,
    "content-length": String(b.length),
    "cache-control": f.cache,
    "content-security-policy": CSP,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "cross-origin-opener-policy": "same-origin",
  });
  res.end(b);
  return true;
}
