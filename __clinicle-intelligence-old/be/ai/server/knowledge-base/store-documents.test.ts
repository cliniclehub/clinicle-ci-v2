// Documents of every kind in the store: where their originals are kept, the ids they get, and the store version that
// keeps an older build from reading a file it would get wrong.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { KnowledgeStoreVersionError, createKnowledgeStore, knowledgeDocumentName, knowledgeEdit, type DocumentUpload } from "./store.ts";

let dataDir: string;
let dir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-knowledge-documents-"));
  dir = join(dataDir, "knowledge-base");
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const bytesOf = (text: string) => new TextEncoder().encode(text);
const docx = (text = "Hand hygiene before every patient."): DocumentUpload => ({ name: "Hygiene.DOCX", kind: "docx", bytes: bytesOf(`PK\u0003\u0004 ${text}`), passages: [text], pages: [1] });
const sheet: DocumentUpload = { name: "Rota.xlsx", kind: "xlsx", bytes: bytesOf("PK\u0003\u0004 rota"), passages: ["| Ward | Nurse |\n| --- | --- |\n| A | Ada |", "| Ward | Nurse |\n| --- | --- |\n| B | Grace |"], pages: [1, 3], labels: ["March", "", "April"] };
const image: DocumentUpload = { name: "Poster.jpeg", kind: "image", bytes: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]), passages: ["Wash your hands."], pages: [1] };
const pdf: DocumentUpload = { name: "Guide.pdf", kind: "pdf", bytes: bytesOf("%PDF-1.4 guide"), passages: ["Masks in theatre."], pages: [2] };
const stored = (bot = "bot") => JSON.parse(readFileSync(join(dir, `${bot}.json`), "utf8")) as { version: number; documents: Array<Record<string, unknown>> };

it("keeps another kind's original under its revision and lower-case extension, with its kind and labels, its id hashed with its kind", () => {
  const store = createKnowledgeStore(dataDir);
  for (const document of [docx(), sheet, image]) expect(store.addDocument("bot", document)).toBe("added");
  expect(readdirSync(join(dir, "bot.originals")).sort()).toEqual([`${sha(docx().bytes)}.docx`, `${sha(image.bytes)}.jpeg`, `${sha(sheet.bytes)}.xlsx`].sort());
  expect(existsSync(join(dir, "bot.pdfs"))).toBe(false);
  const [word, workbook, picture] = stored().documents;
  expect(Object.keys(workbook!)).toEqual(["id", "name", "passages", "pages", "revision", "kind", "labels"]);
  expect(workbook).toEqual({ id: createHash("sha256").update("xlsx\0Rota.xlsx\0").update(sha(sheet.bytes)).digest("hex"), name: "Rota.xlsx", passages: sheet.passages, pages: [1, 3], revision: sha(sheet.bytes), kind: "xlsx", labels: ["March", "", "April"] });
  expect(word).not.toHaveProperty("labels");
  expect(picture).toMatchObject({ kind: "image", name: "Poster.jpeg" });
  expect(store.addDocument("bot", docx()), "the same file again").toBe("unchanged");
});

it("writes version 2 only while a document of another kind is there, and a PDF library as before, byte for byte", () => {
  const store = createKnowledgeStore(dataDir);
  store.add("bot", { name: "Leave.txt", text: "Vacation needs 5 days of notice." });
  expect(store.addDocument("bot", pdf)).toBe("added");
  const revision = sha(pdf.bytes);
  const pdfId = createHash("sha256").update("pdf\0Guide.pdf\0").update(revision).digest("hex");
  const text = store.list("bot")[0]!;
  expect(readFileSync(join(dir, "bot.json"), "utf8")).toBe(JSON.stringify({ version: 1, documents: [
    { id: text.id, name: "Leave.txt", passages: text.passages, text: "Vacation needs 5 days of notice." },
    { id: pdfId, name: "Guide.pdf", passages: ["Masks in theatre."], pages: [2], revision },
  ] }));
  expect(readdirSync(join(dir, "bot.pdfs"))).toEqual([`${revision}.pdf`]);
  expect(store.addDocument("bot", docx())).toBe("added");
  expect(stored().version).toBe(2);
  store.setEnabled("bot", false);
  expect(stored()).toMatchObject({ version: 2, off: true });
  const word = store.list("bot").find(({ kind }) => kind === "docx")!;
  expect(store.remove("bot", word.id)).toBe(true);
  expect(stored().version, "the last other kind gone").toBe(1);
  expect(readdirSync(join(dir, "bot.originals"))).toEqual([]);
  expect(store.list("bot")).toHaveLength(2);
});

it("is refused by a build that reads version 1 only, as such a build refuses any newer store", () => {
  const store = createKnowledgeStore(dataDir);
  store.addDocument("bot", docx());
  const version = (JSON.parse(readFileSync(join(dir, "bot.json"), "utf8")) as { version: unknown }).version;
  expect(typeof version === "number" && version > 1, "store.ts before other kinds threw KnowledgeStoreVersionError for this").toBe(true);
  writeFileSync(join(dir, "bot.json"), JSON.stringify({ version: 3, documents: [] }));
  expect(() => store.list("bot")).toThrow(KnowledgeStoreVersionError);
});

