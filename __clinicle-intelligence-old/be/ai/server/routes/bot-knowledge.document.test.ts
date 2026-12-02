// A document of any kind uploaded to an agent's own Knowledge Base (`POST .../knowledge/document`), read by whichever
// engine is chosen (here a test's, through the engine switch), stored with its original, and opened again from a source.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KNOWLEDGE_DOCUMENT_LIMITS, type KnowledgeDocumentKind, type KnowledgeRead, type KnowledgeSection } from "../../shared/knowledge-document.ts";
import { knowledgePassageTexts } from "../knowledge-base/answer.ts";
import { markdownTable } from "../knowledge-base/engines/text.ts";
import { createKnowledgeStore, type KnowledgeStore } from "../knowledge-base/store.ts";
import type { KnowledgeDocumentWrite, KnowledgeWriterClient } from "../python-app/knowledge-writer.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SideJobText } from "../side-jobs.ts";
import { useTestDocumentReader } from "../testing/document-reader.ts";
import { pdfOf } from "../testing/pdf-fixture.ts";
import { documentPassages, looksLike, originalHeaders } from "../knowledge-base/document-upload.ts";
import { createBotKnowledge } from "./bot-knowledge.ts";
import type { RouteContext } from "./table.ts";

const OWNER = { kind: "loopback", trust: "owner", scopes: ["admin", "client"] } as unknown as RequestAuth;
const ZIP = (text: string) => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(text)]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5]);
const TIFF = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 6]);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** What the test's engine answers, by file name inside the bytes; a PDF is read by pdf.js unless one is given. */
let reads: Map<string, KnowledgeRead | Error>;
const asked: Array<{ kind: KnowledgeDocumentKind; maxSections: number }> = [];
/** Reads that wait for their upload's signal, by a text inside the bytes; each answers "stopped" once it aborts. */
let held: Map<string, AbortSignal[]>;
let dataDir: string;
let engine: () => void;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-kb-document-"));
  reads = new Map();
  held = new Map();
  asked.length = 0;
  engine = useTestDocumentReader(async (kind, bytes, maxSections, signal) => {
    asked.push({ kind, maxSections });
    const hold = [...held.keys()].find((text) => Buffer.from(bytes).includes(text));
    if (hold !== undefined && signal) {
      held.get(hold)!.push(signal);
      return new Promise<KnowledgeRead>((resolve) => signal.addEventListener("abort", () => resolve({ refused: "stopped" }), { once: true }));
    }
    const key = [...reads.keys()].find((text) => Buffer.from(bytes).includes(text));
    const read = key === undefined ? null : reads.get(key)!;
    if (read instanceof Error) throw read;
    return read;
  });
});
afterEach(() => {
  engine();
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

interface Reply { status: number; body: Record<string, unknown> }

function harness(knowledge: KnowledgeStore, overrides: Partial<Parameters<typeof createBotKnowledge>[0]> = {}) {
  const { routes } = createBotKnowledge({ knowledge, exists: () => true, levelOf: () => "edit", sharedWorkspace: true, writer: () => null, ...overrides });
  const call = async (method: string, target: string, { body, req = {}, res = new EventEmitter() }: { body?: unknown; req?: object; res?: EventEmitter } = {}) => {
    let reply: Reply | undefined;
    const url = new URL(`http://x/api/bots/b1/knowledge${target}`);
    await routes({
      req: req as IncomingMessage, res: res as unknown as ServerResponse, url, path: url.pathname, method, auth: OWNER,
      json: ((_res: unknown, status: number, payload: Record<string, unknown>) => { reply = { status, body: payload }; }) as RouteContext["json"],
      readBody: vi.fn(async () => body) as unknown as RouteContext["readBody"],
    });
    return reply!;
  };
  const upload = (name: string, bytes: Uint8Array, { type = "application/octet-stream", target = "document", extra = "", length = bytes.byteLength, res }: { type?: string; target?: string; extra?: string; length?: number; res?: EventEmitter } = {}) =>
    call("POST", `/${target}?name=${encodeURIComponent(name)}${extra}`, { req: Object.assign(Readable.from([Buffer.from(bytes)]), { headers: { "content-type": type, "content-length": String(length) } }), res });
  return { call, upload };
}

function rawReply() {
  const sent: { status?: number; headers?: Record<string, string>; body?: Uint8Array } = {};
  const res = Object.assign(new EventEmitter(), {
    setHeader: () => {},
    writeHead: (status: number, headers: Record<string, string>) => { sent.status = status; sent.headers = headers; },
    end: (body: Uint8Array) => { sent.body = body; },
  });
  return { res, sent };
}

const quoting = (quote: string): SideJobText => ({ via: "engine", generateText: async (prompt: string) => JSON.stringify(
  prompt.startsWith("Answer by selecting") ? { parts: [{ source: 1, quote }] } : { supported: [true] }) });

describe("uploading a document of each kind", () => {
  it("stores each kind's passages by the section they come from, its original by kind, and shows its kind in the list", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    const { upload } = harness(knowledge);
    const files: Array<[string, Buffer, KnowledgeRead]> = [
      ["Hygiene.docx", ZIP("word"), { sections: [{ page: 1, text: "Hand hygiene before every patient." }], ocr: false }],
      ["Rota.xlsx", ZIP("sheet"), { sections: [{ page: 1, label: "March", text: "| Ward | Nurse |\n| --- | --- |\n| A | Ada |" }, { page: 2, label: "Empty", text: "" }, { page: 3, label: "April", text: "| Ward | Nurse |\n| --- | --- |\n| B | Grace |" }], ocr: false }],
      ["Induction.pptx", ZIP("slides"), { sections: [{ page: 2, text: "Badges are worn at all times." }, { page: 4, text: "Fire exits are on each floor." }], ocr: false }],
      ["Visiting.html", Buffer.from("<html><body>html</body></html>"), { sections: [{ page: 1, text: "Visiting hours end at eight." }], ocr: false }],
      ["Poster.PNG", PNG, { sections: [{ page: 1, text: "Wash your hands." }], ocr: true }],
    ];
    for (const [name, bytes, read] of files) {
      reads.set(bytes.subarray(4).toString("latin1"), read);
      const reply = await upload(name, bytes);
      expect(reply.status, name).toBe(200);
    }
    expect(asked.map(({ kind, maxSections }) => `${kind}:${maxSections}`)).toEqual(["docx:200", "xlsx:200", "pptx:200", "html:200", "image:200"]);
    const stored = knowledge.list("b1");
    expect(stored.map(({ name, kind, pages }) => [name, kind, pages])).toEqual([
      ["Hygiene.docx", "docx", [1]], ["Rota.xlsx", "xlsx", [1, 3]], ["Induction.pptx", "pptx", [2, 4]], ["Visiting.html", "html", [1]], ["Poster.PNG", "image", [1]],
    ]);
    expect(stored[1]!.labels).toEqual(["March", "Empty", "April"]);
    expect(stored.filter(({ labels }) => labels)).toHaveLength(1);
    expect(readdirSync(join(dataDir, "knowledge-base", "b1.originals")).sort()).toEqual(files.map(([name, bytes]) => `${sha(bytes)}${name.slice(name.lastIndexOf(".")).toLowerCase()}`).sort());
    const view = await harness(knowledge).call("GET", "");
    expect((view.body.documents as Array<Record<string, unknown>>).map(({ kind }) => kind)).toEqual(["docx", "xlsx", "pptx", "html", "image"]);
  });

  it("reads a PDF through the same engine on either target, keeping its old answers", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    const { upload } = harness(knowledge);
    const bytes = pdfOf(["Gloves are changed between patients.", undefined, "Masks are worn in theatre."]);
    expect((await upload("Infection.pdf", bytes, { type: "application/pdf" })).status).toBe(200);
    expect(knowledge.list("b1")[0]).toMatchObject({ pages: [1, 3], revision: sha(bytes) });
    expect(knowledge.list("b1")[0]).not.toHaveProperty("kind");
    expect(readdirSync(join(dataDir, "knowledge-base", "b1.pdfs"))).toEqual([`${sha(bytes)}.pdf`]);
    expect(existsSync(join(dataDir, "knowledge-base", "b1.originals"))).toBe(false);
    const other = pdfOf(["Aprons are single use."]);
    expect((await upload("Aprons.pdf", other, { target: "pdf", type: "application/pdf" })).status).toBe(200);
    expect(await upload("Aprons2.pdf", other, { target: "pdf", type: "application/octet-stream" })).toEqual({ status: 415, body: { error: "Send the PDF itself as the body, as application/pdf." } });
    expect(await upload("Notes.docx", ZIP("x"), { target: "pdf", type: "application/pdf" })).toEqual({ status: 400, body: { error: "Give the PDF a file name ending in .pdf." } });
    expect(await upload("Fake.pdf", ZIP("x"), { target: "pdf", type: "application/pdf" })).toEqual({ status: 422, body: { code: "knowledge_pdf_unreadable", error: "This file is not a PDF." } });
    expect(await upload("Scan.pdf", pdfOf([undefined]), { target: "pdf", type: "application/pdf" })).toMatchObject({ status: 422, body: { code: "knowledge_pdf_no_text", error: expect.stringContaining("looks like a scan or pictures") } });
  });

  it("refuses a name of no kind, a body of another type, and a file too large for its kind", async () => {
    const { upload } = harness(createKnowledgeStore(dataDir));
    expect(await upload("Notes.txt", Buffer.from("text"))).toEqual({ status: 400, body: { error: "Give the file a name ending in .pdf, .docx, .xlsx, .pptx, .html, .htm, .png, .jpg, .jpeg, .tif, .tiff." } });
    expect((await upload("Hygiene.docx", ZIP("x"), { extra: "&replaces=nope" })).status).toBe(400);
    expect(await upload("Hygiene.docx", ZIP("x"), { type: "text/plain" })).toEqual({ status: 415, body: { error: "Send the file itself as the body, as application/octet-stream." } });
    expect((await upload("Hygiene.docx", ZIP("x"), { type: "application/pdf" })).status).toBe(415);
    expect((await upload("Visiting.html", Buffer.from("<p>"), { type: "image/png" })).status).toBe(415);
    for (const key of ["ok a", "ok b", "ok c"]) reads.set(key, { sections: [{ page: 1, text: `Accepted by its own type: ${key}.` }], ocr: false });
    expect((await upload("A.docx", ZIP("ok a"), { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })).status).toBe(200);
    expect((await upload("B.html", Buffer.from("<p>ok b"), { type: "text/html; charset=utf-8" })).status).toBe(200);
    expect((await upload("C.png", Buffer.concat([PNG, Buffer.from("ok c")]), { type: "image/png" })).status).toBe(200);
    const html = KNOWLEDGE_DOCUMENT_LIMITS.html;
    expect(await upload("Big.html", Buffer.from("<p>"), { length: html + 1 })).toEqual({ status: 413, body: { error: "Choose an HTML page up to 5 MB." } });
    expect(await upload("Big.html", Buffer.alloc(html + 1, 0x3c), { length: 10 })).toEqual({ status: 413, body: { error: "Choose an HTML page up to 5 MB." } });
    expect((await upload("Big.png", Buffer.from("x"), { length: KNOWLEDGE_DOCUMENT_LIMITS.image + 1 })).body).toEqual({ error: "Choose a PNG, JPEG or TIFF image up to 20 MB." });
    expect(asked.map(({ kind }) => kind)).toEqual(["docx", "html", "image"]);
  });

  it("refuses bytes that are not of the file's kind before reading them", async () => {
    const { upload } = harness(createKnowledgeStore(dataDir));
    const cases: Array<[string, Buffer, string]> = [
      ["Hygiene.docx", Buffer.from("%PDF-1.4"), "This file is not a Word document."],
      ["Rota.xlsx", Buffer.from("PK\u0005\u0006"), "This file is not an Excel workbook."],
      ["Slides.pptx", PNG, "This file is not a PowerPoint presentation."],
      ["Poster.jpg", ZIP("x"), "This file is not a PNG, JPEG or TIFF image."],
      ["Page.html", Buffer.from("<p>\0</p>"), "This file is not an HTML page."],
      ["Page.htm", Buffer.from("no markup"), "This file is not an HTML page."],
    ];
    for (const [name, bytes, error] of cases) expect(await upload(name, bytes), name).toEqual({ status: 422, body: { code: "knowledge_doc_unreadable", error } });
    expect(asked).toEqual([]);
    for (const image of [PNG, JPEG, TIFF, Buffer.from([0x49, 0x49, 0x2a, 0x00])]) expect(looksLike("image", image)).toBe(true);
    expect(looksLike("pdf", Buffer.concat([Buffer.alloc(1000), Buffer.from("%PDF-")]))).toBe(true);
    expect(looksLike("pdf", Buffer.concat([Buffer.alloc(1020), Buffer.from("%PDF-")]))).toBe(false);
  });

  it("answers each refusal of the engine with its code, a PDF keeping its own", async () => {
    const { upload } = harness(createKnowledgeStore(dataDir));
    const refusals: Array<[KnowledgeRead | Error, string, string]> = [
      [{ refused: "too-many-pages" }, "knowledge_doc_too_many_pages", "knowledge_pdf_too_many_pages"],
      [{ refused: "too-much-text" }, "knowledge_doc_too_much_text", "knowledge_pdf_too_much_text"],
      [{ refused: "unreadable" }, "knowledge_doc_unreadable", "knowledge_pdf_unreadable"],
      [{ refused: "stopped" }, "knowledge_doc_unreadable", "knowledge_pdf_unreadable"],
      [{ refused: "too-slow" }, "knowledge_doc_too_slow", "knowledge_doc_too_slow"],
      [{ refused: "unsupported" }, "knowledge_doc_engine_unavailable", "knowledge_doc_engine_unavailable"],
      [new Error("engine crashed"), "knowledge_doc_unreadable", "knowledge_pdf_unreadable"],
      [{ sections: [{ page: 201, text: "Past the last section." }], ocr: false }, "knowledge_doc_unreadable", "knowledge_pdf_unreadable"],
      [{ sections: [{ page: 1, text: "x".repeat(512 * 1024 + 1) }], ocr: false }, "knowledge_doc_too_much_text", "knowledge_pdf_too_much_text"],
      [{ sections: [{ page: 1, text: "  " }], ocr: false }, "knowledge_doc_no_text", "knowledge_pdf_no_text"],
    ];
    for (const [index, [read, doc, pdf]] of refusals.entries()) {
      reads.set(`case-${index};`, read);
      expect((await upload(`Case ${index}.docx`, ZIP(`case-${index};`))).body.code, `docx ${index}`).toBe(doc);
      expect((await upload(`Case ${index}.pdf`, Buffer.from(`%PDF-1.4 case-${index};`))).body.code, `pdf ${index}`).toBe(pdf);
    }
    reads.set("stop;", { refused: "stopped" });
    expect((await upload("Stop.xlsx", ZIP("stop;"))).body.error).toBe("This file could not be read safely: reading it needed more memory than allowed. It may be damaged or built to overload the server.");
    reads.set("slow;", { refused: "too-slow" });
    expect((await upload("Slow.pdf", Buffer.from("%PDF-1.4 slow;"))).body).toEqual({ code: "knowledge_doc_too_slow", error: "Reading this PDF took too long: split the file into smaller files and upload them one at a time." });
    expect((await upload("Slow.tiff", Buffer.concat([TIFF, Buffer.from("slow;")]))).body.error).not.toMatch(/overload/u);
    reads.set("scan;", { sections: [{ page: 1, text: "" }], ocr: true });
    expect((await upload("Scan.pdf", Buffer.from("%PDF-1.4 scan;"))).body).toEqual({ code: "knowledge_pdf_no_text", error: expect.stringContaining("reading its pictures found no text either") });
    expect((await upload("Scan.tiff", Buffer.concat([TIFF, Buffer.from("scan;")]))).body).toEqual({ code: "knowledge_doc_no_text", error: "This file has no text to search: reading its pictures found no text either." });
  });

  it("replaces a document, removes its old original, and deletes the original with the document", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    const { call, upload } = harness(knowledge);
    reads.set("first;", { sections: [{ page: 1, text: "Shifts start at seven." }], ocr: false });
    reads.set("second;", { sections: [{ page: 1, text: "Shifts start at eight." }], ocr: false });
    expect((await upload("Shifts.pptx", ZIP("first;"))).status).toBe(200);
    const [first] = knowledge.list("b1");
    expect((await upload("Shifts.pptx", ZIP("second;"))).body.code).toBe("knowledge_same_name");
    expect((await upload("Shifts.pptx", ZIP("second;"), { extra: `&replaces=${first!.id}` })).status).toBe(200);
    const folder = join(dataDir, "knowledge-base", "b1.originals");
    expect(readdirSync(folder)).toEqual([`${sha(ZIP("second;"))}.pptx`]);
    const [second] = knowledge.list("b1");
    expect(await call("PATCH", `/${second!.id}`, { body: { text: "Edited." } })).toEqual({ status: 422, body: { code: "knowledge_not_text", error: "This file can be renamed or replaced, not edited as text." } });
    expect((await call("DELETE", `/${second!.id}`)).status).toBe(200);
    expect(readdirSync(folder)).toEqual([]);
  });

  it("hands the app a document's kind and labels on the document path while the app writes the store", async () => {
    const sent: Array<{ path: string; write: KnowledgeDocumentWrite }> = [];
    const addDocument: KnowledgeWriterClient["addDocument"] = async (_auth, path, write) => { sent.push({ path, write }); return { result: "added" }; };
    const { upload } = harness(createKnowledgeStore(dataDir, { writer: "app" }), { writes: { addDocument } });
    reads.set("rota;", { sections: [{ page: 2, label: "April", text: "Ward B: Grace." }], ocr: false });
    expect((await upload("Rota.xlsx", ZIP("rota;"))).status).toBe(200);
    expect(sent).toEqual([{ path: "/api/bots/b1/knowledge/document", write: { bot: "b1", name: "Rota.xlsx", kind: "xlsx", passages: ["Ward B: Grace."], pages: [2], labels: ["", "April"], bytes: ZIP("rota;") } }]);
  });
});

