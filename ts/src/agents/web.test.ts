import { test } from "node:test";
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { CSP, serveWeb, WEB_PATHS } from "./web";

interface Captured {
  status?: number;
  headers: Record<string, string>;
  body?: Buffer;
}
const fakeRes = () => {
  const c: Captured = { headers: {} };
  const res = {
    writeHead(status: number, headers: Record<string, string>) {
      c.status = status;
      c.headers = headers;
      return res;
    },
    end(b?: Buffer) {
      c.body = b;
    },
  };
  return { res: res as unknown as ServerResponse, c };
};

test("serves the page with a strict CSP and no caching", () => {
  const { res, c } = fakeRes();
  assert.equal(serveWeb("/", res), true);
  assert.equal(c.status, 200);
  assert.match(c.headers["content-type"]!, /^text\/html/);
  assert.equal(c.headers["cache-control"], "no-store");
  assert.equal(c.headers["content-security-policy"], CSP);
  assert.match(CSP, /connect-src 'self'/);
  assert.match(CSP, /script-src 'self'(;|$)/);
  assert.match(c.body!.toString("utf8"), /^<!doctype html>/i);
});

test("serves each listed file with its type", () => {
  const types: Record<string, RegExp> = { "/app.js": /javascript/, "/app.css": /text\/css/, "/logo.svg": /svg/, "/index.html": /html/ };
  for (const [p, re] of Object.entries(types)) {
    const { res, c } = fakeRes();
    assert.equal(serveWeb(p, res), true, p);
    assert.match(c.headers["content-type"]!, re, p);
    assert.ok(c.body!.length > 0, p);
  }
});

test("refuses traversal, unknown paths and prototype keys (writes nothing)", () => {
  for (const p of ["/../auth.ts", "/..%2fauth.ts", "/web/index.html", "/app.js/../auth.ts", "/nope", "/APP.JS", "/__proto__", "/constructor", "", "/mcp", "/v1/me"]) {
    const { res, c } = fakeRes();
    assert.equal(serveWeb(p, res), false, p);
    assert.equal(c.status, undefined, p);
  }
});

test("everything the page loads is something we serve, from our own origin", () => {
  const { res, c } = fakeRes();
  serveWeb("/", res);
  const html = c.body!.toString("utf8");
  const refs = [...html.matchAll(/\s(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
  assert.ok(refs.length >= 3);
  for (const r of refs) assert.ok(r === "/" || WEB_PATHS.includes(r), `unserved or external reference: ${r}`);
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/, "no inline scripts (CSP blocks them)");
  assert.doesNotMatch(html, /\sstyle="/, "no inline styles (CSP blocks them)");
  assert.doesNotMatch(html, /\son[a-z]+="/, "no inline handlers");
});
