// Characterization of sign-in and visibility on a shared clinic server, over HTTP only: who may reach what with which
// credential, what is hidden as "not found", how long a session lives, what the cookie says, and when sign-in locks.
// A replacement front door has to give these answers. testing/auth-matrix.ts seeds the clinic and says how to run this
// against another server (OMB_AUTH_MATRIX_BASE_URL; OMB_AUTH_MATRIX_CLI_TOKEN adds the command line's rows).
// The order matters: the lockout cases come last, and every run needs a freshly seeded folder.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ACCENTED_PASSWORD, ENVIRONMENT_ID, outcome, PASSWORD, PEOPLE, PROXY_SECRET, seedAuthClinic, seededToken, send, SESSIONS,
  type Reply, type SeededName, type Who,
} from "./testing/auth-matrix.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const EXTERNAL = process.env.OMB_AUTH_MATRIX_BASE_URL;
const CLI_TOKEN = EXTERNAL ? process.env.OMB_AUTH_MATRIX_CLI_TOKEN : "c".repeat(43);
const DAY = 24 * 3_600_000;
const TERM = 30 * DAY;
const EVIL = "https://evil.example";

let base = EXTERNAL ?? "";
let home = "";
let child: ChildProcess | undefined;
let log = "";
let cookieName = "";
const tokens: Record<string, string> = {};

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const as = (who: string) => bearer(tokens[who]!);
const seeded = (name: SeededName) => bearer(seededToken(name));
const cookie = (token: string) => ({ cookie: `${cookieName}=${token}` });
/** A client behind the proxy on this machine, at this address: the proxy proves itself with the install's secret. */
const from = (address: string) => ({ "x-forwarded-for": address, "proxy-authorization": PROXY_SECRET });
const get = (path: string, headers: Record<string, string> = {}) => send(base, "GET", path, headers);
const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) => send(base, "POST", path, headers, body);

const signIn = (who: Who, password = PASSWORD, headers: Record<string, string> = {}) =>
  post("/api/auth/password", { username: PEOPLE[who].email, password, label: who }, headers);
/** The token a sign-in's cookie holds. */
const tokenOf = (reply: Reply): string => {
  expect(reply.status, `${reply.text}\n${log.slice(-2_000)}`).toBe(200);
  return /=([^;]+)/.exec(reply.cookies[0]!)![1]!;
};
const ok = (reply: Reply, status = 200): any => {
  expect(reply.status, reply.text).toBe(status);
  return reply.body;
};

const bots = { general: "", ops: "", billing: "", admins: "", named: "", partner: "" };
type BotKey = keyof typeof bots;
const mainThread = {} as Record<BotKey, string>;
let room = "";
let ownersChat = "";