describe("a document's passages and its original", () => {
  it("keeps each passage's section and a label for each labelled section, at most LABEL_MAX long", () => {
    const long = `${"\u{1F600}".repeat(99)}ab`;
    expect(documentPassages("Rota.xlsx", "xlsx", [{ page: 3, label: long, text: "Ward A." }, { page: 1, text: "Ward B." }])).toEqual({
      passages: ["Ward A.", "Ward B."], pages: [3, 1], labels: ["", "", `${"\u{1F600}".repeat(99)}a`],
    });
    expect(documentPassages("Guide.pdf", "pdf", [{ page: 1, label: "Cover", text: "Masks." }])).toEqual({ passages: ["Masks."], pages: [1] });
  });

  it("opens an HTML or Office original as a download only, an image inline under its own type, a PDF as before", () => {
    const bytes = Buffer.from("x");
    expect(originalHeaders("html", "Visiting.html", bytes)).toEqual({
      "content-type": "text/html; charset=utf-8", "content-length": "1", "content-disposition": `attachment; filename="Visiting.html"; filename*=UTF-8''Visiting.html`,
      "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "private, no-store",
    });
    expect(originalHeaders("xlsx", "Rota.xlsx", ZIP("x"))).toMatchObject({ "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": expect.stringMatching(/^attachment;/u) });
    expect(originalHeaders("image", "Poster.jpg", JPEG)).toMatchObject({ "content-type": "image/jpeg", "content-disposition": expect.stringMatching(/^inline; filename=/u), "x-content-type-options": "nosniff" });
    expect(originalHeaders("image", "Poster.tif", TIFF)).toMatchObject({ "content-type": "image/tiff" });
    expect(originalHeaders("image", "Odd.png", Buffer.from("not an image"))).toMatchObject({ "content-type": "application/octet-stream", "content-disposition": expect.stringMatching(/^attachment;/u) });
    expect(originalHeaders("pdf", "Guide.pdf", bytes)).toMatchObject({ "content-type": "application/pdf", "content-disposition": expect.stringMatching(/^attachment;/u), "content-security-policy": "sandbox" });
  });

  it("cites a sheet with its kind, label, page and revision from stored data, and opens its original", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    const { call, upload } = harness(knowledge, { writer: () => quoting("Ward B: Grace.") });
    reads.set("rota;", { sections: [{ page: 1, label: "March", text: "Ward A: Ada." }, { page: 2, label: "April", text: "Ward B: Grace." }], ocr: false });
    const bytes = ZIP("rota;");
    expect((await upload("Rota.xlsx", bytes)).status).toBe(200);
    const [rota] = knowledge.list("b1");
    const answer = (await call("POST", "/ask", { body: { question: "Who is on ward B?" } })).body as { parts: Array<{ source: Record<string, unknown> }> };
    expect(answer.parts[0]?.source).toMatchObject({ id: rota!.id, passage: 2, page: 2, revision: sha(bytes), kind: "xlsx", label: "April" });
    const { res, sent } = rawReply();
    await call("GET", `/${rota!.id}/original?revision=${sha(bytes)}`, { res });
    expect(sent.status).toBe(200);
    expect(sent.headers).toMatchObject({ "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-security-policy": "sandbox", "x-content-type-options": "nosniff" });
    expect(Buffer.from(sent.body!)).toEqual(bytes);
  });
});

