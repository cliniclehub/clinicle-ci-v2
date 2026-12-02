// Google and Microsoft as OpenID Connect providers for signing in to this server. Each is configured only when every
// one of its OMB_SIGNIN_* values is present.
import type { JWTPayload } from "jose";

export const OAUTH_PROVIDERS = ["google", "microsoft"] as const;
export type OAuthProviderId = (typeof OAUTH_PROVIDERS)[number];

export function isOAuthProvider(value: string): value is OAuthProviderId {
  return (OAUTH_PROVIDERS as readonly string[]).includes(value);
}

export const OAUTH_PROVIDER_NAMES: Record<OAuthProviderId, string> = { google: "Google", microsoft: "Microsoft" };

export type IdentityResult = { ok: true; subject: string; email: string } | { ok: false; code: "oauth.failed" | "oauth.unverified" };

export interface OAuthProvider {
  id: OAuthProviderId;
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  jwksUrl: string;
  issuers: string[];
  scope: string;
  extraAuthorizeParams: Record<string, string>;
  /** Who the verified ID token names: a stable subject for the session's user id, and the address the sign-in list
   * decides on. */
  identity(claims: JWTPayload): IdentityResult;
}

const TENANT_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const value = (env: NodeJS.ProcessEnv, name: string): string => env[name]?.trim() ?? "";
const text = (claim: unknown): string => (typeof claim === "string" ? claim : "");

function google(env: NodeJS.ProcessEnv): OAuthProvider | null {
  const clientId = value(env, "OMB_SIGNIN_GOOGLE_CLIENT_ID");
  const clientSecret = value(env, "OMB_SIGNIN_GOOGLE_CLIENT_SECRET");
  if (!clientId || !clientSecret) return null;
  return {
    id: "google", clientId, clientSecret,
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    jwksUrl: "https://www.googleapis.com/oauth2/v3/certs",
    issuers: ["https://accounts.google.com", "accounts.google.com"],
    scope: "openid email",
    extraAuthorizeParams: {},
    identity(claims) {
      if (claims.email_verified !== true) return { ok: false, code: "oauth.unverified" };
      const subject = text(claims.sub);
      const email = text(claims.email);
      return subject && EMAIL.test(email) ? { ok: true, subject, email } : { ok: false, code: "oauth.failed" };
    },
  };
}

/** Single tenant only: Microsoft does not verify the `email` claim across tenants, so a multi-tenant app could be handed
 * any address. */
function microsoft(env: NodeJS.ProcessEnv): OAuthProvider | null {
  const clientId = value(env, "OMB_SIGNIN_MICROSOFT_CLIENT_ID");
  const clientSecret = value(env, "OMB_SIGNIN_MICROSOFT_CLIENT_SECRET");
  const tenant = value(env, "OMB_SIGNIN_MICROSOFT_TENANT").toLowerCase();
  if (!clientId || !clientSecret || !TENANT_GUID.test(tenant)) return null;
  const base = `https://login.microsoftonline.com/${tenant}`;
  return {
    id: "microsoft", clientId, clientSecret,
    authorizeUrl: `${base}/oauth2/v2.0/authorize`,
    tokenUrl: `${base}/oauth2/v2.0/token`,
    jwksUrl: `${base}/discovery/v2.0/keys`,
    issuers: [`${base}/v2.0`],
    scope: "openid profile email",
    extraAuthorizeParams: { response_mode: "query" },
    identity(claims) {
      if (text(claims.tid).toLowerCase() !== tenant) return { ok: false, code: "oauth.failed" };
      const oid = text(claims.oid);
      if (!oid) return { ok: false, code: "oauth.failed" };
      if (claims.xms_edov === false) return { ok: false, code: "oauth.unverified" };
      const preferred = text(claims.preferred_username);
      const email = text(claims.email) || (EMAIL.test(preferred) ? preferred : "");
      return EMAIL.test(email) ? { ok: true, subject: `${tenant}:${oid}`, email } : { ok: false, code: "oauth.failed" };
    },
  };
}

export function oauthProvider(id: OAuthProviderId, env: NodeJS.ProcessEnv): OAuthProvider | null {
  return id === "google" ? google(env) : microsoft(env);
}