it("serves each original with its kind, and none whose bytes changed", async () => {
  const store = createKnowledgeStore(dataDir);
  store.addDocument("bot", sheet);
  store.addDocument("bot", pdf);
  const [workbook, guide] = store.list("bot");
  expect(await store.original("bot", workbook!.id)).toEqual({ bytes: Buffer.from(sheet.bytes), kind: "xlsx" });
  expect(await store.original("bot", guide!.id)).toEqual({ bytes: Buffer.from(pdf.bytes), kind: "pdf" });
  writeFileSync(join(dir, "bot.originals", `${sha(sheet.bytes)}.xlsx`), "PK\u0003\u0004 other");
  expect(await store.original("bot", workbook!.id)).toBeNull();
  rmSync(join(dir, "bot.originals"), { recursive: true });
  expect(await store.original("bot", workbook!.id)).toBeNull();
});

it("removes a replaced or removed document's original, and any no document refers to, from both folders", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const store = createKnowledgeStore(dataDir);
  store.addDocument("bot", docx("Hand hygiene before every patient."));
  store.addDocument("bot", pdf);
  const first = store.list("bot")[0]!;
  const next = docx("Hand hygiene before and after every patient.");
  expect(store.addDocument("bot", next, first.id)).toBe("added");
  expect(readdirSync(join(dir, "bot.originals"))).toEqual([`${sha(next.bytes)}.docx`]);
  writeFileSync(join(dir, "bot.originals", `${"a".repeat(64)}.xlsx`), "left behind");
  writeFileSync(join(dir, "bot.pdfs", `${"b".repeat(64)}.pdf`), "left behind");
  store.add("bot", { name: "Hours.txt", text: "Open at eight." });
  expect(readdirSync(join(dir, "bot.originals"))).toEqual([`${sha(next.bytes)}.docx`]);
  expect(readdirSync(join(dir, "bot.pdfs"))).toEqual([`${sha(pdf.bytes)}.pdf`]);
  store.deleteForBot("bot");
  expect(readdirSync(dir)).toEqual([]);
});

it("removes a cut-off save's temp original when it starts", () => {
  mkdirSync(join(dir, "bot.originals"), { recursive: true });
  const left = join(dir, "bot.originals", `${"a".repeat(64)}.docx.4242.0e6f3a52-1111-4222-8333-444455556666.tmp`);
  writeFileSync(left, "LEFTOVER");
  createKnowledgeStore(dataDir, { writer: "app" });
  expect(existsSync(left)).toBe(true);
  createKnowledgeStore(dataDir);
  expect(existsSync(left)).toBe(false);
});

it("renames a document within its own extension and never edits its text", () => {
  const store = createKnowledgeStore(dataDir);
  store.addDocument("bot", image);
  const { id } = store.list("bot")[0]!;
  expect(store.edit("bot", id, { text: "Other text." })).toEqual({ result: "not-text" });
  expect(store.edit("bot", id, { name: "Poster.jpg" })).toEqual({ result: "other-type" });
  expect(store.edit("bot", id, { name: "Poster.pdf" })).toEqual({ result: "other-type" });
  const renamed = store.edit("bot", id, { name: "Hand poster.JPEG" });
  expect(renamed).toMatchObject({ result: "edited" });
  expect(store.list("bot")[0]).toMatchObject({ name: "Hand poster.JPEG", kind: "image", revision: sha(image.bytes) });
  expect(readdirSync(join(dir, "bot.originals"))).toEqual([`${sha(image.bytes)}.jpeg`]);
  expect(knowledgeEdit.safeParse({ name: "Rota.xlsx" }).success).toBe(true);
});

it("takes a document's name by any extension a kind has, and nothing else", () => {
  for (const name of ["a.pdf", "a.DOCX", "a.xlsx", "a.pptx", "a.html", "a.htm", "a.png", "a.jpg", "a.jpeg", "a.tif", "a.tiff"]) expect(knowledgeDocumentName.safeParse(name).success, name).toBe(true);
  for (const name of ["a.txt", "a.doc", "a.xls", "a", "a/b.docx", "a‮.docx"]) expect(knowledgeDocumentName.safeParse(name).success, name).toBe(false);
});

it("sets aside a file whose document says a kind its name does not have, or labels without a kind", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const store = createKnowledgeStore(dataDir);
  const good = { id: "a".repeat(64), name: "Rota.xlsx", passages: ["x"], pages: [1], revision: "b".repeat(64), kind: "xlsx" };
  mkdirSync(dir, { recursive: true });
  const read = (document: Record<string, unknown>) => {
    writeFileSync(join(dir, "bot.json"), JSON.stringify({ version: 2, documents: [document] }));
    return store.list("bot").length;
  };
  expect(read(good)).toBe(1);
  for (const bad of [{ ...good, name: "Rota.docx" }, { ...good, kind: "pdf" }, { ...good, kind: "doc" }, { ...good, revision: undefined, pages: undefined },
    { id: "a".repeat(64), name: "Guide.pdf", passages: ["x"], pages: [1], revision: "b".repeat(64), labels: ["One"] }, { ...good, name: "Rota.constructor" }]) {
    expect(read(bad), JSON.stringify(bad)).toBe(0);
  }
});
