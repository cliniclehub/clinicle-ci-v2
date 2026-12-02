// Signing in with Google or Microsoft: the OpenID Connect authorization code flow with PKCE, all on this server. A browser
// only ever carries the provider's one-time code back here; the token exchange and the ID token check happen server side.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";

import { allowedScopes, type SignInAllowList } from "./account-signin.ts";
import { oauthProvider, type OAuthProvider, type OAuthProviderId } from "./oauth-providers.ts";
import type { Scope } from "./sessions.ts";

export type { OAuthProviderId } from "./oauth-providers.ts";

export const OAUTH_PENDING_TTL_MS = 10 * 60_000;
export const OAUTH_MAX_PENDING = 1_000;
const PROVIDER_TIMEOUT_MS = 10_000;
const CLOCK_TOLERANCE_SECONDS = 60;
const JWKS_TTL_MS = 60 * 60_000;
const JWKS_REFETCH_AFTER_MS = 60_000;

export type OAuthFailureCode = "oauth.notSetUp" | "oauth.cancelled" | "oauth.expired" | "oauth.failed" | "oauth.unverified" | "oauth.notAllowed";
export type OAuthFailure = { ok: false; code: OAuthFailureCode };
export type OAuthStart = { ok: true; location: string; binder: string } | { ok: false; code: "oauth.notSetUp" };
export type OAuthFinish = { ok: true; userId: string; email: string; scopes: Scope[] } | OAuthFailure;

export interface OAuthSignIn {
  configured(provider: OAuthProviderId): boolean;
  /** `binder`: the value for this browser's short-lived cookie; the callback needs it with the state. */
  start(provider: OAuthProviderId, redirectUri: string): OAuthStart;
  finish(provider: OAuthProviderId, input: { params: URLSearchParams; binder: string | undefined; redirectUri: string }): Promise<OAuthFinish>;
}

interface Pending {
  provider: OAuthProviderId;
  binderHash: Buffer;
  verifier: string;
  nonce: string;
  redirectUri: string;
  expiresAt: number;
}

const random = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest();
const fail = (code: OAuthFailureCode): OAuthFailure => ({ ok: false, code });

export function createOAuthSignIn(options: {
  allow: () => SignInAllowList;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Who an address is, when the server says (people.db before the lists); else the allow-list. */
  scopes?: (email: string) => Scope[] | null;
}): OAuthSignIn {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const pending = new Map<string, Pending>();
  const keySets = new Map<OAuthProviderId, { fetchedAt: number; keys: ReturnType<typeof createLocalJWKSet> }>();

  const prune = () => {
    const at = now();
    for (const [state, entry] of pending) if (entry.expiresAt <= at) pending.delete(state);
    while (pending.size >= OAUTH_MAX_PENDING) pending.delete(pending.keys().next().value!);
  };

  const keySet = async (provider: OAuthProvider, refresh: boolean) => {
    const cached = keySets.get(provider.id);
    const age = cached ? now() - cached.fetchedAt : Infinity;
    if (cached && age < JWKS_TTL_MS && !(refresh && age >= JWKS_REFETCH_AFTER_MS)) return cached.keys;
    const res = await fetchImpl(provider.jwksUrl, { signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS), headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`the provider's signing keys answered ${res.status}`);
    const body: unknown = await res.json();
    if (!body || typeof body !== "object" || !Array.isArray((body as { keys?: unknown }).keys)) throw new Error("the provider's signing keys are malformed");
    const keys = createLocalJWKSet(body as JSONWebKeySet);
    keySets.set(provider.id, { fetchedAt: now(), keys });
    return keys;
  };

  const verifyIdToken = async (provider: OAuthProvider, idToken: string): Promise<JWTPayload> => {
    const check = async (refresh: boolean) => (await jwtVerify(idToken, await keySet(provider, refresh), {
      algorithms: ["RS256"],
      issuer: provider.issuers,
      audience: provider.clientId,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      currentDate: new Date(now()),
      requiredClaims: ["exp", "iat"],
    })).payload;
    try {
      return await check(false);
    } catch (error) {
      // A provider rotates its keys: one fresh fetch, at most once a minute.
      if ((error as { code?: string }).code !== "ERR_JWKS_NO_MATCHING_KEY") throw error;
      return check(true);
    }
  };

  const exchange = async (provider: OAuthProvider, code: string, entry: Pending): Promise<string | null> => {
    const res = await fetchImpl(provider.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code", code, redirect_uri: entry.redirectUri,
        client_id: provider.clientId, client_secret: provider.clientSecret, code_verifier: entry.verifier,
      }).toString(),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn(`${provider.id} sign-in: the token endpoint answered ${res.status}`);
      return null;
    }
    const body: unknown = await res.json().catch(() => null);
    const idToken = body && typeof body === "object" ? (body as { id_token?: unknown }).id_token : undefined;
    return typeof idToken === "string" && idToken ? idToken : null;
  };

  const takePending = (provider: OAuthProviderId, state: string, binder: string | undefined, redirectUri: string): Pending | null => {
    const entry = state ? pending.get(state) : undefined;
    if (!entry) return null;
    pending.delete(state);
    if (entry.expiresAt <= now() || entry.provider !== provider || entry.redirectUri !== redirectUri || !binder) return null;
    return timingSafeEqual(digest(binder), entry.binderHash) ? entry : null;
  };

  return {
    configured: (id) => oauthProvider(id, env) !== null,
    start(id, redirectUri) {
      const provider = oauthProvider(id, env);
      if (!provider) return fail("oauth.notSetUp") as { ok: false; code: "oauth.notSetUp" };
      prune();
      const state = random(), binder = random(), verifier = random(), nonce = random();
      pending.set(state, { provider: id, binderHash: digest(binder), verifier, nonce, redirectUri, expiresAt: now() + OAUTH_PENDING_TTL_MS });
      const location = new URL(provider.authorizeUrl);
      const query = {
        response_type: "code", client_id: provider.clientId, redirect_uri: redirectUri, scope: provider.scope, state, nonce,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
        ...provider.extraAuthorizeParams,
      };
      for (const [name, value] of Object.entries(query)) location.searchParams.set(name, value);
      return { ok: true, location: location.toString(), binder };
    },
    async finish(id, input) {
      const state = input.params.get("state") ?? "";
      const providerError = input.params.get("error");
      if (providerError !== null) {
        if (state) pending.delete(state);
        return fail(providerError === "access_denied" ? "oauth.cancelled" : "oauth.failed");
      }
      const entry = takePending(id, state, input.binder, input.redirectUri);
      if (!entry) return fail("oauth.expired");
      const provider = oauthProvider(id, env);
      if (!provider) return fail("oauth.notSetUp");
      const code = input.params.get("code");
      if (!code) return fail("oauth.failed");
      let claims: JWTPayload;
      try {
        const idToken = await exchange(provider, code, entry);
        if (!idToken) return fail("oauth.failed");
        claims = await verifyIdToken(provider, idToken);
      } catch (error) {
        console.warn(`${provider.id} sign-in could not be confirmed (${(error as { code?: string }).code ?? (error instanceof Error ? error.name : "error")})`);
        return fail("oauth.failed");
      }
      if (claims.nonce !== entry.nonce) return fail("oauth.failed");
      const identity = provider.identity(claims);
      if (!identity.ok) return fail(identity.code);
      const email = identity.email.trim().toLowerCase();
      const scopes = options.scopes ? options.scopes(email) : allowedScopes(email, options.allow());
      if (!scopes) return fail("oauth.notAllowed");
      return { ok: true, userId: `${id}:${identity.subject}`, email, scopes };
    },
  };
}
