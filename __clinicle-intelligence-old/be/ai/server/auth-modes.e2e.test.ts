// The same credential x endpoint characterization as auth-matrix.e2e.test.ts, for the two places where a local request
// is the owner: one person's own server, and the desktop app (its owner capability and its companion's).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { outcome, seededToken, send } from "./testing/auth-matrix.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const OWNER = "o".repeat(43);
const COMPANION = "p".repeat(43);
const EVIL = "https://evil.example";
/** Any one of these makes a request remote. Spelled out here: a replacement must know every one. */
const PROXY_HEADERS = [
  "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "forwarded",
  "x-real-ip", "cf-connecting-ip", "true-client-ip", "x-client-ip",
];
const OK = "200";
/** The health route answers a stranger the app's name alone. */
const PUBLIC = "200 public";
const SCOPE = "403 scope";
const ENDPOINTS: ReadonlyArray<[method: string, path: string, body?: unknown]> = [
  ["GET", "/api/health"],
  ["GET", "/api/auth/session"],
  ["GET", "/api/bots?messages=0"],
  ["GET", "/api/config"],
  ["PUT", "/api/config", { profile: { name: "Front desk" } }],
  ["POST", "/api/auth/pairing", { label: "matrix" }],
  ["POST", "/api/auth/stream-ticket", {}],
];
const everything = ENDPOINTS.map(() => OK);
const all = (refusal: string) => [PUBLIC, ...ENDPOINTS.slice(1).map(() => refusal)];
const clientRow = [OK, OK, OK, OK, SCOPE, SCOPE, OK];

