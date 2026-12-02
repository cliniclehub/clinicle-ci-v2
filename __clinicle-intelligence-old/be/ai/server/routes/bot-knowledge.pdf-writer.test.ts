// The PDF upload while the Python app writes the Knowledge Base: read here, written through the writer RPC
// (python-app/knowledge-writer.ts), its slot held until that RPC settles, and each of the app's answers sent as the
// TypeScript route sends its own. In this server's own mode the slot goes back once the PDF is read, as before.
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { KNOWLEDGE_PDF_PASSAGES_LIMIT } from "../../shared/knowledge-base.ts";
import { pagePassages } from "../knowledge-base/pdf.ts";
import { createKnowledgeStore, type KnowledgeStore } from "../knowledge-base/store.ts";
import type { KnowledgeDocumentAnswer, KnowledgeDocumentWrite, KnowledgeWriterClient } from "../python-app/knowledge-writer.ts";
import type { RequestAuth } from "../request-auth.ts";
import { useTestDocumentReader } from "../testing/document-reader.ts";
import { pdfOf } from "../testing/pdf-fixture.ts";
import { createBotKnowledge } from "./bot-knowledge.ts";
import type { RouteContext } from "./table.ts";

// The real passages, unless a test hands the route its own for one upload.
vi.mock("../knowledge-base/pdf.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../knowledge-base/pdf.ts")>();
  return { ...original, pagePassages: vi.fn(original.pagePassages) };
});

