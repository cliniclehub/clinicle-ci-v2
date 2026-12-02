// The host socket's Knowledge Base write questions: answered only for a request of
// the `knowledge-write` group (a write, or the writer RPC's PDF), only about the agent its method and path name, and
// only while the app is the store's writer, whose reads here never set a file aside.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createKnowledgeStore, nameKey } from "../knowledge-base/store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBotKnowledge } from "../routes/bot-knowledge.ts";
import { KNOWLEDGE_READ_GROUP, KNOWLEDGE_WRITE_GROUP, knowledgeWriteTarget, knowledgeWriterOf, PYTHON_ROUTE_GROUPS, activeGroups } from "./groups.ts";
import { HOST_HEADER, signHostRequest, startPythonHost, type HostHandlers, type InflightRequest, type PythonHost } from "./host.ts";

const posix = process.platform !== "win32";
const owner = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
const FILE = "f".repeat(64);
const open: PythonHost[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function post(socketPath: string, path: string, body: string, headers: Record<string, string>): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** The host socket over a real store in "app" (or "here") mode, with b-edit editable and b-view only viewable. */
/** `writer` is the store's mode, `told` the writer the host socket was told (index.ts knowledgeWriterFor). */
async function subject(writer: "app" | "here" = "app", told: "app" | "here" = writer) {
  const dataDir = mkdtempSync("/tmp/omb-host-write-");
  dirs.push(dataDir);
  const here = createKnowledgeStore(dataDir);
  here.add("b-edit", { name: "Leave policy.txt", text: "Vacation requests need 5 days of notice." });
  writeFileSync(join(dataDir, "knowledge-base", "b-torn.json"), "{ torn");
  const prepared: string[] = [];
  const created = createBotKnowledge({
    knowledge: createKnowledgeStore(dataDir, { writer }), exists: (id) => id !== "b-gone", levelOf: (_auth, id) => (id === "b-view" ? "view" : "edit"),
    sharedWorkspace: true, writer: () => null, embeddingUrl: () => "http://127.0.0.1:11434/api/embed",
    prepareVectors: async (_url, texts) => { prepared.push(...texts); return texts.length; },
    embeddingStatus: async () => "model-not-pulled",
    dataRoomView: () => ({ documents: [], syncedAt: 7 }),
  });
  const key = randomBytes(32);
  const inflight = new Map<string, InflightRequest>();
  const handlers: HostHandlers = {
    // The visibility gate hides every agent: the write questions never ask it (the routes check rights again, not the gate).
    visibility: (_auth, ask) => ({ filtersThreads: true, hiddenThreads: [], bots: Object.fromEntries(ask.bots.map((id) => [id, { exists: true, visible: false }])), routines: {}, oddHidden: [] }),
    scrubHeld: (texts) => texts, usageFacts: () => ({}), threadsShown: () => ({ shown: [], oddShown: [] }), traceLive: () => ({ turns: [], bots: {} }), traceTitles: () => ({ titles: [] }),
    knowledge: () => created.host, knowledgeWrite: () => created.write,
  };
  const host = await startPythonHost({ socketPath: join(dataDir, "host.sock"), key: () => key, inflight, handlers, knowledgeWriter: told });
  open.push(host);
  let next = 0;
  /** A question about a request in flight: `method` and `path` are the request's, `group` its group. */
  /** A question about the request `rid`. */
  const about = (rid: string, path: string, question: unknown) => {
    const body = JSON.stringify(question);
    const header = signHostRequest(key, { rid, nonce: randomBytes(12).toString("base64url"), iat: Date.now(), path, body: Buffer.from(body) });
    return post(host.socketPath, path, body, { [HOST_HEADER]: header });
  };
  const askFor = (method: string | undefined, forwarded: string, path: string, question: unknown, group = KNOWLEDGE_WRITE_GROUP) => {
    const rid = `rid-${next++}`;
    inflight.set(rid, { auth: owner, path: forwarded, ...(method ? { method } : {}), group });
    return about(rid, path, question);
  };
  const digest = (bot: string) => createHash("sha256").update(readFileSync(join(dataDir, "knowledge-base", `${bot}.json`))).digest("hex");
  return { dataDir, askFor, about, here, prepared, digest, inflight };
}

const kb = (bot: string, rest = "") => `/api/bots/${bot}/knowledge${rest}`;

describe("knowledgeWriteTarget", () => {
  it("tells each write apart as the TypeScript route does, and nothing else", () => {
    expect(knowledgeWriteTarget("PUT", kb("b1", "/enabled"))).toEqual({ bot: "b1", op: "enabled" });
    expect(knowledgeWriteTarget("POST", kb("b1"))).toEqual({ bot: "b1", op: "upload" });
    expect(knowledgeWriteTarget("POST", kb("b1", "/pdf"))).toEqual({ bot: "b1", op: "pdf" });
    expect(knowledgeWriteTarget("PATCH", kb("b1", `/${FILE}`))).toEqual({ bot: "b1", op: "edit" });
    expect(knowledgeWriteTarget("DELETE", kb("b1", `/${FILE}`))).toEqual({ bot: "b1", op: "remove" });
    expect(knowledgeWriteTarget("DELETE", kb("b1", "/damaged"))).toEqual({ bot: "b1", op: "damaged" });
    for (const [method, path] of [
      ["GET", kb("b1")], ["GET", kb("b1", "/enabled")], ["PUT", kb("b1")], ["DELETE", kb("b1", "/enabled")], ["POST", kb("b1", "/ask")], ["DELETE", kb("b1", "/ask")],
      ["GET", kb("b1", `/${FILE}`)], ["POST", kb("b1", `/${FILE}`)], ["DELETE", kb("b1", `/${FILE}/original`)], ["", kb("b1")], ["PATCH", kb("b1", "/damaged")],
      ["POST", "/api/knowledge-bases"], ["POST", kb("bad id")], ["DELETE", kb("b1", `/${FILE.toUpperCase()}`)],
    ] as const) expect(knowledgeWriteTarget(method, path), `${method} ${path}`).toBeNull();
  });

  it("makes the app the writer only with both the write and the read groups, and turns the writes on only beside the reads", () => {
    expect(knowledgeWriterOf([{ name: KNOWLEDGE_WRITE_GROUP }, { name: KNOWLEDGE_READ_GROUP }])).toBe("app");
    expect(knowledgeWriterOf([{ name: KNOWLEDGE_WRITE_GROUP }])).toBe("here");
    expect(knowledgeWriterOf([{ name: KNOWLEDGE_READ_GROUP }])).toBe("here");
    const both = activeGroups(["knowledge-write", "knowledge-read"]);
    expect(both.unknown).toEqual([]);
    expect(both.refused).toBeUndefined();
    expect(both.groups.filter((group) => group.name === KNOWLEDGE_WRITE_GROUP)).toHaveLength(2);
    expect(knowledgeWriterOf(both.groups)).toBe("app");
    // The writes alone: refused, said once at start, and nothing of them forwarded.
    const alone = activeGroups(["knowledge-write"]);
    expect(alone).toEqual({ groups: PYTHON_ROUTE_GROUPS.filter((group) => group.always), unknown: [], refused: [{ name: KNOWLEDGE_WRITE_GROUP, needs: KNOWLEDGE_READ_GROUP }] });
    expect(knowledgeWriterOf(alone.groups)).toBe("here");
    expect(knowledgeWriterOf(activeGroups(["knowledge-read"]).groups)).toBe("here");
  });

  it("forwards the switch, an upload and a file's PATCH with their JSON body, the two DELETEs with none, and never the PDF upload", () => {
    const writes = PYTHON_ROUTE_GROUPS.filter((group) => group.name === KNOWLEDGE_WRITE_GROUP);
    const groupOf = (method: string, path: string) => writes.find((group) => group.matches(method, path));
    for (const [method, path] of [["PUT", kb("b1", "/enabled")], ["POST", kb("b1")], ["PATCH", kb("b1", `/${FILE}`)]] as const) expect(groupOf(method, path)?.body, `${method} ${path}`).toBe("json");
    for (const [method, path] of [["DELETE", kb("b1", `/${FILE}`)], ["DELETE", kb("b1", "/damaged")]] as const) expect(groupOf(method, path)?.body, `${method} ${path}`).toBe("none");
    for (const [method, path] of [["POST", kb("b1", "/pdf")], ["GET", kb("b1")], ["POST", kb("b1", "/ask")], ["DELETE", kb("b1", `/${FILE}/original`)], ["HEAD", kb("b1")], ["PUT", kb("b1")]] as const) {
      expect(groupOf(method, path), `${method} ${path}`).toBeUndefined();
    }
    // No TypeScript write runs while the app is down; each runs to its end after its caller left, as the route's does.
    for (const group of writes) expect(group).toMatchObject({ fallback: false, runsToEnd: true, noStore: true, prelude: KNOWLEDGE_WRITE_GROUP, timeoutMs: 30_000 });
    for (const group of writes) expect(group.bodyLimit ?? group.context ?? group.prepare ?? group.always ?? group.csv ?? group.bridge).toBeUndefined();
  });
});

describe.runIf(posix)("the Knowledge Base write questions", () => {
  it("answer the rights as the routes check them again, this server's name keys, and the file read here, never set aside", async () => {
    const { askFor, here, dataDir, digest } = await subject();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await askFor("POST", kb("b-edit"), "/v1/kb-rights", { bot: "b-edit", dataRoom: false })).toEqual({ status: 200, body: { exists: true, canEdit: true, canAsk: true, canSwitch: true } });
    expect(await askFor("POST", kb("b-view"), "/v1/kb-rights", { bot: "b-view" })).toEqual({ status: 200, body: { exists: true, canEdit: false, canAsk: false, canSwitch: true } });
    expect(await askFor("DELETE", kb("b-gone", `/${FILE}`), "/v1/kb-rights", { bot: "b-gone" })).toEqual({ status: 200, body: { exists: false } });
    const names = ["\uFB01le.TXT", "Fi\u00ADle.txt", "\u1C89a.txt", "lone \uD800.txt"];
    expect(await askFor("PATCH", kb("b-edit", `/${FILE}`), "/v1/kb-name-keys", { names })).toEqual({ status: 200, body: { keys: names.map(nameKey) } });
    expect(await askFor("POST", kb("b-edit", "/pdf"), "/v1/kb-store", { bot: "b-edit", digest: digest("b-edit") })).toEqual({ status: 200, body: { documents: here.list("b-edit"), enabled: true } });
    expect(await askFor("POST", kb("b-torn"), "/v1/kb-store", { bot: "b-torn", digest: digest("b-torn") })).toEqual({ status: 200, body: { damaged: true } });
    // Confirmed by the bytes the app read, never by the path: other bytes, or none, are "changed".
    expect(await askFor("POST", kb("b-torn"), "/v1/kb-store", { bot: "b-torn", digest: digest("b-edit") })).toEqual({ status: 200, body: { changed: true } });
    for (const odd of [undefined, "abc", "A".repeat(64), 7]) {
      expect((await askFor("POST", kb("b-torn"), "/v1/kb-store", { bot: "b-torn", ...(odd === undefined ? {} : { digest: odd }) })).status).toBe(400);
    }
    expect(readdirSync(join(dataDir, "knowledge-base")).sort()).toEqual(["b-edit.json", "b-torn.json"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("read the damaged copies alone for a write's view, for a copy whose name the app cannot read", async () => {
    const { askFor, dataDir } = await subject();
    writeFileSync(join(dataDir, "knowledge-base", "b-edit.damaged-999999999999999-aaaaaaaa.json"), "{ torn");
    const answered = await askFor("PUT", kb("b-edit", "/enabled"), "/v1/kb-store", { bot: "b-edit", want: ["damaged"] });
    expect(answered).toEqual({ status: 200, body: { damaged: { copies: 1, latestAt: expect.any(String) as unknown as string } } });
    // Nothing else without the digest, and nothing for the PDF upload, whose view is this server's.
    for (const want of [["list"], ["damaged", "list"], [], "damaged"]) {
      expect((await askFor("PUT", kb("b-edit", "/enabled"), "/v1/kb-store", { bot: "b-edit", want })).status, JSON.stringify(want)).toBe(400);
    }
    expect((await askFor("POST", kb("b-edit", "/pdf"), "/v1/kb-store", { bot: "b-edit", want: ["damaged"] })).status).toBe(400);
    expect((await askFor("PUT", kb("b-edit", "/enabled"), "/v1/kb-store", { bot: "b-view", want: ["damaged"] })).status).toBe(403);
  });

  it("show the Data Room's files with the rights for a write's view, never for the PDF upload's", async () => {
    const { askFor } = await subject();
    const rights = { exists: true, canEdit: true, canAsk: true, canSwitch: true };
    expect(await askFor("POST", kb("b-edit"), "/v1/kb-rights", { bot: "b-edit", dataRoom: true })).toEqual({ status: 200, body: { ...rights, dataRoom: { documents: [], syncedAt: 7 } } });
    expect(await askFor("POST", kb("b-edit", "/pdf"), "/v1/kb-rights", { bot: "b-edit", dataRoom: true })).toEqual({ status: 200, body: rights });
  });

  it("start the view's readiness and vectors where the routes do, and never for a deletion or the PDF upload", async () => {
    const { askFor, prepared } = await subject();
    for (const [method, forwarded] of [["PUT", kb("b-edit", "/enabled")], ["POST", kb("b-edit")], ["PATCH", kb("b-edit", `/${FILE}`)]] as const) {
      expect((await askFor(method, forwarded, "/v1/kb-readiness", { bot: "b-edit" })).status).toBe(200);
      expect(await askFor(method, forwarded, "/v1/kb-prepare-vectors", { bot: "b-edit" })).toEqual({ status: 200, body: {} });
    }
    for (const [method, forwarded] of [["DELETE", kb("b-edit", `/${FILE}`)], ["DELETE", kb("b-edit", "/damaged")]] as const) {
      expect((await askFor(method, forwarded, "/v1/kb-readiness", { bot: "b-edit" })).status).toBe(200);
      expect(await askFor(method, forwarded, "/v1/kb-prepare-vectors", { bot: "b-edit" })).toEqual({ status: 403, body: { error: "host: a deletion prepares no vectors" } });
    }
    for (const path of ["/v1/kb-readiness", "/v1/kb-prepare-vectors"]) {
      expect(await askFor("POST", kb("b-edit", "/pdf"), path, { bot: "b-edit" })).toEqual({ status: 403, body: { error: "host: the PDF upload's view is this server's" } });
    }
    expect(prepared.length).toBeGreaterThan(0);
  });

  it("answer nothing for another group's request, another agent, a request with no method, or a write that is not one", async () => {
    const { askFor } = await subject();
    const questions: Array<[string, Record<string, unknown>]> = [
      ["/v1/kb-rights", { bot: "b-edit" }], ["/v1/kb-name-keys", { names: ["a.txt"] }], ["/v1/kb-store", { bot: "b-edit", digest: "0".repeat(64) }],
      ["/v1/kb-readiness", { bot: "b-edit" }], ["/v1/kb-prepare-vectors", { bot: "b-edit" }],
    ];
    for (const [path, question] of questions) {
      expect((await askFor("POST", kb("b-edit"), path, question, "records")).body).toEqual({ error: "host: not a Knowledge Base read" });
      // A read gets the read questions' own answers (its kb-store reads as the routes read), never the writes'.
      if (path === "/v1/kb-rights" || path === "/v1/kb-name-keys") expect([400, 404]).toContain((await askFor("GET", kb("b-edit"), path, question, KNOWLEDGE_READ_GROUP)).status);
      expect(await askFor(undefined, kb("b-edit"), path, question)).toEqual({ status: 403, body: { error: "host: not a Knowledge Base write" } });
      expect(await askFor("GET", kb("b-edit"), path, question)).toEqual({ status: 403, body: { error: "host: not a Knowledge Base write" } });
      expect(await askFor("POST", kb("b-edit", "/ask"), path, question)).toEqual({ status: 403, body: { error: "host: not a Knowledge Base write" } });
    }
    for (const [path, question] of questions.filter(([path]) => path !== "/v1/kb-name-keys")) {
      expect(await askFor("POST", kb("b-other"), path, question)).toEqual({ status: 403, body: { error: "host: not the agent this request writes" } });
    }
    expect((await askFor("POST", kb("b-edit"), "/v1/kb-store", {})).status).toBe(400);
    expect((await askFor("POST", kb("b-edit"), "/v1/kb-name-keys", { names: "a.txt" })).status).toBe(400);
    expect((await askFor("POST", kb("b-edit"), "/v1/kb-name-keys", { names: Array.from({ length: 65 }, () => "a.txt") })).status).toBe(400);
    expect((await askFor("POST", kb("b-edit"), "/v1/kb-facts", { bot: "b-edit" })).status).toBe(404);
  });

  it("answer nothing while this server writes the store itself, whose reads set damaged files aside", async () => {
    const { askFor, dataDir } = await subject("here");
    for (const [path, question] of [["/v1/kb-store", { bot: "b-torn", digest: "0".repeat(64) }], ["/v1/kb-rights", { bot: "b-torn" }], ["/v1/kb-name-keys", { names: ["a.txt"] }]] as const) {
      expect(await askFor("POST", kb("b-torn"), path, question)).toEqual({ status: 403, body: { error: "host: the app is not this server's Knowledge Base writer" } });
    }
    // The store in "app" mode but the host socket told otherwise (or the reverse): the one value must agree, or nothing.
    for (const [mode, told] of [["app", "here"], ["here", "app"]] as const) {
      const odd = await subject(mode, told);
      expect(await odd.askFor("POST", kb("b-torn"), "/v1/kb-rights", { bot: "b-torn" })).toEqual({ status: 403, body: { error: "host: the app is not this server's Knowledge Base writer" } });
    }
    expect(readdirSync(join(dataDir, "knowledge-base")).sort()).toEqual(["b-edit.json", "b-torn.json"]);
  });

  it("let the app say it commits a Knowledge Base read or write still in flight, and nothing else", async () => {
    const { askFor, inflight } = await subject();
    const last = () => [...inflight.values()].at(-1)!;
    const before = performance.now();
    expect(await askFor("POST", kb("b-edit"), "/v1/kb-commit", {})).toEqual({ status: 200, body: {} });
    expect(last().committing).toBe(true);
    // When it was granted: the request's deadline restarts from it.
    expect(last().committedAt).toBeGreaterThanOrEqual(before);
    expect(last().committedAt).toBeLessThanOrEqual(performance.now());
    expect(await askFor("GET", kb("b-torn"), "/v1/kb-commit", {}, KNOWLEDGE_READ_GROUP)).toEqual({ status: 200, body: {} });
    expect(last().committing).toBe(true);
    for (const group of ["records", "knowledge-ask"]) {
      expect(await askFor("POST", kb("b-edit"), "/v1/kb-commit", {}, group)).toEqual({ status: 403, body: { error: "host: not a Knowledge Base read or write" } });
      expect(last().committing).toBeUndefined();
    }
    for (const odd of [{ rid: "x" }, [], null]) expect((await askFor("POST", kb("b-edit"), "/v1/kb-commit", odd)).status).toBe(400);
    const here = await subject("here");
    expect(await here.askFor("POST", kb("b-edit"), "/v1/kb-commit", {})).toEqual({ status: 403, body: { error: "host: the app is not this server's Knowledge Base writer" } });
    expect([...here.inflight.values()].at(-1)!.committing).toBeUndefined();
  });

  it("time every commit of one write from its own grant, the later one after the earlier", async () => {
    const { askFor, about, inflight } = await subject();
    await askFor("POST", kb("b-edit"), "/v1/kb-commit", {});
    const [rid, request] = [...inflight].at(-1)!;
    const first = request.committedAt!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const between = performance.now();
    expect(between).toBeGreaterThan(first);
    expect(await about(rid, "/v1/kb-commit", {})).toEqual({ status: 200, body: {} });
    expect(request.committedAt).toBeGreaterThanOrEqual(between);
    expect(request.committedAt).toBeLessThanOrEqual(performance.now());
  });

  it("answer a read's store question in the app's mode without setting a file aside: damaged as such, and by the bytes read", async () => {
    const { askFor, here, dataDir, digest } = await subject();
    const read = (question: Record<string, unknown>, bot = "b-torn") => askFor("GET", kb(bot), "/v1/kb-store", { bot, ...question }, KNOWLEDGE_READ_GROUP);
    expect(await read({ want: ["list", "damaged", "enabled"] })).toEqual({ status: 200, body: { damaged: true } });
    expect(await read({ want: ["enabled"] })).toEqual({ status: 200, body: { damaged: true } });
    // The copies alone never read the index.
    expect(await read({ want: ["damaged"] })).toEqual({ status: 200, body: { damaged: null } });
    expect(await read({ want: ["list", "enabled"] }, "b-edit")).toEqual({ status: 200, body: { documents: here.list("b-edit"), enabled: true } });
    expect(await read({ digest: digest("b-torn") })).toEqual({ status: 200, body: { damaged: true } });
    expect(await read({ digest: digest("b-edit") })).toEqual({ status: 200, body: { changed: true } });
    expect(await read({ digest: digest("b-edit") }, "b-edit")).toEqual({ status: 200, body: { documents: here.list("b-edit"), enabled: true } });
    for (const odd of ["abc", 7, "A".repeat(64)]) expect((await read({ digest: odd })).status).toBe(400);
    expect(readdirSync(join(dataDir, "knowledge-base")).sort()).toEqual(["b-edit.json", "b-torn.json"]);
    // While this server writes the store, its read sets the file aside as before, and takes no digest.
    const writer = await subject("here");
    const asked = (question: Record<string, unknown>) => writer.askFor("GET", kb("b-torn"), "/v1/kb-store", { bot: "b-torn", ...question }, KNOWLEDGE_READ_GROUP);
    expect(await asked({ digest: writer.digest("b-torn") })).toEqual({ status: 403, body: { error: "host: the app is not this server's Knowledge Base writer" } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await asked({ want: ["list", "damaged", "enabled"] })).toMatchObject({ status: 200, body: { documents: [], damaged: { copies: 1 }, enabled: true } });
    expect(warn).toHaveBeenCalled();
  });
});
