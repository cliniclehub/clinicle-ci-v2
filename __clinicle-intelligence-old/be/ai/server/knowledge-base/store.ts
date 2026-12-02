import { createHash, randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { z } from "zod";

import { KNOWLEDGE_FILE_EXTENSIONS, KNOWLEDGE_FILE_LIMIT } from "../../shared/knowledge-base.ts";
import { KNOWLEDGE_DOCUMENT_EXTENSIONS, KNOWLEDGE_DOCUMENT_KINDS, KNOWLEDGE_DOCUMENT_SECTIONS, type KnowledgeDocumentKind } from "../../shared/knowledge-document.ts";
import { writeFileAtomic } from "../atomic.ts";
import { shadowed, shadowing } from "../shadow-hook.ts";
import { searchableText } from "./privacy.ts";
import { csvFields, csvRecords, isTableStart, tableCells } from "./tables.ts";

export const knowledgeId = z.string().regex(/^[a-f\d]{64}$/);
const NAME_MAX = 180;
const DOCUMENT_MAX = 32;
/** The kinds of document kept with a `kind`: a PDF has none, so every store written before other kinds stays as it was. */
export const STORED_KINDS = KNOWLEDGE_DOCUMENT_KINDS.filter((kind): kind is Exclude<KnowledgeDocumentKind, "pdf"> => kind !== "pdf");
/** The longest label (a sheet's name) kept, in code points. */
export const LABEL_MAX = 100;
/** `text`: the file as uploaded, kept since files could be edited in place; a file uploaded before has passages only and
 * can be renamed or replaced, not edited. A document (a PDF, or a `kind` of file read into sections) has no `text`:
 * `pages` holds the 1-based page or section of each passage and `revision` the sha256 of its original, kept beside the
 * index as `<botId>.pdfs/<revision>.pdf`, or for another kind `<botId>.originals/<revision><its name's extension>`.
 * `labels[page - 1]` names a section (a sheet), "" where it has none. */
const documentSchema = z.object({
  id: knowledgeId, name: z.string(), passages: z.array(z.string()).min(1), text: z.string().optional(),
  pages: z.array(z.number().int().positive()).optional(), revision: knowledgeId.optional(),
  kind: z.enum(STORED_KINDS).optional(), labels: z.array(z.string()).max(KNOWLEDGE_DOCUMENT_SECTIONS).optional(),
}).refine(({ name, passages, pages, revision, kind, labels }) => (pages === undefined) === (revision === undefined) && (pages === undefined || pages.length === passages.length)
  && (kind === undefined || (revision !== undefined && Object.hasOwn(KNOWLEDGE_DOCUMENT_EXTENSIONS, extname(name).toLowerCase()) && KNOWLEDGE_DOCUMENT_EXTENSIONS[extname(name).toLowerCase()] === kind)) && (labels === undefined || kind !== undefined));
type Document = z.infer<typeof documentSchema>;
/** Written as 1 while every document is text or a PDF, and as 2 once one of another kind is there: an older build then
 * refuses the file (KnowledgeStoreVersionError) instead of serving that document as a PDF or pruning its original. */
const STORE_VERSION = 2;
/** `off`: an admin (or a manager of the agent's team) switched the Knowledge Base off; its files are kept. */
const stored = z.object({ version: z.union([z.literal(1), z.literal(2)]), off: z.literal(true).optional(), documents: z.array(documentSchema).max(DOCUMENT_MAX) });
type Stored = { off?: true; documents: Document[] };

export class KnowledgeStoreVersionError extends Error {}

export class KnowledgeStoreUnavailable extends Error {}

/** Who writes the store, fixed for the life of the process: this server ("here"), or
 * the Python app ("app", only while it serves the Knowledge Base's writes and reads). In "app" mode a file that does not
 * parse reads as the empty Knowledge Base, switched on, that setting it aside leaves, but nothing is renamed or logged
 * (the app sets it aside under its own lock), and every write throws KnowledgeStoreNotWriter. */
export type KnowledgeStoreWriter = "here" | "app";

/** A write reached this server's store while the Python app writes it: a missed path, failing loudly rather than
 * becoming a second writer. */
export class KnowledgeStoreNotWriter extends Error {}

const DAMAGED_KEPT = 3;

export interface DamagedCopies {
  copies: number;
  latestAt: number;
}

const nameWith = (extensions: readonly string[]) => z.string().trim().min(1).max(NAME_MAX).refine((name) =>
  !/[/\\\p{Cc}\u061C\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u.test(name) && extensions.includes(extname(name).toLowerCase()));
const knowledgeName = nameWith(KNOWLEDGE_FILE_EXTENSIONS);
/** The name of an uploaded PDF. */
export const knowledgePdfName = nameWith([".pdf"]);
/** The name of an uploaded document of any kind (knowledgeDocumentKind tells which). */
export const knowledgeDocumentName = nameWith(Object.keys(KNOWLEDGE_DOCUMENT_EXTENSIONS));
const knowledgeText = z.string().min(1).refine((text) => !text.includes("\0") && !text.includes("\uFFFD") && Buffer.byteLength(text) <= KNOWLEDGE_FILE_LIMIT);

export const knowledgeUpload = z.object({ name: knowledgeName, text: knowledgeText }).strict();

/** Renaming a file, editing its text, or both. A new name keeps the file's type, since the type decides how it is split. */
export const knowledgeEdit = z.object({ name: nameWith([...KNOWLEDGE_FILE_EXTENSIONS, ...Object.keys(KNOWLEDGE_DOCUMENT_EXTENSIONS)]).optional(), text: knowledgeText.optional() }).strict()
  .refine((edit) => edit.name !== undefined || edit.text !== undefined);

export const PASSAGE_CHARS = 1100;
/** The longest table header repeated in each of the table's passages. */
export const TABLE_HEADER_MAX = 4 * PASSAGE_CHARS;
const BOUNDARIES = [/\n\n+/gu, /(?<=[.!?؟。؛])\s+/gu, /\n/gu, /\s+/gu];

interface Segment { text: string; joiner: string }

function segments(text: string, max: number, joiner = "", level = 0): Segment[] {
  if (text.length <= max) return [{ text, joiner }];
  const boundary = BOUNDARIES[level];
  if (!boundary) return (text.match(new RegExp(`[\\s\\S]{1,${max}}`, "gu")) ?? []).map((slice, index) => ({ text: slice, joiner: index ? "" : joiner }));
  const parts: Segment[] = [];
  let start = 0;
  let before = joiner;
  for (const match of [...text.matchAll(boundary), null]) {
    const end = match ? match.index : text.length;
    const part = text.slice(start, end);
    // One at a time: spreading the units of a long record into one call overflows the stack.
    if (part) for (const unit of segments(part, max, before, level + 1)) parts.push(unit);
    if (!match) break;
    before = match[0].includes("\n\n") ? "\n\n" : match[0].includes("\n") ? "\n" : " ";
    start = end + match[0].length;
  }
  return parts;
}

function pack(units: Segment[], max: number): string[] {
  const passages: string[] = [];
  let current = "";
  for (const { text, joiner } of units) {
    if (current && current.length + joiner.length + text.length > max) {
      passages.push(current);
      current = "";
    }
    current = current ? current + (joiner || " ") + text : text;
  }
  if (current) passages.push(current);
  return passages;
}

/** Like pack, but text longer than one passage is cut into as few passages as pack makes, of near-equal length, each
 * cut at the unit boundary (a sentence end, where there is one) nearest its share. Filling each passage to the limit
 * leaves a short tail and cuts wherever the limit falls, which can join the end of one topic to the start of another
 * (a PDF page's "Hand care" bullets to the handwashing poster beside them). */
function balancedPack(units: Segment[], max: number): string[] {
  const separator = (index: number, joiner: string) => index ? (joiner || " ").length : 0;
  let remaining = units.reduce((size, { text, joiner }, index) => size + separator(index, joiner) + text.length, 0);
  const passages: string[] = [];
  let current = "";
  for (const { text, joiner } of units) {
    if (current) {
      const next = current.length + (joiner || " ").length + text.length;
      const target = remaining / Math.ceil(remaining / max);
      if (next > max || Math.abs(current.length - target) <= Math.abs(next - target)) {
        passages.push(current);
        remaining -= current.length + (joiner || " ").length;
        current = text;
        continue;
      }
    }
    current = current ? current + (joiner || " ") + text : text;
  }
  if (current) passages.push(current);
  return passages;
}

function normalizedLines(text: string): string {
  return text.replace(/\r\n?/gu, "\n").split("\n").map((line) => line.replace(/\s+/gu, " ").trim()).join("\n")
    .replace(/\n{3,}/gu, "\n\n").trim();
}

/** A table's rows in passages, each under its header: that is how the masking reads every row by its column names. A
 * header too long to repeat (the passages would grow with the square of the file), or with a column name longer than
 * half a passage (so would the labelled rows), leaves the table out: rows without their names would keep identifiers
 * that only the names mark. `names`: the header's cells, read only once the header is short enough. */
function withRepeatedHeader(header: string, rows: string[], names: () => string[]): string[] {
  if (header.length > TABLE_HEADER_MAX || names().some((name) => name.length > PASSAGE_CHARS / 2)) return [];
  const budget = Math.max(PASSAGE_CHARS - header.length - 1, PASSAGE_CHARS / 2);
  const units = rows.flatMap((row) => segments(row, budget, "\n", 1).map((part, index) => ({ ...part, joiner: index ? part.joiner : "\n" })));
  return pack(units, budget).map((body) => `${header}\n${body}`);
}

function chunkCsv(text: string): string[] | null {
  const [header, ...rows] = csvRecords(text);
  return header && rows.length ? withRepeatedHeader(header, rows, () => csvFields(header)) : null;
}

function chunkText(text: string, balanced: boolean): string[] {
  const lines = normalizedLines(text).split("\n");
  const passages: string[] = [];
  let prose: string[] = [];
  const flushProse = () => {
    const block = prose.join("\n").trim();
    if (block) for (const passage of (balanced ? balancedPack : pack)(segments(block, PASSAGE_CHARS), PASSAGE_CHARS)) passages.push(passage);
    prose = [];
  };
  for (let index = 0; index < lines.length; index++) {
    if (!isTableStart(lines, index)) {
      prose.push(lines[index]!);
      continue;
    }
    flushProse();
    const header = `${lines[index]}\n${lines[index + 1]}`;
    const rows: string[] = [];
    for (index += 2; index < lines.length && /^\|.*\|$/u.test(lines[index]!); index++) rows.push(lines[index]!);
    index--;
    for (const passage of rows.length ? withRepeatedHeader(header, rows, () => tableCells(header.split("\n")[0]!)) : [header]) passages.push(passage);
  }
  flushProse();
  return passages;
}

/** `balanced`: prose longer than a passage is cut into passages of near-equal length (balancedPack), for a PDF page,
 * whose text runs on from one block of the layout to the next. Files keep the cuts they were stored with. */
export function chunk(name: string, text: string, { balanced = false } = {}): string[] {
  if (!shadowing("chunk")) return unshadowedChunk(name, text, balanced);
  // In shadow (Slice 3c-1 of the Python migration) the shadow sees the input and these passages; they are returned unchanged.
  return shadowed("chunk", { kind: "text", name, text, balanced }, { passages: unshadowedChunk(name, text, balanced) }).passages;
}

/** `chunk` without the shadow, for pagePassages, which shows the shadow a whole PDF at once. */
export function unshadowedChunk(name: string, text: string, balanced = false): string[] {
  const passages = (extname(name).toLowerCase() === ".csv" ? chunkCsv(text) : null) ?? chunkText(text, balanced);
  return passages.filter((passage) => /[\p{L}\p{N}]/u.test(searchableText(passage)));
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** What makes two file names the same name; the Python app asks this server for it, so its own Unicode tables never decide. */
export function nameKey(name: string): string {
  return name.normalize("NFKC").replace(/\p{Cf}/gu, "").toLowerCase();
}

/** A file a save left when it was cut off (atomic.ts writeFileAtomic): the index's or an original's. */
const TEMP_FILE = /\.(?:json|pdf|docx|xlsx|pptx|html|htm|png|jpg|jpeg|tif|tiff)\.\d+\.[0-9a-f-]+\.tmp$/;
/** The folders beside the index that hold an agent's originals. */
const ORIGINALS = [".pdfs", ".originals"] as const;
/** The empty Knowledge Base left in place of a damaged one that was switched off, as save writes it. */
const OFF_AND_EMPTY = JSON.stringify({ version: 1, off: true, documents: [] });

/** Whether a damaged file still says it was switched off: in what it parses to or, where it does not parse, ahead of
 * its files, where save writes the switch. */
function saysOff(body: string): boolean {
  const json = parseJson(body);
  if (json !== undefined) return (json as { off?: unknown } | null)?.off === true;
  return /^\s*\{[^[\]]*?"off"\s*:\s*true\b/.test(body);
}

function samePassages(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((passage, index) => passage === right[index]);
}

export interface DocumentUpload {
  name: string;
  kind: KnowledgeDocumentKind;
  bytes: Uint8Array;
  passages: string[];
  pages: number[];
  labels?: string[];
}

export function createKnowledgeStore(dataDir: string, { writer = "here" }: { writer?: KnowledgeStoreWriter } = {}) {
  const dir = join(dataDir, "knowledge-base");
  const writing = () => {
    if (writer !== "here") throw new KnowledgeStoreNotWriter("The Python app writes the Knowledge Base; this server does not");
  };
  const path = (botId: string) => {
    if (!/^[\w-]{1,128}$/.test(botId)) throw new Error("Invalid bot id");
    return join(dir, `${botId}.json`);
  };
  const damagedPrefix = (botId: string) => {
    path(botId);
    return `${botId}.damaged-`;
  };
  function damagedNames(botId: string): string[] {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new KnowledgeStoreUnavailable("Knowledge Base folder is unreadable", { cause: error });
    }
    return names.filter((name) => name.startsWith(damagedPrefix(botId))).sort();
  }
  /** Sets the file aside. `off`: it says the Knowledge Base was switched off, which a missing file would not: it gets
   * a second name (a hard link, so the copy keeps its time) and an empty, switched-off one takes its first in one
   * rename. */
  function quarantine(botId: string, file: string, off: boolean) {
    writing();
    const kept = join(dir, `${damagedPrefix(botId)}${String(Date.now()).padStart(15, "0")}-${randomBytes(4).toString("hex")}.json`);
    try {
      if (off) {
        linkSync(file, kept);
        try {
          writeFileAtomic(file, OFF_AND_EMPTY, { mode: 0o600 });
        } catch (error) {
          rmSync(kept, { force: true });
          throw error;
        }
      } else renameSync(file, kept);
      for (const name of damagedNames(botId).slice(0, -DAMAGED_KEPT)) rmSync(join(dir, name), { force: true });
    } catch (error) {
      throw new KnowledgeStoreUnavailable("Knowledge Base file could not be set aside", { cause: error });
    }
    console.warn(`knowledge: the Knowledge Base of agent ${botId} was unreadable; it was set aside and an empty one started`);
  }
  /** The agent's file as read now, never set aside: absent, damaged (it does not parse; "damaged-off" when it still
   * says it was switched off), or its files and switch. With `digest` (the SHA-256, in hex, of the bytes the Python app
   * read), "changed" when the file holds other bytes now. */
  function parsedFile(botId: string, digest?: string): Stored | "absent" | "damaged" | "damaged-off" | "changed" {
    const file = path(botId);
    let body: string;
    try {
      if (digest === undefined) body = readFileSync(file, "utf8");
      else {
        const bytes = readFileSync(file);
        if (createHash("sha256").update(bytes).digest("hex") !== digest) return "changed";
        body = bytes.toString("utf8");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw new KnowledgeStoreUnavailable("Knowledge Base file is unreadable", { cause: error });
    }
    const json = parseJson(body);
    const version = json && typeof json === "object" ? (json as { version?: unknown }).version : undefined;
    if (typeof version === "number" && version > STORE_VERSION) throw new KnowledgeStoreVersionError(`Knowledge Base format ${version} is newer than this app supports`);
    const parsed = stored.safeParse(json);
    if (parsed.success) return { documents: parsed.data.documents, ...(parsed.data.off ? { off: true as const } : {}) };
    return saysOff(body) ? "damaged-off" : "damaged";
  }
  function read(botId: string): Stored {
    const parsed = parsedFile(botId);
    // ("changed" is answered only for a digest, which this read never passes.)
    if (parsed === "absent" || parsed === "changed") return { documents: [] };
    if (typeof parsed !== "string") return parsed;
    const off = parsed === "damaged-off";
    // While the Python app writes the store, it sets the file aside itself, under its lock, once this server says the
    // file does not parse: a rename here could move a good file it has just put in its place.
    if (writer === "here") quarantine(botId, path(botId), off);
    return { documents: [], ...(off ? { off } : {}) };
  }
  /** Removes the temp files `named` picks out of `folder`: they hold a Knowledge Base's text. Never throws. */
  function removeTemps(folder: string, named: (name: string) => boolean = () => true) {
    try {
      for (const name of readdirSync(folder)) if (TEMP_FILE.test(name) && named(name)) rmSync(join(folder, name), { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("knowledge: a leftover temp file could not be deleted", (error as NodeJS.ErrnoException).code ?? "unknown");
    }
  }
  // The one writer, before it writes anything: nothing is being saved, so each temp file is one a crash left.
  if (writer === "here") {
    removeTemps(dir);
    try {
      for (const name of readdirSync(dir)) if (ORIGINALS.some((folder) => name.endsWith(folder))) removeTemps(join(dir, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("knowledge: the Knowledge Base folder could not be read", (error as NodeJS.ErrnoException).code ?? "unknown");
    }
  }
  function list(botId: string): Document[] {
    return read(botId).documents;
  }
  const originalsDir = (botId: string, folder: (typeof ORIGINALS)[number]) => path(botId).replace(/\.json$/u, folder);
  /** Where a document's original is kept: `<revision>.pdf` among the PDFs, or `<revision><extension of its name>`. */
  const originalPath = (botId: string, { name, revision, kind }: { name: string; revision: string; kind?: KnowledgeDocumentKind }) => {
    if (!knowledgeId.safeParse(revision).success) throw new Error("Invalid document revision");
    if (kind === undefined || kind === "pdf") return join(originalsDir(botId, ".pdfs"), `${revision}.pdf`);
    const extension = extname(name).toLowerCase();
    if (KNOWLEDGE_DOCUMENT_EXTENSIONS[extension] !== kind) throw new Error("Invalid document extension");
    return join(originalsDir(botId, ".originals"), `${revision}${extension}`);
  };
  /** Removes every file in the agent's originals folders that no saved document refers to: an original removed or
   * replaced, or one left behind by an index set aside as damaged, a save that did not finish, or a deletion that failed. */
  function pruneOriginals(botId: string, documents: Document[]) {
    const kept = new Set(documents.flatMap((document) => document.revision ? [originalPath(botId, { ...document, revision: document.revision })] : []));
    for (const folder of ORIGINALS) {
      const at = originalsDir(botId, folder);
      let names: string[];
      try {
        names = readdirSync(at);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("knowledge: the originals folder could not be read", (error as NodeJS.ErrnoException).code ?? "unknown");
        continue;
      }
      for (const name of names) {
        if (kept.has(join(at, name))) continue;
        try {
          rmSync(join(at, name), { force: true });
        } catch (error) {
          console.warn("knowledge: an original no file refers to could not be deleted", (error as NodeJS.ErrnoException).code ?? "unknown");
        }
      }
    }
  }
  /** `off` is written as given: callers pass the switch they read, so saving files never turns it back on. Once saved, the
   * originals no document refers to are removed. */
  function save(botId: string, documents: Document[], off: true | undefined) {
    writing();
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const version = documents.some(({ kind }) => kind !== undefined) ? STORE_VERSION : 1;
      writeFileAtomic(path(botId), JSON.stringify({ version, ...(off ? { off } : {}), documents }), { mode: 0o600 });
    } catch (error) {
      throw new KnowledgeStoreUnavailable("Knowledge Base file could not be saved", { cause: error });
    }
    pruneOriginals(botId, documents);
  }
  const idOf = (name: string, text: string) => createHash("sha256").update(name).update("\0").update(text).digest("hex");
  function saveOriginal(file: string, bytes: Uint8Array) {
    writing();
    try {
      mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
      writeFileAtomic(file, bytes, { mode: 0o600 });
    } catch (error) {
      throw new KnowledgeStoreUnavailable("Knowledge Base original could not be saved", { cause: error });
    }
  }
  /** A document read into sections (knowledge-base/document-read.ts): `pages[i]` is the page or section of
   * `passages[i]`, `labels[page - 1]` its label. The original is written before the index, and removed again when the
   * index cannot be saved. */
  function addDocument(botId: string, { name, kind, bytes, passages, pages, labels }: DocumentUpload, replaces?: string) {
    writing();
    const { documents: all, off } = read(botId);
    const documents = replaces ? all.filter((document) => document.id !== replaces) : all;
    if (replaces && documents.length === all.length) return "replace-missing";
    const revision = createHash("sha256").update(bytes).digest("hex");
    const id = createHash("sha256").update(`${kind}\0`).update(name).update("\0").update(revision).digest("hex");
    if (all.some((document) => document.id === id)) return "unchanged";
    if (documents.some((document) => nameKey(document.name) === nameKey(name))) return "same-name";
    if (!passages.length || passages.length !== pages.length) return "unsearchable";
    if (documents.some((document) => samePassages(document.passages, passages))) return "same-content";
    if (documents.length >= DOCUMENT_MAX) return "full";
    const added: Document = { id, name, passages, pages, revision, ...(kind === "pdf" ? {} : { kind, ...(labels ? { labels } : {}) }) };
    const file = originalPath(botId, added as Document & { revision: string });
    saveOriginal(file, bytes);
    try {
      save(botId, [...documents, added], off);
    } catch (error) {
      if (!all.some((document) => document.revision && originalPath(botId, { ...document, revision: document.revision }) === file)) rmSync(file, { force: true });
      throw error;
    }
    return "added";
  }
  return {
    /** Who writes this store: "app" never writes, renames or deletes anything. */
    writer,
    list,
    /** Whether the agent's file is there and parses, read now and never set aside: for the Python app, which sets a
     * damaged file aside only once this server says it does not parse. */
    state(botId: string): "ok" | "damaged" | "absent" {
      const parsed = parsedFile(botId);
      if (parsed === "damaged-off") return "damaged";
      return parsed === "absent" || parsed === "damaged" ? parsed : "ok";
    },
    /** Changes whenever the agent's file is written, removed or set aside, without reading it; null when that cannot
     * be told. */
    stamp(botId: string): string | null {
      try {
        const { ino, size, mtimeNs } = statSync(path(botId), { bigint: true });
        return `${ino}:${size}:${mtimeNs}`;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : null;
      }
    },
    /** One read for the Python app, never set aside: when the file holds the bytes the app read (`digest`, SHA-256 in
     * hex), whether they parse and, if so, the files and the switch; "changed" when it holds others now. */
    inspect(botId: string, digest: string): { state: "absent" | "damaged" | "changed" } | { state: "ok"; documents: Document[]; enabled: boolean } {
      const parsed = parsedFile(botId, digest);
      if (parsed === "damaged-off") return { state: "damaged" };
      return typeof parsed === "string" ? { state: parsed } : { state: "ok", documents: parsed.documents, enabled: !parsed.off };
    },
    /** `appGone`: in "app" mode, the Python app's child is not running (python-app/knowledge-writer.ts
     * deleteKnowledgeFiles), so this server removes the files itself, in one synchronous block. */
    deleteForBot(botId: string, { appGone = false }: { appGone?: boolean } = {}) {
      if (!appGone) writing();
      rmSync(path(botId), { force: true });
      for (const folder of ORIGINALS) rmSync(originalsDir(botId, folder), { recursive: true, force: true });
      for (const name of damagedNames(botId)) rmSync(join(dir, name), { force: true });
      removeTemps(dir, (name) => name.startsWith(`${botId}.json.`));
    },
    damaged(botId: string): DamagedCopies | null {
      const names = damagedNames(botId);
      if (!names.length) return null;
      return { copies: names.length, latestAt: statSync(join(dir, names.at(-1)!)).mtimeMs };
    },
    clearDamaged(botId: string): number {
      writing();
      const names = damagedNames(botId);
      for (const name of names) rmSync(join(dir, name), { force: true });
      return names.length;
    },
    add(botId: string, { name, text }: z.infer<typeof knowledgeUpload>, replaces?: string) {
      writing();
      const { documents: all, off } = read(botId);
      const documents = replaces ? all.filter((document) => document.id !== replaces) : all;
      if (replaces && documents.length === all.length) return "replace-missing";
      const id = idOf(name, text);
      if (all.some((document) => document.id === id)) return "unchanged";
      if (documents.some((document) => nameKey(document.name) === nameKey(name))) return "same-name";
      const passages = chunk(name, text);
      if (!passages.length) return "unsearchable";
      if (documents.some((document) => samePassages(document.passages, passages))) return "same-content";
      if (documents.length >= DOCUMENT_MAX) return "full";
      save(botId, [...documents, { id, name, passages, text }], off);
      return "added";
    },
    addDocument,
    addPdf(botId: string, pdf: Omit<DocumentUpload, "kind" | "labels">, replaces?: string) {
      return addDocument(botId, { ...pdf, kind: "pdf" }, replaces);
    },
    /** An uploaded document's original and kind, read now; null when the document is gone, has no original, or its
     * bytes on disk are no longer its revision. */
    async original(botId: string, id: string): Promise<{ bytes: Buffer; kind: KnowledgeDocumentKind } | null> {
      const document = list(botId).find((candidate) => candidate.id === id);
      if (!document?.revision) return null;
      let bytes: Buffer;
      try {
        bytes = await readFile(originalPath(botId, { ...document, revision: document.revision }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw new KnowledgeStoreUnavailable("Knowledge Base original is unreadable", { cause: error });
      }
      return createHash("sha256").update(bytes).digest("hex") === document.revision ? { bytes, kind: document.kind ?? "pdf" } : null;
    },
    /** A file's text as uploaded, for editing it; null for a file kept as passages only, undefined when it is gone. */
    text(botId: string, id: string): string | null | undefined {
      const document = list(botId).find((candidate) => candidate.id === id);
      return document ? document.text ?? null : undefined;
    },
    /** Renames a file, replaces its text, or both, in its place in the list. Its id changes with its name and text, so a
     * question scoped to the old file says the files changed. */
    edit(botId: string, id: string, { name, text }: z.infer<typeof knowledgeEdit>):
      { result: "missing" | "unchanged" | "same-name" | "same-content" | "unsearchable" | "other-type" | "not-text" } | { result: "edited"; id: string } {
      writing();
      const { documents: all, off } = read(botId);
      const at = all.findIndex((document) => document.id === id);
      const current = all[at];
      if (!current) return { result: "missing" };
      // A document's passages come from its pages or sections: it is renamed or replaced, never edited as text.
      if (current.revision && text !== undefined) return { result: "not-text" };
      const nextName = name ?? current.name;
      if (extname(nextName).toLowerCase() !== extname(current.name).toLowerCase()) return { result: "other-type" };
      const others = all.filter((_, index) => index !== at);
      if (others.some((document) => nameKey(document.name) === nameKey(nextName))) return { result: "same-name" };
      const nextText = text ?? current.text;
      if (nextText === undefined) {
        // Uploaded before texts were kept, and renamed only: its passages stay as they are.
        if (nextName === current.name) return { result: "unchanged" };
        const renamed = createHash("sha256").update("renamed\0").update(nextName).update("\0").update(current.id).digest("hex");
        save(botId, all.map((document, index) => index === at ? { ...document, id: renamed, name: nextName } : document), off);
        return { result: "edited", id: renamed };
      }
      const nextId = idOf(nextName, nextText);
      if (nextId === current.id) return { result: "unchanged" };
      const passages = text === undefined ? current.passages : chunk(nextName, nextText);
      if (!passages.length) return { result: "unsearchable" };
      if (others.some((document) => samePassages(document.passages, passages))) return { result: "same-content" };
      save(botId, all.map((document, index) => index === at ? { id: nextId, name: nextName, passages, text: nextText } : document), off);
      return { result: "edited", id: nextId };
    },
    /** False only when someone switched it off; a Knowledge Base nobody switched is on. */
    enabled(botId: string): boolean {
      return !read(botId).off;
    },
    setEnabled(botId: string, on: boolean): void {
      writing();
      const current = read(botId);
      if (!current.off === on) return;
      save(botId, current.documents, on ? undefined : true);
    },
    sameName(botId: string, name: string): string | undefined {
      return list(botId).find((document) => nameKey(document.name) === nameKey(name))?.id;
    },
    remove(botId: string, id: string): boolean {
      writing();
      const { documents, off } = read(botId);
      const next = documents.filter((document) => document.id !== id);
      if (next.length === documents.length) return false;
      save(botId, next, off);
      return true;
    },
  };
}

export type KnowledgeStore = ReturnType<typeof createKnowledgeStore>;