const OWNER = { kind: "loopback", trust: "owner", scopes: ["admin", "client"] } as unknown as RequestAuth;
const PDF = pdfOf(["Gloves are changed between patients.", "Masks are worn in theatre."]);
let dataDir: string;
let engine: () => void;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-kb-pdf-writer-"));
  engine = useTestDocumentReader();
});
afterEach(() => {
  engine();
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

interface Reply { status: number; body: Record<string, unknown>; headers: Record<string, string> }

function harness(knowledge: KnowledgeStore, addDocument?: KnowledgeWriterClient["addDocument"]) {
  const { routes } = createBotKnowledge({
    knowledge, exists: () => true, levelOf: () => "edit", sharedWorkspace: true, writer: () => null,
    ...(addDocument ? { writes: { addDocument } } : {}),
  });
  const upload = async (name: string, bytes: Uint8Array = PDF, extra = ""): Promise<Reply> => {
    const headers: Record<string, string> = {};
    const res = Object.assign(new EventEmitter(), { headersSent: false, setHeader: (header: string, value: string) => { headers[header] = value; } });
    let reply: Reply | undefined;
    const url = new URL(`http://x/api/bots/b1/knowledge/pdf?name=${encodeURIComponent(name)}${extra}`);
    const req = Object.assign(Readable.from([Buffer.from(bytes)]), { headers: { "content-type": "application/pdf", "content-length": String(bytes.byteLength) } });
    await routes({
      req: req as unknown as IncomingMessage, res: res as unknown as ServerResponse, url, path: url.pathname, method: "POST", auth: OWNER,
      json: ((_res: unknown, status: number, body: Record<string, unknown>) => { reply = { status, body, headers }; }) as RouteContext["json"],
      readBody: vi.fn() as unknown as RouteContext["readBody"],
    });
    return reply!;
  };
  return { upload };
}

/** A writer RPC whose answers this test gives, one call at a time, and what each call was sent. */
function rpc() {
  const calls: Array<{ path: string; write: KnowledgeDocumentWrite; answer(value: KnowledgeDocumentAnswer): void }> = [];
  const addDocument: KnowledgeWriterClient["addDocument"] = (_auth, path, write) => new Promise((resolve) => { calls.push({ path, write, answer: resolve }); });
  return { calls, addDocument };
}

const until = async (check: () => boolean) => {
  const deadline = Date.now() + 5_000;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(check()).toBe(true);
};

it("hands the app the PDF it read, holds its slot until the RPC settles, and refuses a third meanwhile", async () => {
  const app = rpc();
  const { upload } = harness(createKnowledgeStore(dataDir, { writer: "app" }), app.addDocument);
  const first = upload("First.pdf", PDF, `&replaces=${"c".repeat(64)}`);
  const second = upload("Second.pdf");
  await until(() => app.calls.length === 2);
  // Either upload may reach the RPC first (each reads its PDF on its own), so a call is found by the file it was sent.
  const sent = (name: string) => app.calls.find((call) => call.write.name === name)!;
  expect(sent("First.pdf").path).toBe("/api/bots/b1/knowledge/pdf");
  expect(sent("First.pdf").write).toMatchObject({ bot: "b1", name: "First.pdf", kind: "pdf", replaces: "c".repeat(64), passages: ["Gloves are changed between patients.", "Masks are worn in theatre."], pages: [1, 2] });
  expect(Buffer.from(sent("First.pdf").write.bytes).equals(Buffer.from(PDF))).toBe(true);
  expect("replaces" in sent("Second.pdf").write).toBe(false);
  // Both slots are held by RPCs still in flight: one more is refused before it is read.
  expect(await upload("Third.pdf")).toMatchObject({ status: 429 });
  sent("First.pdf").answer({ failed: 504, error: "The Python app did not answer in time." });
  expect(await first).toMatchObject({ status: 504, body: { error: "The Python app did not answer in time." }, headers: { "cache-control": "private, no-store" } });
  // One slot back: the next one is read and handed over.
  const third = upload("Third.pdf");
  await until(() => app.calls.length === 3);
  sent("Second.pdf").answer({ status: 403, body: { error: "You cannot edit this agent’s Knowledge Base." } });
  sent("Third.pdf").answer({ status: 409, body: { code: "knowledge_off", error: "off" } });
  expect(await second).toMatchObject({ status: 403, body: { error: "You cannot edit this agent’s Knowledge Base." } });
  expect(await third).toMatchObject({ status: 409, body: { code: "knowledge_off" } });
  // Both let go: two at once again.
  const again = [upload("Fourth.pdf"), upload("Fifth.pdf")];
  await until(() => app.calls.length === 5);
  for (const call of app.calls.slice(3)) call.answer({ result: "unchanged" });
  expect((await Promise.all(again)).map((reply) => reply.status)).toEqual([200, 200]);
});

/** Passages of exactly `bytes` UTF-8 bytes, mostly of two-byte characters, so bytes and string units differ. */
function passagesOf(bytes: number) {
  const each = 1024 * 1024;
  const passages = Array.from({ length: Math.floor(bytes / each) }, () => "é".repeat(each / 2));
  if (bytes % each) passages.push("a".repeat(bytes % each));
  expect(passages.reduce((sum, passage) => sum + Buffer.byteLength(passage), 0)).toBe(bytes);
  return { passages, pages: passages.map(() => 1) };
}

it("hands the app passages of up to 16 MiB, and refuses a PDF past that before asking it", async () => {
  expect(KNOWLEDGE_PDF_PASSAGES_LIMIT).toBe(16 * 1024 * 1024);
  const sent: KnowledgeDocumentWrite[] = [];
  const { upload } = harness(createKnowledgeStore(dataDir, { writer: "app" }), async (_auth, _path, write) => { sent.push(write); return { result: "unchanged" }; });
  vi.mocked(pagePassages).mockReturnValueOnce(passagesOf(KNOWLEDGE_PDF_PASSAGES_LIMIT));
  expect((await upload("At.pdf")).status).toBe(200);
  expect(sent.map((write) => write.name)).toEqual(["At.pdf"]);
  const refused = { status: 422, body: { code: "knowledge_pdf_too_much_text", error: "This PDF has more than 512 KB of text. Split it into smaller PDFs." } };
  // Three at once, one past: each is refused, and its slot is given back (two are read at a time).
  for (let round = 0; round < 3; round++) {
    vi.mocked(pagePassages).mockReturnValueOnce(passagesOf(KNOWLEDGE_PDF_PASSAGES_LIMIT + 1));
    expect(await upload("Past.pdf")).toMatchObject(refused);
  }
  expect(sent).toHaveLength(1);
  expect((await upload("After.pdf")).status).toBe(200);
});

it("hands the app a PDF over a damaged file that says it was switched off, for it to set aside and refuse", async () => {
  mkdirSync(join(dataDir, "knowledge-base"), { recursive: true });
  const file = join(dataDir, "knowledge-base", "b1.json");
  let handed = 0;
  const { upload } = harness(createKnowledgeStore(dataDir, { writer: "app" }), async () => { handed++; return { status: 409, body: { code: "knowledge_off" } }; });
  writeFileSync(file, '{"version":1,"off":true,"documents":[{');
  expect(await upload("Damaged.pdf")).toMatchObject({ status: 409, body: { code: "knowledge_off" } });
  expect(handed).toBe(1);
  // A file that parses and says it is switched off is refused here, before the PDF is read.
  writeFileSync(file, '{"version":1,"off":true,"documents":[]}');
  expect(await upload("Off.pdf")).toMatchObject({ status: 409, body: { code: "knowledge_off" } });
  expect(handed).toBe(1);
});

it("takes the same PDF whatever its passages come to while this server writes the store, as before", async () => {
  const knowledge = createKnowledgeStore(dataDir);
  // The store's own work on such passages is not this test's: only what the route hands it.
  const added = vi.spyOn(knowledge, "addDocument").mockReturnValue("unchanged");
  const { upload } = harness(knowledge);
  const past = passagesOf(KNOWLEDGE_PDF_PASSAGES_LIMIT + 1);
  vi.mocked(pagePassages).mockReturnValueOnce(past);
  expect((await upload("Past.pdf")).status).toBe(200);
  expect(added.mock.calls[0]![1].passages).toBe(past.passages);
});

it("answers the store's results as the route does, a same-name with the id the app read under its lock", async () => {
  const knowledge = createKnowledgeStore(dataDir, { writer: "app" });
  const answers: KnowledgeDocumentAnswer[] = [{ result: "same-name", documentId: "d".repeat(64) }, { result: "full" }, { result: "replace-missing" }];
  const sameName = vi.spyOn(knowledge, "sameName");
  const { upload } = harness(knowledge, async () => answers.shift()!);
  expect(await upload("Guide.pdf")).toMatchObject({ status: 409, body: { code: "knowledge_same_name", documentId: "d".repeat(64) } });
  expect(sameName).not.toHaveBeenCalled();
  expect(await upload("Guide.pdf")).toMatchObject({ status: 422, body: { error: "This Knowledge Base holds up to 32 files." } });
  expect(await upload("Guide.pdf")).toMatchObject({ status: 409, body: { code: "knowledge_scope_changed" } });
});

it("refuses a store newer than this app, as the route does, when the app read one", async () => {
  const knowledge = createKnowledgeStore(dataDir, { writer: "app" });
  const { KnowledgeStoreVersionError } = await import("../knowledge-base/store.ts");
  const { upload } = harness(knowledge, async () => { throw new KnowledgeStoreVersionError("newer"); });
  expect(await upload("Guide.pdf")).toMatchObject({ status: 409, body: { code: "knowledge_store_newer" } });
});

it("gives the slot back once the PDF is read while this server writes the store, as before", async () => {
  const knowledge = createKnowledgeStore(dataDir);
  const added = vi.spyOn(knowledge, "addDocument");
  const { upload } = harness(knowledge);
  const replies = await Promise.all([upload("A.pdf", pdfOf(["Alpha ward notes."])), upload("B.pdf", pdfOf(["Beta ward notes."])), upload("C.pdf", pdfOf(["Gamma ward notes."]))]);
  expect(replies.map((reply) => reply.status).sort()).toEqual([200, 200, 429]);
  expect(added).toHaveBeenCalledTimes(2);
  expect((await upload("D.pdf", pdfOf(["Delta ward notes."]))).status).toBe(200);
});

it("fails loudly when the app writes the store but the route was given no writer RPC", async () => {
  const { upload } = harness(createKnowledgeStore(dataDir, { writer: "app" }));
  await expect(upload("Guide.pdf")).rejects.toThrow("no writer RPC");
});
