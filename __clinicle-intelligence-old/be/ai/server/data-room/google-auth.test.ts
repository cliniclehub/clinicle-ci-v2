import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importSPKI, jwtVerify } from "jose";
import { afterAll, describe, expect, it, vi } from "vitest";

import { DataRoomError } from "./errors.ts";
import { createServiceAccountTokens } from "./google-auth.ts";

const dir = mkdtempSync(join(tmpdir(), "data-room-auth-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });

function keyFile(contents: object | string, name = "key.json"): string {
  const file = join(dir, name);
  writeFileSync(file, typeof contents === "string" ? contents : JSON.stringify(contents), { mode: 0o600 });
  return file;
}
const goodKey = { type: "service_account", client_email: "reader@project.iam.gserviceaccount.com", private_key: privateKey, token_uri: "https://oauth2.example/token" };
const tokenReply = (token = "ya29.token") => new Response(JSON.stringify({ access_token: token, expires_in: 3600 }), { status: 200 });

describe("service-account tokens", () => {
  it("signs a read-only JWT for the token endpoint and caches the token until a minute before it expires", async () => {
    let time = 1_700_000_000_000;
    const fake = vi.fn<typeof fetch>(async () => tokenReply());
    const tokens = createServiceAccountTokens({ keyFile: keyFile(goodKey), fetch: fake, now: () => time });
    expect(await tokens.token()).toBe("ya29.token");
    expect(await tokens.token()).toBe("ya29.token");
    expect(fake).toHaveBeenCalledTimes(1);

    const [url, init] = fake.mock.calls[0]!;
    expect(url).toBe("https://oauth2.example/token");
    const form = new URLSearchParams(init!.body as string);
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const { payload } = await jwtVerify(form.get("assertion")!, await importSPKI(publicKey, "RS256"), { currentDate: new Date(time) });
    expect(payload).toMatchObject({ iss: goodKey.client_email, aud: "https://oauth2.example/token", scope: "https://www.googleapis.com/auth/drive.readonly" });
    expect(payload.exp! - payload.iat!).toBe(3600);

    time += 3600_000 - 59_000;
    await tokens.token();
    expect(fake).toHaveBeenCalledTimes(2);
    expect(tokens.email()).toBe(goodKey.client_email);
  });

  it("reports a missing, malformed or refused key without leaking its contents or path", async () => {
    const fetchNever = vi.fn<typeof fetch>();
    const secret = "SECRET-KEY-TEXT";
    const malformed = keyFile({ ...goodKey, private_key: `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----` }, "bad.json");
    const bad = await createServiceAccountTokens({ keyFile: malformed, fetch: fetchNever, now: Date.now }).token().catch((error: unknown) => error);
    expect(bad).toBeInstanceOf(DataRoomError);
    expect((bad as DataRoomError).code).toBe("credentials_invalid");
    expect((bad as Error).message).not.toContain(secret);
    expect((bad as Error).message).not.toContain(malformed);
    expect(fetchNever).not.toHaveBeenCalled();

    const notJson = await createServiceAccountTokens({ keyFile: keyFile("nope", "text.json"), fetch: fetchNever, now: Date.now }).token().catch((error: DataRoomError) => error.code);
    expect(notJson).toBe("credentials_invalid");
    const absent = await createServiceAccountTokens({ keyFile: join(dir, "absent.json"), fetch: fetchNever, now: Date.now }).token().catch((error: DataRoomError) => error.code);
    expect(absent).toBe("credentials_missing");
    expect(await createServiceAccountTokens({ keyFile: undefined, fetch: fetchNever, now: Date.now }).token().catch((error: DataRoomError) => error.code)).toBe("credentials_missing");

    const refused = createServiceAccountTokens({ keyFile: keyFile(goodKey), fetch: async () => new Response("{}", { status: 400 }), now: Date.now });
    expect(await refused.token().catch((error: DataRoomError) => error.code)).toBe("auth_refused");
  });
});