describe("tables and running lines in a document's passages", () => {
  const HEADER = "| Patient name | MRN | Ward |\n| --- | --- | --- |";
  const PATIENTS = [["John Smith", "77812"], ["Mary Jones", "77813"], ["Ahmad Khalil", "77814"]] as const;
  /** A workbook of three sheets of the same width and headers, one patient on each. */
  const workbook: KnowledgeSection[] = PATIENTS.map(([name, mrn], index) => ({
    page: index + 1, label: ["March", "April", "May"][index]!, text: markdownTable([["Patient name", "MRN", "Ward"], [name, mrn, "A"]]),
  }));

  it("keeps every sheet's header and rule line, which repeat on every sheet", () => {
    const { passages, pages } = documentPassages("Rota.xlsx", "xlsx", workbook);
    expect(pages).toEqual([1, 2, 3]);
    expect(passages).toEqual(PATIENTS.map(([name, mrn]) => `${HEADER}\n| ${name} | ${mrn} | A |`));
  });

  it("keeps a table's lines in a PDF too, and still leaves out its running header", () => {
    const pages = ["Clinicle Medical Centre Handbook", "Clinicle Medical Centre Handbook", "Clinicle Medical Centre Handbook"].map((header, index) =>
      `${header}\nGloves are changed between patients, rule ${index + 1}.\n${markdownTable([["Patient name", "MRN"], [PATIENTS[index]![0], PATIENTS[index]![1]]])}`);
    const pdf = documentPassages("Guide.pdf", "pdf", pages.map((text, index) => ({ page: index + 1, text })));
    expect(pdf.passages.join("\n")).not.toContain("Clinicle Medical Centre Handbook");
    for (const passage of pdf.passages) expect(passage).toContain("| Patient name | MRN |\n| --- | --- |");
    const slides = documentPassages("Induction.pptx", "pptx", pages.map((text, index) => ({ page: index + 1, text })));
    expect(slides.passages.filter((passage) => passage.includes("Clinicle Medical Centre Handbook"))).toHaveLength(3);
  });

  it("masks the names in every sheet's rows before a hosted model or its embeddings see them", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    const prompts: string[] = [];
    const writer: SideJobText = { via: "engine", generateText: async (prompt: string) => {
      prompts.push(prompt);
      return JSON.stringify(prompt.startsWith("Answer by selecting") ? { parts: [{ source: 1, quote: "Ward: A" }] } : { supported: [true] });
    } };
    const { call, upload } = harness(knowledge, { writer: () => writer, alwaysDeidentify: () => true });
    reads.set("patients;", { sections: workbook, ocr: false });
    expect((await upload("Patients.xlsx", ZIP("patients;"))).status).toBe(200);
    const texts = knowledgePassageTexts(knowledge.list("b1"), true);
    expect(texts).toHaveLength(3);
    for (const text of texts) expect(text).toMatch(/MRN: /u);
    await call("POST", "/ask", { body: { question: "Which ward is each patient on?" } });
    expect(prompts.length).toBeGreaterThan(0);
    for (const [name] of PATIENTS) {
      expect(texts.join("\n")).not.toContain(name);
      expect(prompts.join("\n")).not.toContain(name);
    }
  });
});

