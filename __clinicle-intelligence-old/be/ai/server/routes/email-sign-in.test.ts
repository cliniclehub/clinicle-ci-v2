import { createServer, request, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { EmailSignIn } from "../account-signin.ts";
import { configureProxyTrust, readProxySecret, resetProxyTrust } from "../proxy-secret.ts";
import { SessionRegistry } from "../sessions.ts";
import { userError } from "../user-errors.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { emailSignInRoute } from "./email-sign-in.ts";

const GOOD = "12345678";
let dir: string;
let server: Server;
let port: number;
let sessions: SessionRegistry;
/** What the proxy in front of the server sends, so the address it names is believed (proxy-secret.ts). */
let proxySecret: string;
/** Each code check waits a tick, as the control plane or the mail store does. */
const fakeEmail: EmailSignIn = {
  enabled: () => true,
  async start(email): ReturnType<EmailSignIn["start"]> {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return email.endsWith("@clinic.example") ? { ok: true } : { ok: false, status: 403, ...userError("serverError.email.notAllowed") };
  },
  async verify(email, code): ReturnType<EmailSignIn["verify"]> {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const address = email.trim().toLowerCase();
    return code === GOOD ? { ok: true, email: address, userId: `email:${address}`, scopes: ["client"] } : { ok: false, status: 401, ...userError("serverError.email.codeWrong") };
  },
};

function call(path: string, body: unknown, from: string): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": from, "proxy-authorization": proxySecret } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}
/** A request whose body is still arriving; `end("null}")` finishes it. */
async function slowBody(path: string, from: string): Promise<ReturnType<typeof request>> {
  const req = request({ hostname: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": from, "proxy-authorization": proxySecret } });
  req.on("error", () => {});
  req.write('{"email":');
  await new Promise((resolve) => setTimeout(resolve, 50));
  return req;
}
const verify = (email: string, code: string, from: string) => call("/api/auth/email/verify", { email, code }, from);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "omb-email-route-"));
  configureProxyTrust(dir, {}, () => {}); proxySecret = readProxySecret(dir)!;
  sessions = new SessionRegistry({ file: join(dir, "sessions.json"), emailScopes: () => ["client"] });
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    void emailSignInRoute({ cloudHome: false, emailSignIn: fakeEmail, sessions, cookieName: "omb_session_t", environment: () => ({}), target: () => "maus.example.test" }, req, res, path, req.method ?? "GET")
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

describe("POST /api/auth/email/* lockout (DECISIONS 112)", () => {
  it("counts a burst of wrong codes as they start: ten are checked, the rest wait", async () => {
    const burst = await Promise.all(Array.from({ length: 30 }, () => verify("her@clinic.example", "99999999", "198.51.100.40")));
    const statuses = burst.map((reply) => reply.status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(10);
    expect(statuses.filter((status) => status === 429)).toHaveLength(20);
    expect((await verify("her@clinic.example", GOOD, "198.51.100.40")).status).toBe(429);
  });

  it("a burst of refused addresses counts the same way", async () => {
    const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => call("/api/auth/email/start", { email: `x${i}@elsewhere.example` }, "198.51.100.41")));
    expect(burst.filter((reply) => reply.status === 403)).toHaveLength(10);
    expect((await call("/api/auth/email/start", { email: "her@clinic.example" }, "198.51.100.41")).status).toBe(429);
  });

  it("holds no try while a request's body is still arriving", async () => {
    for (const [index, path] of ["/api/auth/email/start", "/api/auth/email/verify"].entries()) {
      const held = await Promise.all(Array.from({ length: 12 }, () => slowBody(path, `198.51.100.${44 + index}`)));
      try {
        expect((await verify("her@clinic.example", GOOD, `198.51.100.${44 + index}`)).status).toBe(200);
      } finally {
        for (const req of held) req.end("null}");
      }
    }
  });

  it("a sign-in with your own code does not forgive wrong codes for someone else", async () => {
    for (let i = 0; i < 9; i += 1) expect((await verify("him@clinic.example", "99999999", "198.51.100.42")).status).toBe(401);
    expect((await verify("her@clinic.example", GOOD, "198.51.100.42")).status).toBe(200);
    expect((await verify("him@clinic.example", "99999999", "198.51.100.42")).status).toBe(401);
    expect((await verify("him@clinic.example", "99999999", "198.51.100.42")).status).toBe(429);
    // Her own wrong codes are forgiven by her sign-in.
    for (let i = 0; i < 9; i += 1) expect((await verify("Her@Clinic.example", "99999999", "198.51.100.43")).status).toBe(401);
    expect((await verify("her@clinic.example", GOOD, "198.51.100.43")).status).toBe(200);
    for (let i = 0; i < 9; i += 1) expect((await verify("her@clinic.example", "99999999", "198.51.100.43")).status).toBe(401);
    expect((await verify("her@clinic.example", GOOD, "198.51.100.43")).status).toBe(200);
  });
});
