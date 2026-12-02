// The writer RPC's client, against a stand-in for the app on a Unix socket: what it signs and sends, the request it holds
// in flight while the app may ask about it, and how it reads each answer; and the agent deletion it runs once the app is
// the writer.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { ClientRequest, createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { KNOWLEDGE_PDF_LIMIT, KNOWLEDGE_PDF_PAGES, KNOWLEDGE_PDF_PASSAGES_LIMIT, KNOWLEDGE_PDF_TEXT_LIMIT } from "../../shared/knowledge-base.ts";
import { pagePassages } from "../knowledge-base/pdf.ts";
import { KNOWLEDGE_DOCUMENT_LIMITS, KNOWLEDGE_DOCUMENT_SECTIONS } from "../../shared/knowledge-document.ts";
import { KnowledgeStoreNotWriter, KnowledgeStoreUnavailable, KnowledgeStoreVersionError, LABEL_MAX, TABLE_HEADER_MAX } from "../knowledge-base/store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PYTHON_APP_BAD_REPLY, PYTHON_APP_TIMEOUT, PYTHON_APP_UNAVAILABLE } from "./forward.ts";
import type { InflightRequest } from "./host.ts";
import { KNOWLEDGE_WRITE_HEADER_MAX, KNOWLEDGE_WRITE_DOCUMENT_TYPE, KNOWLEDGE_WRITE_FILE_MAX, KNOWLEDGE_WRITE_REPLY_MAX, KnowledgeWriterUnreachable, createKnowledgeHolds, createKnowledgeWriterClient, deleteKnowledgeFiles, framedDocument, passagesMax, type KnowledgeWriterClient } from "./knowledge-writer.ts";
import { PRINCIPAL_HEADER, signInternalPrincipal, type PrincipalClaims } from "./principal.ts";
import type { PythonAppStatus } from "./sidecar.ts";

const posix = process.platform !== "win32";
const caller = { kind: "session", scopes: ["client"], session: { id: "s-1", email: "ada@clinic.test", scopes: ["client"] } } as unknown as RequestAuth;
const PDF_PATH = "/api/bots/b-1/knowledge/pdf";
const PDF = { bot: "b-1", name: "Guide.pdf", kind: "pdf" as const, passages: ["Wash hands."], pages: [1], bytes: Buffer.from("%PDF-1.4 guide") };
const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => { server.close(done); server.closeAllConnections(); })));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Seen { path: string; type: string; version: string; claims: PrincipalClaims; rid: string; raw: Buffer; inflight: InflightRequest | undefined }

/** A PDF's framed body read back: the header's length (4 bytes, big-endian), the JSON header, the bytes. */
function unframe(raw: Buffer): { header: unknown; bytes: Buffer } {
  const length = raw.readUInt32BE(0);
  return { header: JSON.parse(raw.subarray(4, 4 + length).toString("utf8")), bytes: raw.subarray(4 + length) };
}

/** A stand-in for the app: `answer` replies to each request; what it was sent, and what was in flight then, is kept. */
async function subject(answer: (seen: Seen, res: ServerResponse) => void, status: PythonAppStatus = "ready") {
  const dir = mkdtempSync("/tmp/omb-kbw-client-");
  dirs.push(dir);
  const key = randomBytes(32);
  const inflight = new Map<string, InflightRequest>();
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const principal = String(req.headers[PRINCIPAL_HEADER]);
      const claims = JSON.parse(Buffer.from(principal.split(".")[1]!, "base64url").toString("utf8")) as PrincipalClaims;
      const rid = String(req.headers["x-request-id"]);
      const one = { path: req.url ?? "", type: String(req.headers["content-type"]), version: principal.split(".")[0]!, claims, rid, raw: Buffer.concat(chunks), inflight: inflight.get(rid) };
      seen.push(one);
      answer(one, res);
    });
  });
  servers.push(server);
  const socketPath = join(dir, "app.sock");
  await new Promise<void>((done) => server.listen(socketPath, done));
  const client = createKnowledgeWriterClient({
    sidecar: { status: () => status, socketPath: () => socketPath, signInternal: (claims) => signInternalPrincipal(key, claims) }, inflight, timeoutMs: 400,
  });
  return { client, seen, inflight };
}

const reply = (status: number, body: unknown) => (_seen: Seen, res: ServerResponse) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
};

