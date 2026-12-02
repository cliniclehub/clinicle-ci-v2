// Adding several files, or a whole folder, to an agent's Knowledge Base in one go. Before anything is sent, every file
// the person chose gets a row saying what will happen to it: added, replacing the file of the same name, unchanged, or
// skipped and why. Files are then sent one after another through the same route as a single upload, so every server
// rule still applies to each file.
import { KNOWLEDGE_FILE_EXTENSIONS, KNOWLEDGE_FILE_LIMIT, type KnowledgeDocument } from "../../../../../be/ai/shared/knowledge-base";
import { KNOWLEDGE_DOCUMENT_EXTENSIONS, KNOWLEDGE_DOCUMENT_LIMITS, KNOWLEDGE_DOCUMENT_UPLOAD_PATH, knowledgeDocumentKind, type KnowledgeDocumentKind } from "../../../../../be/ai/shared/knowledge-document";

/** What the server holds at most (knowledge-base/store.ts). */
export const KNOWLEDGE_DOCUMENT_MAX = 32;
/** A folder can hold far more than an agent's Knowledge Base; only this many files are read to plan. */
export const BATCH_FILE_MAX = 200;
const NAME_MAX = 180;

export type SkipReason = "empty" | "too-large" | "format" | "document-too-large" | "not-text" | "limit" | "too-many";

/** What the file chooser offers: the text files and every kind of document the server reads. */
export const KNOWLEDGE_ACCEPT = [...KNOWLEDGE_FILE_EXTENSIONS, ...Object.keys(KNOWLEDGE_DOCUMENT_EXTENSIONS)].join(",");

export interface BatchRow {
  /** Where the file was chosen: its path inside the folder, or its name. */
  path: string;
  /** The name it is sent under; the file's own name unless two chosen files share it. */
  name: string;
  renamed: boolean;
  action: "add" | "replace" | "unchanged" | "skip";
  reason?: SkipReason;
  /** The file of the same name this one replaces. */
  replaces?: { id: string; name: string };
  text?: string;
  /** A document (PDF, Word, Excel, PowerPoint, HTML or image) is sent as it is, read by the server when its turn comes. */
  document?: ChosenFile;
  kind?: KnowledgeDocumentKind;
}

/** The parts of a File the plan reads: a picked folder sets webkitRelativePath. */
export interface ChosenFile {
  name: string;
  size: number;
  webkitRelativePath?: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

const SYSTEM_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini", "icon\r"]);

/** Files a folder carries that nobody meant to add: hidden files and folders, Finder and Windows leftovers, Office lock
 * files. They are left out of the list entirely. */
export function isSystemFile(path: string): boolean {
  const parts = path.split("/").filter(Boolean);
  const base = (parts.at(-1) ?? "").toLowerCase();
  return SYSTEM_NAMES.has(base) || base.startsWith("~$") || parts.some((part) => part.startsWith(".") || part === "__MACOSX");
}

/** The server compares names this way (knowledge-base/store.ts nameKey). */
export const nameKey = (name: string) => name.normalize("NFKC").replace(/\p{Cf}/gu, "").toLowerCase();

const extensionOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
};
const isTextFile = (name: string) => (KNOWLEDGE_FILE_EXTENSIONS as readonly string[]).includes(extensionOf(name));
/** Characters the server refuses in a name (slashes, controls, direction marks), dropped from a folder's name. */
const UNSAFE = /[/\\\p{Cc}؜​‎‏‪-‮⁠⁦-⁩﻿]/gu;

