// Knowledge Base documents read by the Python app's Docling (be/app/.../served_docling.py) while the admin chose the
// python engine (document-read.ts). The app's answer is used when it gives sections or a final refusal. A PDF Docling
// did not read goes to the app's pypdf reader (pdf.ts) next, used when every page has a text layer; anything else
// returns null, so this server's TypeScript engine reads the file (with OCR) and a read is never worse than without
// the app.
//
// Security invariant: the log lines never carry a document's name or any of its content.
import { KNOWLEDGE_DOCUMENT_REFUSALS, type KnowledgeDocumentKind, type KnowledgeDocumentRefusal, type KnowledgeRead, type KnowledgeSection } from "../../shared/knowledge-document.ts";
import { setAppDocumentReader, type AppDocumentReader } from "../knowledge-base/document-read.ts";
import { type DocumentReadLimits, longestReadMs } from "../knowledge-base/engines/read-budget.ts";
import { letterCount, OCR_LETTERS_MIN } from "../knowledge-base/engines/text.ts";
import { PdfReadStopped, PdfTooManyPages, PdfTooMuchText, type AppPdfReader } from "../knowledge-base/pdf.ts";
import { callApp } from "./internal-call.ts";
import { createAppPdfReader, type PdfReaderStatus } from "./pdf.ts";
import type { PythonSidecar } from "./sidecar.ts";

const DOCLING_PATH = "/internal/kb-docling";
const DOCLING_STATUS_PATH = "/internal/kb-docling/status";
/** How long the app's answer to whether Docling is installed is kept. */
const DOCLING_STATUS_TTL_MS = 60_000;
/** Past the longest a read of its kind is granted (longestReadMs), so an app that keeps to it answers first. */
const DOCLING_CALL_MARGIN_MS = 5_000;
/** The app's most text characters (docling_read.py TEXT_CHARS_MAX), each escaped as JSON may (`\uXXXX`), with room for
 * the sections around them. */
const DOCLING_REPLY_MAX = 16 * 1024 * 1024 * 6 + 16 * 1024 * 1024;

const FINAL_REFUSALS: ReadonlySet<KnowledgeDocumentRefusal> = new Set(["too-many-pages", "too-much-text", "stopped", "too-slow"]);

const isRefusal = (value: unknown): value is KnowledgeDocumentRefusal =>
  typeof value === "string" && (KNOWLEDGE_DOCUMENT_REFUSALS as readonly string[]).includes(value);

function sectionOf(value: unknown): KnowledgeSection | null {
  if (typeof value !== "object" || value === null) return null;
  const { page, text, label } = value as { page?: unknown; text?: unknown; label?: unknown };
  if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || typeof text !== "string") return null;
  if (label === undefined) return { page, text };
  return typeof label === "string" ? { page, label, text } : null;
}

function sectionsOf(value: unknown, maxSections: number): KnowledgeSection[] | null {
  if (!Array.isArray(value) || value.length > maxSections) return null;
  const sections = value.map(sectionOf);
  return sections.every((section) => section !== null) ? sections as KnowledgeSection[] : null;
}

type AppSidecar = Pick<PythonSidecar, "status" | "socketPath" | "signInternal">;

/** The app's pypdf reader's texts as sections, its limits as refusals; null when it did not read the PDF or left a page
 * with too few letters to be its text (OCR_LETTERS_MIN, a scanned page), which this server's engine reads with OCR. */
export async function pdfByPypdf(read: AppPdfReader, bytes: Uint8Array, maxSections: number, limits: DocumentReadLimits): Promise<KnowledgeRead | null> {
  let texts: string[] | null;
  try {
    texts = await read(bytes, maxSections, limits);
  } catch (error) {
    if (error instanceof PdfTooManyPages) return { refused: "too-many-pages" };
    if (error instanceof PdfTooMuchText) return { refused: "too-much-text" };
    if (error instanceof PdfReadStopped) return { refused: "stopped" };
    throw error;
  }
  if (!texts || texts.some((text) => letterCount(text) < OCR_LETTERS_MIN)) return null;
  return { sections: texts.map((text, index) => ({ page: index + 1, text })), ocr: false };
}

