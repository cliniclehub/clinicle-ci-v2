/** The kinds of file an agent's own Knowledge Base reads besides plain text: the server turns each into sections of text
 * (one per PDF page, sheet, slide or image) and keeps the original, so a source can open on the place it quotes. */
export const KNOWLEDGE_DOCUMENT_KINDS = ["pdf", "docx", "xlsx", "pptx", "html", "image"] as const;
export type KnowledgeDocumentKind = (typeof KNOWLEDGE_DOCUMENT_KINDS)[number];

/** Lower-case file extension (with the dot) to kind. A TIFF is an image of several frames. */
export const KNOWLEDGE_DOCUMENT_EXTENSIONS: Readonly<Record<string, KnowledgeDocumentKind>> = {
  ".pdf": "pdf",
  ".docx": "docx",
  ".xlsx": "xlsx",
  ".pptx": "pptx",
  ".html": "html",
  ".htm": "html",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".tif": "image",
  ".tiff": "image",
};

export function knowledgeDocumentKind(fileName: string): KnowledgeDocumentKind | null {
  const dot = fileName.lastIndexOf(".");
  return dot < 0 ? null : (KNOWLEDGE_DOCUMENT_EXTENSIONS[fileName.slice(dot).toLowerCase()] ?? null);
}

/** What the original is served as, and the extension it is stored under. */
export const KNOWLEDGE_DOCUMENT_CONTENT_TYPES: Readonly<Record<KnowledgeDocumentKind, string>> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  html: "text/html; charset=utf-8",
  image: "application/octet-stream",
};

/** Most bytes of a file of each kind: a PDF keeps its old limit; the rest are far smaller as text. */
export const KNOWLEDGE_DOCUMENT_LIMITS: Readonly<Record<KnowledgeDocumentKind, number>> = {
  pdf: 30 * 1024 * 1024,
  docx: 30 * 1024 * 1024,
  xlsx: 30 * 1024 * 1024,
  pptx: 30 * 1024 * 1024,
  html: 5 * 1024 * 1024,
  image: 20 * 1024 * 1024,
};

/** Most sections (pages, sheets, slides, frames) of one file. */
export const KNOWLEDGE_DOCUMENT_SECTIONS = 200;

/** `POST /api/bots/:botId/knowledge/document?name=<file name>` with the raw file as an application/octet-stream body
 * (a PDF may keep application/pdf). The old `pdf` target keeps working for PDFs. It answers the Knowledge Base view,
 * with `ocrStopped: true` when the file was kept with some pages left unread (KnowledgeRead). */
export const KNOWLEDGE_DOCUMENT_UPLOAD_PATH = "document";

/** One part of a file's text. `page` is 1-based and is what a source opens on: the PDF page, the image (or TIFF frame),
 * the sheet's index, the slide's number, and 1 for Word and HTML. `label` names a sheet. Tables are written as
 * `| a | b |` rows under a `| --- | --- |` line, the form the chunker keeps whole. */
export interface KnowledgeSection {
  page: number;
  label?: string;
  text: string;
}

/** `stopped`: the read passed its memory limit or its process died (a file that may be built to exhaust the server);
 * `too-slow`: it passed its time limit, which grows with the pages read with OCR, before anything with text was read. */
export const KNOWLEDGE_DOCUMENT_REFUSALS = ["too-many-pages", "too-much-text", "unreadable", "stopped", "too-slow", "unsupported"] as const;
export type KnowledgeDocumentRefusal = (typeof KNOWLEDGE_DOCUMENT_REFUSALS)[number];

/** A document engine's answer, over the wire from the Python app and inside the server from the TypeScript engine.
 * `ocr` says some text came from reading pictures; `ocrStopped` that time ran out before every page without text was
 * read with OCR, so those pages are blank. An empty text is not a refusal: the caller says "no text". */
export type KnowledgeRead = { sections: KnowledgeSection[]; ocr: boolean; ocrStopped?: true } | { refused: KnowledgeDocumentRefusal };

/** Which program reads documents: this server (TypeScript) or the Python app (Docling). */
export const KNOWLEDGE_DOCUMENT_ENGINES = ["typescript", "python"] as const;
export type KnowledgeDocumentEngine = (typeof KNOWLEDGE_DOCUMENT_ENGINES)[number];
