import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDeflate } from "node:zlib";
import type * as Canvas from "@napi-rs/canvas";
import JSZip from "jszip";
import UTIF from "utif2";
import { afterAll, describe, expect, it } from "vitest";

import type { KnowledgeDocumentKind, KnowledgeRead, KnowledgeSection } from "../../../shared/knowledge-document.ts";
import { DOCUMENT_READ_LIMITS } from "../document-read.ts";
import { longestReadMs, ocrReserveMs, readBudgetMs } from "./read-budget.ts";
import { type DocumentReadLimits, readDocumentWithTypescript, readInChild, tessdataRoot } from "./ts.ts";

const MB = 1024 * 1024;
const LIMITS = { memoryBytes: 2 * 1024 ** 3, timeoutMs: 90_000 };
const fixture = (name: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))));
const canvas = createRequire(import.meta.url)("@napi-rs/canvas") as typeof Canvas;

const read = (kind: KnowledgeDocumentKind, bytes: Uint8Array, maxSections = 200, limits: DocumentReadLimits = LIMITS) =>
  readDocumentWithTypescript(kind, bytes, maxSections, limits);

function sections(result: KnowledgeRead): KnowledgeSection[] {
  if (!("sections" in result)) throw new Error(`Refused: ${result.refused}`);
  return result.sections;
}

const ocrOf = (result: KnowledgeRead) => "ocr" in result && result.ocr;

type PdfPage = { text: string } | { jpeg: Uint8Array; width: number; height: number };

/** A PDF of typed (Helvetica) and scanned (a JPEG at 200 dpi) pages. */
function pdfOf(pages: readonly PdfPage[]): Buffer {
  const objects: Buffer[] = [];
  const add = (body: Buffer | string) => objects.push(typeof body === "string" ? Buffer.from(body, "latin1") : body);
  const stream = (dictionary: string, data: Buffer) => Buffer.concat([Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`), data, Buffer.from("\nendstream")]);
  add("<< /Type /Catalog /Pages 2 0 R >>");
  add("");
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const kids: number[] = [];
  for (const page of pages) {
    const first = objects.length + 1;
    kids.push(first);
    if ("text" in page) {
      add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${first + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
      add(stream("", Buffer.from(`BT /F1 12 Tf 72 720 Td (${page.text}) Tj ET`, "latin1")));
    } else {
      const [width, height] = [page.width * 72 / 200, page.height * 72 / 200];
      add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${first + 1} 0 R /Resources << /XObject << /Im0 ${first + 2} 0 R >> >> >>`);
      add(stream("", Buffer.from(`q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q`)));
      add(stream(`/Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`, Buffer.from(page.jpeg)));
    }
  }
  objects[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((id) => `${id} 0 R`).join(" ")}] /Count ${kids.length} >>`);
  const parts = [Buffer.from("%PDF-1.4\n")];
  const offsets: number[] = [];
  let at = parts[0]!.length;
  objects.forEach((body, index) => {
    const object = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from("\nendobj\n")]);
    offsets.push(at);
    at += object.length;
    parts.push(object);
  });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF`));
  return Buffer.concat(parts);
}

async function imagePage(name: string): Promise<PdfPage> {
  const jpeg = fixture(name);
  const image = await canvas.loadImage(Buffer.from(jpeg));
  return { jpeg, width: image.width, height: image.height };
}

const SPREADSHEET = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const xmlEscape = (text: string) => text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;");

