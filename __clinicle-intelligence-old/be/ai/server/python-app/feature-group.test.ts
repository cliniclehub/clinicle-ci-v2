// The generic feature path (python-ready spec): a `feature-*` group is forwarded only when named, carries the person
// it is for, and refuses a request holding a held secret before anything reaches the app.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { addHeldSecretScrubber } from "../../shared/redact.ts";
import { json, readBody } from "../harness/http.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS } from "../routes/table.ts";
import { HeldSecrets } from "../vault-store.ts";
import { createPythonForwardRoutes, FEATURE_HOLDS_SECRET, PYTHON_APP_BAD_REPLY, PYTHON_APP_UNAVAILABLE } from "./forward.ts";
import { activeGroups, featureGroup, PYTHON_ROUTE_GROUPS, type PythonRouteGroup } from "./groups.ts";
import { heldInRequest, SPLIT_ADDRESS_WORK, SPLIT_SEARCH_WORK } from "./held-body.ts";
import { createPythonApp, personContext } from "./index.ts";
import { signPrincipal, type PrincipalClaims } from "./principal.ts";

const KEY = Buffer.alloc(32, 9);
const OWNER: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const SERVICE: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };
const STAFF = { kind: "session", via: "cookie", scopes: ["client"], session: { id: "s-staff", email: "Staff@Clinic.test", scopes: ["client"] } } as unknown as RequestAuth;
const PAIRED = { kind: "session", via: "bearer", scopes: ["admin", "client"], session: { id: "s-paired", scopes: ["admin", "client"] } } as unknown as RequestAuth;
const NOTES = "/api/features/notes";
const SECRET = "HUNTER2SECRETVALUE";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const listen = (server: Server, target: string | number) =>
  new Promise<void>((resolve) => (typeof target === "number" ? server.listen(target, "127.0.0.1", () => resolve()) : server.listen(target, () => resolve())));

const held = (...secrets: string[]) => cleanups.push(addHeldSecretScrubber((text) => secrets.reduce((out, secret) => out.split(secret).join("***"), text), () => ({ generation: 1, holds: true, forms: secrets })));

interface Seen { method: string; url: string; body: string; accept: string | undefined; claims: PrincipalClaims }

/** A front server routing through the forwarder to a recording app, with each request's auth named by a header. The app
 * answers `answer()`, no notes by default. */
async function setup(groups: readonly PythonRouteGroup[] = activeGroups(["feature-notes"]).groups, answer: () => string = () => JSON.stringify({ notes: [] })) {
  const dir = mkdtempSync("/tmp/omb-feat-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = join(dir, "app.sock");
  const seen: Seen[] = [];
  const app = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const payload = String(req.headers["x-clinicle-principal"]).split(".")[1]!;
      seen.push({ method: req.method ?? "", url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8"), accept: req.headers.accept, claims: JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as PrincipalClaims });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(answer());
    });
  });
  await listen(app, socketPath);
  cleanups.push(() => new Promise<void>((resolve) => { app.closeAllConnections(); app.close(() => resolve()); }));
  const route = createPythonForwardRoutes({
    sidecar: { status: () => "ready", socketPath: () => socketPath, sign: (claims: PrincipalClaims) => signPrincipal(KEY, claims) },
    groups,
    contexts: { person: personContext },
  });
  const auths: Record<string, RequestAuth> = { owner: OWNER, service: SERVICE, staff: STAFF, paired: PAIRED };
  const front = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const out = await route({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: auths[String(req.headers["x-as"] ?? "owner")]!, json, readBody });
    if (out === PASS && !res.headersSent) json(res, 299, { passed: true });
  });
  await listen(front, 0);
  cleanups.push(() => new Promise<void>((resolve) => { front.closeAllConnections(); front.close(() => resolve()); }));
  const port = (front.address() as AddressInfo).port;
  const call = (method: string, path: string, body?: unknown, as = "owner", extra: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: IncomingMessage["headers"]; json: unknown }>((resolve, reject) => {
      const text = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
      const req = request({ host: "127.0.0.1", port, method, path, headers: { "x-as": as, ...extra, ...(text !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) } : {}) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json: raw ? JSON.parse(raw) as unknown : null });
        });
      });
      req.on("error", reject);
      req.end(text);
    });
  return { call, seen };
}

