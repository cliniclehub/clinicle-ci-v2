import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { KnowledgeDocument } from "../../../../../be/ai/shared/knowledge-base";
import { BATCH_FILE_MAX, batchCounts, documentId, isSystemFile, documentLimitMb, documentUploadUrl, KNOWLEDGE_ACCEPT, KNOWLEDGE_DOCUMENT_MAX, planBatch, type ChosenFile } from "./knowledge-batch";

const file = (path: string, text: string | Uint8Array, size?: number): ChosenFile => {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  const name = path.split("/").at(-1)!;
  return { name, size: size ?? bytes.length, ...(path.includes("/") ? { webkitRelativePath: path } : {}), arrayBuffer: async () => bytes.slice().buffer };
};
const serverId = (name: string, text: string) => createHash("sha256").update(name).update("\0").update(text).digest("hex");
const summary = (rows: Awaited<ReturnType<typeof planBatch>>) => rows.map(({ path, name, action, reason, replaces }) =>
  [path, name, action, reason ?? replaces?.name ?? null]);

describe("planning a batch of Knowledge Base files", () => {
  it("gives the same id the server gives a file", async () => {
    expect(await documentId("Leave.md", "Vacation needs 5 days.\nسياسة الإجازات")).toBe(serverId("Leave.md", "Vacation needs 5 days.\nسياسة الإجازات"));
  });

  it("leaves out system files, and lists the rest in path order", async () => {
    const rows = await planBatch([
      file("Policies/Zeta.md", "z"), file("Policies/.DS_Store", "x"), file("Policies/.git/config.txt", "x"),
      file("Policies/~$Leave.md", "x"), file("Policies/Thumbs.db", "x"), file("__MACOSX/Policies/Leave.md", "x"), file("Policies/Alpha.md", "a"),
    ], []);
    expect(rows.map(({ path }) => path)).toEqual(["Policies/Alpha.md", "Policies/Zeta.md"]);
    expect(isSystemFile("Policies/notes.md")).toBe(false);
  });

  it("says why a file is skipped", async () => {
    const rows = await planBatch([
      file("a/empty.md", ""), file("a/blank.txt", "   \n"), file("a/big.csv", "x", 128 * 1024 + 1), file("a/notes.rtf", "{\\rtf1"),
      file("a/latin1.txt", new Uint8Array([0x63, 0x61, 0x66, 0xe9])), file("a/ok.markdown", "Fine."),
    ], []);
    expect(summary(rows)).toEqual([
      ["a/big.csv", "big.csv", "skip", "too-large"], ["a/blank.txt", "blank.txt", "skip", "empty"], ["a/empty.md", "empty.md", "skip", "empty"],
      ["a/latin1.txt", "latin1.txt", "skip", "not-text"], ["a/notes.rtf", "notes.rtf", "skip", "format"], ["a/ok.markdown", "ok.markdown", "add", null],
    ]);
  });

  it("replaces a file of the same name, and calls an identical one unchanged", async () => {
    const existing: KnowledgeDocument[] = [
      { id: serverId("Leave.md", "Old text."), name: "Leave.md", passages: 1 },
      { id: serverId("Fees.md", "Fees are 10 SAR."), name: "Fees.md", passages: 1 },
    ];
    const rows = await planBatch([file("leave.MD", "New text."), file("Fees.md", "Fees are 10 SAR."), file("Visits.md", "Visits end at 8 pm.")], existing);
    expect(summary(rows)).toEqual([
      ["Fees.md", "Fees.md", "unchanged", null],
      ["leave.MD", "leave.MD", "replace", "Leave.md"],
      ["Visits.md", "Visits.md", "add", null],
    ]);
    expect(rows[1]?.replaces?.id).toBe(existing[0]!.id);
    expect(rows[1]?.text).toBe("New text.");
  });

  it("keeps two files of the same name from different folders, each named after its folder", async () => {
    const rows = await planBatch([file("HR/Annual leave.md", "HR rule."), file("Ward/Annual leave.md", "Ward rule."), file("HR/Fees.md", "Fees.")], []);
    expect(rows.map(({ name, renamed }) => [name, renamed])).toEqual([["Annual leave (HR).md", true], ["Fees.md", false], ["Annual leave (Ward).md", true]]);
  });

  it("matches the same folder chosen again to the files it added: unchanged, or replaced when edited", async () => {
    const existing: KnowledgeDocument[] = [
      { id: serverId("Annual leave (HR).md", "HR."), name: "Annual leave (HR).md", passages: 1 },
      { id: serverId("Annual leave (Ward).md", "Ward."), name: "Annual leave (Ward).md", passages: 1 },
    ];
    const rows = await planBatch([file("HR/Annual leave.md", "HR."), file("Ward/Annual leave.md", "Ward, edited.")], existing);
    expect(summary(rows)).toEqual([
      ["HR/Annual leave.md", "Annual leave (HR).md", "unchanged", null],
      ["Ward/Annual leave.md", "Annual leave (Ward).md", "replace", "Annual leave (Ward).md"],
    ]);
  });

  it("adds no more files than the Knowledge Base holds, but still replaces", async () => {
    const existing = Array.from({ length: KNOWLEDGE_DOCUMENT_MAX - 1 }, (_, index) => ({ id: serverId(`f${index}.md`, "x"), name: `f${index}.md`, passages: 1 }));
    const rows = await planBatch([file("new1.md", "one"), file("new2.md", "two"), file("f3.md", "changed")], existing);
    expect(summary(rows)).toEqual([["f3.md", "f3.md", "replace", "f3.md"], ["new1.md", "new1.md", "add", null], ["new2.md", "new2.md", "skip", "limit"]]);
  });

  it("reads only the first files of a very large folder", async () => {
    const many = Array.from({ length: BATCH_FILE_MAX + 2 }, (_, index) => file(`big/${String(index).padStart(4, "0")}.md`, `File ${index}.`));
    const rows = await planBatch(many, []);
    expect(rows.filter(({ reason }) => reason === "too-many")).toHaveLength(2);
    expect(rows.filter(({ action }) => action === "add")).toHaveLength(KNOWLEDGE_DOCUMENT_MAX);
  });

  it("counts every chosen file once in the summary", async () => {
    const rows = await planBatch([file("a.md", "a"), file("b.md", "b"), file("c.md", "c"), file("d.rtf", "d")], [{ id: serverId("c.md", "c"), name: "c.md", passages: 1 }]);
    expect(batchCounts(rows, new Map([["a.md", "added"], ["b.md", "failed"]]))).toEqual({ added: 1, replaced: 0, unchanged: 1, failed: 1, skipped: 1, notSent: 0 });
    expect(batchCounts(rows, new Map([["a.md", "added"], ["b.md", "not-sent"]]))).toMatchObject({ notSent: 1 });
  });

  it("sends a PDF as it is and refuses one over the PDF limit", async () => {
    const rows = await planBatch([file("a.pdf", "%PDF-1.7"), file("big.pdf", "%PDF", 30 * 1024 * 1024 + 1)], []);
    expect(summary(rows)).toEqual([["a.pdf", "a.pdf", "add", null], ["big.pdf", "big.pdf", "skip", "document-too-large"]]);
    expect([rows[0]!.text, rows[0]!.kind, rows[1]!.kind]).toEqual([undefined, "pdf", "pdf"]);
    expect(rows[0]!.document).toBeDefined();
    expect(documentUploadUrl("/api/bots/b1/knowledge", rows[0]!)).toBe("/api/bots/b1/knowledge/document?name=a.pdf");
  });

  it("replaces a PDF of the same name, naming the file it replaces, even when the Knowledge Base is full", async () => {
    const existing = Array.from({ length: KNOWLEDGE_DOCUMENT_MAX }, (_, index) => ({ id: String(index).padStart(64, "0"), name: `Policy ${index}.pdf`, passages: 1 }));
    const rows = await planBatch([file("policy 3.PDF", "%PDF-1.7"), file("New policy.pdf", "%PDF-1.7")], existing);
    expect(summary(rows)).toEqual([["New policy.pdf", "New policy.pdf", "skip", "limit"], ["policy 3.PDF", "policy 3.PDF", "replace", "Policy 3.pdf"]]);
    expect([rows[1]!.replaces?.id, rows[1]!.document]).toEqual([existing[3]!.id, expect.anything()]);
    expect(documentUploadUrl("/api/bots/b1/knowledge", rows[1]!)).toBe(`/api/bots/b1/knowledge/document?name=policy%203.PDF&replaces=${existing[3]!.id}`);
  });

  it("sends Word, Excel, PowerPoint, HTML and image files as they are, each checked against its own size limit", async () => {
    const mb = 1024 * 1024;
    const rows = await planBatch([
      file("Fees.xlsx", "PK"), file("Leave.docx", "PK"), file("Deck.pptx", "PK"), file("Page.htm", "<p>Hi</p>"), file("Scan.TIFF", "II*"),
      file("Photo.jpeg", "x", 20 * mb + 1), file("Big.html", "<p>", 5 * mb + 1), file("Small.png", "x", 20 * mb), file("Huge.docx", "PK", 30 * mb + 1),
    ], []);
    expect(rows.map(({ name, action, reason, kind }) => [name, action, reason ?? null, kind])).toEqual([
      ["Big.html", "skip", "document-too-large", "html"], ["Deck.pptx", "add", null, "pptx"], ["Fees.xlsx", "add", null, "xlsx"],
      ["Huge.docx", "skip", "document-too-large", "docx"], ["Leave.docx", "add", null, "docx"], ["Page.htm", "add", null, "html"],
      ["Photo.jpeg", "skip", "document-too-large", "image"], ["Scan.TIFF", "add", null, "image"], ["Small.png", "add", null, "image"],
    ]);
    expect(rows.filter(({ action }) => action === "add").every((row) => row.document && row.text === undefined)).toBe(true);
    expect([documentLimitMb("html"), documentLimitMb("image"), documentLimitMb("xlsx")]).toEqual([5, 20, 30]);
  });

  it("offers every kind the server reads in the file chooser", () => {
    expect(KNOWLEDGE_ACCEPT.split(",")).toEqual([".txt", ".md", ".markdown", ".csv", ".pdf", ".docx", ".xlsx", ".pptx", ".html", ".htm", ".png", ".jpg", ".jpeg", ".tif", ".tiff"]);
  });
});