async function xlsxOf(sheets: { name: string; rows: (string | number)[][] }[]): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${RELATIONSHIPS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file("xl/workbook.xml", `<?xml version="1.0"?><workbook xmlns="${SPREADSHEET}" xmlns:r="${RELATIONSHIPS}"><sheets>${sheets.map(({ name }, index) => `<sheet name="${name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="${RELATIONSHIPS}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}</Relationships>`);
  sheets.forEach(({ rows }, index) => {
    const cells = rows.map((row, y) => `<row r="${y + 1}">${row.map((cell, x) => {
      const ref = `${String.fromCharCode(65 + x)}${y + 1}`;
      return typeof cell === "number" ? `<c r="${ref}"><v>${cell}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${xmlEscape(cell)}</t></is></c>`;
    }).join("")}</row>`).join("");
    zip.file(`xl/worksheets/sheet${index + 1}.xml`, `<?xml version="1.0"?><worksheet xmlns="${SPREADSHEET}"><sheetData>${cells}</sheetData></worksheet>`);
  });
  return zip.generateAsync({ type: "uint8array" });
}

const DRAWING = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const paragraph = (text: string) => `<a:p><a:r><a:rPr lang="en-US"/><a:t>${xmlEscape(text)}</a:t></a:r></a:p>`;
const shape = (...paragraphs: string[]) => `<p:sp><p:txBody><a:bodyPr/>${paragraphs.join("")}</p:txBody></p:sp>`;
const cell = (text: string) => `<a:tc><a:txBody><a:bodyPr/>${paragraph(text)}</a:txBody></a:tc>`;

/** Two slides listed in the opposite order of their file names; the second in the deck has a table and notes. */
async function pptxOf(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  zip.file("ppt/presentation.xml", `<?xml version="1.0"?><p:presentation ${DRAWING}><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`);
  zip.file("ppt/_rels/presentation.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="/ppt/slides/slide2.xml"/></Relationships>');
  zip.file("ppt/slides/slide2.xml", `<?xml version="1.0"?><p:sld ${DRAWING}><p:cSld><p:spTree>${shape(paragraph("Opening slide"), `<a:p><a:fld id="{1}" type="slidenum"><a:t>1</a:t></a:fld></a:p>`)}</p:spTree></p:cSld></p:sld>`);
  const table = `<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tblPr/><a:tblGrid/><a:tr h="1">${cell("Branch")}${cell("Phone")}</a:tr><a:tr h="1">${cell("Riyadh")}${cell("0114567890")}</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  zip.file("ppt/slides/slide1.xml", `<?xml version="1.0"?><p:sld ${DRAWING}><p:cSld><p:spTree>${shape(paragraph("Branches & phones"), `<a:p><a:r><a:t>Line one</a:t></a:r><a:br/><a:r><a:t>line two</a:t></a:r></a:p>`)}${table}</p:spTree></p:cSld></p:sld>`);
  zip.file("ppt/slides/_rels/slide1.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>');
  zip.file("ppt/notesSlides/notesSlide1.xml", `<?xml version="1.0"?><p:notes ${DRAWING}><p:cSld><p:spTree>${shape(paragraph("Say the Jeddah number too"))}</p:spTree></p:cSld></p:notes>`);
  return zip.generateAsync({ type: "uint8array" });
}

async function rgbaOf(name: string): Promise<{ rgba: Uint8Array; width: number; height: number }> {
  const image = await canvas.loadImage(Buffer.from(fixture(name)));
  const surface = canvas.createCanvas(image.width, image.height);
  const context = surface.getContext("2d");
  context.drawImage(image, 0, 0);
  return { rgba: new Uint8Array(context.getImageData(0, 0, image.width, image.height).data.buffer), width: image.width, height: image.height };
}

/** An uncompressed RGBA TIFF of several frames (pages). */
function tiffOf(frames: { rgba: Uint8Array; width: number; height: number }[]): Uint8Array {
  const HEADER = 8192;
  let offset = HEADER;
  const ifds = frames.map(({ rgba, width, height }) => {
    const ifd = { t256: [width], t257: [height], t258: [8, 8, 8, 8], t259: [1], t262: [2], t273: [offset], t277: [4], t278: [height], t279: [rgba.length], t284: [1], t338: [1] };
    offset += rgba.length;
    return ifd;
  });
  const head = new Uint8Array(UTIF.encode(ifds as unknown as UTIF.IFD[]));
  expect(head.length).toBeLessThan(HEADER);
  const file = new Uint8Array(offset);
  file.set(head);
  let at = HEADER;
  for (const { rgba } of frames) {
    file.set(rgba, at);
    at += rgba.length;
  }
  return file;
}

/** A one-page PDF whose content stream inflates to `megabytes` MB of zeros. */
async function flateBomb(megabytes: number): Promise<Buffer> {
  const deflate = createDeflate({ level: 9 });
  const parts: Buffer[] = [];
  deflate.on("data", (part: Buffer) => parts.push(part));
  const zeros = Buffer.alloc(MB);
  for (let written = 0; written < megabytes; written++) {
    if (!deflate.write(zeros)) await new Promise((resolve) => deflate.once("drain", resolve));
  }
  await new Promise((resolve) => deflate.end(resolve));
  const pdf = pdfOf([{ text: "placeholder text for the bomb page" }]).toString("latin1");
  const data = Buffer.concat(parts);
  return Buffer.from(pdf.replace(/<<  \/Length \d+ >>\nstream\n[^\n]*\nendstream/u, `<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n${data.toString("latin1")}\nendstream`), "latin1");
}

/** A zip whose central directory says its one entry inflates to `bytes`. */
async function claimedZip(bytes: number): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("word/document.xml", "<w:document/>");
  const file = await zip.generateAsync({ type: "uint8array" });
  const view = new DataView(file.buffer);
  for (let at = 0; at < file.length - 4; at++) {
    if (view.getUint32(at, true) === 0x02014b50) view.setUint32(at + 24, bytes, true);
  }
  return file;
}