describe.runIf(posix)("the writer RPC's client", () => {
  it("signs a PDF's write as the server's own, frames its bytes as they are, and holds the caller's request in flight until it settles", async () => {
    const { client, seen, inflight } = await subject(reply(200, { result: "added" }));
    expect(await client.addDocument(caller, PDF_PATH, { ...PDF, replaces: "c".repeat(64) })).toEqual({ result: "added" });
    const [one] = seen;
    expect([one!.path, one!.type, one!.version]).toEqual(["/internal/kb-write/add-document", KNOWLEDGE_WRITE_DOCUMENT_TYPE, "s1"]);
    expect(one!.claims).toMatchObject({ rid: one!.rid, method: "POST", path: "/internal/kb-write/add-document", auth: { kind: "loopback", scopes: ["admin"], trust: "service" } });
    expect(unframe(one!.raw)).toEqual({ header: { bot: "b-1", name: "Guide.pdf", kind: "pdf", replaces: "c".repeat(64), passages: ["Wash hands."], pages: [1] }, bytes: PDF.bytes });
    // While the app writes it may ask the host socket about this caller, this agent and this write only.
    expect(one!.inflight).toEqual({ auth: caller, path: PDF_PATH, method: "POST", group: "knowledge-write" });
    expect(inflight.size).toBe(0);
  });

  it("frames another kind of document with its kind and its sections' labels", async () => {
    const { client, seen } = await subject(reply(200, { result: "added" }));
    const sheet = { bot: "b-1", name: "Rota.xlsx", kind: "xlsx" as const, passages: ["Ward A: Ada"], pages: [2], labels: ["", "March"], bytes: Buffer.from("PK\u0003\u0004 rota") };
    expect(await client.addDocument(caller, "/api/bots/b-1/knowledge/document", sheet)).toEqual({ result: "added" });
    expect(unframe(seen[0]!.raw)).toEqual({ header: { bot: "b-1", name: "Rota.xlsx", kind: "xlsx", passages: ["Ward A: Ada"], pages: [2], labels: ["", "March"] }, bytes: sheet.bytes });
  });

  it("sends the largest PDF the route reads, and its passages, at their own size: no base64", async () => {
    const { client, seen } = await subject(reply(200, { result: "added" }));
    const bytes = Buffer.alloc(KNOWLEDGE_PDF_LIMIT, 0x25);
    // A long table header repeated in each passage: 18 MiB of passages from 512 KiB of text.
    const passages = Array.from({ length: 930 }, (_, index) => `|${"h".repeat(20_000)}|\n${index}`);
    expect(await client.addDocument(caller, PDF_PATH, { ...PDF, bytes, passages, pages: passages.map(() => 1) })).toEqual({ result: "added" });
    const { bytes: sent, header } = unframe(seen[0]!.raw);
    expect(sent.equals(bytes)).toBe(true);
    expect((header as { passages: string[] }).passages).toHaveLength(930);
    expect(seen[0]!.raw.length).toBeLessThan(KNOWLEDGE_PDF_LIMIT + 19 * 1024 * 1024);
  });

  it("reads each answer: a result, a same-name with the id read under the lock, the route's own refusal, the store's errors", async () => {
    const answers: unknown[] = [
      { result: "same-name", documentId: "d".repeat(64) }, { result: "same-name" }, { result: "full" },
      { status: 403, body: { error: "You cannot edit this agent\u2019s Knowledge Base." } }, { status: 409, body: { code: "knowledge_off", error: "off" } },
    ];
    let next = 0;
    const { client } = await subject((seen, res) => reply(200, answers[next++])(seen, res));
    expect(await client.addDocument(caller, PDF_PATH, PDF)).toEqual({ result: "same-name", documentId: "d".repeat(64) });
    expect(await client.addDocument(caller, PDF_PATH, PDF)).toEqual({ result: "same-name" });
    expect(await client.addDocument(caller, PDF_PATH, PDF)).toEqual({ result: "full" });
    expect(await client.addDocument(caller, PDF_PATH, PDF)).toEqual({ status: 403, body: { error: "You cannot edit this agent\u2019s Knowledge Base." } });
    expect(await client.addDocument(caller, PDF_PATH, PDF)).toEqual({ status: 409, body: { code: "knowledge_off", error: "off" } });

    const newer = await subject(reply(200, { refused: "newer" }));
    await expect(newer.client.addDocument(caller, PDF_PATH, PDF)).rejects.toBeInstanceOf(KnowledgeStoreVersionError);
    const unavailable = await subject(reply(200, { refused: "unavailable", code: "EACCES" }));
    const error = await unavailable.client.addDocument(caller, PDF_PATH, PDF).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(KnowledgeStoreUnavailable);
    expect(((error as Error).cause as { code?: string }).code).toBe("EACCES");
    expect(unavailable.inflight.size).toBe(0);
  });

  it("answers its own failures as the forward does: the app not ready, gone, still waiting for the writer's lease, too slow, or a reply it cannot read", async () => {
    expect(await (await subject(reply(200, {}), "restarting")).client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 503, error: PYTHON_APP_UNAVAILABLE });
    expect(await (await subject(reply(503, { error: "another process still writes the Knowledge Base" }))).client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 503, error: PYTHON_APP_UNAVAILABLE });
    for (const odd of [reply(403, { error: "this app is not the Knowledge Base's writer" }), reply(200, { result: "maybe" }), reply(200, [1]), reply(200, { status: 200, body: {} }),
      (_seen: Seen, res: ServerResponse) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{ torn"); }]) {
      expect(await (await subject(odd)).client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 502, error: PYTHON_APP_BAD_REPLY });
    }
    const slow = await subject(() => { /* never answers */ });
    expect(await slow.client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 504, error: PYTHON_APP_TIMEOUT });
    expect(slow.inflight.size).toBe(0);
    const gone = createKnowledgeWriterClient({ sidecar: { status: () => "ready", socketPath: () => "/tmp/omb-nowhere.sock", signInternal: () => "s1.x.y" }, inflight: new Map() });
    expect(await gone.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 503, error: PYTHON_APP_UNAVAILABLE });
    const unsigned = createKnowledgeWriterClient({ sidecar: { status: () => "ready", socketPath: () => "/tmp/omb-nowhere.sock", signInternal: () => { throw new Error("not ready"); } }, inflight: new Map() });
    expect(await unsigned.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 503, error: PYTHON_APP_UNAVAILABLE });
  });

  it("answers a timeout that comes once the reply has begun as a timeout", async () => {
    const late = await subject((_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"result":');
    });
    expect(await late.client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 504, error: PYTHON_APP_TIMEOUT });
    expect(late.inflight.size).toBe(0);
  });

  it("takes no answer from a reply whose status is not 200", async () => {
    for (const status of [201, 400, 500]) {
      expect(await (await subject(reply(status, { result: "added" }))).client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 502, error: PYTHON_APP_BAD_REPLY });
      expect(await (await subject(reply(status, { status: 403, body: {} }))).client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 502, error: PYTHON_APP_BAD_REPLY });
      await expect((await subject(reply(status, {}))).client.deleteBot("b-1")).rejects.toBeInstanceOf(KnowledgeWriterUnreachable);
    }
  });

  it("reads no more of the app's reply than KNOWLEDGE_WRITE_REPLY_MAX", async () => {
    const padded = JSON.stringify({ result: "added", pad: "x".repeat(KNOWLEDGE_WRITE_REPLY_MAX) });
    const said = await subject(reply(200, { result: "added", pad: "x".repeat(KNOWLEDGE_WRITE_REPLY_MAX) }));
    expect(await said.client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 502, error: PYTHON_APP_BAD_REPLY });
    // No length said: counted as it arrives.
    const streamed = await subject((_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(padded);
    });
    expect(await streamed.client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 502, error: PYTHON_APP_BAD_REPLY });
    await expect(streamed.client.deleteBot("b-1")).rejects.toBeInstanceOf(KnowledgeWriterUnreachable);
    expect(streamed.inflight.size).toBe(0);
    // Just within it, the answer is read.
    const within = JSON.stringify({ result: "added", pad: "" });
    const fits = await subject(reply(200, { result: "added", pad: "x".repeat(KNOWLEDGE_WRITE_REPLY_MAX - within.length) }));
    expect(await fits.client.addDocument(caller, PDF_PATH, PDF)).toEqual({ result: "added" });
  });

  it("bounds the passages pagePassages makes of the most page text by its length, past what the route hands over", () => {
    // A table whose header is as long as one that is repeated, each character three bytes, with rows just long enough
    // to fill a passage each. Its columns are no longer than a name may be.
    const header = `|${`${"\u4e00".repeat(498)}|`.repeat(8)}${"\u4e00".repeat(398)}|\n|---|`;
    expect(header.length).toBeLessThanOrEqual(TABLE_HEADER_MAX);
    expect(header.length).toBeGreaterThan(TABLE_HEADER_MAX - 10);
    const row = `|${"b".repeat(274)}|`;
    for (const limit of [64 * 1024, KNOWLEDGE_PDF_TEXT_LIMIT]) {
      let text = header;
      let bytes = Buffer.byteLength(text);
      for (; bytes + row.length + 1 <= limit; bytes += row.length + 1) text += `\n${row}`;
      const { passages } = pagePassages("Table.pdf", [text]);
      const made = passages.reduce((sum, passage) => sum + Buffer.byteLength(passage), 0);
      expect(made).toBeLessThanOrEqual(passagesMax(limit));
      expect(made).toBeGreaterThan(0.75 * passagesMax(limit));
    }
    expect(passagesMax(KNOWLEDGE_PDF_TEXT_LIMIT)).toBeGreaterThan(KNOWLEDGE_PDF_PASSAGES_LIMIT);
    expect(passagesMax(KNOWLEDGE_PDF_TEXT_LIMIT)).toBeLessThan(60 * KNOWLEDGE_PDF_TEXT_LIMIT);
  });

  it("reads a header as long as the most passages the route hands over can make it, and not much longer", () => {
    // Every byte one JSON writes as six, as many passages as the page text has characters, and the longest of the rest.
    const passages = Array.from({ length: KNOWLEDGE_PDF_TEXT_LIMIT }, () => "\u0001".repeat(KNOWLEDGE_PDF_PASSAGES_LIMIT / KNOWLEDGE_PDF_TEXT_LIMIT));
    const pages = passages.map(() => KNOWLEDGE_PDF_PAGES);
    const labels = Array.from({ length: KNOWLEDGE_DOCUMENT_SECTIONS }, () => "\u0001".repeat(LABEL_MAX));
    const framed = framedDocument({ bot: "b".repeat(128), name: `${"\u0001".repeat(175)}.xlsx`, kind: "xlsx", replaces: "c".repeat(64), passages, pages, labels }, new Uint8Array(0));
    const header = framed.readUInt32BE(0);
    expect(header).toBe(framed.length - 4);
    expect(header).toBeLessThanOrEqual(KNOWLEDGE_WRITE_HEADER_MAX);
    expect(header).toBeGreaterThan(KNOWLEDGE_WRITE_HEADER_MAX - 4 * 1024);
  });

  it("sends no file larger than the route reads for its kind", async () => {
    const { client, seen } = await subject(reply(200, { result: "added" }));
    expect(await client.addDocument(caller, PDF_PATH, { ...PDF, bytes: Buffer.alloc(KNOWLEDGE_PDF_LIMIT + 1) })).toEqual({ failed: 502, error: PYTHON_APP_BAD_REPLY });
    expect(await client.addDocument(caller, PDF_PATH, { ...PDF, name: "Page.html", kind: "html", bytes: Buffer.alloc(KNOWLEDGE_DOCUMENT_LIMITS.html + 1) })).toEqual({ failed: 502, error: PYTHON_APP_BAD_REPLY });
    expect(seen).toEqual([]);
    expect(KNOWLEDGE_WRITE_FILE_MAX).toBe(KNOWLEDGE_PDF_LIMIT);
  });

  it("asks the app to delete an agent's files, holding no request in flight, and throws when they were not removed", async () => {
    const answers: unknown[] = [{}, { failed: "ERR_FS_EISDIR" }];
    let next = 0;
    const { client, seen } = await subject((one, res) => reply(200, answers[next++])(one, res));
    await expect(client.deleteBot("b-1")).resolves.toBeUndefined();
    expect(seen[0]).toMatchObject({ path: "/internal/kb-write/delete-bot", type: "application/json", inflight: undefined });
    expect(JSON.parse(seen[0]!.raw.toString("utf8"))).toEqual({ bot: "b-1" });
    await expect(client.deleteBot("b-1")).rejects.toMatchObject({ code: "ERR_FS_EISDIR" });
    await expect((await subject(reply(403, { error: "no" }))).client.deleteBot("b-1")).rejects.toBeInstanceOf(KnowledgeWriterUnreachable);
    await expect((await subject(reply(200, {}), "stopped")).client.deleteBot("b-1")).rejects.toThrow(PYTHON_APP_UNAVAILABLE);
  });
});

