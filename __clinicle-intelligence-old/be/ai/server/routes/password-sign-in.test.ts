import { createHash } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPeopleHost } from "../host/people-host.ts";
import { hashPassword } from "../password-hash.ts";
import { createPasswordSignIn } from "../password-signin.ts";
import { watchPersonSessions } from "../person-sessions.ts";
import { configureProxyTrust, readProxySecret, resetProxyTrust } from "../proxy-secret.ts";
import { createPeopleStore, PEOPLE_FILE, type PeopleStore, type PersonRole } from "../people-store.ts";
import { SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { PASSWORD_CHANGE_PATH, passwordSignInRoute } from "./password-sign-in.ts";

const CHEAP = { logN: 14 } as const;
let dir: string;
let server: Server;
let port: number;
let sessions: SessionRegistry;
let people: PeopleStore;
let cloudHome = false;
/** What the proxy in front of the server sends, so the address it names is believed (proxy-secret.ts). */
let proxySecret: string;

interface Reply { status: number; headers: Record<string, string | string[] | undefined>; body: any }

function call(body: unknown, init: { contentType?: string; from?: string; path?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const req = request({ hostname: "127.0.0.1", port, path: init.path ?? "/api/auth/password", method: "POST", headers: {
      "content-type": init.contentType ?? "application/json", "x-forwarded-for": init.from ?? "203.0.113.7", "proxy-authorization": proxySecret, "x-forwarded-proto": "https", "user-agent": "Mozilla/5.0 (Macintosh; Mac OS X) Chrome/120",
    } }, (res) => {
      let raw = "";
      res.on("data", (chunk) => (raw += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: raw ? JSON.parse(raw) : null }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

/** A request whose body is still arriving; `end("null}")` finishes it. */
async function slowBody(path: string, from: string): Promise<ReturnType<typeof request>> {
  const req = request({ hostname: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": from, "proxy-authorization": proxySecret } });
  req.on("error", () => {});
  req.write('{"username":');
  await new Promise((resolve) => setTimeout(resolve, 50));
  return req;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "omb-password-route-"));
  cloudHome = false;
  configureProxyTrust(dir, {}, () => {}); proxySecret = readProxySecret(dir)!;
  people = createPeopleStore(join(dir, PEOPLE_FILE));
  const host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => false });
  sessions = new SessionRegistry({ file: join(dir, "sessions.json"), emailScopesSnapshot: host.emailScopes });
  watchPersonSessions(people, sessions);
  const signIn = createPasswordSignIn({ people, dummyHash: hashPassword("nobody has this password", CHEAP), hash: (password) => hashPassword(password, CHEAP) });
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    void passwordSignInRoute({ cloudHome, passwordSignIn: signIn, sessions, cookieName: "omb_session_test", environment: () => ({ id: "env" }), supportLog: people.supportLog }, req, res, path, req.method ?? "GET")
      .then((handled) => { if (!handled) res.writeHead(404).end(); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  sessions.close();
  people.close();
  await removeTempDir(dir);
  resetProxyTrust();
});

const HER = "her@clinic.example";
const saveHer = async (role: PersonRole = "admin", options: { mustChange?: boolean; tempExpiresAt?: number } = {}) =>
  people.create({ email: HER, role, passwordHash: await hashPassword("a long enough password", CHEAP), ...options });
const tokenOf = (reply: Reply) => String(reply.headers["set-cookie"]).split(";")[0]!.split("=")[1]!;

describe("POST /api/auth/password", () => {
  it("is JSON only", async () => {
    await saveHer();
    expect((await call("username=her", { contentType: "application/x-www-form-urlencoded" })).status).toBe(415);
    expect((await call("username=her", { contentType: "application/x-www-form-urlencoded", path: PASSWORD_CHANGE_PATH })).status).toBe(415);
  });

  it("says so when no password is saved on this server", async () => {
    const reply = await call({ username: HER, password: "a long enough password" });
    expect(reply.status).toBe(404);
    expect([reply.body.errorKey, reply.body.code]).toEqual(["serverError.password.noPeople", "no_people"]);
  });

  it("asks for both fields", async () => {
    await saveHer();
    for (const body of [{ username: HER }, { password: "x" }, { username: " ", password: "a long enough password" }, {}]) {
      const reply = await call(body);
      expect([reply.status, reply.body.errorKey]).toEqual([400, "serverError.password.missing"]);
    }
  });

  it("gives one answer for an unknown username, a wrong password and an oversized one", async () => {
    await saveHer();
    for (const body of [{ username: "him@clinic.example", password: "a long enough password" }, { username: HER, password: "a long enough passwore" }, { username: HER, password: "x".repeat(1025) }]) {
      const reply = await call(body);
      expect([reply.status, reply.body.errorKey, reply.headers["set-cookie"]]).toEqual([401, "serverError.password.wrong", undefined]);
    }
  });

  it("locks out an address after repeated failures", async () => {
    await saveHer();
    for (let i = 0; i < 10; i += 1) expect((await call({ username: HER, password: `wrong password ${i}` }, { from: "198.51.100.4" })).status).toBe(401);
    const locked = await call({ username: HER, password: "a long enough password" }, { from: "198.51.100.4" });
    expect([locked.status, locked.body.errorKey]).toEqual([429, "serverError.signIn.tooMany"]);
    expect((await call({ username: HER, password: "a long enough password" }, { from: "198.51.100.5" })).status).toBe(200);
  });

  it("counts a burst of wrong passwords as they start, not as they end: ten get an answer, the rest wait (DECISIONS 112)", async () => {
    await saveHer();
    const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => call({ username: HER, password: `wrong password ${i}` }, { from: "198.51.100.30" })));
    const answers = burst.map((reply) => `${reply.status} ${reply.body.code}`);
    expect(answers.filter((answer) => answer === "401 password_wrong")).toHaveLength(10);
    expect(answers.filter((answer) => answer === "429 too_many")).toHaveLength(30);
    expect((await call({ username: HER, password: "a long enough password" }, { from: "198.51.100.30" })).status).toBe(429);
  });

  it("holds no try while a request's body is still arriving (DECISIONS 112)", async () => {
    await saveHer();
    for (const [index, path] of ["/api/auth/password", PASSWORD_CHANGE_PATH].entries()) {
      const held = await Promise.all(Array.from({ length: 12 }, () => slowBody(path, `198.51.100.${34 + index}`)));
      try {
        expect((await call({ username: HER, password: "a long enough password" }, { from: `198.51.100.${34 + index}` })).status).toBe(200);
      } finally {
        for (const req of held) req.end("null}");
      }
    }
  });

  it("lets ten people behind one address sign in at the same moment", async () => {
    const emails = Array.from({ length: 10 }, (_, i) => `person${i}@clinic.example`);
    const hash = await hashPassword("a long enough password", CHEAP);
    for (const email of emails) people.create({ email, role: "staff", passwordHash: hash });
    const replies = await Promise.all(emails.map((email) => call({ username: email, password: "a long enough password" }, { from: "198.51.100.31" })));
    expect(replies.map((reply) => reply.status)).toEqual(Array(10).fill(200));
  });

  it("forgives only the signed-in person's own wrong passwords, never guesses at someone else (DECISIONS 112)", async () => {
    await saveHer();
    people.create({ email: "him@clinic.example", role: "staff", passwordHash: await hashPassword("his own long password", CHEAP) });
    const guess = () => call({ username: "him@clinic.example", password: "a guess at his password" }, { from: "198.51.100.32" });
    const mine = () => call({ username: HER, password: "a long enough password" }, { from: "198.51.100.32" });
    for (let i = 0; i < 9; i += 1) expect((await guess()).status).toBe(401);
    expect((await mine()).status).toBe(200);
    expect((await guess()).status).toBe(401);
    expect((await guess()).status).toBe(429);
    expect((await mine()).status).toBe(429);
    // Her own typos are hers to clear.
    for (let i = 0; i < 9; i += 1) expect((await call({ username: ` ${HER.toUpperCase()}`, password: "a typo" }, { from: "198.51.100.33" })).status).toBe(401);
    expect((await call({ username: HER, password: "a long enough password" }, { from: "198.51.100.33" })).status).toBe(200);
    for (let i = 0; i < 9; i += 1) expect((await call({ username: HER, password: "a typo" }, { from: "198.51.100.33" })).status).toBe(401);
    expect((await call({ username: HER, password: "a long enough password" }, { from: "198.51.100.33" })).status).toBe(200);
  });

  it("signs in with the person's scopes, a person user id and their email, setting the session cookie", async () => {
    const her = await saveHer("staff");
    const reply = await call({ username: " HER@Clinic.example ", password: "a long enough password", label: "My laptop" });
    expect(reply.status).toBe(200);
    expect(reply.body.session).toMatchObject({ label: "My laptop", scopes: ["client"], email: HER });
    expect(reply.body.environment).toEqual({ id: "env" });
    const cookie = String(reply.headers["set-cookie"]);
    expect(cookie).toMatch(/^omb_session_test=omb_sess_[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
    const token = cookie.split(";")[0]!.split("=")[1]!;
    expect(sessions.authenticate(token)).toMatchObject({ userId: `password:person:${her.id}`, scopes: ["client"], email: HER });
  });

  it("gives an admin the admin scope, and the platform admin client only and no email", async () => {
    await saveHer("admin");
    const support = people.create({ email: "support@clinicle.example", role: "platform", passwordHash: await hashPassword("a long enough password", CHEAP) });
    const admin = await call({ username: HER, password: "a long enough password" });
    expect(sessions.authenticate(tokenOf(admin))).toMatchObject({ scopes: ["admin", "client"], email: HER });
    const platform = await call({ username: "support@clinicle.example", password: "a long enough password" });
    expect(platform.status).toBe(200);
    expect(platform.body.session).not.toHaveProperty("email");
    expect(sessions.authenticate(tokenOf(platform))).toMatchObject({ userId: `password:person:${support.id}`, scopes: ["client"] });
    expect(sessions.authenticate(tokenOf(platform))?.email).toBeUndefined();
  });

  it("asks for a new password after a temporary one, without a session, and says when it expired", async () => {
    await saveHer("staff", { mustChange: true, tempExpiresAt: Date.now() + 60_000 });
    const asked = await call({ username: HER, password: "a long enough password" });
    expect([asked.status, asked.body.code, asked.body.errorKey, asked.headers["set-cookie"]]).toEqual([409, "password_change_required", "serverError.password.changeRequired", undefined]);
    expect(sessions.list()).toEqual([]);
    people.setPassword(people.byEmail(HER)!.id, await hashPassword("a long enough password", CHEAP), { mustChange: true, tempExpiresAt: Date.now() - 1 });
    const expired = await call({ username: HER, password: "a long enough password" });
    expect([expired.status, expired.body.code, expired.body.errorKey, expired.headers["set-cookie"]]).toEqual([401, "temporary_expired", "serverError.password.temporaryExpired", undefined]);
  });

  it("refuses on a Cloud home like the email route", async () => {
    cloudHome = true;
    await saveHer();
    const reply = await call({ username: HER, password: "a long enough password" });
    expect([reply.status, reply.body.code, reply.body.errorKey]).toEqual([403, "cloud_personal", "serverError.cloud.personal"]);
    const change = await call({ username: HER, password: "a long enough password", newPassword: "a brand new password" }, { path: PASSWORD_CHANGE_PATH });
    expect([change.status, change.body.code]).toEqual([403, "cloud_personal"]);
  });
});

describe("Clinicle support's sign-ins in the support log (SPEC-P34 P3 §4 test 17)", () => {
  const logged = () => people.supportLog.list({ from: 0, to: Number.MAX_SAFE_INTEGER, limit: 50 }).rows.map(({ kind, action, accountEmail, sessionRef }) => ({ kind, action, accountEmail, sessionRef }));

  it("writes each sign-in with its session's reference, and each refused one for a support address only", async () => {
    await saveHer("platform");
    const ok = await call({ username: HER, password: "a long enough password" });
    expect(ok.status).toBe(200);
    const ref = createHash("sha256").update(ok.body.session.id).digest("hex").slice(0, 16);
    expect(logged()).toEqual([{ kind: "sign-in", action: "sign-in", accountEmail: HER, sessionRef: ref }]);
    expect((await call({ username: HER, password: "a wrong password here" })).status).toBe(401);
    people.create({ email: "nurse@clinic.example", role: "staff", passwordHash: await hashPassword("a long enough password", CHEAP) });
    expect((await call({ username: "nurse@clinic.example", password: "a wrong password here" })).status).toBe(401);
    expect((await call({ username: "nurse@clinic.example", password: "a long enough password" })).status).toBe(200);
    expect((await call({ username: "nobody@clinic.example", password: "a wrong password here" })).status).toBe(401);
    expect(logged()).toEqual([
      { kind: "sign-in-refused", action: "wrong", accountEmail: HER, sessionRef: null }, { kind: "sign-in", action: "sign-in", accountEmail: HER, sessionRef: ref },
    ]);
  });
});

describe("POST /api/auth/password/change", () => {
  const change = (body: unknown, from?: string) => call(body, { path: PASSWORD_CHANGE_PATH, ...(from ? { from } : {}) });

  it("refuses a weak or unchanged new password, and a wrong current one counts toward the lockout", async () => {
    await saveHer("staff", { mustChange: true, tempExpiresAt: Date.now() + 60_000 });
    const weak = await change({ username: HER, password: "a long enough password", newPassword: "short" });
    expect([weak.status, weak.body.code, weak.body.errorKey]).toEqual([400, "password_weak", "serverError.password.weak"]);
    const same = await change({ username: HER, password: "a long enough password", newPassword: "a long enough password" });
    expect([same.status, same.body.code, same.body.errorKey]).toEqual([400, "password_same", "serverError.password.same"]);
    for (let i = 0; i < 10; i += 1) {
      const wrong = await change({ username: HER, password: `wrong password ${i}`, newPassword: "a brand new password" }, "198.51.100.9");
      expect([wrong.status, wrong.body.code, wrong.headers["set-cookie"]]).toEqual([401, "password_wrong", undefined]);
    }
    expect((await change({ username: HER, password: "a long enough password", newPassword: "a brand new password" }, "198.51.100.9")).status).toBe(429);
    expect(people.byEmail(HER)?.mustChangePassword).toBe(true);
  });

  it("saves the new password, clears the temporary flag, ends older sessions and signs in", async () => {
    const her = await saveHer("admin");
    const before = await call({ username: HER, password: "a long enough password" });
    expect(sessions.authenticate(tokenOf(before))).not.toBeNull();
    people.setPassword(her.id, await hashPassword("a temporary password", CHEAP), { mustChange: true, tempExpiresAt: Date.now() + 60_000 });
    const reply = await change({ username: HER, password: "a temporary password", newPassword: "a brand new password", label: "Front desk" });
    expect(reply.status).toBe(200);
    expect(reply.body.session).toMatchObject({ label: "Front desk", scopes: ["admin", "client"], email: HER });
    expect(reply.body.environment).toEqual({ id: "env" });
    expect(sessions.authenticate(tokenOf(reply))).toMatchObject({ userId: `password:person:${her.id}` });
    expect(sessions.authenticate(tokenOf(before))).toBeNull();
    expect(people.get(her.id)).toMatchObject({ mustChangePassword: false, tempPasswordExpiresAt: null });
    expect((await call({ username: HER, password: "a brand new password" })).status).toBe(200);
  });
});