describe("featureGroup", () => {
  it("is a person-scoped JSON group that refuses held values, answers privately and never falls back", () => {
    const group = featureGroup("notes", NOTES);
    const { matches: _matches, ...rest } = group;
    expect(rest).toEqual({ name: "feature-notes", body: "json", fallback: false, timeoutMs: 10_000, context: "person", refusesHeld: true, noStore: true });
  });

  it("matches the prefix and paths under it for every method but HEAD", () => {
    const group = featureGroup("notes", NOTES);
    for (const method of ["GET", "POST", "DELETE", "PATCH"]) {
      for (const path of [NOTES, `${NOTES}/abc`, `${NOTES}/abc/def`]) expect(group.matches(method, path), `${method} ${path}`).toBe(true);
    }
    expect(group.matches("HEAD", NOTES)).toBe(false);
    expect(group.matches("HEAD", `${NOTES}/abc`)).toBe(false);
    for (const path of ["/api/features/notesx", "/api/features", "/api/features/note", `/x${NOTES}`]) expect(group.matches("GET", path), path).toBe(false);
  });

  it("registers feature-notes, forwarded only when named", () => {
    expect(PYTHON_ROUTE_GROUPS.filter((group) => group.name === "feature-notes")).toHaveLength(1);
    expect(activeGroups([]).groups.map((group) => group.name)).toEqual(["python-health"]);
    expect(activeGroups(["feature-notes"]).groups.map((group) => group.name)).toEqual(["python-health", "feature-notes"]);
    // No other group answers a feature path.
    const others = PYTHON_ROUTE_GROUPS.filter((group) => group.name !== "feature-notes");
    for (const method of ["GET", "POST", "DELETE"]) for (const group of others) expect(group.matches(method, `${NOTES}/n1`), group.name).toBe(false);
  });
});

describe("personContext", () => {
  it("is the session's person key, owner for owner loopback, and nobody for a service", () => {
    expect(personContext(STAFF)).toEqual({ person: personKey({ id: "s-staff", email: "Staff@Clinic.test" }) });
    expect(personContext(STAFF)).toEqual({ person: personKey({ id: "other", email: "staff@clinic.test" }) });
    expect(personContext(PAIRED)).toEqual({ person: personKey({ id: "s-paired" }) });
    expect(personContext(OWNER)).toEqual({ person: "owner" });
    expect(personContext(SERVICE)).toEqual({ person: null });
  });
});