/** The id the server gives a file (knowledge-base/store.ts): the SHA-256 of its name, a NUL and its text. */
export async function documentId(name: string, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${name}\0${text}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function withFolder(name: string, folder: string, taken: Set<string>): string {
  const extension = extensionOf(name);
  const stem = name.slice(0, name.length - extension.length);
  const label = folder.replace(UNSAFE, "").trim();
  for (let copy = 1; copy < 1000; copy++) {
    const suffix = `${label ? ` (${label})` : ""}${copy > 1 ? ` ${copy}` : ""}`;
    const candidate = `${stem.slice(0, NAME_MAX - suffix.length - extension.length)}${suffix}${extension}`;
    if (!taken.has(nameKey(candidate))) return candidate;
  }
  return name;
}

/** Plans what adding these files will do, given the files already in the Knowledge Base. */
export async function planBatch(files: readonly ChosenFile[], existing: readonly KnowledgeDocument[]): Promise<BatchRow[]> {
  const chosen = files
    .map((file) => ({ file, path: file.webkitRelativePath || file.name }))
    .filter(({ path }) => !isSystemFile(path))
    .sort((left, right) => left.path.localeCompare(right.path, undefined, { numeric: true }));
  const seen = new Set<string>();
  const unique = chosen.filter(({ path }) => !seen.has(path) && Boolean(seen.add(path)));

  // Two chosen files with the same name, from different folders, are both kept: each gets its folder in its name.
  const shared = new Map<string, number>();
  for (const { file } of unique) shared.set(nameKey(file.name), (shared.get(nameKey(file.name)) ?? 0) + 1);
  const byName = new Map(existing.map((document) => [nameKey(document.name), document]));
  const taken = new Set<string>(unique.filter(({ file }) => shared.get(nameKey(file.name)) === 1).map(({ file }) => nameKey(file.name)));

  let room = KNOWLEDGE_DOCUMENT_MAX - existing.length;
  const rows: BatchRow[] = [];
  let read = 0;
  for (const { file, path } of unique) {
    let name = file.name;
    let renamed = false;
    if ((shared.get(nameKey(name)) ?? 0) > 1) {
      const folder = path.split("/").slice(0, -1).at(-1) ?? "";
      // Only this batch's names count as taken: a folder-named file already here is the one it updates.
      name = withFolder(name, folder, taken);
      renamed = name !== file.name;
      taken.add(nameKey(name));
    }
    const row: BatchRow = { path, name, renamed, action: "skip" };
    rows.push(row);
    const kind = knowledgeDocumentKind(name);
    if (!kind && !isTextFile(name)) { row.reason = "format"; continue; }
    if (file.size === 0) { row.reason = "empty"; continue; }
    if (kind) {
      // The server reads a document and keeps the original; the browser only checks the size and sends the bytes.
      row.kind = kind;
      if (file.size > KNOWLEDGE_DOCUMENT_LIMITS[kind]) { row.reason = "document-too-large"; continue; }
      const same = byName.get(nameKey(name));
      if (same) { Object.assign(row, { action: "replace", replaces: { id: same.id, name: same.name }, document: file }); continue; }
      if (room <= 0) { row.reason = "limit"; continue; }
      room--;
      Object.assign(row, { action: "add", document: file });
      continue;
    }
    if (file.size > KNOWLEDGE_FILE_LIMIT) { row.reason = "too-large"; continue; }
    if (read >= BATCH_FILE_MAX) { row.reason = "too-many"; continue; }
    read++;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    } catch {
      row.reason = "not-text";
      continue;
    }
    if (!text.trim() || text.includes("\0") || text.includes("�")) { row.reason = text.trim() ? "not-text" : "empty"; continue; }
    const same = byName.get(nameKey(name));
    if (same) {
      if (same.id === await documentId(name, text)) { row.action = "unchanged"; continue; }
      Object.assign(row, { action: "replace", replaces: { id: same.id, name: same.name }, text });
      continue;
    }
    if (room <= 0) { row.reason = "limit"; continue; }
    room--;
    Object.assign(row, { action: "add", text });
  }
  return rows;
}

/** Where a document row is sent: the upload route, naming the file of the same name it replaces. */
export function documentUploadUrl(path: string, row: BatchRow): string {
  const replaces = row.replaces ? `&replaces=${encodeURIComponent(row.replaces.id)}` : "";
  return `${path}/${KNOWLEDGE_DOCUMENT_UPLOAD_PATH}?name=${encodeURIComponent(row.name)}${replaces}`;
}

/** The most megabytes a document of this kind may have, as the skip reason says it. */
export const documentLimitMb = (kind: KnowledgeDocumentKind) => Math.floor(KNOWLEDGE_DOCUMENT_LIMITS[kind] / (1024 * 1024));

export type SendState = "waiting" | "sending" | "added" | "replaced" | "unchanged" | "failed" | "not-sent";

export interface BatchCounts { added: number; replaced: number; unchanged: number; failed: number; skipped: number; notSent: number }

/** One summary for a finished run: every chosen file is counted once. */
export function batchCounts(rows: readonly BatchRow[], states: ReadonlyMap<string, SendState>): BatchCounts {
  const counts: BatchCounts = { added: 0, replaced: 0, unchanged: 0, failed: 0, skipped: 0, notSent: 0 };
  for (const row of rows) {
    if (row.action === "skip") counts.skipped++;
    else if (row.action === "unchanged") counts.unchanged++;
    else {
      const state = states.get(row.path);
      if (state === "added") counts.added++;
      else if (state === "replaced") counts.replaced++;
      else if (state === "unchanged") counts.unchanged++;
      else if (state === "failed") counts.failed++;
      else counts.notSent++;
    }
  }
  return counts;
}
