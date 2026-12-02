import type { IncomingMessage, ServerResponse } from "node:http";

import { isPrivateHost } from "../../shared/private-host.ts";
import { json } from "../harness/http.ts";
import { isOAuthProvider, type OAuthProviderId } from "../oauth-providers.ts";
import { OAUTH_PENDING_TTL_MS, type OAuthFailureCode, type OAuthSignIn } from "../oauth-signin.ts";
import { isLoopbackHost, labelFromUserAgent, parseCookies, requestSource, serializeSessionCookie } from "../request-auth.ts";
import { cookieMaxAgeSeconds, type SessionRegistry } from "../sessions.ts";
import { userError } from "../user-errors.ts";

export const OAUTH_ROUTE_PREFIX = "/api/auth/oauth/";
const ROUTE = /^\/api\/auth\/oauth\/([a-z]+)\/(start|callback)$/;
const BINDER_PATH = "/api/auth/oauth";
const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" } as const;

export interface OAuthSignInRouteDeps {
  cloudHome: boolean;
  oauth: OAuthSignIn;
  sessions: Pick<SessionRegistry, "beginAttempt" | "issue">;
  cookieName: string;
  /** The origin the provider sends the browser back to, the same at start and callback; null when there is none. */
  redirectOrigin(req: IncomingMessage): string | null;
}

/** The configured public address when there is one (https, or http on a private network), else the address this
 * request came to when it is private or loopback: a public Host header anyone can send is never trusted. */
export function oauthRedirectOrigin(configured: string | null, requestOrigin: string | null): string | null {
  const usable = (candidate: string | null, mustBePrivate: boolean): string | null => {
    if (!candidate) return null;
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      return null;
    }
    const near = isPrivateHost(url.hostname) || isLoopbackHost(url.host);
    if (mustBePrivate && !near) return null;
    return url.protocol === "https:" || (url.protocol === "http:" && near) ? url.origin : null;
  };
  return usable(configured, false) ?? usable(requestOrigin, true);
}

const binderCookieName = (cookieName: string) => `${cookieName}_oauth`;

function binderCookie(cookieName: string, value: string, maxAgeSeconds: number, secure: boolean): string {
  const parts = [`${binderCookieName(cookieName)}=${value}`, `Path=${BINDER_PATH}`, "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeSeconds}`];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function redirect(res: ServerResponse, location: string, cookies: string[] = []): void {
  res.writeHead(302, { location, ...NO_STORE, ...(cookies.length ? { "set-cookie": cookies } : {}) });
  res.end();
}

function failure(res: ServerResponse, provider: OAuthProviderId, code: OAuthFailureCode | "signIn.tooMany", cookies: string[] = []): void {
  redirect(res, `/pair?signin_error=${code}&provider=${provider}`, cookies);
}

const COUNTS_AS_FAILURE: ReadonlySet<OAuthFailureCode> = new Set(["oauth.failed", "oauth.unverified", "oauth.notAllowed"]);

export async function oauthSignInRoute(deps: OAuthSignInRouteDeps, req: IncomingMessage, res: ServerResponse, url: URL, method: string): Promise<boolean> {
  const match = ROUTE.exec(url.pathname);
  if (method !== "GET" || !match || !isOAuthProvider(match[1]!)) return false;
  const provider = match[1];
  const step = match[2] as "start" | "callback";
  if (deps.cloudHome) {
    json(res, 403, { ...userError("serverError.cloud.personal"), code: "cloud_personal" });
    return true;
  }
  const origin = deps.redirectOrigin(req);
  const secure = origin?.startsWith("https://") === true;
  const clearBinder = binderCookie(deps.cookieName, "", 0, secure);
  const source = requestSource(req);
  const attempt = deps.sessions.beginAttempt(source);
  if (!attempt.ok) {
    failure(res, provider, "signIn.tooMany", step === "callback" ? [clearBinder] : []);
    return true;
  }
  try {
    if (!origin || !deps.oauth.configured(provider)) {
      failure(res, provider, "oauth.notSetUp", step === "callback" ? [clearBinder] : []);
      return true;
    }
    const redirectUri = `${origin}${OAUTH_ROUTE_PREFIX}${provider}/callback`;
    if (step === "start") {
      // The binding cookie must be set on the host the provider returns to.
      const own = new URL(origin).host;
      if (String(req.headers.host ?? "").toLowerCase() !== own && !url.searchParams.has("hop")) {
        redirect(res, `${origin}${url.pathname}?hop=1`);
        return true;
      }
      const started = deps.oauth.start(provider, redirectUri);
      if (!started.ok) {
        failure(res, provider, started.code);
        return true;
      }
      redirect(res, started.location, [binderCookie(deps.cookieName, started.binder, Math.floor(OAUTH_PENDING_TTL_MS / 1000), secure)]);
      return true;
    }
    const binder = parseCookies(req.headers.cookie).get(binderCookieName(deps.cookieName)) || undefined;
    const done = await deps.oauth.finish(provider, { params: url.searchParams, binder, redirectUri });
    if (!done.ok) {
      if (COUNTS_AS_FAILURE.has(done.code)) attempt.failed();
      failure(res, provider, done.code, [clearBinder]);
      return true;
    }
    attempt.signedIn(done.email);
    const issued = deps.sessions.issue({ label: labelFromUserAgent(req.headers["user-agent"]), scopes: done.scopes, userId: done.userId, email: done.email });
    redirect(res, "/", [clearBinder, serializeSessionCookie(deps.cookieName, issued.token, { secure, maxAgeSeconds: cookieMaxAgeSeconds(issued.session) })]);
    return true;
  } finally {
    attempt.end();
  }
}
