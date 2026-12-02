import type { KnowledgeDocumentKind } from "./knowledge-document.ts";

export const KNOWLEDGE_FILE_LIMIT = 128 * 1024;
export const KNOWLEDGE_FILE_EXTENSIONS = [".txt", ".md", ".markdown", ".csv"] as const;
/** A PDF uploaded to an agent's own Knowledge Base: the server reads its text page by page and keeps the original, so a
 * source can open on its page. No OCR: a PDF without a text layer is refused. */
export const KNOWLEDGE_PDF_LIMIT = 30 * 1024 * 1024;
export const KNOWLEDGE_PDF_PAGES = 200;
export const KNOWLEDGE_PDF_TEXT_LIMIT = 512 * 1024;
/** While the Python app writes the Knowledge Base, the most UTF-8 bytes of passages a PDF may come to: they are handed
 * to the app in one request, and a long table header repeated in each can make them hundreds of times its text. */
export const KNOWLEDGE_PDF_PASSAGES_LIMIT = 16 * 1024 * 1024;
/** `POST /api/bots/:botId/knowledge/pdf?name=<file name>` with the raw PDF as an application/pdf body. */
export const KNOWLEDGE_PDF_UPLOAD_PATH = "pdf";
/** `GET /api/bots/:botId/knowledge/:id/original?revision=<revision>`: the original PDF, for anyone who may ask the agent.
 * 409 { code: KNOWLEDGE_SOURCE_CHANGED } when the file changed since the answer. */
export const KNOWLEDGE_ORIGINAL_PATH = "original";
export const KNOWLEDGE_SOURCE_CHANGED = "knowledge_source_changed";

export interface KnowledgeDocument {
  id: string;
  name: string;
  passages: number;
  /** A newer edition of the same document is here ("policy v2" beside "policy v1"): Ask answers from that one, named
   * here, unless a question names this edition. */
  supersededBy?: string;
  /** What the file is when it is not a text file or a PDF (Word, Excel, PowerPoint, HTML or an image). */
  kind?: Exclude<KnowledgeDocumentKind, "pdf">;
  /** For people who can edit: the file's text was kept, so it can be edited here (not only renamed or replaced). */
  editable?: true;
  /** A Data Room file (Google Drive), read-only: never editable or removable here. */
  origin?: "drive";
  /** Where the file is in Google Drive. */
  link?: string;
}

/** Whether Ask can answer from the files now, and how it finds their passages. "Ready" means Ask can answer from a
 * document; when it can't, or finds passages by their words only, the reason says why and what helps. */
export interface KnowledgeReadiness {
  answers: { ready: true } | { ready: false; reason: "no-model" | "model-not-allowed" };
  /** Passages are always found by their words. They are found by meaning too when the agent's engine is an Ollama on
   * this computer that has the embedding model. */
  meaning:
    | { ready: true; model: string }
    | { ready: false; model: string; reason: "not-local-ollama" | "ollama-not-running" | "model-not-pulled" | "unreachable" };
}

export interface KnowledgeBaseView {
  documents: KnowledgeDocument[];
  canEdit: boolean;
  canAsk: boolean;
  /** False when an admin switched the Knowledge Base off: Ask and new files are refused, and the files are kept. */
  enabled: boolean;
  /** Whether this person may switch it on or off. */
  canSwitch: boolean;
  /** Unreadable Knowledge Base files the server set aside instead of loading. Present only for people who can edit. */
  damaged?: { copies: number; latestAt: string };
  /** Where questions and matching passages are sent, and whether the data-protection policy allows it. */
  model?: { destination: "local" | "hosted"; engine: string; allowed: boolean; enforced: boolean };
  /** For people who can ask: whether Ask can answer from these files now, and why not. */
  readiness?: KnowledgeReadiness;
  /** For people who can ask or edit, when this agent has been given the Data Room: its files, read-only, apart from `documents`. */
  dataRoom?: { documents: KnowledgeDocument[]; syncedAt: number | null };
}

/** One agent's Knowledge Base on the admin overview (GET /api/knowledge-bases). */
export interface KnowledgeBaseSummary {
  botId: string;
  name: string;
  /** Its Team Map department; "" for General. */
  section: string;
  enabled: boolean;
  canEdit: boolean;
  canSwitch: boolean;
  documents: number;
  passages: number;
}

export type KnowledgeScope =
  | { mode: "only"; documentIds: string[] }
  | { mode: "except"; documentIds: string[] };

/** Where an answer's quote comes from. `context`, `page` and `revision` are filled in by the server from stored data,
 * never by the model. */
export interface KnowledgeSource {
  id: string;
  name: string;
  passage: number;
  quote: string;
  link?: string;
  location?: string;
  origin?: "drive";
  /** The whole passage as Ask read it (masked the same way), so the quote can be shown marked inside it. */
  context?: string;
  /** The 1-based physical PDF page of the passage, only when the original PDF can be opened. For another kind of file it
   * is the section: the sheet's index, the slide's number, or the image's frame. */
  page?: number;
  /** What the original is, when it is not a PDF; sent with `revision` to open it. */
  kind?: Exclude<KnowledgeDocumentKind, "pdf">;
  /** The name of the sheet, for an Excel file. */
  label?: string;
  /** The original's revision (Drive md5, or sha256 of an uploaded PDF), sent back to open it; only with `page`. */
  revision?: string;
}

export interface KnowledgeAnswerPart {
  question: string;
  source: KnowledgeSource | null;
  /** Another source that gives a different answer to the same question, confirmed by a separate check. The answer then
   * shows both quotes instead of choosing one. */
  conflict?: KnowledgeSource;
}

export interface KnowledgeAnswer {
  parts: KnowledgeAnswerPart[];
  /** answered: every part has a source; partial: some do; none: no part does; conflict: sources disagree on a part. */
  status?: "answered" | "partial" | "none" | "conflict";
  /** What a narrowed question searched: the files chosen to search only, or to leave out. Absent when Ask searched every
   * file. */
  scope?: { mode: KnowledgeScope["mode"]; files: { id: string; name: string }[] };
}
