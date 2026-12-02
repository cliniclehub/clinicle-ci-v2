import { readFileSync, statSync } from "node:fs";
import { SignJWT, importPKCS8 } from "jose";
import { z } from "zod";

import { DataRoomError } from "./errors.ts";

export const DRIVE_READONLY_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const JWT_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const LIFETIME_S = 3600;
const REFRESH_EARLY_MS = 60_000;
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";

const keySchema = z.object({
  type: z.literal("service_account"),
  client_email: z.string().min(3),
  private_key: z.string().min(1),
  private_key_id: z.string().optional(),
  token_uri: z.string().url().startsWith("https://").optional(),
});
type ServiceAccountKey = z.infer<typeof keySchema>;

export interface ServiceAccountTokens {
  /** An access token with the read-only Drive scope, cached until a minute before it expires. */
  token(signal?: AbortSignal): Promise<string>;
  /** Forget the cached token, after Drive answered 401. */
  invalidate(): void;
  /** The service account's address, for telling an admin whom to share the folder with. Null when the key is unusable. */
  email(): string | null;
}

export function createServiceAccountTokens(deps: {
  keyFile: string | undefined;
  fetch: typeof fetch;
  now: () => number;
  /** Told once when the key file can be read by other users of this computer. */
  warn?: (message: string) => void;
}): ServiceAccountTokens {
  let cached: { value: string; expiresAt: number } | null = null;
  let inflight: Promise<string> | null = null;
  let warned = false;

  function loadKey(): ServiceAccountKey {
    if (!deps.keyFile) throw new DataRoomError("credentials_missing");
    let body: string;
    try {
      body = readFileSync(deps.keyFile, "utf8");
    } catch (error) {
      throw new DataRoomError((error as NodeJS.ErrnoException).code === "ENOENT" ? "credentials_missing" : "credentials_invalid");
    }
    if (!warned && process.platform !== "win32") {
      warned = true;
      try {
        if (statSync(deps.keyFile).mode & 0o077) deps.warn?.("data-room: the service-account key file can be read by other users of this computer; restrict it to its owner (chmod 600)");
      } catch { /* the read above worked; a failing stat is not worth a warning */ }
    }
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new DataRoomError("credentials_invalid");
    }
    const parsed = keySchema.safeParse(json);
    if (!parsed.success) throw new DataRoomError("credentials_invalid");
    return parsed.data;
  }

  async function exchange(signal?: AbortSignal): Promise<string> {
    const key = loadKey();
    const tokenUri = key.token_uri ?? DEFAULT_TOKEN_URI;
    let assertion: string;
    try {
      const issued = Math.floor(deps.now() / 1000);
      assertion = await new SignJWT({ scope: DRIVE_READONLY_SCOPE })
        .setProtectedHeader({ alg: "RS256", typ: "JWT", ...(key.private_key_id ? { kid: key.private_key_id } : {}) })
        .setIssuer(key.client_email)
        .setAudience(tokenUri)
        .setIssuedAt(issued)
        .setExpirationTime(issued + LIFETIME_S)
        .sign(await importPKCS8(key.private_key, "RS256"));
    } catch {
      throw new DataRoomError("credentials_invalid");
    }
    let response: Response;
    try {
      response = await deps.fetch(tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: JWT_GRANT, assertion }).toString(),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new DataRoomError("drive_unavailable");
    }
    if (response.status >= 500) throw new DataRoomError("drive_unavailable");
    const body = await response.json().catch(() => null) as { access_token?: unknown; expires_in?: unknown } | null;
    if (!response.ok || typeof body?.access_token !== "string") throw new DataRoomError("auth_refused");
    const seconds = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : LIFETIME_S;
    cached = { value: body.access_token, expiresAt: deps.now() + seconds * 1000 - REFRESH_EARLY_MS };
    return body.access_token;
  }

  return {
    async token(signal) {
      if (cached && deps.now() < cached.expiresAt) return cached.value;
      inflight ??= exchange(signal).finally(() => { inflight = null; });
      return inflight;
    },
    invalidate() {
      cached = null;
    },
    email() {
      try {
        return loadKey().client_email;
      } catch {
        return null;
      }
    },
  };
}