function server(env: (port: number) => Record<string, string>, imports: string[] = []) {
  let child: ChildProcess | undefined;
  let home = "";
  let log = "";
  const it_ = {
    base: "",
    port: 0,
    async start() {
      home = mkdtempSync(join(tmpdir(), "omb-auth-modes-"));
      it_.port = await freePortBlock([0, 1]);
      it_.base = `http://127.0.0.1:${it_.port}`;
      child = spawn(process.execPath, [...imports.flatMap((file) => ["--import", pathToFileURL(join(SERVER_DIR, "testing", file)).href]), join(SERVER_DIR, "index.ts")], {
        cwd: join(SERVER_DIR, ".."),
        env: {
          ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
          HOME: home, USERPROFILE: home, OMB_PORT: String(it_.port), OMB_WEBHOOK_PORT: String(it_.port + 1),
          VITEST: "true", OMB_DISABLE_MODEL_MANIFEST_FETCH: "1", OMB_DISABLE_ANNOUNCEMENTS: "1", ...env(it_.port),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout!.on("data", (chunk) => (log += chunk));
      child.stderr!.on("data", (chunk) => (log += chunk));
      const deadline = Date.now() + 40_000;
      for (;;) {
        try { if ((await send(it_.base, "GET", "/api/health")).status === 200) return; } catch { /* not up yet */ }
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(`server never came up:\n${log}`);
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    },
    async stop() {
      await waitForExit(child, { signal: "SIGTERM" });
      if (home) await removeTempDir(home);
    },
    async row(headers: Record<string, string>) {
      const answers: string[] = [];
      for (const [method, path, body] of ENDPOINTS) {
        const reply = await send(it_.base, method, path, headers, body);
        answers.push(path === "/api/health" && reply.status === 200 && reply.body.pid === undefined ? PUBLIC : outcome(reply));
      }
      return answers;
    },
    /** A device paired with a code made by `maker`: its bearer header. */
    async pair(scopes: string[] | undefined, maker: Record<string, string> = {}) {
      const opened = await send(it_.base, "POST", "/api/auth/pairing", maker, scopes ? { scopes } : {});
      expect(opened.status, opened.text).toBe(200);
      const paired = await send(it_.base, "POST", "/api/auth/pair", {}, { code: opened.body.code });
      expect(paired.status, paired.text).toBe(200);
      return { authorization: `Bearer ${paired.body.token as string}` };
    },
  };
  return it_;
}

describe.skipIf(process.platform === "win32")("one person's own server: a local program is the owner", () => {
  const own = server(() => ({}));
  const devices: Record<string, Record<string, string>> = {};
  beforeAll(async () => {
    await own.start();
    devices.unnamed = await own.pair(undefined);
    devices.admin = await own.pair(["admin", "client"]);
  }, 60_000);
  afterAll(() => own.stop());

  const ROWS: ReadonlyArray<[credential: string, headers: () => Record<string, string>, expected: string[]]> = [
    ["no credential", () => ({}), everything],
    ["a bearer that is not a session token is ignored", () => ({ authorization: "Bearer not-a-session" }), everything],
    ["a local page's Origin without browser headers", () => ({ origin: "http://localhost:5173" }), everything],
    ["Host localhost", () => ({ host: `localhost:${own.port}` }), everything],
    ["Host [::1]", () => ({ host: `[::1]:${own.port}` }), everything],
    ["Host elsewhere in 127/8", () => ({ host: "127.9.9.9" }), everything],
    ["a Host that is not this machine", () => ({ host: "clinic.example" }), all("403 host")],
    ["another site's Origin", () => ({ origin: EVIL }), all("403 origin")],
    ["a browser (Sec-Fetch-Site)", () => ({ "sec-fetch-site": "same-origin" }), all("401 browser")],
    ["a browser (Sec-Fetch-Dest)", () => ({ "sec-fetch-dest": "empty" }), all("401 browser")],
    ["Node's own fetch (Sec-Fetch-Mode alone)", () => ({ "sec-fetch-mode": "cors" }), everything],
    ...PROXY_HEADERS.map((name): [string, () => Record<string, string>, string[]] => [`a proxy that sets ${name}`, () => ({ [name]: "198.51.100.7" }), all("403 proxied")]),
    ["an unknown session bearer", () => ({ authorization: `Bearer ${seededToken("neverIssued")}` }), all("401 dead-session")],
    ["a device paired without naming scopes", () => devices.unnamed!, clientRow],
    ["a paired admin device", () => devices.admin!, everything],
    ["a paired admin device, remotely", () => ({ ...devices.admin!, host: "clinic.example", "x-forwarded-for": "198.51.100.7", "x-forwarded-proto": "https" }), everything],
    ["a paired device in a browser on another site (bearer, so no CSRF rule)", () => ({ ...devices.unnamed!, origin: EVIL, "sec-fetch-site": "cross-site" }), clientRow],
  ];

  it.each(ROWS)("%s", async (_credential, headers, expected) => {
    expect(await own.row(headers())).toEqual(expected);
  });

  it("tells a local caller it is the owner, and gives it no stream ticket", async () => {
    expect((await send(own.base, "GET", "/api/auth/session")).body).toMatchObject({ kind: "loopback", scopes: ["admin", "client"], role: "local" });
    expect((await send(own.base, "POST", "/api/auth/stream-ticket", {}, {})).body).toMatchObject({ ticket: null });
  });
});

describe.skipIf(process.platform === "win32")("the desktop app: a local change needs its owner capability", () => {
  // OMB_LOOPBACK_TRUST is set to show the desktop app ignores it.
  const desktop = server(() => ({ OMB_DESKTOP_PARENT: "1", OMB_TEST_DESKTOP_OWNER_TOKEN: OWNER, OMB_TEST_DESKTOP_COMPANION_TOKEN: COMPANION, OMB_LOOPBACK_TRUST: "service" }), ["desktop-parent.mjs"]);
  const owner = { "x-openmausbot-desktop-owner": OWNER };
  const companion = { "x-openmausbot-companion-auth": COMPANION, "x-openmausbot-companion": "1", "x-openmausbot-companion-device": "phone-1" };
  let device: Record<string, string> = {};
  beforeAll(async () => {
    await desktop.start();
    device = await desktop.pair(["client"], owner);
  }, 60_000);
  afterAll(() => desktop.stop());

  const REFUSED = "403 desktop-only";
  const reader = [OK, OK, OK, OK, REFUSED, REFUSED, REFUSED];
  const page = () => ({ ...owner, origin: desktop.base, "sec-fetch-site": "same-origin" });
  const ROWS: ReadonlyArray<[credential: string, headers: () => Record<string, string>, expected: string[]]> = [
    ["a local program with no capability reads only", () => ({}), reader],
    ["the owner capability", () => owner, everything],
    ["a wrong owner capability", () => ({ "x-openmausbot-desktop-owner": "x".repeat(43) }), reader],
    ["the companion's token as the owner's", () => ({ "x-openmausbot-desktop-owner": COMPANION }), reader],
    ["the app window's own page", page, everything],
    ["the capability on another site's page in that window", () => ({ ...owner, origin: EVIL, "sec-fetch-site": "cross-site" }), all("403 origin")],
    ["the capability on a same-site page at another port", () => ({ ...owner, origin: "http://127.0.0.1:1", "sec-fetch-site": "same-site" }), all("401 browser")],
    ["a browser without the capability", () => ({ "sec-fetch-site": "same-origin" }), all("401 browser")],
    ["the capability through a proxy", () => ({ ...owner, "x-forwarded-for": "198.51.100.7" }), all("403 proxied")],
    // A phone reaches what the sidecar's own list allows it (companion/src/routes.ts), as the owner, and nothing else.
    ["a phone through the companion", () => companion, [OK, "403 companion", OK, OK, "403 companion", "403 companion", "403 companion"]],
    ["the owner's token as the companion's", () => ({ ...companion, "x-openmausbot-companion-auth": OWNER }), all("403 companion")],
    ["a companion request without its mark", () => ({ ...companion, "x-openmausbot-companion": "0" }), all("403 companion")],
    ["a companion request naming no phone", () => ({ ...companion, "x-openmausbot-companion-device": "" }), all("403 companion")],
    ["a paired client device", () => device, clientRow],
  ];

  it.each(ROWS)("%s", async (_credential, headers, expected) => {
    expect(await desktop.row(headers())).toEqual(expected);
  });
});