describe("heldInRequest", () => {
  it("finds a held value in the path and query, percent-encoded, and in a body's keys, strings, numbers and JSON text", () => {
    held(SECRET, "555123");
    expect(heldInRequest(`${NOTES}?q=ok`, { text: "fine" })).toBe(false);
    // Percent-encoded text that holds nothing goes through, an address's escapes and a body's alike.
    expect(heldInRequest(`${NOTES}/n1?q=caf%C3%A9&next=%25252Fpath&rate=100%`, { text: "100%25 sure, caf%C3%A9" })).toBe(false);
    expect(heldInRequest(`${NOTES}?q=%48UNTER2SECRETVALUE`, undefined)).toBe(true);
    expect(heldInRequest(`${NOTES}?q=%2548UNTER2SECRETVALUE`, undefined)).toBe(true);
    expect(heldInRequest(`${NOTES}/${SECRET}`, {})).toBe(true);
    expect(heldInRequest(NOTES, { [SECRET]: 1 })).toBe(true);
    expect(heldInRequest(NOTES, { a: [{ b: `x ${SECRET} y` }] })).toBe(true);
    expect(heldInRequest(NOTES, { n: 555123 })).toBe(true);
    expect(heldInRequest(NOTES, { text: JSON.stringify({ a: SECRET }).replace("S", "\\" + "u0053") })).toBe(true);
    expect(heldInRequest(NOTES, { text: "%48UNTER2SECRETVALUE" })).toBe(true);
  });

  it("finds a value split across fields, read in order, with or without a space between", () => {
    held(SECRET, "hunter2 swordfish");
    expect(heldInRequest(NOTES, { title: "HUNTER2SEC", text: "RETVALUE" })).toBe(true);
    expect(heldInRequest(NOTES, ["HUNTER2", "SECRET", "VALUE"])).toBe(true);
    expect(heldInRequest(NOTES, { title: "hunter2", text: "swordfish" })).toBe(true);
    expect(heldInRequest(NOTES, { a: { b: "HUNTER2SEC" }, c: "RETVALUE" })).toBe(true);
    expect(heldInRequest(NOTES, { keys: { HUNTER2SEC: 1, RETVALUE: 2 } })).toBe(true);
    expect(heldInRequest(NOTES, { a: { b: "HUNTER2SEC" }, c: "nothing" })).toBe(false);
    // A key read on into its own value, and a value into the next key: listed as written, beside keys-first.
    expect(heldInRequest(NOTES, { label: "x", HUNTER2SEC: "RETVALUE" })).toBe(true);
    expect(heldInRequest(NOTES, { x: "HUNTER2SEC", RETVALUE: 1 })).toBe(true);
    expect(heldInRequest(NOTES, { a: "x", b: { HUNTER2SEC: "RETVALUE" } })).toBe(true);
    expect(heldInRequest(NOTES, { HUNTER2SEC: "x", y: "RETVALUE" })).toBe(false);
    expect(heldInRequest(NOTES, { title: "HUNTER2", text: "SECRET-VALUE" })).toBe(false);
  });
});

