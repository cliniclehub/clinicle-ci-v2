// Reads a Knowledge Base file of any kind into sections of text, with the engine the admin chose: this server's own
// TypeScript readers, or the Python app's Docling. One function decides, so every caller reads the same way.
import {
  KNOWLEDGE_DOCUMENT_SECTIONS,
  type KnowledgeDocumentEngine,
  type KnowledgeDocumentKind,
  type KnowledgeRead,
} from "../../shared/knowledge-document.ts";
import type { AppConfig } from "../config.ts";
import { type DocumentReadLimits, readDocumentWithTypescript } from "./engines/ts.ts";

/** Time for a kind read with OCR: a minute, and six seconds for each page or frame read with OCR, up to fifteen
 * minutes; past that the pages read so far are kept (KnowledgeRead `ocrStopped`). */
const OCR_TIME = { baseMs: 60_000, pageMs: 6_000, ceilingMs: 900_000 };

/** Per document, by kind: Docling and OCR run longer than a text read. */
export const DOCUMENT_READ_LIMITS: Readonly<Record<KnowledgeDocumentKind, DocumentReadLimits>> = {
  pdf: { memoryBytes: 1.5 * 1024 ** 3, timeoutMs: 300_000, ocr: OCR_TIME },
  docx: { memoryBytes: 1024 ** 3, timeoutMs: 60_000 },
  xlsx: { memoryBytes: 1024 ** 3, timeoutMs: 60_000 },
  pptx: { memoryBytes: 1024 ** 3, timeoutMs: 60_000 },
  html: { memoryBytes: 512 * 1024 ** 2, timeoutMs: 30_000 },
  image: { memoryBytes: 2 * 1024 ** 3, timeoutMs: 120_000, ocr: OCR_TIME },
};

/** The Python app's read of a file (python-app/document.ts): its sections, or null when it cannot read this kind or is
 * not ready, so this server reads it instead. Never rejects: a refusal is a value. `signal` (the uploader gone) stops it. */
export type AppDocumentReader = (kind: KnowledgeDocumentKind, bytes: Uint8Array, maxSections: number, limits: DocumentReadLimits, signal?: AbortSignal) => Promise<KnowledgeRead | null>;

let appReader: AppDocumentReader | null = null;
let chosenEngine: () => KnowledgeDocumentEngine = () => "typescript";

export function setAppDocumentReader(reader: AppDocumentReader | null): void {
  appReader = reader;
}

/** The admin's choice, read at every upload so a change needs no restart. */
export function setDocumentEngineChoice(choice: () => KnowledgeDocumentEngine): void {
  chosenEngine = choice;
}

export function documentEngine(): KnowledgeDocumentEngine {
  return chosenEngine();
}

/** `signal` (the uploader gone) stops the read at once: it then answers "stopped". */
export async function readDocument(kind: KnowledgeDocumentKind, bytes: Uint8Array, maxSections = KNOWLEDGE_DOCUMENT_SECTIONS, signal?: AbortSignal): Promise<KnowledgeRead> {
  const limits = DOCUMENT_READ_LIMITS[kind];
  const reader = appReader;
  if (reader && chosenEngine() === "python") {
    const read = await reader(kind, bytes, maxSections, limits, signal);
    if (read) return read;
  }
  if (signal?.aborted) return { refused: "stopped" };
  return readDocumentWithTypescript(kind, bytes, maxSections, limits, signal);
}

/** Which program reads Knowledge Base documents: a saved documentEngine, else the legacy features.pythonPdfReader
 * switch, else OMB_PYTHON_PDF=1, else this server's own TypeScript readers. */
export function documentEngineOf(cfg: AppConfig, env: NodeJS.ProcessEnv = process.env): KnowledgeDocumentEngine {
  const saved = cfg.features?.documentEngine;
  if (saved) return saved;
  const legacy = cfg.features?.pythonPdfReader;
  if (legacy !== undefined) return legacy ? "python" : "typescript";
  return env.OMB_PYTHON_PDF?.trim() === "1" ? "python" : "typescript";
}
