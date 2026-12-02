// Word, Excel and PowerPoint files to sections: Word is one section, Excel one per sheet (its page is the sheet's place
// in the workbook, its label the sheet's name), PowerPoint one per slide in the order the deck shows them.
import type JSZip from "jszip";

import type { KnowledgeSection } from "../../../shared/knowledge-document.ts";
import { htmlText } from "./html.ts";
import { markdownTable, Refused } from "./text.ts";
import { guardZip } from "./zip.ts";

/** Cells read from one workbook, empty ones included: well past any sheet a person reads, and the text cap is lower. */
export const WORKBOOK_CELLS_MAX = 4_000_000;

export async function docxSections(bytes: Uint8Array): Promise<KnowledgeSection[]> {
  guardZip(bytes);
  const imported = await import("mammoth");
  const mammoth = imported.default ?? imported;
  const { value } = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) }, {
    // The default writes every picture into the HTML as base64, only for it to be dropped.
    convertImage: mammoth.images.imgElement(() => Promise.resolve({ src: "" })),
  });
  return [{ page: 1, text: htmlText(value) }];
}

function cellText(cell: unknown): string {
  if (cell === null || cell === undefined) return "";
  if (cell instanceof Date) {
    const iso = cell.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso.slice(0, 16).replace("T", " ");
  }
  return String(cell);
}

export async function xlsxSections(bytes: Uint8Array, maxSections: number): Promise<KnowledgeSection[]> {
  guardZip(bytes);
  const { default: readXlsxFile } = await import("read-excel-file/node");
  const sheets = await readXlsxFile(Buffer.from(bytes));
  if (sheets.length > maxSections) throw new Refused("too-many-pages");
  const cells = sheets.reduce((sum, { data }) => sum + data.reduce((count, row) => count + row.length, 0), 0);
  if (cells > WORKBOOK_CELLS_MAX) throw new Refused("too-much-text");
  return sheets.flatMap(({ sheet, data }, index) => {
    const text = markdownTable(data.map((row) => row.map(cellText)));
    return text ? [{ page: index + 1, label: sheet, text }] : [];
  });
}

const ENTITY = /&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos));/giu;
const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function xmlText(text: string): string {
  return text.replace(ENTITY, (whole, decimal?: string, hex?: string, name?: string) => {
    const code = decimal ? Number(decimal) : hex ? Number.parseInt(hex, 16) : null;
    if (code === null) return NAMED[name!.toLowerCase()] ?? whole;
    return code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

/** A DrawingML paragraph's text: its runs and fields, a line break as a new line. Slide numbers are left out. */
function paragraphText(paragraph: string): string {
  const runs = paragraph.replace(/<a:fld\b[^>]*type="slidenum"[^>]*>[\s\S]*?<\/a:fld>/gu, "")
    .matchAll(/<a:br\b[^>]*\/>|<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/gu);
  return [...runs].map(([run, text]) => run.startsWith("<a:br") ? "\n" : xmlText(text!)).join("");
}

const PARAGRAPH = /<a:p\b[^>]*\/>|<a:p\b[^>]*>[\s\S]*?<\/a:p>/gu;

function blockText(xml: string): string {
  return (xml.match(PARAGRAPH) ?? []).map(paragraphText).join("\n");
}

/** A slide's text in the order it is written: each table as markdown rows, everything else paragraph by paragraph. */
export function slideText(xml: string): string {
  const parts: string[] = [];
  for (const [part] of xml.matchAll(new RegExp(`<a:tbl\\b[^>]*>[\\s\\S]*?<\\/a:tbl>|${PARAGRAPH.source}`, "gu"))) {
    if (part.startsWith("<a:tbl")) {
      const rows = [...part.matchAll(/<a:tr\b[\s\S]*?<\/a:tr>/gu)].map(([row]) =>
        [...row.matchAll(/<a:tc\b[^>]*\/>|<a:tc\b[^>]*>[\s\S]*?<\/a:tc>/gu)].map(([cell]) => blockText(cell)));
      parts.push(`\n${markdownTable(rows)}\n`);
    } else {
      parts.push(paragraphText(part));
    }
  }
  return parts.join("\n");
}

function relationships(xml: string): Map<string, { type: string; target: string }> {
  const found = new Map<string, { type: string; target: string }>();
  for (const [element] of xml.matchAll(/<Relationship\b[^>]*>/gu)) {
    const attribute = (name: string) => new RegExp(`\\b${name}="([^"]*)"`, "u").exec(element)?.[1];
    const id = attribute("Id");
    const target = attribute("Target");
    if (id && target) found.set(id, { type: attribute("Type") ?? "", target: xmlText(target) });
  }
  return found;
}

/** A relationship target is relative to the folder of the part that names it. */
function partPath(from: string, target: string): string {
  const parts = target.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const segment of target.replace(/^\//u, "").split("/")) {
    if (segment === "..") parts.pop();
    else if (segment !== ".") parts.push(segment);
  }
  return parts.join("/");
}

const relsOf = (part: string) => partPath(part, `_rels/${part.split("/").pop()}.rels`);

async function partText(zip: JSZip, path: string): Promise<string | null> {
  return (await zip.file(path)?.async("string")) ?? null;
}

/** The deck's slides in the order presentation.xml lists them (the file names need not follow it). */
async function slideOrder(zip: JSZip): Promise<string[]> {
  const presentation = await partText(zip, "ppt/presentation.xml");
  const rels = await partText(zip, relsOf("ppt/presentation.xml"));
  if (presentation === null || rels === null) throw new Refused("unreadable");
  const targets = relationships(rels);
  return [...presentation.matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"/gu)].flatMap(([, id]) => {
    const target = targets.get(id!)?.target;
    return target ? [partPath("ppt/presentation.xml", target)] : [];
  });
}

export async function pptxSections(bytes: Uint8Array, maxSections: number): Promise<KnowledgeSection[]> {
  guardZip(bytes);
  const { default: JSZipClass } = await import("jszip");
  const zip = await JSZipClass.loadAsync(bytes);
  const slides = await slideOrder(zip);
  if (slides.length > maxSections) throw new Refused("too-many-pages");
  const sections: KnowledgeSection[] = [];
  for (const [index, slide] of slides.entries()) {
    const xml = await partText(zip, slide);
    if (xml === null) continue;
    const rels = relationships((await partText(zip, relsOf(slide))) ?? "");
    const notesTarget = [...rels.values()].find(({ type }) => type.endsWith("/notesSlide"))?.target;
    const notes = notesTarget ? await partText(zip, partPath(slide, notesTarget)) : null;
    const notesText = notes ? blockText(notes).trim() : "";
    sections.push({ page: index + 1, text: notesText ? `${slideText(xml)}\n\n${notesText}` : slideText(xml) });
  }
  return sections;
}