describe("heldInRequest, a value split over the address", () => {
  it("finds a value split between path, query and body, or across two query parameters, in either order", () => {
    held(SECRET);
    const [a, b, c] = ["HUNTER2", "SECRET", "VALUE"];
    for (const [path, body] of [
      [`${NOTES}?x=${a}${b}&y=${c}`, undefined],
      [`${NOTES}?y=${c}&x=${a}${b}`, undefined],
      [`${NOTES}?x=${a}&y=${b}&z=${c}`, undefined],
      [`${NOTES}?${a}${b}=1&${c}=2`, undefined],
      [`${NOTES}?x=%48UNTER2&y=SECRETVALUE`, undefined],
      [`${NOTES}/${a}${b}?q=${c}`, undefined],
      [`${NOTES}/${c}?q=${a}${b}`, undefined],
      [`${NOTES}/${a}/${b}${c}`, undefined],
      [`${NOTES}/${a}${b}`, { text: c }],
      [`${NOTES}?q=${a}${b}`, { title: "x", text: c }],
      [`${NOTES}?q=${c}`, { title: "x", text: `${a}${b}`, other: "y" }],
      [`${NOTES}/${a}?q=${b}`, { text: c }],
      [`${NOTES}?q=${a}`, { text: `${b}%56ALUE` }],
    ] as const) expect(heldInRequest(path, body), `${path} ${JSON.stringify(body)}`).toBe(true);
  });

  it("finds a value with a space split between two query parameters", () => {
    held("hunter2 swordfish");
    expect(heldInRequest(`${NOTES}?a=hunter2&b=swordfish`, undefined)).toBe(true);
    expect(heldInRequest(`${NOTES}?b=swordfish&a=hunter2+`, undefined)).toBe(true);
  });

  it("lets through a request whose parts do not make the value", () => {
    held(SECRET);
    for (const [path, body] of [
      [`${NOTES}?x=HUNTER2&y=VALUE`, undefined],
      [`${NOTES}/n1?q=HUNTER2SECRET`, { text: "VALU" }],
      [`${NOTES}?limit=5&q=caf%C3%A9`, { text: "buy milk", tags: ["a", "b"] }],
    ] as const) expect(heldInRequest(path, body), `${path} ${JSON.stringify(body)}`).toBe(false);
  });

  it("holds a request back while a scrubber cannot list what it masks", () => {
    cleanups.push(addHeldSecretScrubber((text) => text));
    expect(heldInRequest(`${NOTES}?q=ok`, undefined)).toBe(true);
    expect(heldInRequest(NOTES, undefined)).toBe(true);
    expect(heldInRequest(NOTES, { text: "ok" })).toBe(true);
  });

  it("finds a value holding a slash cut between the path's end or start and the query or body", () => {
    held("pass/word-lantern");
    for (const [path, body] of [
      [`${NOTES}/pass/word-?q=lantern`, undefined],
      [`${NOTES}/pass/word-`, { text: "lantern" }],
      [`${NOTES}/n1/pass/word-`, { text: "lantern" }],
      [`${NOTES}/word-lantern?q=pass/`, undefined],
      [`${NOTES}/n1/word-lantern`, { text: "pass/" }],
      [`${NOTES}/ass/word-lantern`, { text: "p" }],
      [`${NOTES}/pass%2Fword-`, { text: "lantern" }],
    ] as const) expect(heldInRequest(path, body), `${path} ${JSON.stringify(body)}`).toBe(true);
    expect(heldInRequest(`${NOTES}/pass/word-?q=candle`, { text: "lamp" })).toBe(false);
  });

  it("finds a value holding what reads as an escape, a plus or an equals sign, cut in two, as written or encoded", () => {
    held("amber%10lantern", "cedar+maple=birch&elm");
    for (const [path, body] of [
      [`${NOTES}?q=amber%2510`, { text: "lantern" }],
      [`${NOTES}?q=amber%10`, { text: "lantern" }],
      [`${NOTES}?q=lantern`, { text: "amber%10" }],
      [`${NOTES}/amber%2510?q=lantern`, undefined],
      [`${NOTES}?q=%2510lantern`, { text: "amber" }],
      [`${NOTES}?q=cedar+maple=`, { text: "birch&elm" }],
      [`${NOTES}?cedar+maple=bir`, { text: "ch&elm" }],
      [`${NOTES}?q=birch%26elm`, { text: "cedar+maple=" }],
    ] as const) expect(heldInRequest(path, body), `${path} ${JSON.stringify(body)}`).toBe(true);
  });

  it("reads each half decoded as far as an address or the body writes it, in either order", () => {
    held("amber %10lantern", "ward code", SECRET);
    for (const [path, body] of [
      [`${NOTES}?q=amber+%2510`, { x: "other", text: "lantern" }],
      [`${NOTES}?q=ward+%2563o`, { x: "other", text: "de" }],
      [`${NOTES}?q=RETVALUE`, { text: "%48UNTER2SEC" }],
    ] as const) expect(heldInRequest(path, body), `${path} ${JSON.stringify(body)}`).toBe(true);
  });

  it("takes the space a cut left out, whichever half the address holds", () => {
    held("hunter2 swordfish");
    for (const [path, body] of [
      [`${NOTES}?a=hunter2`, { x: "other", text: "swordfish" }],
      [`${NOTES}?b=swordfish`, { text: "hunter2", y: "other" }],
    ] as const) expect(heldInRequest(path, body), `${path} ${JSON.stringify(body)}`).toBe(true);
  });

  it("counts no feature's own /api/features/<name> as a part of a value", () => {
    held("sapi", "snotes", "featuresnotes", "apifeat", "notesXYZ");
    for (const [path, body] of [
      [NOTES, undefined],
      [`${NOTES}/`, undefined],
      [`${NOTES}/n1`, {}],
      [`${NOTES}?limit=5`, undefined],
      [NOTES, { text: "buy milk" }],
      [`${NOTES}?q=XYZ`, undefined],
    ] as const) expect(heldInRequest(path, body), `${path} ${JSON.stringify(body)}`).toBe(false);
    // The caller's own parts still are.
    expect(heldInRequest(`${NOTES}/s?q=api`, undefined)).toBe(true);
    expect(heldInRequest(`${NOTES}/snotes`, undefined)).toBe(true);
  });
});

