import { extname } from "node:path";

import { PdfTooMuchText, pagePassages, pdfPageTexts } from "../knowledge-base/pdf.ts";
import { chunk } from "../knowledge-base/store.ts";
import { DOCLING_EXTENSIONS, type DocumentLayout } from "./docling.ts";
import { DataRoomError, type DriveFile, type SkipReason } from "./errors.ts";

const TEXT_MAX = 2 * 1024 * 1024;
const DOWNLOAD_MAX = 50 * 1024 * 1024;
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const GOOGLE_DOC = "application/vnd.google-apps.document";
const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";
const GOOGLE_SLIDES = "application/vnd.google-apps.presentation";
const PLAIN_MIME = new Set(["text/plain", "text/markdown", "text/x-markdown", "text/csv"]);
const PLAIN_EXTENSIONS = new Set([".txt", ".md", ".csv"]);

/** Reads a file's bytes: the file itself, or its export in the given type (Google Workspace files). */
export type FetchBytes = (exportMime?: string) => Promise<Uint8Array>;
/** `pages[i]`, for a PDF: the 1-based page that passage `i` lies on. */
type ExtractedPassages = { passages: string[]; pages?: number[]; layoutPending?: true };
export type Extraction = ExtractedPassages | { skipped: SkipReason };
export type Extract = (file: DriveFile, fetchBytes: FetchBytes) => Promise<Extraction>;

class Skip extends Error {
  readonly reason: SkipReason;
  constructor(reason: SkipReason) {
    super(reason);
    this.reason = reason;
  }
}

function plainText(bytes: Uint8Array): string {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

/** Each page cut on its own, so every passage has one page. A PDF that passes its read's memory or time limit throws, and
 * is skipped as unreadable. */
async function pdfPassages(name: string, bytes: Uint8Array, layout?: DocumentLayout | null): Promise<ExtractedPassages> {
  const texts = await pdfPageTexts(bytes).catch((error: unknown) => {
    throw error instanceof PdfTooMuchText ? new Skip("too_large") : error;
  });
  let layoutPending = false;
  const readable = (text: string) => /[\p{L}\p{N}]/u.test(text);
  if (layout && texts.some((text) => !readable(text))) {
    const recognized = await layout("application/pdf", bytes);
    if (recognized?.length === texts.length) {
      for (const [index, text] of texts.entries()) {
        if (!readable(text)) texts[index] = recognized[index]!;
      }
    } else {
      if (!texts.some(readable)) throw new Skip("layout-unavailable");
      layoutPending = true;
    }
  }
  if (texts.reduce((size, text) => size + text.length, 0) > TEXT_MAX) throw new Skip("too_large");
  return { ...pagePassages(name, texts), ...(layoutPending ? { layoutPending: true as const } : {}) };
}

async function docxText(bytes: Uint8Array): Promise<string> {
  const mammoth = await import("mammoth");
  return (await (mammoth.default ?? mammoth).extractRawText({ buffer: Buffer.from(bytes) })).value;
}

/** Every sheet as CSV, each passage labelled with its sheet. */
async function xlsxPassages(bytes: Uint8Array): Promise<string[]> {
  const { default: readXlsxFile } = await import("read-excel-file/node");
  const { default: Papa } = await import("papaparse");
  const passages: string[] = [];
  let size = 0;
  for (const { sheet, data } of await readXlsxFile(Buffer.from(bytes))) {
    const csv = Papa.unparse(data.map((row) => row.map((cell) => cell === null || cell === undefined ? "" : cell instanceof Date ? cell.toISOString() : String(cell))));
    size += csv.length;
    if (size > TEXT_MAX) throw new Skip("too_large");
    for (const passage of chunk(`${sheet}.csv`, csv)) passages.push(`Sheet: ${sheet}\n${passage}`);
  }
  return passages;
}

async function passagesOf(file: DriveFile, fetchBytes: FetchBytes, layout?: DocumentLayout | null): Promise<ExtractedPassages> {
  const extension = extname(file.name).toLowerCase();
  const plain = PLAIN_MIME.has(file.mimeType) || (file.mimeType === "application/octet-stream" && PLAIN_EXTENSIONS.has(extension));
  const large = file.size !== undefined && file.size > DOWNLOAD_MAX;
  let text: string;
  let name = file.name;
  if (plain || file.mimeType === "application/pdf" || file.mimeType === DOCX || file.mimeType === XLSX) {
    if (large) throw new Skip("too_large");
    const bytes = await fetchBytes();
    if (plain) text = plainText(bytes);
    else if (file.mimeType === XLSX) return { passages: await xlsxPassages(bytes) };
    else if (file.mimeType === DOCX) text = await docxText(bytes);
    else return pdfPassages(name, bytes, layout);
  } else if (Object.hasOwn(DOCLING_EXTENSIONS, file.mimeType)) {
    if (!layout) throw new Skip(layout === null ? "layout-unavailable" : "unsupported-type");
    if (large) throw new Skip("too_large");
    const pages = await layout(file.mimeType, await fetchBytes());
    if (!pages) throw new Skip("layout-unavailable");
    if (pages.reduce((size, page) => size + page.length, 0) > TEXT_MAX) throw new Skip("too_large");
    return { passages: pages.flatMap((page) => chunk("layout.md", page)) };
  } else if (file.mimeType === GOOGLE_SHEET) {
    return { passages: await xlsxPassages(await fetchBytes(XLSX)) };
  } else if (file.mimeType === GOOGLE_DOC || file.mimeType === GOOGLE_SLIDES) {
    text = plainText(await fetchBytes("text/plain"));
    name = `${file.name}.txt`;
  } else {
    throw new Skip("unsupported-type");
  }
  if (text.length > TEXT_MAX) throw new Skip("too_large");
  if (!text.trim()) throw new Skip("no-text");
  return { passages: chunk(name, text) };
}

export async function extractText(file: DriveFile, fetchBytes: FetchBytes, layout?: DocumentLayout | null): Promise<Extraction> {
  try {
    const extracted = await passagesOf(file, fetchBytes, layout);
    return extracted.passages.length ? extracted : { skipped: "no-text" };
  } catch (error) {
    if (error instanceof Skip) return { skipped: error.reason };
    if (error instanceof DataRoomError) {
      if (error.code === "too_large") return { skipped: "too_large" };
      if (error.code === "file_not_found") return { skipped: "unreadable" };
      // A 403 on one file's download or export is about that file; a folder-wide refusal stops the listing first.
      if (error.code === "forbidden") return { skipped: "download-refused" };
      throw error;
    }
    if (error instanceof Error && error.name === "AbortError") throw error;
    // A parser that throws: the file is damaged or not what its type says.
    return { skipped: "unreadable" };
  }
}
