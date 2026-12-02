import { describe, expect, it } from "vitest";

import { extractText } from "./extract.ts";
import type { DriveFile } from "./errors.ts";
import { pdfOf } from "../testing/pdf-fixture.ts";

const file = (name: string, mimeType: string, extra: Partial<DriveFile> = {}): DriveFile => ({ id: name, name, mimeType, modifiedTime: "t", parents: ["root"], link: "l", ...extra });
const bytes = (text: string) => async () => new TextEncoder().encode(text);

describe("extractText", () => {
  it("turns Markdown and CSV into passages, keeping the CSV header", async () => {
    expect(await extractText(file("notes.md", "text/markdown"), bytes("# Plan\n\nWe open the new clinic in May."))).toEqual({ passages: ["# Plan\n\nWe open the new clinic in May."] });
    const csv = await extractText(file("fees.csv", "text/csv"), bytes("service,price\nvisit,40\nscan,120\n"));
    expect(csv).toHaveProperty("passages");
    expect((csv as { passages: string[] }).passages.join("\n")).toContain("service,price");
    expect(await extractText(file("odd.txt", "application/octet-stream"), bytes("plain words here"))).toEqual({ passages: ["plain words here"] });
  });

  it("decodes spreadsheet CSV exports with a UTF-16 byte order mark", async () => {
    const csv = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("القسم,المجموع\nالإدارة,7\n", "utf16le")]);
    const result = await extractText(file("counts.csv", "text/csv"), async () => csv);
    expect(result).toMatchObject({ passages: [expect.stringContaining("الإدارة,7")] });
  });

  it("skips what it cannot read, with the reason", async () => {
    const never = async () => { throw new Error("must not download"); };
    expect(await extractText(file("old.doc", "application/msword"), never)).toEqual({ skipped: "unsupported-type" });
    expect(await extractText(file("scan.png", "image/png"), never)).toEqual({ skipped: "unsupported-type" });
    expect(await extractText(file("scan.png", "image/png"), never, null)).toEqual({ skipped: "layout-unavailable" });
    expect(await extractText(file("bad.txt", "text/plain"), async () => new Uint8Array([0xff, 0xfe, 0x41]))).toEqual({ skipped: "unreadable" });
    expect(await extractText(file("empty.txt", "text/plain"), bytes("  \n"))).toEqual({ skipped: "no-text" });
    expect(await extractText(file("huge.pdf", "application/pdf", { size: 60 * 1024 * 1024 }), never)).toEqual({ skipped: "too_large" });
    expect(await extractText(file("big.txt", "text/plain"), bytes("a ".repeat(1.1 * 1024 * 1024)))).toEqual({ skipped: "too_large" });
  });

  it("reads the text of a PDF and skips a PDF without any", async () => {
    expect(await extractText(file("brief.pdf", "application/pdf"), async () => pdfOf(["Hand hygiene policy"]))).toEqual({ passages: ["Hand hygiene policy"], pages: [1] });
    expect(await extractText(file("scan.pdf", "application/pdf"), async () => pdfOf([undefined]))).toEqual({ skipped: "no-text" });
    expect(await extractText(file("broken.pdf", "application/pdf"), bytes("not a pdf"))).toEqual({ skipped: "unreadable" });
  });

  it("uses local layout OCR for an image and for scanned pages without replacing embedded text", async () => {
    const scan = async () => pdfOf([undefined, "Existing embedded text."]);
    const pdf = await extractText(file("mixed.pdf", "application/pdf"), scan, async () => ["Text recognized on page one.", "Ignore this replacement."]);
    expect(pdf).toEqual({ passages: ["Text recognized on page one.", "Existing embedded text."], pages: [1, 2] });
    expect(await extractText(file("mixed.pdf", "application/pdf"), scan, async () => null))
      .toEqual({ passages: ["Existing embedded text."], pages: [2], layoutPending: true });
    const image = await extractText(file("label.jpg", "image/jpeg"), bytes("pixels"), async () => ["Detected label text."]);
    expect(image).toEqual({ passages: ["Detected label text."] });
    expect(await extractText(file("scan.pdf", "application/pdf"), async () => pdfOf([undefined]), async () => null))
      .toEqual({ skipped: "layout-unavailable" });
  });

  it("cuts each PDF page on its own, so every passage names the one physical page it is on", async () => {
    const lines = Array.from({ length: 30 }, (_, index) => `Rule ${index + 1} says gloves are changed between every patient visit.`);
    const result = await extractText(file("manual.pdf", "application/pdf"), async () => pdfOf([lines.join("\n"), undefined, "Masks are worn in theatre."]));
    expect(result).toHaveProperty("pages");
    const { passages, pages } = result as { passages: string[]; pages: number[] };
    expect(pages).toEqual([1, 1, 3]);
    expect(passages.slice(0, 2).join(" ").replace(/\s+/gu, " ")).toBe(lines.join(" "));
    expect(passages[2]).toBe("Masks are worn in theatre.");
  });
});
