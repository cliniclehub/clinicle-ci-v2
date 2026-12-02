import { KNOWLEDGE_FILE_EXTENSIONS } from "../../shared/knowledge-base.ts";
import {
  KNOWLEDGE_DOCUMENT_CONTENT_TYPES, KNOWLEDGE_DOCUMENT_EXTENSIONS, KNOWLEDGE_DOCUMENT_SECTIONS,
  type KnowledgeDocumentKind, type KnowledgeDocumentRefusal, type KnowledgeSection,
} from "../../shared/knowledge-document.ts";
import { messageFileDisposition } from "../message-file.ts";
import { pagePassages } from "./pdf.ts";
import { LABEL_MAX } from "./store.ts";

/** A kind of document as a sentence names it. */
export const KIND_NAMES: Readonly<Record<KnowledgeDocumentKind, string>> = {
  pdf: "a PDF", docx: "a Word document", xlsx: "an Excel workbook", pptx: "a PowerPoint presentation", html: "an HTML page", image: "a PNG, JPEG or TIFF image",
};
const IMAGE_TYPES: ReadonlyArray<readonly [string, (bytes: Buffer) => boolean]> = [
  ["image/png", (bytes) => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ["image/jpeg", (bytes) => bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))],
  ["image/tiff", (bytes) => bytes.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00])) || bytes.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))],
];
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
/** An HTML page has some markup and no NUL, read as UTF-16 when it starts with that byte-order mark (as decodeHtml
 * reads it). */
function htmlMarkup(bytes: Buffer): boolean {
  const littleEndian = bytes[0] === 0xff && bytes[1] === 0xfe;
  if (!littleEndian && !(bytes[0] === 0xfe && bytes[1] === 0xff)) return !bytes.includes(0) && bytes.includes(0x3c);
  const units = Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2)));
  const text = (littleEndian ? units : units.swap16()).toString("utf16le");
  return !text.includes("\0") && text.includes("<");
}
/** Whether a file's leading bytes are those of its kind. */
export function looksLike(kind: KnowledgeDocumentKind, bytes: Buffer): boolean {
  switch (kind) {
    case "pdf": return bytes.subarray(0, 1024).includes("%PDF-");
    case "docx": case "xlsx": case "pptx": return bytes.subarray(0, 4).equals(ZIP);
    case "image": return IMAGE_TYPES.some(([, matches]) => matches(bytes));
    case "html": return htmlMarkup(bytes);
  }
}
/** The upload's Content-Type: application/octet-stream, or the kind's own (an image's by its format). */
export function acceptedType(kind: KnowledgeDocumentKind, header: string): boolean {
  const media = header.split(";")[0]!.trim().toLowerCase();
  if (media === "application/octet-stream") return true;
  return media === KNOWLEDGE_DOCUMENT_CONTENT_TYPES[kind].split(";")[0] || (kind === "image" && IMAGE_TYPES.some(([type]) => type === media));
}
/** The headers an original is sent with. Nothing is rendered as a page: HTML and Office files only download, and an
 * image is shown inline under its own type only. */
export function originalHeaders(kind: KnowledgeDocumentKind, name: string, bytes: Buffer): Record<string, string> {
  const attachment = messageFileDisposition(name);
  const image = kind === "image" ? IMAGE_TYPES.find(([, matches]) => matches(bytes))?.[0] : undefined;
  return {
    "content-type": image ?? KNOWLEDGE_DOCUMENT_CONTENT_TYPES[kind],
    "content-length": String(bytes.byteLength),
    "content-disposition": image ? attachment.replace(/^attachment/u, "inline") : attachment,
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox",
    "cache-control": "private, no-store",
  };
}
/** Every extension a Knowledge Base file may have, as a refusal lists them. */
export const KNOWN_EXTENSIONS = [...KNOWLEDGE_FILE_EXTENSIONS, ...Object.keys(KNOWLEDGE_DOCUMENT_EXTENSIONS)].join(", ");
/** A refusal's code: a PDF keeps the codes it always had. */
export const codeFor = (kind: KnowledgeDocumentKind, reason: string) => `knowledge_${kind === "pdf" ? "pdf" : "doc"}_${reason}`;
export const TOO_MUCH_TEXT = (kind: KnowledgeDocumentKind) => kind === "pdf"
  ? { code: "knowledge_pdf_too_much_text", error: "This PDF has more than 512 KB of text. Split it into smaller PDFs." }
  : { code: "knowledge_doc_too_much_text", error: "This file has more than 512 KB of text. Split it into smaller files." };