describe("heldInRequest, the cost of looking for a value cut in two", () => {
  /** A query naming every character a saved key may start or end with, which any caller can send. */
  const everyCharacter = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/="].map((one, at) => `p${at}=${encodeURIComponent(one)}`).join("&");
  const shortTexts = Array.from({ length: 140_000 }, (_, at) => at.toString(36));

  it("takes bounded time over long saved keys, a query of single characters and a body of 140,000 short texts", () => {
    const values = Array.from({ length: 30 }, () => randomBytes(2400).toString("base64"));
    const saved = new HeldSecrets({ version: 1, secretValues: () => values });
    cleanups.push(addHeldSecretScrubber((text) => saved.scrub(text), () => saved.state(), () => saved.texts()));
    const started = performance.now();
    expect(heldInRequest(`${NOTES}?${everyCharacter}`, { a: shortTexts })).toBe(false);
    expect(heldInRequest(`${NOTES}?${"a&".repeat(7_000)}`, undefined)).toBe(false);
    // Searching every text for every place took over 10 seconds; the bounded look takes well under one.
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 60_000);

  it("refuses an address too long to look through, for the number of values held, and none while nothing is held", () => {
    const long = `${NOTES}?q=${"x".repeat(SPLIT_ADDRESS_WORK / 1_000)}`;
    const deep = `${NOTES}/${"x/".repeat(7_000)}`;
    expect([heldInRequest(long, undefined), heldInRequest(deep, undefined)]).toEqual([false, false]);
    held(...Array.from({ length: 1_000 }, (_, at) => `Saved-${at}-Value`));
    expect(heldInRequest(long, undefined)).toBe(true);
    expect(heldInRequest(deep, undefined)).toBe(true);
    expect(heldInRequest(`${NOTES}?q=${"x".repeat(200)}`, undefined)).toBe(false);
  });

  it("refuses a request whose other halves would take too long to look for", () => {
    // Every value starts with "q": a query ending in one makes each of them one to look for in all the other texts.
    held(...Array.from({ length: 200 }, (_, at) => `q-saved-${at}-value`));
    const body = { text: "x".repeat(SPLIT_SEARCH_WORK / 150) };
    expect(heldInRequest(NOTES, body)).toBe(false);
    expect(heldInRequest(`${NOTES}?find=zq`, body)).toBe(true);
    expect(heldInRequest(`${NOTES}?find=zq`, { text: "buy milk" })).toBe(false);
    expect(heldInRequest(`${NOTES}?find=buy+milk&limit=50`, { text: "buy milk" })).toBe(false);
  });
});

describe("forwarding a feature group", () => {
  it("forwards a clean body with the person it is for, and the app's answer", async () => {
    const { call, seen } = await setup();
    const answered = await call("POST", NOTES, { text: "buy milk" }, "staff");
    expect(answered).toMatchObject({ status: 200, json: { notes: [] } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: NOTES, body: JSON.stringify({ text: "buy milk" }) });
    expect(seen[0]!.claims.ctx).toEqual({ person: personKey({ id: "s-staff", email: "Staff@Clinic.test" }) });
    expect(answered.headers["cache-control"]).toBe("private, no-store");
    await call("GET", `${NOTES}?limit=5&q=caf%C3%A9`, undefined, "owner");
    expect(seen[1]).toMatchObject({ method: "GET", url: `${NOTES}?limit=5&q=caf%C3%A9`, body: "" });
    expect(seen[1]!.claims.ctx).toEqual({ person: "owner" });
    await call("GET", NOTES, undefined, "service");
    expect(seen[2]!.claims.ctx).toEqual({ person: null });
  });

  it("reads a DELETE with an empty body as {}", async () => {
    const { call, seen } = await setup();
    expect((await call("DELETE", `${NOTES}/n1`)).status).toBe(200);
    expect(seen.map(({ method, url, body }) => [method, url, body])).toEqual([["DELETE", `${NOTES}/n1`, "{}"]]);
  });

  it("refuses a held value in a key, a string, JSON in a string, across fields, or a percent-encoded path or query: 400, nothing sent", async () => {
    held(SECRET);
    const { call, seen } = await setup();
    const escaped = JSON.stringify({ a: SECRET }).replace("S", "\\" + "u0053");
    expect(escaped).not.toContain(SECRET);
    const refusedCalls: Array<[string, string, unknown?]> = [
      ["POST", NOTES, { [SECRET]: "x" }],
      ["POST", NOTES, { text: `note: ${SECRET}` }],
      ["POST", NOTES, { text: escaped }],
      ["POST", NOTES, { title: "HUNTER2SEC", text: "RETVALUE" }],
      ["POST", NOTES, { label: "x", HUNTER2SEC: "RETVALUE" }],
      ["POST", NOTES, { x: "HUNTER2SEC", RETVALUE: 1 }],
      ["GET", `${NOTES}?q=%48UNTER2SECRETVALUE`],
      ["GET", `${NOTES}?q=${SECRET}`],
      ["DELETE", `${NOTES}/%48UNTER2SECRETVALUE`],
      ["DELETE", `${NOTES}/n1`, { why: SECRET }],
    ];
    for (const [method, path, body] of refusedCalls) {
      const answered = await call(method, path, body);
      expect([answered.status, answered.json], `${method} ${path}`).toEqual([400, { error: FEATURE_HOLDS_SECRET }]);
      expect(answered.headers["cache-control"]).toBe("private, no-store");
    }
    expect(seen).toEqual([]);
  });

  it("does not pass the caller's Accept header to the app, which the held check does not read", async () => {
    held(SECRET);
    const { call, seen } = await setup();
    expect((await call("GET", NOTES, undefined, "owner", { accept: SECRET })).status).toBe(200);
    expect(seen.map(({ accept }) => accept)).toEqual([undefined]);
  });

  it("refuses a value split over the address, or between it and the body: 400, nothing sent", async () => {
    held(SECRET);
    const { call, seen } = await setup();
    for (const [method, path, body] of [
      ["GET", `${NOTES}?x=HUNTER2SEC&y=RETVALUE`],
      ["GET", `${NOTES}?y=RETVALUE&x=HUNTER2SEC`],
      ["DELETE", `${NOTES}/HUNTER2SEC?q=RETVALUE`],
      ["POST", `${NOTES}?q=HUNTER2SEC`, { text: "RETVALUE" }],
    ] as const) {
      const answered = await call(method, path, body);
      expect([answered.status, answered.json], `${method} ${path}`).toEqual([400, { error: FEATURE_HOLDS_SECRET }]);
    }
    expect(seen).toEqual([]);
  });

  it("answers 400 to a body nested too deeply to send on, and sends nothing", async () => {
    const { call, seen } = await setup();
    const depth = 100_000; // 600,000 bytes of objects: under the 1 MB body limit
    for (const body of [`${"[".repeat(depth)}${"]".repeat(depth)}`, `${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`]) {
      const answered = await call("POST", NOTES, body);
      expect([answered.status, answered.json]).toEqual([400, { error: "invalid body" }]);
      expect(answered.headers["cache-control"]).toBe("private, no-store");
    }
    expect(seen).toEqual([]);
  });

  it("masks in the app's reply a value held since it was stored, in a text, a key and a number", async () => {
    const stored = { notes: [{ id: "n1", text: `the code is ${SECRET}.`, createdAt: 5 }, { id: "n2", text: "buy milk", n: 555123, [SECRET]: true }] };
    const { call } = await setup(undefined, () => JSON.stringify(stored));
    expect((await call("GET", NOTES)).json).toEqual(stored);
    held(SECRET, "555123");
    expect((await call("GET", NOTES)).json).toEqual({ notes: [{ id: "n1", text: "the code is ***.", createdAt: 5 }, { id: "n2", text: "buy milk", n: "\u2022\u2022\u2022\u2022\u2022\u2022", "***": true }] });
  });

  it("answers 502, never the reply as stored, when it cannot be masked", async () => {
    let broken = false;
    cleanups.push(addHeldSecretScrubber((text) => { if (broken && text.includes("stored")) throw new Error("scrubber broke"); return text; }, () => ({ generation: 1, holds: false, forms: [] })));
    const { call } = await setup(undefined, () => JSON.stringify({ notes: [{ text: "stored" }] }));
    broken = true;
    expect(await call("GET", NOTES)).toMatchObject({ status: 502, json: { error: PYTHON_APP_BAD_REPLY } });
  });

  it("answers 503 and sends nothing when the scrubber fails", async () => {
    cleanups.push(addHeldSecretScrubber(() => { throw new Error("scrubber broke"); }));
    const { call, seen } = await setup();
    expect(await call("POST", NOTES, { text: "hello" })).toMatchObject({ status: 503, json: { error: PYTHON_APP_UNAVAILABLE } });
    expect(seen).toEqual([]);
  });

  it("leaves a group that does not refuse held values as it was", async () => {
    held(SECRET);
    const plain: PythonRouteGroup = { name: "plain", matches: (_m, path) => path === "/api/py/plain", body: "json", fallback: false, timeoutMs: 2_000 };
    const { call, seen } = await setup([plain]);
    expect((await call("POST", "/api/py/plain", { text: SECRET }, "owner", { accept: "application/json" })).status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.accept).toBe("application/json");
  });

  it("passes a HEAD, and every feature path while the group is not named", async () => {
    const { call, seen } = await setup();
    expect((await call("HEAD", NOTES)).status).toBe(299);
    const off = await setup(activeGroups([]).groups);
    expect((await off.call("POST", NOTES, { text: "x" })).json).toEqual({ passed: true });
    expect([...seen, ...off.seen]).toEqual([]);
  });
});

describe("createPythonApp", () => {
  it("turns on staff's feature routes only while a feature group is on", async () => {
    expect(createPythonApp({ dataDir: "/nonexistent", log: () => {}, env: {} }).featureGroupsOn).toBe(false);
  });

  it.runIf(process.platform !== "win32")("forwards feature-notes, with the built-in person context, only when OMB_PYTHON_ROUTES names it", async () => {
    const dir = mkdtempSync("/tmp/omb-feat-app-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const python = join(dir, "python");
    writeFileSync(python, `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(new URL("../testing/fake-python-app.mjs", import.meta.url))}" happy\n`);
    chmodSync(python, 0o755);
    const env = { OMB_PYTHON_APP: "1", OMB_PYTHON_APP_DIR: fileURLToPath(new URL("../../../app", import.meta.url)), OMB_PYTHON_BIN: python };
    const featuresOn: boolean[] = [];
    const ask = async (routes: string | undefined, contexts = {}) => {
      const data = mkdtempSync(join(dir, "d-"));
      const app = createPythonApp({ dataDir: data, log: () => {}, env: { ...env, ...(routes ? { OMB_PYTHON_ROUTES: routes } : {}) }, contexts });
      featuresOn.push(app.featureGroupsOn);
      const front = createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        const out = await app.routes({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: STAFF, json, readBody });
        if (out === PASS && !res.headersSent) json(res, 299, { passed: true });
      });
      try {
        expect(await app.sidecar!.whenReady(10_000)).toBe(true);
        await listen(front, 0);
        return await new Promise<{ status: number; body: { claims?: { ctx?: unknown } } }>((resolve, reject) => {
          const req = request({ host: "127.0.0.1", port: (front.address() as AddressInfo).port, method: "POST", path: NOTES, headers: { "content-type": "application/json" } }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
          });
          req.on("error", reject);
          req.end(JSON.stringify({ text: "hi" }));
        });
      } finally {
        front.closeAllConnections();
        await new Promise<void>((resolve) => front.close(() => resolve()));
        await app.close();
      }
    };
    const on = await ask("feature-notes");
    expect(on.status).toBe(200);
    expect(on.body.claims?.ctx).toEqual({ person: personKey({ id: "s-staff", email: "Staff@Clinic.test" }) });
    // A caller's own context of the same name wins: the built-in one is merged under them.
    expect((await ask("feature-notes", { person: () => ({ person: "given" }) })).body.claims?.ctx).toEqual({ person: "given" });
    expect(await ask(undefined)).toEqual({ status: 299, body: { passed: true } });
    expect(await ask("python-health")).toEqual({ status: 299, body: { passed: true } });
    // The app running is not enough: staff's feature routes wait for a feature group (request-auth.ts `pythonApp`).
    expect(featuresOn).toEqual([true, true, false, false]);
  }, 30_000);
});