describe("a read the uploader left", () => {
  it("is stopped when the reply closes, and frees its slot at once", async () => {
    const { upload } = harness(createKnowledgeStore(dataDir));
    held.set("hang;", []);
    const [first, second] = [new EventEmitter(), new EventEmitter()];
    const waiting = [upload("One.docx", ZIP("hang; one"), { res: first }), upload("Two.docx", ZIP("hang; two"), { res: second })];
    await vi.waitFor(() => expect(held.get("hang;")).toHaveLength(2));
    reads.set("next;", { sections: [{ page: 1, text: "Shifts start at seven." }], ocr: false });
    expect((await upload("Next.docx", ZIP("next;"))).status).toBe(429);
    first.emit("close");
    expect(await waiting[0]).toBeUndefined();
    expect(held.get("hang;")!.map(({ aborted }) => aborted)).toEqual([true, false]);
    expect((await upload("Next.docx", ZIP("next;"))).status).toBe(200);
    second.emit("close");
    expect(await waiting[1]).toBeUndefined();
  });
});

describe("the TypeScript engine behind the route", () => {
  it("reads a typed PDF and a Word file with the real readers, and refuses a broken one", { timeout: 60_000 }, async () => {
    engine();
    const knowledge = createKnowledgeStore(dataDir);
    const { upload } = harness(knowledge);
    expect((await upload("Infection.pdf", pdfOf(["Gloves are changed between patients.", "Masks are worn in theatre."]), { type: "application/pdf" })).status).toBe(200);
    const word = readFileSync(new URL("../knowledge-base/engines/fixtures/word_mixed.docx", import.meta.url));
    expect((await upload("Handbook.docx", word)).status).toBe(200);
    const [pdf, docx] = knowledge.list("b1");
    expect(pdf).toMatchObject({ name: "Infection.pdf", pages: [1, 2], passages: ["Gloves are changed between patients.", "Masks are worn in theatre."] });
    expect(docx).toMatchObject({ name: "Handbook.docx", kind: "docx" });
    expect(docx!.passages.join("\n")).toContain("Clinicle Medical Centre - Pharmacy Handbook");
    expect(await upload("Broken.docx", ZIP("not a word file"))).toEqual({ status: 422, body: { code: "knowledge_doc_unreadable", error: "This file could not be read. It may be damaged or password-protected." } });
  });
});

