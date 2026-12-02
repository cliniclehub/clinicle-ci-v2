// The desktop bundle served from OMB_STATIC_DIR: content types, cache rules and the SPA fallback.
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { extname, join } from "node:path";

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  // A module worker (pdf.js's) is refused under nosniff unless it comes as JavaScript.
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

/** Never framed (a hidden frame could act on a pair or sign-in page unseen), and no Referer. */
// App frames are srcdoc iframes with inline helper scripts, and a srcdoc document inherits this policy whatever its sandbox:
// a script-src, base-uri, form-action or object-src here would also bind every app page.
const PAGE_HEADERS = {
  "content-security-policy": "frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
} as const;
const FILE_HEADERS = { "x-content-type-options": "nosniff" } as const;

/** Pages with an entry of their own: the app, and the desktop window's rail of places. */
const PAGES: Record<string, string> = { "/": "/index.html", "/rail": "/rail.html" };

/** Public by design: the same bundle anyone can download, with no secrets, and /pair must load before a session exists. */
export function serveStatic(res: ServerResponse, path: string, staticDir: string | null): boolean {
  if (!staticDir) return false;
  const safe = PAGES[path] ?? path.replace(/\.\./g, "");
  const file = join(staticDir, safe);
  try {
    const data = readFileSync(file);
    const type = MIME[extname(file)] ?? "application/octet-stream";
    // Vite content-hashes every file under /assets/, so those URLs are immutable while public/ has no assets/ dir.
    const cache = type === "text/html" ? "no-cache" : safe.startsWith("/assets/") ? "public, max-age=31536000, immutable" : null;
    res.writeHead(200, { "content-type": type, ...FILE_HEADERS, ...(type === "text/html" ? PAGE_HEADERS : {}), ...(cache ? { "cache-control": cache } : {}) });
    res.end(data);
    return true;
  } catch {
      // SPA fallback, never immutable: a missing chunk answered with the page must not stay cached under the chunk's URL.
    try {
      const data = readFileSync(join(staticDir, "index.html"));
      res.writeHead(200, { "content-type": "text/html", "cache-control": "no-cache", ...FILE_HEADERS, ...PAGE_HEADERS });
      res.end(data);
      return true;
    } catch {
      return false;
    }
  }
}