export function createAppDocumentReader({ sidecar, log, pdf = createAppPdfReader({ sidecar, log }) }: {
  sidecar: AppSidecar;
  log: (line: string) => void;
  /** The app's pypdf reader, tried for a PDF Docling did not read. */
  pdf?: AppPdfReader;
}): AppDocumentReader {
  const here = (why: string) => {
    log(`python-app: the app did not read a document (${why}): reading it here`);
    return null;
  };
  const docling = async (kind: KnowledgeDocumentKind, bytes: Uint8Array, maxSections: number, limits: DocumentReadLimits, signal?: AbortSignal): Promise<KnowledgeRead | string> => {
    if (sidecar.status() !== "ready") return "not ready";
    // The memory is the app's own (a Docling read needs far more than the TypeScript readers): it sends none. The app keeps to the time this server waits (less the margin), so a read out of time comes back with the pages
    // it read rather than not at all.
    const reply = await callApp(sidecar, null, {
      path: DOCLING_PATH,
      search: `?kind=${kind}&maxPages=${maxSections}&timeoutMs=${longestReadMs(limits)}`,
      body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      contentType: "application/octet-stream",
      timeoutMs: longestReadMs(limits) + DOCLING_CALL_MARGIN_MS,
      replyMax: DOCLING_REPLY_MAX,
      signal,
    });
    if (signal?.aborted) return { refused: "stopped" };
    // The read passed its time here: reading it again in this server would only take as long once more.
    if ("failed" in reply) return reply.failed === 504 ? { refused: "too-slow" } : String(reply.failed);
    if (reply.status !== 200) return String(reply.status);
    const { sections, ocr, partial, refused } = (typeof reply.json === "object" && reply.json !== null ? reply.json : {}) as { sections?: unknown; ocr?: unknown; partial?: unknown; refused?: unknown };
    const read = sectionsOf(sections, maxSections);
    if (read && typeof ocr === "boolean") return { sections: read, ocr, ...(partial === true ? { ocrStopped: true as const } : {}) };
    if (isRefusal(refused) && FINAL_REFUSALS.has(refused)) return { refused };
    return isRefusal(refused) ? refused : "unexpected reply";
  };
  return async (kind, bytes, maxSections, limits, signal) => {
    const read = await docling(kind, bytes, maxSections, limits, signal);
    if (typeof read !== "string") return read;
    if (kind === "pdf" && read !== "not ready") {
      const byPypdf = await pdfByPypdf(pdf, bytes, maxSections, limits);
      if (byPypdf) return byPypdf;
    }
    return here(read);
  };
}

/** Whether the app has Docling and its models, asked of the app at most once a minute and kept: null until it has
 * answered while ready. `known()` never waits; it starts a new question once the answer is stale. */
export function createDoclingStatus({ sidecar, now = Date.now }: { sidecar: AppSidecar; now?: () => number }): { known(): boolean | null; refresh(): Promise<void> } {
  let answer: boolean | null = null;
  let askedAt = Number.NEGATIVE_INFINITY;
  let asking: Promise<void> | null = null;
  const refresh = (): Promise<void> => {
    if (asking) return asking;
    askedAt = now();
    asking = callApp(sidecar, null, { path: DOCLING_STATUS_PATH, body: Buffer.alloc(0), timeoutMs: 5_000, replyMax: 1024 })
      .then((reply) => {
        if ("failed" in reply || reply.status !== 200) return;
        const { docling } = (typeof reply.json === "object" && reply.json !== null ? reply.json : {}) as { docling?: unknown };
        if (typeof docling === "boolean") answer = docling;
      })
      .finally(() => { asking = null; });
    return asking;
  };
  return {
    known: () => {
      if (sidecar.status() === "ready" && now() - askedAt >= DOCLING_STATUS_TTL_MS) void refresh();
      return answer;
    },
    refresh,
  };
}

/** What Settings shows of the document engine: the PDF switch's status (pdf.ts), and "no-docling" once the app said it
 * has no Docling or no models. */
export type DocumentEngineStatus = PdfReaderStatus | "no-docling";

export function documentEngineStatus(pdfStatus: PdfReaderStatus, docling: boolean | null): DocumentEngineStatus {
  return pdfStatus !== "app-off" && docling === false ? "no-docling" : pdfStatus;
}

/** Hands document-read.ts the app's reader for the life of the app; `stop` takes it away again. */
export function startAppDocumentReads(options: { sidecar: AppSidecar; log: (line: string) => void }): { stop(): void; docling(): boolean | null } {
  setAppDocumentReader(createAppDocumentReader(options));
  const status = createDoclingStatus({ sidecar: options.sidecar });
  return { stop: () => setAppDocumentReader(null), docling: status.known };
}