describe.runIf(posix)("the writer RPC's commit and quiesce", () => {
  it("gives a PDF the app said it commits one timeout more, and no more than that", async () => {
    const committing = (ms: number) => (seen: Seen, res: ServerResponse) => {
      seen.inflight!.committing = true;
      setTimeout(() => { if (!res.destroyed) reply(200, { result: "added" })(seen, res); }, ms);
    };
    expect(await (await subject(committing(600))).client.addDocument(caller, PDF_PATH, PDF)).toEqual({ result: "added" });
    expect(await (await subject(committing(1_200))).client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 504, error: PYTHON_APP_TIMEOUT });
    const uncommitted = await subject((seen, res) => setTimeout(() => { if (!res.destroyed) reply(200, { result: "added" })(seen, res); }, 600));
    expect(await uncommitted.client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 504, error: PYTHON_APP_TIMEOUT });
  });

  it("takes a PDF's request out of flight before it drops a timed-out connection, so no commit is granted meanwhile", async () => {
    for (const commits of [false, true]) {
      const { client, inflight } = await subject((seen) => { if (commits) seen.inflight!.committing = true; });
      const held: number[] = [];
      const destroy = ClientRequest.prototype.destroy;
      vi.spyOn(ClientRequest.prototype, "destroy").mockImplementation(function (this: ClientRequest, error?: Error) {
        held.push(inflight.size);
        return destroy.call(this, error);
      });
      expect(await client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 504, error: PYTHON_APP_TIMEOUT });
      expect(held[0], `committing: ${commits}`).toBe(0);
      vi.restoreAllMocks();
    }
  });

  it("gives every later commit a whole timeout of its own, and still ends once none comes", async () => {
    const commit = (entry: InflightRequest) => { entry.committing = true; entry.committedAt = performance.now(); };
    // Committed at once and again late in the extra timeout (400 + 400 ms): answered past it, within 400 ms of the last.
    const again = (answers: boolean) => (seen: Seen, res: ServerResponse) => {
      commit(seen.inflight!);
      setTimeout(() => commit(seen.inflight!), 650);
      if (answers) setTimeout(() => { if (!res.destroyed) reply(200, { result: "added" })(seen, res); }, 920);
    };
    expect(await (await subject(again(true))).client.addDocument(caller, PDF_PATH, PDF)).toEqual({ result: "added" });
    const never = await subject(again(false));
    const started = performance.now();
    expect(await never.client.addDocument(caller, PDF_PATH, PDF)).toEqual({ failed: 504, error: PYTHON_APP_TIMEOUT });
    expect(performance.now() - started).toBeGreaterThanOrEqual(1_000);
  });

  it("answers passages too long for JSON as the store answers an index it cannot save, and sends nothing", async () => {
    const { client, seen } = await subject(reply(200, { result: "added" }));
    vi.spyOn(JSON, "stringify").mockImplementationOnce(() => { throw new RangeError("Invalid string length"); });
    const error = await client.addDocument(caller, PDF_PATH, PDF).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(KnowledgeStoreUnavailable);
    expect((error as Error).cause).toBeInstanceOf(RangeError);
    expect(seen).toEqual([]);
    vi.restoreAllMocks();
  });

  it("asks the app to hold its writes still and to let them go, and needs nothing of an app that is not ready", async () => {
    const holds = await subject((seen, res) => reply(200, { quiet: JSON.parse(seen.raw.toString("utf8")).hold })(seen, res));
    expect(await holds.client.quiesce(true)).toBe(true);
    expect(await holds.client.quiesce(false)).toBe(true);
    expect(holds.seen.map((one) => [one.path, JSON.parse(one.raw.toString("utf8")), one.claims.auth, one.inflight])).toEqual([
      ["/internal/kb-write/quiesce", { hold: true }, { kind: "loopback", scopes: ["admin"], trust: "service" }, undefined],
      ["/internal/kb-write/quiesce", { hold: false }, { kind: "loopback", scopes: ["admin"], trust: "service" }, undefined],
    ]);
    for (const odd of [reply(200, { quiet: false }), reply(200, {}), reply(503, { error: "another process still writes the Knowledge Base" }), reply(500, { quiet: true })]) {
      expect(await (await subject(odd)).client.quiesce(true)).toBe(false);
    }
    expect(await (await subject(() => { /* never answers */ })).client.quiesce(true)).toBe(false);
    const down = await subject(reply(200, { quiet: true }), "restarting");
    expect(await down.client.quiesce(true)).toBe(true);
    expect(down.seen).toEqual([]);
  });
});