describe("what an upload and its sources show", () => {
  it("answers a read kept with pages left unread with ocrStopped, and others without it", async () => {
    const { upload } = harness(createKnowledgeStore(dataDir));
    reads.set("partly;", { sections: [{ page: 1, text: "Typed page." }, { page: 2, text: "" }], ocr: false, ocrStopped: true });
    reads.set("whole;", { sections: [{ page: 1, text: "Another typed page." }], ocr: false });
    expect((await upload("Partly.pdf", Buffer.from("%PDF-1.4 partly;"))).body).toMatchObject({ ocrStopped: true });
    expect((await upload("Whole.pdf", Buffer.from("%PDF-1.4 whole;"))).body).not.toHaveProperty("ocrStopped");
  });

  it("reads an HTML page as UTF-16 when it starts with that byte-order mark", () => {
    const page = "<p>Visiting hours</p>";
    const little = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(page, "utf16le")]);
    const big = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(page, "utf16le").swap16()]);
    expect([looksLike("html", little), looksLike("html", big)]).toEqual([true, true]);
    expect(looksLike("html", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("<p>\0</p>", "utf16le")]))).toBe(false);
    expect(looksLike("html", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("no markup", "utf16le")]))).toBe(false);
    expect(looksLike("html", Buffer.from(page, "utf16le"))).toBe(false);
  });

  it("names every kind it keeps when a rename would change a file's type", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    const { call, upload } = harness(knowledge);
    reads.set("deck;", { sections: [{ page: 1, text: "Badges are worn at all times." }], ocr: false });
    expect((await upload("Induction.pptx", ZIP("deck;"))).status).toBe(200);
    const [deck] = knowledge.list("b1");
    const kinds = ".txt, .md, .markdown, .csv, .pdf, .docx, .xlsx, .pptx, .html, .htm, .png, .jpg, .jpeg, .tif, .tiff";
    expect(await call("PATCH", `/${deck!.id}`, { body: { name: "Induction.txt" } })).toEqual({ status: 422, body: { code: "knowledge_other_type", error: `Keep the file type when renaming (${kinds}): the type decides how the file is read.` } });
    expect(await call("PATCH", `/${deck!.id}`, { body: { name: "Induction.exe" } })).toEqual({ status: 400, body: { error: `Give the file a name ending in ${kinds}, or UTF-8 text up to 128 KB.` } });
  });

  it("masks a sheet's name in a source as its passage is masked", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    const { call, upload } = harness(knowledge, { writer: () => quoting("Ward B: Grace."), alwaysDeidentify: () => true });
    const label = async (name: string) => {
      reads.set(`${name};`, { sections: [{ page: 1, label: "March", text: "Ward A: Ada." }, { page: 2, label: name, text: "Ward B: Grace." }], ocr: false });
      for (const { id } of knowledge.list("b1")) await call("DELETE", `/${id}`);
      expect((await upload("Rota.xlsx", ZIP(`${name};`))).status).toBe(200);
      const answer = (await call("POST", "/ask", { body: { question: "Who is on ward B?" } })).body as { parts: Array<{ source?: { label?: string } }> };
      return answer.parts[0]?.source?.label;
    };
    expect(await label("ada@example.org")).toBe("[EMAIL]");
    expect(await label("Call 0791234567")).not.toContain("0791234567");
    expect(await label("April")).toBe("April");
  });
});
