import { createServer, request, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { OAuthFinish, OAuthSignIn } from "../oauth-signin.ts";
import { configureProxyTrust, readProxySecret, resetProxyTrust } from "../proxy-secret.ts";
import { SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { oauthRedirectOrigin, oauthSignInRoute } from "./oauth-sign-in.ts";

let dir: string;
let server: Server;
let port: number;
let sessions: SessionRegistry;
/** What the proxy in front of the server sends, so the address it names is believed (proxy-secret.ts). */
let proxySecret: string;
let cloudHome = false;
let configured = true;
let origin: string | null = "https://maus.example.test";
let finishWith: OAuthFinish = { ok: true, userId: "google:g-1", email: "her@example.test", scopes: ["admin", "client"] };
/** A provider that answers after a while, as a real token exchange does. */
let finishDelayMs = 0;
const seen: Array<{ kind: string; provider: string; redirectUri: string; binder?: string; params?: string }> = [];

const fakeOAuth: OAuthSignIn = {
  configured: () => configured,
  start(provider, redirectUri) {
    seen.push({ kind: "start", provider, redirectUri });
    return configured ? { ok: true, location: `https://idp.example/authorize?state=s1&redirect_uri=${encodeURIComponent(redirectUri)}`, binder: "binder-value" } : { ok: false, code: "oauth.notSetUp" };
  },
  async finish(provider, input) {
    seen.push({ kind: "finish", provider, redirectUri: input.redirectUri, binder: input.binder, params: input.params.toString() });
    if (finishDelayMs) await new Promise((resolve) => setTimeout(resolve, finishDelayMs));
    return finishWith;
  },
};

interface Reply { status: number; headers: Record<string, string | string[] | undefined>; body: string }

function get(path: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, method: "GET", headers: { host: "maus.example.test", "x-forwarded-for": "203.0.113.7", "proxy-authorization": proxySecret, "x-forwarded-proto": "https", "user-agent": "Mozilla/5.0 (Windows) Firefox/120", ...headers } }, (res) => {
      let raw = "";
      res.on("data", (chunk) => (raw += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: raw }));
    });
    req.on("error", reject);
    req.end();
  });
}

const cookies = (reply: Reply): string[] => {
  const raw = reply.headers["set-cookie"];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "omb-oauth-route-"));
  configureProxyTrust(dir, {}, () => {}); proxySecret = readProxySecret(dir)!;
  cloudHome = false;
  configured = true;
  origin = "https://maus.example.test";
  finishWith = { ok: true, userId: "google:g-1", email: "her@example.test", scopes: ["admin", "client"] };
  seen.length = 0;
  finishDelayMs = 0;
  sessions = new SessionRegistry({ file: join(dir, "sessions.json"), emailScopes: (email) => (email === "her@example.test" ? ["admin", "client"] : null) });
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    void oauthSignInRoute({ cloudHome, oauth: fakeOAuth, sessions, cookieName: "omb_session_t", redirectOrigin: () => origin }, req, res, url, req.method ?? "GET")
      .then((handled) => { if (!handled) res.writeHead(404).end(); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  sessions.close();
  await removeTempDir(dir);
  resetProxyTrust();
});

const failure = (reply: Reply, code: string, provider = "google") => {
  expect(reply.status).toBe(302);
  expect(reply.headers.location).toBe(`/pair?signin_error=${code}&provider=${provider}`);
  expect(reply.headers["cache-control"]).toBe("no-store");
  expect(reply.headers["referrer-policy"]).toBe("no-referrer");
};

describe("GET /api/auth/oauth/:provider/start", () => {
  it("sends the browser to the provider and binds the sign-in to it with a short-lived cookie", async () => {
    const reply = await get("/api/auth/oauth/microsoft/start");
    expect(reply.status).toBe(302);
    expect(reply.headers.location).toMatch(/^https:\/\/idp\.example\/authorize/);
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reply.headers["referrer-policy"]).toBe("no-referrer");
    expect(seen[0]).toEqual({ kind: "start", provider: "microsoft", redirectUri: "https://maus.example.test/api/auth/oauth/microsoft/callback" });
    expect(cookies(reply)).toEqual(["omb_session_t_oauth=binder-value; Path=/api/auth/oauth; HttpOnly; SameSite=Lax; Max-Age=600; Secure"]);
  });

  it("says when the provider is not set up, or the server has no address to come back to", async () => {
    configured = false;
    failure(await get("/api/auth/oauth/google/start"), "oauth.notSetUp");
    configured = true;
    origin = null;
    failure(await get("/api/auth/oauth/microsoft/start"), "oauth.notSetUp", "microsoft");
  });

  it("first moves a browser on another address of this server to the one the provider returns to", async () => {
    const reply = await get("/api/auth/oauth/google/start", { host: "127.0.0.1:8799", "x-forwarded-proto": "http" });
    expect([reply.status, reply.headers.location]).toEqual([302, "https://maus.example.test/api/auth/oauth/google/start?hop=1"]);
    const again = await get("/api/auth/oauth/google/start?hop=1", { host: "127.0.0.1:8799", "x-forwarded-proto": "http" });
    expect(again.headers.location).toMatch(/^https:\/\/idp\.example/);
  });

  it("ignores providers it does not know", async () => {
    expect((await get("/api/auth/oauth/github/start")).status).toBe(404);
  });
});