describe("who holds the app's writes still", () => {
  const holds = (answers: (hold: boolean) => boolean | Promise<boolean> = () => true) => {
    const told: boolean[] = [];
    const logs: string[] = [];
    let frozen = false;
    const subject = createKnowledgeHolds({
      quiesce: async (hold) => { told.push(hold); return answers(hold); },
      frozen: () => frozen, log: (line) => logs.push(line), retryMs: [10],
    });
    return { subject, told, logs, freeze: (value: boolean) => { frozen = value; } };
  };
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

  it("lets the app go only once no holder has it: a backup's release never lifts a move's hold", async () => {
    const { subject, told } = holds();
    expect(await subject.set(true, "move")).toBe(true);
    expect(await subject.set(true, "backup")).toBe(true);
    expect(await subject.set(false, "backup")).toBe(true);
    expect(told).toEqual([true, true]);
    expect(await subject.set(false, "move")).toBe(true);
    expect(told).toEqual([true, true, false]);
  });

  it("keeps a frozen copy's hold whatever is released, and holds a new app while anyone does", async () => {
    const { subject, told, freeze } = holds();
    await subject.reassert();
    expect(told).toEqual([]);
    // Frozen before this server started: no holder asked, and its first app is held.
    freeze(true);
    await subject.reassert();
    await subject.set(true, "backup");
    await subject.set(false, "backup");
    await subject.set(false, "move");
    expect(told).toEqual([true, true]);
    freeze(false);
    await subject.set(false, "move");
    expect(told).toEqual([true, true, false]);
    // A backup's hold alone is a new app's too.
    await subject.set(true, "backup");
    await subject.reassert();
    expect(told).toEqual([true, true, false, true, true]);
  });

  it("logs a release the app did not confirm and tries it until it does", async () => {
    let refusals = 2;
    const { subject, told, logs } = holds((hold) => hold || refusals-- <= 0);
    await subject.set(true, "backup");
    expect(await subject.set(false, "backup")).toBe(false);
    await pause(80);
    expect(told).toEqual([true, false, false, false]);
    expect(logs).toEqual(Array.from({ length: 2 }, () => "python-app: the Knowledge Base writer was not let go; trying again in 10 ms"));
    subject.close();
  });

  it("never retries a release once someone holds again, and never lets one overtake a hold", async () => {
    let works = false;
    const { subject, told } = holds((hold) => hold || works);
    await subject.set(true, "backup");
    await subject.set(false, "backup");
    await subject.set(true, "move");
    const after = told.length;
    works = true;
    await pause(60);
    expect(told.slice(after)).not.toContain(false);
    // A release asked while a hold still waits for the app's writes is said after the app answered it.
    let finish!: (quiet: boolean) => void;
    const slow = holds((hold) => (hold ? new Promise<boolean>((resolve) => { finish = resolve; }) : true));
    const holding = slow.subject.set(true, "backup");
    await pause(10);
    const releasing = slow.subject.set(false, "backup");
    await pause(10);
    expect(slow.told).toEqual([true]);
    finish(true);
    expect([await holding, await releasing]).toEqual([true, true]);
    expect(slow.told).toEqual([true, false]);
    subject.close();
  });
});