const has = (text: string, ...words: string[]) => words.every((word) => text.includes(word));

describe("Word, Excel, PowerPoint and HTML", () => {
  it("reads Word as one section with headings as lines and tables as rows", async () => {
    const [section, ...rest] = sections(await read("docx", fixture("word_mixed.docx")));
    expect(rest).toEqual([]);
    expect(section!.page).toBe(1);
    expect(section!.text.split("\n")).toContain("Clinicle Medical Centre - Pharmacy Handbook");
    expect(section!.text).toContain("| Branch | الفرع | Phone | Hours |\n| --- | --- | --- | --- |\n| Riyadh | الرياض | 0114567890 | 8:00-22:00 |");
  });

  it("reads each sheet as a section numbered by its place in the workbook and labelled with its name", async () => {
    const read1 = await read("xlsx", fixture("sheet_mixed.xlsx"));
    expect(sections(read1).map(({ page, label }) => [page, label])).toEqual([[1, "Branches"], [2, "Notes"]]);
    expect(sections(read1)[0]!.text).toContain("| Branch | الفرع | Phone | Hours |\n| --- | --- | --- | --- |\n| Riyadh |");
    expect(ocrOf(read1)).toBe(false);
  });

  it("skips empty sheets but keeps the others' places, keeps a pipe out of the cell rule, and reads numbers", async () => {
    const bytes = await xlsxOf([
      { name: "First", rows: [["Drug", "Dose"], ["Insulin | rapid", 10]] },
      { name: "Empty", rows: [] },
      { name: "Third", rows: [["Ward", "Beds", ""], ["Surgical", 24, ""]] },
    ]);
    expect(sections(await read("xlsx", bytes))).toEqual([
      { page: 1, label: "First", text: "| Drug | Dose |\n| --- | --- |\n| Insulin ¦ rapid | 10 |" },
      { page: 3, label: "Third", text: "| Ward | Beds |\n| --- | --- |\n| Surgical | 24 |" },
    ]);
  });

  it("reads PowerPoint slide by slide in the deck's order, with tables as rows and notes after the slide", async () => {
    const read1 = sections(await read("pptx", await pptxOf()));
    expect(read1).toEqual([
      { page: 1, text: "Opening slide" },
      { page: 2, text: "Branches & phones\nLine one\nline two\n\n| Branch | Phone |\n| --- | --- |\n| Riyadh | 0114567890 |\n\nSay the Jeddah number too" },
    ]);
    const sample = sections(await read("pptx", fixture("slides_mixed.pptx")));
    expect(sample.map(({ page }) => page)).toEqual([1, 2, 3]);
    expect(sample[2]!.text).toContain("| Branch | الفرع | Phone | Hours |\n| --- | --- | --- | --- |");
  });

  it("reads HTML as one section of text with its table as rows", async () => {
    const [section] = sections(await read("html", fixture("page_mixed.html")));
    expect(section!.page).toBe(1);
    expect(section!.text).toContain("دليل الصيدلية في مركز كلينيكل الطبي");
    expect(section!.text).toContain("| Branch | الفرع | Phone | Hours |\n| --- | --- | --- | --- |");
  });

  it("refuses more sheets or slides than the caller accepts", async () => {
    expect(await read("xlsx", fixture("sheet_mixed.xlsx"), 1)).toEqual({ refused: "too-many-pages" });
    expect(await read("pptx", fixture("slides_mixed.pptx"), 2)).toEqual({ refused: "too-many-pages" });
  });

  it("refuses a zip that claims to inflate past the cap, or holds too many entries, before inflating it", async () => {
    expect(await read("docx", await claimedZip(1024 ** 3))).toEqual({ refused: "too-much-text" });
    const many = new JSZip();
    for (let index = 0; index <= 20_000; index++) many.file(`x/${index}`, "");
    expect(await read("pptx", await many.generateAsync({ type: "uint8array" }))).toEqual({ refused: "too-much-text" });
  });

  it("calls a corrupt or truncated file unreadable", async () => {
    const noise = new Uint8Array(4096).map((_, index) => (index * 7919) % 251);
    for (const kind of ["docx", "xlsx", "pptx", "pdf", "image"] as const) {
      expect(await read(kind, noise), kind).toEqual({ refused: "unreadable" });
    }
    for (const [kind, name] of [["docx", "word_mixed.docx"], ["xlsx", "sheet_mixed.xlsx"], ["pptx", "slides_mixed.pptx"], ["image", "scan-ar.jpg"]] as const) {
      const bytes = fixture(name);
      expect(await read(kind, bytes.subarray(0, bytes.length / 2)), name).toEqual({ refused: "unreadable" });
    }
  });

  it("refuses more than 16 Mi characters of text", async () => {
    const html = new TextEncoder().encode(`<p>${"word ".repeat(3_500_000)}</p>`);
    expect(await read("html", html)).toEqual({ refused: "too-much-text" });
  });
});

