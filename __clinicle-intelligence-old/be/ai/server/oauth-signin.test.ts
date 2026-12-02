import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { beforeAll, describe, expect, it } from "vitest";

import { createOAuthSignIn, type OAuthProviderId } from "./oauth-signin.ts";

const TENANT = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";
const ENV = {
  OMB_SIGNIN_GOOGLE_CLIENT_ID: "google-client",
  OMB_SIGNIN_GOOGLE_CLIENT_SECRET: "google-secret",
  OMB_SIGNIN_MICROSOFT_CLIENT_ID: "ms-client",
  OMB_SIGNIN_MICROSOFT_CLIENT_SECRET: "ms-secret",
  OMB_SIGNIN_MICROSOFT_TENANT: TENANT,
};
const REDIRECT = (provider: OAuthProviderId) => `https://maus.example.test/api/auth/oauth/${provider}/callback`;
const ALLOW = { admins: ["her@example.test"], members: ["@team.test"] };
const JWKS_URL = { google: "https://www.googleapis.com/oauth2/v3/certs", microsoft: `https://login.microsoftonline.com/${TENANT}/discovery/v2.0/keys` };
const TOKEN_URL = { google: "https://oauth2.googleapis.com/token", microsoft: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token` };

let privateKey: CryptoKey;
let otherKey: CryptoKey;
let psKey: CryptoKey;
let jwks: { keys: unknown[] };

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  otherKey = (await generateKeyPair("RS256")).privateKey;
  const ps = await generateKeyPair("PS256");
  psKey = ps.privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" }, { ...(await exportJWK(ps.publicKey)), kid: "k2", use: "sig" }] };
});

const NOW = 1_800_000_000_000;

function claimsFor(provider: OAuthProviderId, nonce: string): JWTPayload {
  return provider === "google"
    ? { iss: "https://accounts.google.com", aud: "google-client", sub: "g-123", email: "Her@Example.test", email_verified: true, nonce }
    : { iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, aud: "ms-client", tid: TENANT, oid: "o-456", email: "her@example.test", nonce };
}

interface Harness {
  calls: string[];
  forms: URLSearchParams[];
}

function setup(options: {
  claims?: (provider: OAuthProviderId, base: JWTPayload) => JWTPayload;
  key?: () => CryptoKey;
  tokenStatus?: number;
  expiresInSeconds?: number;
  alg?: string;
  kid?: string;
  now?: () => number;
  env?: Record<string, string>;
  scopes?: (email: string) => Array<"admin" | "client"> | null;
} = {}) {
  const harness: Harness = { calls: [], forms: [] };
  const challenges = new Map<string, { nonce: string; challenge: string }>();
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    harness.calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url === JWKS_URL.google || url === JWKS_URL.microsoft) return Response.json(jwks);
    const provider = url === TOKEN_URL.google ? "google" : url === TOKEN_URL.microsoft ? "microsoft" : null;
    if (!provider) return new Response("not found", { status: 404 });
    const form = new URLSearchParams(String(init?.body));
    harness.forms.push(form);
    const pending = challenges.get(form.get("code") ?? "");
    if (options.tokenStatus) return Response.json({ error: "invalid_grant", error_description: "secret provider detail" }, { status: options.tokenStatus });
    if (!pending) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const verifier = form.get("code_verifier") ?? "";
    if (createHash("sha256").update(verifier).digest("base64url") !== pending.challenge) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const base = claimsFor(provider, pending.nonce);
    const claims = options.claims ? options.claims(provider, base) : base;
    const issuedAt = Math.floor((options.now?.() ?? NOW) / 1000);
    const idToken = await new SignJWT(claims)
      .setProtectedHeader({ alg: options.alg ?? "RS256", kid: options.kid ?? "k1" })
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + (options.expiresInSeconds ?? 3600))
      .sign(options.key?.() ?? privateKey);
    return Response.json({ id_token: idToken, access_token: "at", token_type: "Bearer" });
  }) as typeof fetch;
  let clock = NOW;
  const oauth = createOAuthSignIn({ allow: () => ALLOW, env: { ...ENV, ...options.env }, fetchImpl, now: options.now ?? (() => clock), ...(options.scopes ? { scopes: options.scopes } : {}) });
  const begin = (provider: OAuthProviderId) => {
    const started = oauth.start(provider, REDIRECT(provider));
    if (!started.ok) throw new Error(`not started: ${started.code}`);
    const location = new URL(started.location);
    const state = location.searchParams.get("state")!;
    const code = `code-for-${state}`;
    challenges.set(code, { nonce: location.searchParams.get("nonce")!, challenge: location.searchParams.get("code_challenge")! });
    return { location, state, code, binder: started.binder };
  };
  return { oauth, harness, begin, advance: (ms: number) => { clock += ms; } };
}

const params = (entries: Record<string, string>) => new URLSearchParams(entries);

describe("which providers are configured", () => {
  it("needs every value, and a tenant GUID for Microsoft", () => {
    const configured = (env: Record<string, string>) => {
      const oauth = createOAuthSignIn({ allow: () => ALLOW, env });
      return [oauth.configured("google"), oauth.configured("microsoft")];
    };
    expect(configured(ENV)).toEqual([true, true]);
    expect(configured({ ...ENV, OMB_SIGNIN_GOOGLE_CLIENT_SECRET: " " })).toEqual([false, true]);
    for (const tenant of ["common", "organizations", "consumers", "contoso.onmicrosoft.com", ""]) {
      expect(configured({ ...ENV, OMB_SIGNIN_MICROSOFT_TENANT: tenant })).toEqual([true, false]);
    }
    const off = createOAuthSignIn({ allow: () => ALLOW, env: {} });
    expect(off.start("google", REDIRECT("google"))).toEqual({ ok: false, code: "oauth.notSetUp" });
  });
});

describe.each(["google", "microsoft"] as const)("%s sign-in", (provider) => {
  it("sends the browser to the provider with PKCE, state and nonce", () => {
    const { begin } = setup();
    const { location } = begin(provider);
    const expected = provider === "google" ? "https://accounts.google.com/o/oauth2/v2/auth" : `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`;
    expect(`${location.origin}${location.pathname}`).toBe(expected);
    expect(Object.fromEntries(location.searchParams)).toMatchObject({
      response_type: "code",
      client_id: provider === "google" ? "google-client" : "ms-client",
      redirect_uri: REDIRECT(provider),
      scope: provider === "google" ? "openid email" : "openid profile email",
      code_challenge_method: "S256",
    });
    expect(location.searchParams.get("state")).toMatch(/^[\w-]{43}$/);
    expect(location.searchParams.get("nonce")).toMatch(/^[\w-]{43}$/);
    expect(location.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(location.search).not.toContain("secret");
  });

  it("turns a verified, listed address into a session identity", async () => {
    const { oauth, begin, harness } = setup();
    const { state, code, binder } = begin(provider);
    const done = await oauth.finish(provider, { params: params({ state, code }), binder, redirectUri: REDIRECT(provider) });
    expect(done).toEqual({
      ok: true, email: "her@example.test", scopes: ["admin", "client"],
      userId: provider === "google" ? "google:g-123" : `microsoft:${TENANT}:o-456`,
    });
    const form = harness.forms[0]!;
    expect(Object.fromEntries(form)).toMatchObject({ grant_type: "authorization_code", code, redirect_uri: REDIRECT(provider), client_secret: provider === "google" ? "google-secret" : "ms-secret" });
  });

  it("refuses a wrong or reused state, and a missing or wrong browser binding", async () => {
    const { oauth, begin } = setup();
    const first = begin(provider);
    expect(await oauth.finish(provider, { params: params({ state: "nope", code: first.code }), binder: first.binder, redirectUri: REDIRECT(provider) })).toEqual({ ok: false, code: "oauth.expired" });
    expect(await oauth.finish(provider, { params: params({ state: first.state, code: first.code }), binder: undefined, redirectUri: REDIRECT(provider) })).toEqual({ ok: false, code: "oauth.expired" });
    expect(await oauth.finish(provider, { params: params({ state: first.state, code: first.code }), binder: first.binder, redirectUri: REDIRECT(provider) }), "the state was spent").toEqual({ ok: false, code: "oauth.expired" });
    const second = begin(provider);
    expect(await oauth.finish(provider, { params: params({ state: second.state, code: second.code }), binder: "someone-else", redirectUri: REDIRECT(provider) })).toEqual({ ok: false, code: "oauth.expired" });
    const third = begin(provider);
    expect(await oauth.finish(provider, { params: params({ state: third.state, code: third.code }), binder: third.binder, redirectUri: "https://elsewhere.test/cb" })).toEqual({ ok: false, code: "oauth.expired" });
    const fourth = begin(provider);
    const other = provider === "google" ? "microsoft" : "google";
    expect(await oauth.finish(other, { params: params({ state: fourth.state, code: fourth.code }), binder: fourth.binder, redirectUri: REDIRECT(other) })).toEqual({ ok: false, code: "oauth.expired" });
  });

  it("forgets a sign-in after ten minutes", async () => {
    const { oauth, begin, advance } = setup();
    const { state, code, binder } = begin(provider);
    advance(10 * 60_000 + 1);
    expect(await oauth.finish(provider, { params: params({ state, code }), binder, redirectUri: REDIRECT(provider) })).toEqual({ ok: false, code: "oauth.expired" });
  });

  it("maps access_denied to cancelled and any other provider error to failed", async () => {
    const { oauth, begin } = setup();
    const one = begin(provider);
    expect(await oauth.finish(provider, { params: params({ state: one.state, error: "access_denied", error_description: "user said no" }), binder: one.binder, redirectUri: REDIRECT(provider) })).toEqual({ ok: false, code: "oauth.cancelled" });
    const two = begin(provider);
    expect(await oauth.finish(provider, { params: params({ state: two.state, error: "server_error" }), binder: two.binder, redirectUri: REDIRECT(provider) })).toEqual({ ok: false, code: "oauth.failed" });
  });

  it.each([
    ["a nonce mismatch", (base: JWTPayload) => ({ ...base, nonce: "other" })],
    ["a wrong issuer", (base: JWTPayload) => ({ ...base, iss: "https://evil.example" })],
    ["a wrong audience", (base: JWTPayload) => ({ ...base, aud: "someone-else" })],
  ])("refuses %s", async (_name, change) => {
    const { oauth, begin } = setup({ claims: (_p, base) => change(base) });
    const { state, code, binder } = begin(provider);
    expect(await oauth.finish(provider, { params: params({ state, code }), binder, redirectUri: REDIRECT(provider) })).toEqual({ ok: false, code: "oauth.failed" });
  });

  it("refuses an expired token, one signed by another key, and the token endpoint's failure", async () => {
    for (const options of [{ expiresInSeconds: -600 }, { key: () => otherKey }, { tokenStatus: 400 }, { tokenStatus: 503 }]) {
      const { oauth, begin } = setup(options);
      const { state, code, binder } = begin(provider);
      const done = await oauth.finish(provider, { params: params({ state, code }), binder, redirectUri: REDIRECT(provider) });
      expect([JSON.stringify(options), done]).toEqual([JSON.stringify(options), { ok: false, code: "oauth.failed" }]);
    }
  });

  it("refuses an address that is not on the sign-in list", async () => {
    const { oauth, begin } = setup({ claims: (_p, base) => ({ ...base, email: "stranger@example.test" }) });
    const { state, code, binder } = begin(provider);
    expect(await oauth.finish(provider, { params: params({ state, code }), binder, redirectUri: REDIRECT(provider) })).toEqual({ ok: false, code: "oauth.notAllowed" });
  });

  it("asks the server who the address is when it says (a person's row before the sign-in list)", async () => {
    const staff = setup({ scopes: (email) => (email === "her@example.test" ? ["client"] : null) });
    const first = staff.begin(provider);
    expect(await staff.oauth.finish(provider, { params: params({ state: first.state, code: first.code }), binder: first.binder, redirectUri: REDIRECT(provider) })).toMatchObject({ ok: true, scopes: ["client"] });
    const nobody = setup({ scopes: () => null });
    const second = nobody.begin(provider);
    expect(await nobody.oauth.finish(provider, { params: params({ state: second.state, code: second.code }), binder: second.binder, redirectUri: REDIRECT(provider) })).toEqual({ ok: false, code: "oauth.notAllowed" });
  });
});

describe("provider-specific checks", () => {
  const finishWith = async (provider: OAuthProviderId, change: (base: JWTPayload) => JWTPayload) => {
    const { oauth, begin } = setup({ claims: (_p, base) => change(base) });
    const { state, code, binder } = begin(provider);
    return oauth.finish(provider, { params: params({ state, code }), binder, redirectUri: REDIRECT(provider) });
  };

  it("accepts Google's bare issuer and refuses an unverified address", async () => {
    expect(await finishWith("google", (base) => ({ ...base, iss: "accounts.google.com" }))).toMatchObject({ ok: true });
    expect(await finishWith("google", (base) => ({ ...base, email_verified: false }))).toEqual({ ok: false, code: "oauth.unverified" });
    expect(await finishWith("google", ({ email_verified: _verified, ...base }) => base)).toEqual({ ok: false, code: "oauth.unverified" });
  });

  it("holds Microsoft to the one tenant, a verified domain and an object id", async () => {
    expect(await finishWith("microsoft", (base) => ({ ...base, tid: "11111111-2222-4333-8444-555555555555" }))).toEqual({ ok: false, code: "oauth.failed" });
    expect(await finishWith("microsoft", (base) => ({ ...base, xms_edov: false }))).toEqual({ ok: false, code: "oauth.unverified" });
    expect(await finishWith("microsoft", ({ oid: _oid, ...base }) => base)).toEqual({ ok: false, code: "oauth.failed" });
    expect(await finishWith("microsoft", ({ email: _email, ...base }) => ({ ...base, preferred_username: "someone@team.test" }))).toMatchObject({ ok: true, email: "someone@team.test", scopes: ["client"] });
    expect(await finishWith("microsoft", ({ email: _email, ...base }) => ({ ...base, preferred_username: "not-an-address" }))).toEqual({ ok: false, code: "oauth.failed" });
  });

  it("accepts only RS256", async () => {
    const { oauth, begin } = setup({ alg: "PS256", kid: "k2", key: () => psKey });
    const { state, code, binder } = begin("google");
    expect(await oauth.finish("google", { params: params({ state, code }), binder, redirectUri: REDIRECT("google") })).toEqual({ ok: false, code: "oauth.failed" });
  });
});

describe("pending sign-ins", () => {
  it("are capped in number", async () => {
    const { oauth } = setup();
    const first = oauth.start("google", REDIRECT("google"));
    for (let i = 0; i < 1_000; i += 1) oauth.start("google", REDIRECT("google"));
    if (!first.ok) throw new Error("not started");
    const state = new URL(first.location).searchParams.get("state")!;
    expect(await oauth.finish("google", { params: params({ state, code: "x" }), binder: first.binder, redirectUri: REDIRECT("google") })).toEqual({ ok: false, code: "oauth.expired" });
  });
});
