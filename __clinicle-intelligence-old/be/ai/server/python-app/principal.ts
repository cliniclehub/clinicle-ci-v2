// The signed principal the server attaches to every request it forwards to the Python app (be/app).
// Format and checks: be/app/src/clinicle_app/core/principal.py; be/app/tests/crosslang checks that the two agree.
// The claims describe the caller exactly as RequestAuth does, minus anything secret (never a token or its hash).
import { createHmac } from "node:crypto";

import type { RequestAuth } from "../request-auth.ts";

export const PRINCIPAL_HEADER = "x-clinicle-principal";
const VERSION = "v1";
const INTERNAL_VERSION = "s1";

export type PrincipalAuth =
  | { kind: "loopback"; scopes: readonly string[]; trust?: "service"; companionDevice?: string }
  | {
    kind: "session"; via: "bearer" | "cookie" | "ticket"; scopes: readonly string[];
    session: { id: string; userId?: string; email?: string; teamRole?: "owner" | "admin" | "member"; owner?: string; cookieOnly?: true; token?: true };
  };

export interface PrincipalClaims {
  /** Accepted once: the Python app remembers it for twice the skew window. */
  rid: string;
  /** Milliseconds since the epoch; the Python app refuses anything more than 30 s away from its clock. */
  iat: number;
  method: string;
  /** The percent-encoded pathname, as forwarded. */
  path: string;
  auth: PrincipalAuth;
  /** What the route group needs to know of this server for this request (groups.ts `context`), signed with the rest. */
  ctx?: Record<string, unknown>;
}

/** The caller, as the Python app may know it. Later slices add viewer facts (person, role, departments) here. */
export function principalAuth(auth: RequestAuth): PrincipalAuth {
  if (auth.kind === "loopback") {
    return {
      kind: "loopback", scopes: [...auth.scopes],
      ...(auth.trust ? { trust: auth.trust } : {}),
      ...(auth.companionDevice ? { companionDevice: auth.companionDevice } : {}),
    };
  }
  const { session } = auth;
  return {
    kind: "session", via: auth.via, scopes: [...auth.scopes],
    session: {
      id: session.id,
      ...(session.userId ? { userId: session.userId } : {}),
      ...(session.email ? { email: session.email } : {}),
      ...(session.teamRole ? { teamRole: session.teamRole } : {}),
      ...(session.owner ? { owner: session.owner } : {}),
      ...(session.cookieOnly ? { cookieOnly: true as const } : {}),
      ...(session.token ? { token: true as const } : {}),
    },
  };
}

/** The principal of a request this server forwards (forward.ts). */
export function signPrincipal(key: Buffer, claims: PrincipalClaims): string {
  return signed(VERSION, key, claims);
}

/** The principal of this server's own call to the app (shadow.ts's comparisons, sidecar.ts's liveness ping), under a
 * prefix of its own that forwarding never signs: the app's `/internal/*` paths take only these, and its other paths
 * none of them (be/app/src/clinicle_app/app.py), so a forwarded request can never be taken for this server itself. */
export function signInternalPrincipal(key: Buffer, claims: PrincipalClaims): string {
  return signed(INTERNAL_VERSION, key, claims);
}

function signed(version: string, key: Buffer, claims: PrincipalClaims): string {
  if (key.length < 32) throw new Error("the principal key must be at least 32 bytes");
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const mac = createHmac("sha256", key).update(`${version}.${payload}`, "ascii").digest("base64url");
  return `${version}.${payload}.${mac}`;
}