describe("GET /api/auth/oauth/:provider/callback", () => {
  it("signs in with the provider's identity, clears the binding and goes home", async () => {
    const reply = await get("/api/auth/oauth/google/callback?state=s1&code=c1", { cookie: "omb_session_t_oauth=binder-value; other=1" });
    expect(reply.status).toBe(302);
    expect(reply.headers.location).toBe("/");
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(seen[0]).toEqual({ kind: "finish", provider: "google", redirectUri: "https://maus.example.test/api/auth/oauth/google/callback", binder: "binder-value", params: "state=s1&code=c1" });
    const [clear, session] = cookies(reply);
    expect(clear).toBe("omb_session_t_oauth=; Path=/api/auth/oauth; HttpOnly; SameSite=Lax; Max-Age=0; Secure");
    expect(session).toMatch(/^omb_session_t=omb_sess_[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
    const record = sessions.authenticate(session!.split(";")[0]!.split("=")[1]);
    expect(record).toMatchObject({ userId: "google:g-1", email: "her@example.test", scopes: ["admin", "client"], label: "Firefox on Windows" });
  });

  it("puts only the error code and provider in the redirect, and counts real failures toward the lockout", async () => {
    for (const code of ["oauth.cancelled", "oauth.expired"] as const) {
      finishWith = { ok: false, code };
      const reply = await get("/api/auth/oauth/google/callback?error=access_denied&error_description=secret%20text");
      failure(reply, code);
      expect(cookies(reply)[0]).toMatch(/^omb_session_t_oauth=; .*Max-Age=0/);
    }
    for (let i = 0; i < 10; i += 1) {
      finishWith = { ok: false, code: (["oauth.failed", "oauth.unverified", "oauth.notAllowed"] as const)[i % 3]! };
      failure(await get("/api/auth/oauth/microsoft/callback?state=x&code=y"), finishWith.ok ? "" : finishWith.code, "microsoft");
    }
    finishWith = { ok: true, userId: "google:g-1", email: "her@example.test", scopes: ["client"] };
    failure(await get("/api/auth/oauth/google/callback?state=s1&code=c1"), "signIn.tooMany");
    failure(await get("/api/auth/oauth/google/start"), "signIn.tooMany");
    expect((await get("/api/auth/oauth/google/callback?state=s1&code=c1", { "x-forwarded-for": "198.51.100.9" })).headers.location).toBe("/");
  });

  it("counts a burst of failed callbacks as they start: ten are judged, the rest wait (DECISIONS 112)", async () => {
    finishWith = { ok: false, code: "oauth.failed" };
    finishDelayMs = 20;
    const burst = await Promise.all(Array.from({ length: 30 }, () => get("/api/auth/oauth/google/callback?state=x&code=y", { "x-forwarded-for": "198.51.100.50" })));
    const codes = burst.map((reply) => /signin_error=([^&]+)/.exec(String(reply.headers.location))?.[1]);
    expect(codes.filter((code) => code === "oauth.failed")).toHaveLength(10);
    expect(codes.filter((code) => code === "signIn.tooMany")).toHaveLength(20);
  });

  it("a provider sign-in forgives only that person's failures, never those of another source's guesses (DECISIONS 112)", async () => {
    const from = { "x-forwarded-for": "198.51.100.51" };
    finishWith = { ok: false, code: "oauth.notAllowed" };
    for (let i = 0; i < 9; i += 1) failure(await get("/api/auth/oauth/google/callback?state=x&code=y", from), "oauth.notAllowed");
    finishWith = { ok: true, userId: "google:g-1", email: "her@example.test", scopes: ["client"] };
    expect((await get("/api/auth/oauth/google/callback?state=s1&code=c1", from)).headers.location).toBe("/");
    finishWith = { ok: false, code: "oauth.notAllowed" };
    failure(await get("/api/auth/oauth/google/callback?state=x&code=y", from), "oauth.notAllowed");
    failure(await get("/api/auth/oauth/google/callback?state=x&code=y", from), "signIn.tooMany");
  });

  it("refuses on a Cloud home like the email route", async () => {
    cloudHome = true;
    const reply = await get("/api/auth/oauth/google/start");
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toMatchObject({ code: "cloud_personal", errorKey: "serverError.cloud.personal" });
  });
});

describe("the address the provider returns to", () => {
  it("is the configured public address, else this request's own private or loopback one", () => {
    expect(oauthRedirectOrigin("https://maus.example.com", "https://evil.example")).toBe("https://maus.example.com");
    expect(oauthRedirectOrigin("http://maus.example.com", null)).toBeNull();
    expect(oauthRedirectOrigin("http://192.168.1.20:8799", null)).toBe("http://192.168.1.20:8799");
    expect(oauthRedirectOrigin(null, "https://evil.example")).toBeNull();
    expect(oauthRedirectOrigin(null, "http://192.168.1.20:8799")).toBe("http://192.168.1.20:8799");
    expect(oauthRedirectOrigin(null, "http://localhost:8799")).toBe("http://localhost:8799");
    expect(oauthRedirectOrigin(null, "https://box.tail1234.ts.net")).toBe("https://box.tail1234.ts.net");
    expect(oauthRedirectOrigin(null, null)).toBeNull();
  });
});