describe("an agent's Knowledge Base files, once it is deleted", () => {
  it("are removed before the call returns while this server writes the store: nothing to wait for", () => {
    const removed: string[] = [];
    const store = { writer: "here" as const, deleteForBot: (bot: string) => { removed.push(bot); } };
    expect(deleteKnowledgeFiles("b-1", { store, writes: null, sidecar: null, forget: () => removed.push("forgot"), warn: () => {} })).toBeUndefined();
    expect(removed).toEqual(["b-1", "forgot"]);
  });

  const store = (writer: "here" | "app", fails = false) => ({ writer, deleteForBot: vi.fn((_bot: string, options?: { appGone?: boolean }) => {
    if (fails) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    if (writer === "app" && !options?.appGone) throw new KnowledgeStoreNotWriter("no");
  }) });
  const writes = (deleteBot: KnowledgeWriterClient["deleteBot"]): KnowledgeWriterClient => ({ addDocument: vi.fn(), deleteBot, quiesce: vi.fn() });

  it("are removed here, then forgotten, as today, while this server writes the store", async () => {
    const here = store("here"), forget = vi.fn(), warn = vi.fn();
    await deleteKnowledgeFiles("b-1", { store: here, writes: null, sidecar: null, forget, warn });
    expect([here.deleteForBot.mock.calls, forget.mock.calls.length, warn.mock.calls.length]).toEqual([[["b-1"]], 1, 0]);
    // A failed removal is warned of, and the agent is still forgotten (BLOCKERS row 5), as while the app writes.
    const failing = store("here", true), forgotten = vi.fn();
    await deleteKnowledgeFiles("b-1", { store: failing, writes: null, sidecar: null, forget: forgotten, warn });
    expect([forgotten.mock.calls.length, warn.mock.calls.length]).toEqual([1, 1]);
    expect(warn.mock.calls[0]![0]).toMatchObject({ code: "EBUSY" });
    // Nor does a failed forgetBot throw at the deletion.
    const forgetFails = vi.fn(() => { throw new Error("platform"); }), warned = vi.fn();
    expect(deleteKnowledgeFiles("b-1", { store: store("here"), writes: null, sidecar: null, forget: forgetFails, warn: warned })).toBeUndefined();
    expect([forgetFails.mock.calls.length, warned.mock.calls.length]).toEqual([1, 1]);
  });

  it("go through the app while it writes the store, and are forgotten whatever the removal did", async () => {
    const app = store("app"), forget = vi.fn(), warn = vi.fn(), deleteBot = vi.fn(async () => {});
    await deleteKnowledgeFiles("b-1", { store: app, writes: writes(deleteBot), sidecar: { status: () => "ready" }, forget, warn });
    expect([deleteBot.mock.calls, app.deleteForBot.mock.calls.length, forget.mock.calls.length, warn.mock.calls.length]).toEqual([[["b-1"]], 0, 1, 0]);
    // The app could not remove them (it answered): warned, never removed here, still forgotten.
    const refused = vi.fn(async () => { throw Object.assign(new Error("could not"), { code: "EACCES" }); });
    await deleteKnowledgeFiles("b-1", { store: app, writes: writes(refused), sidecar: { status: () => "ready" }, forget, warn });
    expect([app.deleteForBot.mock.calls.length, forget.mock.calls.length, warn.mock.calls.length]).toEqual([0, 2, 1]);
    // The app is alive but did not answer in time: it may still be removing them, so nothing is removed here.
    const slow = vi.fn(async () => { throw new KnowledgeWriterUnreachable({ failed: 504, error: PYTHON_APP_TIMEOUT }); });
    await deleteKnowledgeFiles("b-1", { store: app, writes: writes(slow), sidecar: { status: () => "ready" }, forget, warn, settleMs: 60 });
    expect([app.deleteForBot.mock.calls.length, forget.mock.calls.length, warn.mock.calls.length]).toEqual([0, 3, 2]);
  });

  it("are removed here, in one block, when the app's child is not running or went away during the call", async () => {
    const app = store("app"), forget = vi.fn(), warn = vi.fn(), never = vi.fn(async () => {});
    await deleteKnowledgeFiles("b-1", { store: app, writes: writes(never), sidecar: { status: () => "restarting" }, forget, warn });
    expect([never.mock.calls.length, app.deleteForBot.mock.calls, forget.mock.calls.length]).toEqual([0, [["b-1", { appGone: true }]], 1]);
    let status: PythonAppStatus = "ready";
    const dies = vi.fn(async () => {
      setTimeout(() => { status = "restarting"; }, 30);
      throw new KnowledgeWriterUnreachable({ failed: 502, error: PYTHON_APP_BAD_REPLY });
    });
    await deleteKnowledgeFiles("b-2", { store: app, writes: writes(dies), sidecar: { status: () => status }, forget, warn });
    expect([app.deleteForBot.mock.calls.at(-1), forget.mock.calls.length, warn.mock.calls.length]).toEqual([["b-2", { appGone: true }], 2, 0]);
  });
});