/** What an upload answers for a document engine's refusal. */
export function refusedRead(kind: KnowledgeDocumentKind, refused: KnowledgeDocumentRefusal): { code: string; error: string } {
  const pdf = kind === "pdf";
  switch (refused) {
    case "too-many-pages": return { code: codeFor(kind, "too_many_pages"), error: pdf ? `A PDF can have up to ${KNOWLEDGE_DOCUMENT_SECTIONS} pages. Split it into smaller PDFs.` : `A file can have up to ${KNOWLEDGE_DOCUMENT_SECTIONS} pages, sheets, slides or images. Split it into smaller files.` };
    case "too-much-text": return TOO_MUCH_TEXT(kind);
    case "stopped": return { code: codeFor(kind, "unreadable"), error: `This ${pdf ? "PDF" : "file"} could not be read safely: reading it needed more memory than allowed. It may be damaged or built to overload the server.` };
    case "too-slow": return { code: "knowledge_doc_too_slow", error: `Reading this ${pdf ? "PDF" : "file"} took too long: split the file into smaller files and upload them one at a time.` };
    case "unreadable": return { code: codeFor(kind, "unreadable"), error: `This ${pdf ? "PDF" : "file"} could not be read. It may be damaged or password-protected.` };
    case "unsupported": return { code: "knowledge_doc_engine_unavailable", error: "This kind of file cannot be read right now: the document reader it needs is not available. Ask an admin to check the document engine in Settings." };
  }
}
export function noText(kind: KnowledgeDocumentKind, ocr: boolean): { code: string; error: string } {
  if (kind === "pdf") {
    return { code: "knowledge_pdf_no_text", error: ocr
      ? "This PDF has no text to search: it looks like a scan, and reading its pictures found no text either. Upload a PDF whose text can be selected, or a clearer scan."
      : "This PDF has no text to search: it looks like a scan or pictures of pages. Upload a PDF whose text can be selected." };
  }
  return { code: "knowledge_doc_no_text", error: ocr ? "This file has no text to search: reading its pictures found no text either." : "This file has no text to search." };
}
/** A document's passages, each with the page or section it comes from, and for a kind with labelled sections (a
 * workbook's sheets) `labels[page - 1]`. */
export function documentPassages(name: string, kind: KnowledgeDocumentKind, sections: readonly KnowledgeSection[]): { passages: string[]; pages: number[]; labels?: string[] } {
  const { passages, pages: at } = pagePassages(name, sections.map(({ text }) => text), kind === "pdf");
  const pages = at.map((index) => sections[index - 1]!.page);
  const labelled = kind === "pdf" ? [] : sections.filter(({ label }) => label);
  if (!labelled.length) return { passages, pages };
  const labels = Array.from({ length: Math.max(...labelled.map(({ page }) => page)) }, () => "");
  for (const { page, label } of labelled) labels[page - 1] = [...label!].slice(0, LABEL_MAX).join("");
  return { passages, pages, labels };
}
/** Whether the passages are more than `limit` UTF-8 bytes, counting no further than that. */
export const passagesOver = (passages: readonly string[], limit: number) => {
  let bytes = 0;
  return passages.some((passage) => (bytes += Buffer.byteLength(passage)) > limit);
};