describe("OCR", () => {
  it("reads an Arabic scan in reading order and an English one", { timeout: 120_000 }, async () => {
    const arabic = await read("image", fixture("scan-ar.jpg"));
    expect(ocrOf(arabic)).toBe(true);
    expect(has(sections(arabic)[0]!.text, "مركز كلينيكل الطبي", "يجب على الممرضة غسل اليدين")).toBe(true);
    expect(sections(arabic)[0]!.text).not.toMatch(/[‎‏؜]/u);
    const english = sections(await read("image", fixture("scan-en.jpg")));
    expect(english[0]!.text).toContain("Hand hygiene is required before and after every patient contact");
  });

  it("reads a scanned table with ruling lines row by row", { timeout: 120_000 }, async () => {
    const [section] = sections(await read("image", fixture("table-ar.jpg")));
    expect(has(section!.text, "الرياض", "0114567890", "جدة", "0126543210")).toBe(true);
  });

  it("reads each TIFF frame as a page, and refuses more frames than the caller accepts", { timeout: 120_000 }, async () => {
    const tiff = tiffOf([await rgbaOf("scan-en.jpg"), await rgbaOf("scan-ar.jpg")]);
    const read1 = sections(await read("image", tiff));
    expect(read1.map(({ page }) => page)).toEqual([1, 2]);
    expect(read1[0]!.text).toContain("Hand hygiene");
    expect(read1[1]!.text).toContain("مركز كلينيكل الطبي");
    expect(await read("image", tiff, 1)).toEqual({ refused: "too-many-pages" });
  });

  it("refuses an image whose header claims more pixels than any camera makes, without decoding it", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0x9c, 0x40, 0, 0, 0x9c, 0x40, 8, 6, 0, 0, 0]);
    expect(await read("image", png)).toEqual({ refused: "stopped" });
    const tiff = new Uint8Array(UTIF.encode([{ t256: [100_000], t257: [100_000], t258: [8], t259: [1], t262: [1], t273: [4096], t277: [1], t279: [1] }] as unknown as UTIF.IFD[]));
    expect(await read("image", tiff)).toEqual({ refused: "stopped" });
  });

  it("reads a scanned PDF with OCR and a mixed one only on its pages without text", { timeout: 120_000 }, async () => {
    const scan = await read("pdf", pdfOf([await imagePage("scan-en.jpg"), await imagePage("scan-ar.jpg")]));
    expect(ocrOf(scan)).toBe(true);
    expect(sections(scan)[0]!.text).toContain("Hand hygiene");
    expect(sections(scan)[1]!.text).toContain("مركز كلينيكل الطبي");
    const mixed = await read("pdf", pdfOf([{ text: "Typed page about the night shift roster" }, await imagePage("scan-ar.jpg")]));
    expect(sections(mixed)).toEqual([{ page: 1, text: "Typed page about the night shift roster" }, { page: 2, text: expect.stringContaining("مركز كلينيكل الطبي") }]);
    expect(ocrOf(mixed)).toBe(true);
    const typed = await read("pdf", pdfOf([{ text: "Only typed text on this single page" }]));
    expect(typed).toEqual({ sections: [{ page: 1, text: "Only typed text on this single page" }], ocr: false });
  });

  it("refuses a PDF of more pages than the caller accepts before rendering any", async () => {
    const page = await imagePage("scan-en.jpg");
    const started = Date.now();
    expect(await read("pdf", pdfOf([page, page, page]), 2)).toEqual({ refused: "too-many-pages" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("finds the bundled Arabic and English models", () => {
    expect(tessdataRoot()).toMatch(/@tesseract\.js-data$/u);
  });
});

describe("limits of the document process", () => {
  it("refuses a read that passes its time limit as too slow", async () => {
    const started = Date.now();
    expect(await read("image", fixture("scan-en.jpg"), 200, { memoryBytes: LIMITS.memoryBytes, timeoutMs: 300 })).toEqual({ refused: "too-slow" });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("kills the read once its signal aborts", async () => {
    const abort = new AbortController();
    const started = Date.now();
    const pending = readDocumentWithTypescript("image", fixture("scan-en.jpg"), 200, LIMITS, abort.signal);
    setTimeout(() => abort.abort(), 200);
    expect(await pending).toEqual({ refused: "stopped" });
    expect(Date.now() - started).toBeLessThan(5_000);
    abort.abort();
    expect(await readDocumentWithTypescript("image", fixture("scan-en.jpg"), 200, LIMITS, abort.signal)).toEqual({ refused: "stopped" });
  });

  it("stops a PDF built to exhaust memory at its process's cap, and the server does not grow", { timeout: 60_000 }, async () => {
    const bomb = await flateBomb(768);
    expect(bomb.length).toBeLessThan(MB);
    const before = process.memoryUsage.rss();
    expect(await read("pdf", bomb, 200, { memoryBytes: 256 * MB, timeoutMs: 30_000 })).toEqual({ refused: "stopped" });
    expect(process.memoryUsage.rss() - before).toBeLessThan(64 * MB);
  });
});

describe("time for OCR", () => {
  it("grows from the floor by a page's time for each page read with OCR, up to the ceiling", () => {
    const limits = { memoryBytes: MB, timeoutMs: 300_000, ocr: { baseMs: 60_000, pageMs: 6_000, ceilingMs: 900_000 } };
    expect([0, 40, 100, 140, 200].map((pages) => readBudgetMs(limits, pages))).toEqual([300_000, 300_000, 660_000, 900_000, 900_000]);
    expect(longestReadMs(limits)).toBe(900_000);
    expect(ocrReserveMs(limits)).toBe(12_000);
    const plain = { memoryBytes: MB, timeoutMs: 60_000 };
    expect([readBudgetMs(plain, 200), longestReadMs(plain), ocrReserveMs(plain)]).toEqual([60_000, 60_000, 0]);
    expect(DOCUMENT_READ_LIMITS.pdf.timeoutMs).toBe(300_000);
    expect(longestReadMs(DOCUMENT_READ_LIMITS.pdf)).toBe(900_000);
    expect(longestReadMs(DOCUMENT_READ_LIMITS.image)).toBe(900_000);
    expect(longestReadMs(DOCUMENT_READ_LIMITS.docx)).toBe(60_000);
  });

  it("reads past its first limit once it asks for the time its pages to read with OCR need", { timeout: 120_000 }, async () => {
    const [english, arabic] = [await rgbaOf("scan-en.jpg"), await rgbaOf("scan-ar.jpg")];
    const tiff = tiffOf([english, arabic, english, arabic, english, arabic]);
    const first = { memoryBytes: LIMITS.memoryBytes, timeoutMs: 1_000 };
    expect(await read("image", tiff, 200, first)).toEqual({ refused: "too-slow" });
    const result = await read("image", tiff, 200, { ...first, ocr: { baseMs: 90_000, pageMs: 1_000, ceilingMs: 90_000 } });
    expect(sections(result).map(({ page }) => page)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("keeps the pages read once OCR's time is spent, and refuses as too slow what that leaves without text", { timeout: 60_000 }, async () => {
    const spent = { memoryBytes: LIMITS.memoryBytes, timeoutMs: 8_000, ocr: { baseMs: 0, pageMs: 4_000, ceilingMs: 8_000 } };
    const scan = await imagePage("scan-en.jpg");
    expect(await read("pdf", pdfOf([{ text: "Typed page about the night shift roster" }, scan]), 200, spent)).toEqual({
      sections: [{ page: 1, text: "Typed page about the night shift roster" }, { page: 2, text: "" }], ocr: false, ocrStopped: true,
    });
    expect(await read("pdf", pdfOf([scan, scan]), 200, spent)).toEqual({ refused: "too-slow" });
    expect(await read("image", tiffOf([await rgbaOf("scan-en.jpg")]), 200, spent)).toEqual({ refused: "too-slow" });
  });
});

describe("no network", () => {
  const folder = mkdtempSync(join(tmpdir(), "omb-doc-net-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it("reads with OCR without opening a socket or looking up a name, in the process or its OCR thread", { timeout: 120_000 }, async () => {
    const log = join(folder, "network.log");
    const guard = pathToFileURL(fileURLToPath(new URL("./fixtures/no-network.mjs", import.meta.url)));
    guard.searchParams.set("log", log);
    const result = await readInChild("pdf", pdfOf([await imagePage("scan-en.jpg")]), 200, LIMITS, { nodeArguments: ["--import", guard.href] });
    expect(sections(result)[0]!.text).toContain("Hand hygiene");
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toContain("main");
    expect(lines).toContain("thread");
    expect(lines.filter((line) => line !== "main" && line !== "thread")).toEqual([]);
  });
});