async function start() {
  home = mkdtempSync(join(tmpdir(), "omb-auth-matrix-"));
  seedAuthClinic(join(home, ".openmausbot"));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_CLI_OWNER_STDIN: "1",
      VITEST: "true", OMB_DISABLE_MODEL_MANIFEST_FETCH: "1", OMB_DISABLE_ANNOUNCEMENTS: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin!.end(`${CLI_TOKEN}\n`);
  child.stdout!.on("data", (chunk) => (log += chunk));
  child.stderr!.on("data", (chunk) => (log += chunk));
  const deadline = Date.now() + 40_000;
  for (;;) {
    try { if ((await get("/api/health")).status === 200) return; } catch { /* not up yet */ }
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`server never came up:\n${log}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

describe.skipIf(process.platform === "win32")("sign-in and visibility on a shared clinic server", () => {
  beforeAll(async () => {
    if (!EXTERNAL) await start();
    cookieName = `omb_session_${new URL(base).port}_${ENVIRONMENT_ID.replaceAll("-", "").slice(0, 12)}`;
    for (const who of ["owner", "admin", "head", "nurse", "clerk", "floater", "support"] as const) tokens[who] = tokenOf(await signIn(who));

    const settings: Record<BotKey, { section?: string; visibility?: unknown }> = {
      general: {}, ops: { section: "Ops" }, billing: { section: "Billing" }, admins: { visibility: "admins" },
      named: { visibility: { people: [PEOPLE.nurse.email] } }, partner: { visibility: { people: ["@partner.example"] } },
    };
    for (const key of Object.keys(settings) as BotKey[]) {
      const { section, visibility } = settings[key];
      const { bot } = ok(await post("/api/bots", { name: `Matrix ${key}`, ...(section ? { section } : {}) }, as("owner")), 201);
      bots[key] = bot.id;
      mainThread[key] = bot.threadId;
      if (visibility) ok(await send(base, "PATCH", `/api/bots/${bot.id}`, as("owner"), { visibility }));
    }
    room = ok(await post("/api/groups", { memberIds: [bots.general, bots.billing], name: "Matrix room" }, as("owner")), 201).group.id;
    ownersChat = ok(await post(`/api/bots/${bots.general}/tasks`, { title: "Owner's chat" }, as("owner")), 201).task.threadId;
    ok(await send(base, "PUT", `/api/bots/${bots.general}/tasks/${ownersChat}/people`, as("owner"), { people: [PEOPLE.nurse.email] }));

    for (const who of ["signedOut", "revoked"] as const) tokens[who] = tokenOf(await signIn("clerk"));
    ok(await post("/api/auth/logout", {}, as("signedOut")));
    const revokedId = ok(await get("/api/auth/session", as("revoked"))).id;
    ok(await send(base, "DELETE", `/api/auth/sessions/${revokedId}`, as("owner")));
  }, 120_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    if (home) await removeTempDir(home);
  });

  describe("credential x endpoint", () => {
    const ENDPOINTS: ReadonlyArray<[method: string, path: string, body?: unknown]> = [
      ["GET", "/api/health"],
      ["GET", "/api/auth/session"],
      ["GET", "/api/bots?messages=0"],
      ["GET", "/api/config"],
      ["PUT", "/api/config", { profile: { name: "Front desk" } }],
      ["GET", "/api/auth/sessions"],
      ["POST", "/api/auth/pairing", { label: "matrix" }],
      ["GET", "/api/people"],
      ["GET", "/api/platform/overview"],
      ["POST", "/api/auth/stream-ticket", {}],
      ["GET", "/api/no-such-route"],
    ];
    const OK = "200";
    /** The health route answers a stranger the app's name alone. */
    const PUBLIC = "200 public";
    const SCOPE = "403 scope";
    const NOT_SUPPORT = "403 platform_only";
    // In ENDPOINTS' order: health, session, bots, config, save, devices, pairing, people, platform, ticket, no such route.
    const ownerRow = [OK, OK, OK, OK, OK, OK, OK, OK, NOT_SUPPORT, OK, "404 no route: GET /api/no-such-route"];
    const staffRow = [OK, OK, OK, OK, SCOPE, SCOPE, SCOPE, "403 admin_only", NOT_SUPPORT, OK, SCOPE];
    /** A head of department also lists their departments' people. */
    const headRow = staffRow.map((answer) => (answer === "403 admin_only" ? OK : answer));
    /** A browser-only cookie with no proof of its page: every change is refused, before the scope is asked. */
    const OWN_PAGE = "403 own-page";
    const browserRow = [OK, OK, OK, OK, OWN_PAGE, SCOPE, OWN_PAGE, "403 admin_only", NOT_SUPPORT, OWN_PAGE, SCOPE];
    const platformRow = [OK, OK, "403 platform", "403 platform", "403 platform", "403 platform", "403 platform", "403 platform", OK, "403 platform", "403 platform"];
    const serviceRow = [OK, OK, OK, "403 service", "403 service", "403 service", "403 service", "403 service", "403 service", "403 service", "403 service"];
    const all = (refusal: string) => [PUBLIC, ...ENDPOINTS.slice(1).map(() => refusal)];

    const ROWS: ReadonlyArray<[credential: string, headers: () => Record<string, string>, expected: string[]]> = [
      ["owner, bearer", () => as("owner"), ownerRow],
      ["admin, bearer", () => as("admin"), ownerRow],
      ["department head, bearer", () => as("head"), headRow],
      ["staff, bearer", () => as("nurse"), staffRow],
      ["staff, cookie", () => cookie(tokens.nurse!), staffRow],
      ["staff, bearer through a proxy from another host", () => ({ ...as("nurse"), ...from("198.51.100.7"), host: "clinic.example" }), staffRow],
      ["staff, cookie from another site", () => ({ ...cookie(tokens.nurse!), origin: EVIL }), all("403 origin")],
      ["staff, bearer with another site's Origin (no cookie, so no CSRF rule)", () => ({ ...as("nurse"), origin: EVIL }), staffRow],
      ["platform support, bearer", () => as("support"), platformRow],
      ["paired admin device", () => seeded("deviceAdmin"), ownerRow],
      ["paired client device", () => seeded("deviceClient"), staffRow],
      ["script access token", () => seeded("script"), staffRow],
      ["browser-only session as its cookie, no Origin", () => cookie(seededToken("browserOnly")), browserRow],
      ["browser-only session as a bearer", () => seeded("browserOnly"), all("401 cookie-only")],
      ["no credential on this machine (service trust)", () => ({}), serviceRow],
      ["a bearer that is not a session token is ignored", () => bearer("not-a-session"), serviceRow],
      ["another port's session cookie is ignored", () => ({ cookie: `omb_session_1_${cookieName.split("_").at(-1)}=${tokens.owner}` }), serviceRow],
      ["no credential, through a proxy", () => from("198.51.100.7"), all("403 proxied")],
      ["no credential, a Host that is not this machine", () => ({ host: "clinic.example" }), all("403 host")],
      ["no credential, a lookalike Host", () => ({ host: "127.0.0.1.evil.example" }), all("403 host")],
      ["no credential, another site's Origin", () => ({ origin: EVIL }), all("403 origin")],
      ["no credential, a browser on this machine", () => ({ "sec-fetch-site": "none" }), all("401 browser")],
      ["unknown bearer: never falls back to local", () => bearer(seededToken("neverIssued")), all("401 dead-session")],
      ["unknown cookie: never falls back to local", () => cookie(seededToken("neverIssued")), all("401 dead-session")],
      ["unknown bearer beats a good cookie", () => ({ ...bearer(seededToken("neverIssued")), ...cookie(tokens.owner!) }), all("401 dead-session")],
      ["a good bearer beats another person's cookie", () => ({ ...as("nurse"), ...cookie(tokens.owner!) }), staffRow],
      ["expired bearer", () => seeded("expired"), all("401 dead-session")],
      ["expired cookie", () => cookie(seededToken("expired")), all("401 dead-session")],
      ["signed out", () => as("signedOut"), all("401 dead-session")],
      ["revoked by the owner", () => as("revoked"), all("401 dead-session")],
      ["a disabled person's session", () => seeded("leaverEmail"), all("401 dead-session")],
      ["a session with more scopes than its person has", () => seeded("overScoped"), all("401 dead-session")],
      ["an address nobody lists", () => seeded("stranger"), all("401 dead-session")],
      ["a seeded session of a listed person", () => seeded("matched"), staffRow],
    ];

    const row = async (headers: Record<string, string>) => {
      const answers: string[] = [];
      for (const [method, path, body] of ENDPOINTS) {
        const reply = await send(base, method, path, headers, body);
        answers.push(path === "/api/health" && reply.status === 200 && reply.body.pid === undefined ? PUBLIC : outcome(reply));
      }
      return answers;
    };

    it.each(ROWS)("%s", async (_credential, headers, expected) => {
      expect(await row(headers())).toEqual(expected);
    });

    it.skipIf(!CLI_TOKEN)("the command line's secret opens the pairing routes and nothing else", async () => {
      const secret = { "x-openmausbot-cli-owner": CLI_TOKEN! };
      expect(await row(secret)).toEqual(serviceRow.map((answer, index) => (ENDPOINTS[index]![1] === "/api/auth/pairing" ? OK : answer)));
      expect(outcome(await get("/api/auth/pairing", secret))).toBe(OK);
      expect(outcome(await send(base, "DELETE", "/api/auth/pairing/none", secret))).toBe("403 service");
      expect(outcome(await get("/api/auth/pairing", { "x-openmausbot-cli-owner": "d".repeat(43) }))).toBe("403 service");
      expect(outcome(await get("/api/auth/pairing", { ...secret, ...from("198.51.100.7") }))).toBe("403 proxied");
      expect(outcome(await get("/api/auth/pairing", { ...secret, "sec-fetch-site": "none" }))).toBe("401 browser");
    });

    it("answers who each credential is", async () => {
      const me = async (headers: Record<string, string>) => ok(await get("/api/auth/session", headers));
      for (const [who, role, scopes] of [
        ["owner", "owner", ["admin", "client"]], ["admin", "admin", ["admin", "client"]], ["head", "staff", ["client"]],
        ["nurse", "staff", ["client"]], ["support", "platform", ["client"]],
      ] as const) {
        expect(await me(as(who)), who).toMatchObject({ kind: "session", via: "bearer", role, scopes: [...scopes] });
      }
      expect((await me(as("head"))).person).toMatchObject({ departments: ["Ops"], heads: ["Ops"] });
      expect(await me(as("support"))).not.toHaveProperty("email");
      expect(await me(cookie(tokens.nurse!))).toMatchObject({ via: "cookie", email: PEOPLE.nurse.email });
      expect(await me(seeded("deviceAdmin"))).toMatchObject({ role: "admin" });
      expect(await me(seeded("deviceClient"))).toMatchObject({ role: "staff" });
      expect(await me({})).toMatchObject({ kind: "loopback", role: "service", trust: "service", scopes: ["client"] });
    });
  });

  describe("viewer x bot: what is hidden answers as if it did not exist", () => {
    const EVERY: BotKey[] = ["general", "ops", "billing", "admins", "named", "partner"];
    const VIEWERS: ReadonlyArray<[viewer: string, headers: () => Record<string, string>, sees: BotKey[]]> = [
      ["owner", () => as("owner"), EVERY],
      ["admin", () => as("admin"), EVERY],
      ["paired admin device", () => seeded("deviceAdmin"), EVERY],
      ["head of Ops", () => as("head"), ["general", "ops"]],
      ["staff in Ops, named on one bot", () => as("nurse"), ["general", "ops", "named"]],
      ["staff in Billing", () => as("clerk"), ["general", "billing"]],
      ["staff in no department, at the partner domain", () => as("floater"), ["general", "partner"]],
      ["paired client device (no person's address)", () => seeded("deviceClient"), ["general"]],
      ["no credential on this machine", () => ({}), ["general"]],
    ];
    const UNKNOWN = "00000000-0000-4000-8000-000000000000";
    const answer = (reply: Reply) => ({ status: reply.status, body: reply.body });

    it.each(VIEWERS)("%s", async (viewer, headers, sees) => {
      const listing = await get("/api/bots?messages=5", headers());
      const listed: string[] = ok(listing).bots.map((bot: { id: string }) => bot.id);
      expect(EVERY.filter((key) => listed.includes(bots[key]))).toEqual(sees);
      const seesRoom = sees.includes("general") && sees.includes("billing");
      expect(listing.body.groups.some((group: { id: string }) => group.id === room)).toBe(seesRoom);
      const hidden = EVERY.filter((key) => !sees.includes(key));
      for (const key of hidden) {
        for (const secret of [bots[key], mainThread[key], `Matrix ${key}`]) expect(listing.text, `${viewer}: ${key}`).not.toContain(secret);
      }
      const unknownThread = answer(await get(`/api/threads/${UNKNOWN}/messages`, headers()));
      for (const key of hidden) {
        expect(answer(await get(`/api/threads/${mainThread[key]}/messages`, headers())), `${viewer}: ${key} thread`).toEqual(unknownThread);
      }
      // A local service may reach none of these (the matrix above), so the rest is the sessions'.
      if (!headers().authorization) return;
      expect(unknownThread).toEqual({ status: 404, body: { error: "no such conversation" } });
      const NO_BOT = { status: 404, body: { error: "no such bot" } };
      for (const path of ["", "/knowledge"]) {
        const ask = async (id: string) => answer(await get(`/api/bots/${id}${path}`, headers()));
        expect(await ask(UNKNOWN), path).toEqual(NO_BOT);
        for (const key of EVERY) {
          const got = await ask(bots[key]);
          if (sees.includes(key)) expect(got.status, `${viewer}: ${key}${path}`).toBe(200);
          else expect(got, `${viewer}: ${key}${path}`).toEqual(NO_BOT);
        }
      }
      for (const key of hidden) {
        expect(answer(await send(base, "PATCH", `/api/bots/${bots[key]}`, headers(), { unread: false })), `${viewer}: ${key}`).toEqual(NO_BOT);
        expect(answer(await send(base, "DELETE", `/api/bots/${bots[key]}`, headers())), `${viewer}: ${key}`).toEqual(NO_BOT);
      }
      // Characterization of an open question: a hidden room's 404 is worded unlike an unknown one's, so the two can be
      // told apart by anyone who holds a room's id. Bots and conversations above answer the two alike.
      const roomRead = async (id: string) => answer(await post(`/api/groups/${id}/read`, {}, headers()));
      expect(await roomRead(UNKNOWN)).toEqual({ status: 404, body: { error: "no such room" } });
      if (seesRoom) expect((await roomRead(room)).status).toBe(200);
      else expect(await roomRead(room)).toEqual({ status: 404, body: { error: "no such channel" } });
    });

    it("checks the scope before the wall, so an admin's route says the same of a hidden bot and an unknown one", async () => {
      const hidden = await get(`/api/bots/${bots.billing}/memory`, as("nurse"));
      expect(outcome(hidden)).toBe("403 scope");
      expect(answer(await get(`/api/bots/${UNKNOWN}/memory`, as("nurse")))).toEqual(answer(hidden));
    });

    it.each([
      ["its starter", () => as("owner"), 200],
      ["the colleague it is shared with", () => as("nurse"), 200],
      ["an admin", () => as("admin"), 404],
      ["a paired admin device", () => seeded("deviceAdmin"), 404],
      ["another staff member who sees the bot", () => as("head"), 404],
      ["no credential on this machine", () => ({}), 404],
    ] as const)("shows a private conversation to %s: %s", async (_who, headers, status) => {
      expect((await get(`/api/threads/${ownersChat}/messages`, headers())).status).toBe(status);
    });
  });

  describe("how long a session lives", () => {
    const listed = async () => new Map<string, { createdAt: number; expiresAt: number; token?: true }>(
      ok(await get("/api/auth/sessions", as("owner"))).sessions.map((one: { id: string }) => [one.id, one]));
    const term = async (name: SeededName) => {
      const one = (await listed()).get(`seed-${name}`)!;
      return (one.expiresAt - one.createdAt) / DAY;
    };
    const aboutNowPlus = (at: number, ms: number) => {
      expect(at).toBeGreaterThan(Date.now() + ms - 60_000);
      expect(at).toBeLessThan(Date.now() + ms + 60_000);
    };

    it("opens for 30 days", async () => {
      const { session } = ok(await signIn("floater"));
      expect(session.expiresAt - session.createdAt).toBe(TERM);
    });

    it("slides to a full term on use once half or less is left, and not before", async () => {
      aboutNowPlus(ok(await get("/api/auth/session", seeded("halfLeft"))).expiresAt, TERM);
      ok(await get("/api/auth/session", seeded("moreThanHalf")));
      expect(await term("moreThanHalf")).toBe(1 + SESSIONS.moreThanHalf.left);
    });

    it("never slides past 180 days from when it was opened", async () => {
      ok(await get("/api/auth/session", seeded("nearCap")));
      expect(await term("nearCap")).toBe(180);
    });

    it("does not slide on a refused request", async () => {
      expect(outcome(await get("/api/auth/sessions", seeded("refusedHalfLeft")))).toBe("403 scope");
      expect(outcome(await get("/api/auth/session", { ...cookie(seededToken("refusedHalfLeft")), origin: EVIL }))).toBe("403 origin");
      expect(await term("refusedHalfLeft")).toBe(30);
    });

    it("never slides an access token, whose term is the one asked for", async () => {
      ok(await get("/api/auth/session", seeded("script")));
      expect(await term("script")).toBe(22);
      const { code } = ok(await post("/api/auth/pairing", { scopes: ["client"], tokenTtlMs: 3_600_000 }, as("owner")));
      const paired = ok(await post("/api/auth/pair", { code }));
      expect(paired.session).toMatchObject({ token: true, scopes: ["client"] });
      expect(paired.session.expiresAt - paired.session.createdAt).toBe(3_600_000);
    });

    it("forgets an expired session", async () => {
      expect((await listed()).has("seed-expired")).toBe(false);
    });
  });

  describe("the session cookie", () => {
    const set = (token: string, secure = false) => new RegExp(`^${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=(\\d+)${secure ? "; Secure" : ""}$`);
    const maxAge = (reply: Reply, token: string, secure = false) => {
      expect(reply.cookies).toHaveLength(1);
      expect(reply.cookies[0]).toMatch(set(token, secure));
      return Number(set(token, secure).exec(reply.cookies[0]!)![1]);
    };
    const fullTerm = (seconds: number) => {
      expect(seconds).toBeGreaterThan(TERM / 1000 - 60);
      expect(seconds).toBeLessThanOrEqual(TERM / 1000);
    };

    it("is set by a password sign-in, named for the port and environment, and the token is nowhere else", async () => {
      const reply = await signIn("floater");
      const token = tokenOf(reply);
      expect(token).toMatch(/^omb_sess_[A-Za-z0-9_-]{43}$/);
      fullTerm(maxAge(reply, token));
      expect(reply.body).not.toHaveProperty("token");
      expect(reply.text).not.toContain(token);
    });

    it("is Secure when the proxy says https", async () => {
      const reply = await signIn("floater", PASSWORD, { "x-forwarded-proto": "https" });
      const token = tokenOf(reply);
      fullTerm(maxAge(reply, token, true));
      fullTerm(maxAge(await get("/api/auth/session", { ...cookie(token), "x-forwarded-proto": "https" }), token, true));
    });

    it("is sent again on every accepted cookie request, with what is left of the term", async () => {
      fullTerm(maxAge(await get("/api/auth/session", cookie(tokens.floater!)), tokens.floater!));
      fullTerm(maxAge(await get("/api/auth/session", cookie(seededToken("cookieHalfLeft"))), seededToken("cookieHalfLeft")));
      const notYet = maxAge(await get("/api/auth/session", cookie(seededToken("moreThanHalf"))), seededToken("moreThanHalf"));
      expect(notYet).toBeLessThanOrEqual((SESSIONS.moreThanHalf.left * DAY) / 1000);
      expect(notYet).toBeGreaterThan((SESSIONS.moreThanHalf.left * DAY) / 1000 - 600);
    });

    it("is not sent for a bearer request or a refused one", async () => {
      expect((await get("/api/auth/session", as("floater"))).cookies).toEqual([]);
      expect((await get("/api/auth/sessions", cookie(tokens.floater!))).cookies).toEqual([]);
    });

    it("also works as a bearer for a password session", async () => {
      expect(ok(await get("/api/auth/session", bearer(tokens.floater!))).via).toBe("bearer");
    });

    it.each([
      ["its own page's Origin", () => ({ origin: base }), "200", "200"],
      ["no Origin at all", () => ({}), "200", "200"],
      ["Sec-Fetch-Site cross-site but no Origin", () => ({ "sec-fetch-site": "cross-site" }), "200", "200"],
      ["its own host under another scheme", () => ({ origin: base.replace("http:", "https:") }), "403 origin", "403 origin"],
      ["the https page the proxy names", () => ({ origin: base.replace("http:", "https:"), "x-forwarded-proto": "https" }), "200", "200"],
      ["another site", () => ({ origin: EVIL }), "403 origin", "403 origin"],
      ["an opaque Origin", () => ({ origin: "null" }), "403 origin", "403 origin"],
    ] as const)("for a password session with %s: read %s, change %s", async (_name, headers, read, change) => {
      const sent = { ...cookie(tokens.floater!), ...headers() };
      expect(outcome(await get("/api/auth/session", sent))).toBe(read);
      expect(outcome(await post("/api/auth/stream-ticket", {}, sent))).toBe(change);
    });

    it.each([
      ["no Origin at all", () => ({}), "403 own-page"],
      ["its own page's Origin", () => ({ origin: base }), "200"],
      ["Sec-Fetch-Site same-origin", () => ({ "sec-fetch-site": "same-origin" }), "200"],
      ["Sec-Fetch-Site same-site", () => ({ "sec-fetch-site": "same-site" }), "403 own-page"],
      ["another site", () => ({ origin: EVIL }), "403 origin"],
    ] as const)("for a browser-only session, a change with %s answers %s", async (_name, headers, change) => {
      const sent = { ...cookie(seededToken("browserOnly")), ...headers() };
      expect(outcome(await post("/api/auth/stream-ticket", {}, sent))).toBe(change);
    });

    it("is set by pairing only when the browser asks, and pairing takes JSON only", async () => {
      const open = async () => ok(await post("/api/auth/pairing", { scopes: ["client"] }, as("owner"))).code as string;
      const withCookie = await post("/api/auth/pair", { code: await open(), cookie: true });
      fullTerm(maxAge(withCookie, tokenOf(withCookie)));
      expect(withCookie.body).not.toHaveProperty("token");
      const code = await open();
      expect((await post("/api/auth/pair", { code }, { "content-type": "text/plain" })).status).toBe(415);
      const plain = await post("/api/auth/pair", { code });
      expect(plain.cookies).toEqual([]);
      expect(ok(plain).token).toMatch(/^omb_sess_[A-Za-z0-9_-]{43}$/);
      expect((await post("/api/auth/pair", { code }, from("203.0.113.60"))).status).toBe(401);
    });

    it("is cleared by signing out, which ends the session", async () => {
      const token = tokenOf(await signIn("floater"));
      const reply = await post("/api/auth/logout", {}, cookie(token));
      expect(reply.cookies).toEqual([`${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`]);
      expect(outcome(await get("/api/auth/session", cookie(token)))).toBe("401 dead-session");
    });
  });

  describe("stream tickets", () => {
    const ticket = async (headers: Record<string, string>) => ok(await post("/api/auth/stream-ticket", {}, headers)).ticket as string;
    const remote = () => ({ ...from("198.51.100.7"), host: "clinic.example" });
    const open = async (value: string) => outcome(await get(`/api/events?ticket=${value}`, remote()));

    it("open the event stream once, and nothing else", async () => {
      const one = await ticket(as("floater"));
      expect(one).toMatch(/^omb_tick_[A-Za-z0-9_-]{32}$/);
      expect(outcome(await get(`/api/bots?ticket=${one}`, remote()))).toBe("403 proxied");
      expect(await open(one)).toBe("200");
      expect(await open(one)).toBe("401 dead-session");
    });

    it("keep the newest five of a session, and die with it", async () => {
      const token = tokenOf(await signIn("floater"));
      const issued: string[] = [];
      for (let count = 0; count < 6; count++) issued.push(await ticket(bearer(token)));
      expect(await open(issued[0]!)).toBe("401 dead-session");
      expect(await open(issued[1]!)).toBe("200");
      ok(await post("/api/auth/logout", {}, bearer(token)));
      expect(await open(issued[2]!)).toBe("401 dead-session");
    });

    it("are not issued to a local caller, which needs none", async () => {
      expect(outcome(await post("/api/auth/stream-ticket"))).toBe("403 service");
    });
  });

  describe("passwords over HTTP", () => {
    it("verifies a stored NFC hash against the same text typed decomposed, and keeps every space", async () => {
      const decomposed = ACCENTED_PASSWORD.normalize("NFD");
      expect(decomposed).not.toBe(ACCENTED_PASSWORD);
      expect(outcome(await signIn("accents", decomposed, from("203.0.113.40")))).toBe("200");
      expect(outcome(await signIn("accents", `${ACCENTED_PASSWORD} `, from("203.0.113.40")))).toBe("401 password_wrong");
    });

    it("gives a wrong password, a disabled account and an unknown address the same answer", async () => {
      const refusals = [
        await signIn("floater", "not the password at all", from("203.0.113.41")),
        await signIn("leaver", PASSWORD, from("203.0.113.42")),
        await post("/api/auth/password", { username: "nobody@clinic.example", password: PASSWORD }, from("203.0.113.43")),
      ];
      expect(refusals.map(outcome)).toEqual(Array(3).fill("401 password_wrong"));
      expect(new Set(refusals.map((reply) => reply.text)).size).toBe(1);
      expect(refusals.flatMap((reply) => reply.cookies)).toEqual([]);
    });

    it("matches an email whatever its case and surrounding spaces", async () => {
      const reply = await post("/api/auth/password", { username: `  ${PEOPLE.floater.email.toUpperCase()} `, password: PASSWORD }, from("203.0.113.44"));
      expect(outcome(reply)).toBe("200");
    });

    it("counts a new password in UTF-16 units, and ends the older sessions when it changes", async () => {
      const before = tokenOf(await signIn("changer"));
      const change = (newPassword: string) => post("/api/auth/password/change", { username: PEOPLE.changer.email, password: PASSWORD, newPassword }, from("203.0.113.45"));
      expect(outcome(await change("elevenchars"))).toBe("400 password_weak");
      const sixAstral = "\u{1F511}".repeat(6);
      const after = tokenOf(await change(sixAstral));
      expect(outcome(await get("/api/auth/session", bearer(before)))).toBe("401 dead-session");
      expect(outcome(await get("/api/auth/session", bearer(after)))).toBe("200");
      expect(outcome(await signIn("changer", sixAstral, from("203.0.113.45")))).toBe("200");
    });
  });

  describe("a change to a person ends their sessions", () => {
    it("on losing the admin role, and on being disabled", async () => {
      const wasAdmin = tokenOf(await signIn("mover", PASSWORD, from("203.0.113.50")));
      expect(ok(await get("/api/auth/session", bearer(wasAdmin))).scopes).toEqual(["admin", "client"]);
      const people = ok(await get("/api/people", as("owner"))).people as Array<{ id: string; email: string }>;
      const id = people.find((person) => person.email === PEOPLE.mover.email)!.id;
      ok(await send(base, "PATCH", `/api/people/${id}`, as("owner"), { role: "staff" }));
      expect(outcome(await get("/api/auth/session", bearer(wasAdmin)))).toBe("401 dead-session");
      const asStaff = tokenOf(await signIn("mover", PASSWORD, from("203.0.113.50")));
      expect(ok(await get("/api/auth/session", bearer(asStaff))).scopes).toEqual(["client"]);
      ok(await send(base, "PATCH", `/api/people/${id}`, as("owner"), { status: "disabled" }));
      expect(outcome(await get("/api/auth/session", bearer(asStaff)))).toBe("401 dead-session");
      expect(outcome(await signIn("mover", PASSWORD, from("203.0.113.50")))).toBe("401 password_wrong");
    });
  });

  // Last: these lock sources out, the local one included.
  describe("lockouts", () => {
    const wrong = (headers: Record<string, string>) => signIn("floater", "not the password at all", headers);
    const times = async (count: number, attempt: () => Promise<Reply>) => {
      const answers: string[] = [];
      for (let i = 0; i < count; i++) answers.push(outcome(await attempt()));
      return answers;
    };

    it("locks a source after ten wrong passwords for at most a minute, even for the right one; another source is free", async () => {
      const source = from("203.0.113.5");
      expect(await times(10, () => wrong(source))).toEqual(Array(10).fill("401 password_wrong"));
      const locked = await signIn("floater", PASSWORD, source);
      expect(outcome(locked)).toBe("429 too_many");
      expect(locked.cookies).toEqual([]);
      const seconds = Number(/(\d+)/.exec(locked.body.error)![1]);
      expect(seconds).toBeGreaterThan(40);
      expect(seconds).toBeLessThanOrEqual(60);
      // The lock is the address's, so a different account and the password change are held too.
      expect(outcome(await signIn("nurse", PASSWORD, source))).toBe("429 too_many");
      expect(outcome(await post("/api/auth/password/change", { username: PEOPLE.floater.email, password: PASSWORD, newPassword: "another long password" }, source))).toBe("429 too_many");
      // Only the last hop, the one the proxy on this machine wrote, names the source.
      expect(outcome(await signIn("floater", PASSWORD, from("198.51.100.9, 203.0.113.5")))).toBe("429 too_many");
      expect(outcome(await signIn("floater", PASSWORD, from("203.0.113.5, 198.51.100.9")))).toBe("200");
      // Pairing keeps its own count.
      const { code } = ok(await post("/api/auth/pairing", { scopes: ["client"] }, as("owner")));
      expect(outcome(await post("/api/auth/pair", { code }, source))).toBe("200");
    });

    // DECISIONS 112: a sign-in forgives only the wrong passwords typed for that same account.
    it("forgets a person's own wrong passwords when they sign in", async () => {
      const source = from("203.0.113.7");
      for (let round = 0; round < 2; round++) {
        expect(await times(9, () => wrong(source))).toEqual(Array(9).fill("401 password_wrong"));
        expect(outcome(await signIn("floater", PASSWORD, source))).toBe("200");
      }
    });

    it("does not forgive guesses at one account when another signs in from the same source (DECISIONS 112)", async () => {
      const source = from("203.0.113.70");
      expect(await times(9, () => wrong(source))).toEqual(Array(9).fill("401 password_wrong"));
      expect(outcome(await signIn("nurse", PASSWORD, source))).toBe("200");
      expect(await times(2, () => wrong(source))).toEqual(["401 password_wrong", "429 too_many"]);
      expect(outcome(await signIn("nurse", PASSWORD, source))).toBe("429 too_many");
    });

    it("counts parallel wrong passwords as they start, so a burst gets ten answers and then the lock (DECISIONS 112)", async () => {
      const source = from("203.0.113.71");
      const burst = (await Promise.all(Array.from({ length: 40 }, () => wrong(source)))).map(outcome);
      expect(burst.filter((answer) => answer === "401 password_wrong")).toHaveLength(10);
      expect(burst.filter((answer) => answer === "429 too_many")).toHaveLength(30);
      expect(outcome(await signIn("floater", PASSWORD, source))).toBe("429 too_many");
    });

    it("signs in several people behind one address at the same moment", async () => {
      const source = from("203.0.113.72");
      const who = ["owner", "admin", "head", "nurse", "clerk"] as const;
      expect((await Promise.all(who.map((name) => signIn(name, PASSWORD, source)))).map(outcome)).toEqual(Array(who.length).fill("200"));
    });

    it("counts wrong current passwords on the change route", async () => {
      const source = from("203.0.113.8");
      const change = () => post("/api/auth/password/change", { username: PEOPLE.floater.email, password: "not the password at all", newPassword: "another long password" }, source);
      expect(await times(10, change)).toEqual(Array(10).fill("401 password_wrong"));
      expect(outcome(await signIn("floater", PASSWORD, source))).toBe("429 too_many");
    });

    it("does not count a request that names no password", async () => {
      const source = from("203.0.113.9");
      expect(await times(12, () => post("/api/auth/password", {}, source))).toEqual(Array(12).fill("400 missing"));
      expect(outcome(await signIn("floater", PASSWORD, source))).toBe("200");
    });

    it("counts an IPv6 /64 as one source, and an IPv4 address the same however it is written", async () => {
      let host = 0;
      expect(await times(10, () => wrong(from(`2001:db8:aa:bb::${(++host).toString(16)}`)))).toEqual(Array(10).fill("401 password_wrong"));
      expect(outcome(await signIn("floater", PASSWORD, from("2001:DB8:AA:BB:ffff::1")))).toBe("429 too_many");
      expect(outcome(await signIn("floater", PASSWORD, from("2001:db8:aa:bc::1")))).toBe("200");
      expect(await times(10, () => wrong(from("::ffff:203.0.113.60")))).toEqual(Array(10).fill("401 password_wrong"));
      expect(outcome(await signIn("floater", PASSWORD, from("203.0.113.60")))).toBe("429 too_many");
      expect(outcome(await signIn("floater", PASSWORD, from("203.0.113.61")))).toBe("200");
    });

    // A local program can write X-Forwarded-For; without the install's secret it names nobody.
    it("counts a local caller as this machine, whatever address it writes, unless it sends the proxy secret", async () => {
      const unsigned = (address: string) => ({ "x-forwarded-for": address });
      const forged = (address: string) => ({ ...unsigned(address), "proxy-authorization": "q".repeat(PROXY_SECRET.length) });
      let host = 80;
      expect(await times(5, () => wrong(unsigned(`203.0.113.${host++}`)))).toEqual(Array(5).fill("401 password_wrong"));
      expect(await times(3, () => wrong(forged(`203.0.113.${host++}`)))).toEqual(Array(3).fill("401 password_wrong"));
      expect(await times(2, () => wrong({}))).toEqual(Array(2).fill("401 password_wrong"));
      for (const headers of [unsigned("203.0.113.99"), forged("203.0.113.100"), {}]) expect(outcome(await signIn("floater", PASSWORD, headers))).toBe("429 too_many");
      // The proxy that holds the secret still names its visitors.
      expect(outcome(await signIn("floater", PASSWORD, from("203.0.113.99")))).toBe("200");
      expect(log).not.toContain(PROXY_SECRET);
      // The server says why, once.
      if (!EXTERNAL) expect(log.match(/proxy: a request named a client address in X-Forwarded-For without this install's proxy secret/g)).toHaveLength(1);
    });

    it("locks a source after five wrong pairing codes, even for a good one; another source is free", async () => {
      const { code } = ok(await post("/api/auth/pairing", { scopes: ["client"] }, as("owner")));
      const guess = (source: string) => post("/api/auth/pair", { code: "AAAA-AAAA-AAAA" }, from(source));
      expect((await times(5, () => guess("203.0.113.20"))).map((answer) => answer.slice(0, 3))).toEqual(Array(5).fill("401"));
      expect((await post("/api/auth/pair", { code }, from("203.0.113.20"))).status).toBe(429);
      expect((await post("/api/pair", { credential: code }, from("203.0.113.20"))).status).toBe(429);
      expect((await post("/api/auth/pair", { code }, from("203.0.113.21"))).status).toBe(200);
    });

    it("burns the open codes at the fifth wrong one, instead of locking the address a proxy that names no client would give everyone", async () => {
      const open = async () => ok(await post("/api/auth/pairing", { scopes: ["client"] }, as("owner"))).code as string;
      const guess = () => post("/api/auth/pair", { code: "AAAA-AAAA-AAAA" });
      const [first, second] = [await open(), await open()];
      expect((await times(4, guess)).map((answer) => answer.slice(0, 3))).toEqual(Array(4).fill("401"));
      expect((await post("/api/auth/pair", { code: first })).status).toBe(200);
      expect((await guess()).status).toBe(401);
      expect((await post("/api/auth/pair", { code: second })).status).toBe(401);
      expect((await post("/api/auth/pair", { code: await open() })).status).toBe(200);
    });
  });
});
