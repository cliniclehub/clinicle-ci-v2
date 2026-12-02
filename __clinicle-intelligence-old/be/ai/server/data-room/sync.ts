import { createHash } from "node:crypto";

import { HOSTED_MASKING, LOCAL_MASKING, heldInSentRanking, lexicalScores, retrieve, searchablePassages, tooLargeToShadow, type Masking } from "../knowledge-base/answer.ts";
import { shadowRoom, shadowSkipped, shadowed } from "../shadow-hook.ts";
import type { DriveClient } from "./drive.ts";
import { DataRoomError, FOLDER_MIME, dataRoomMessage, type DriveFile, type SkipReason } from "./errors.ts";
import type { Extract } from "./extract.ts";
import { emptyState, type DataRoomIndex, type DataRoomState } from "./index-store.ts";

/** A Drive file as a Knowledge Base document: Ask reads these next to the agent's own files. */
export interface DataRoomDocument {
  id: string;
  name: string;
  passages: string[];
  origin: "drive";
  link: string;
  location?: string;
  /** For a PDF read page by page: the 1-based page of each passage, and its Drive md5 as the revision to open it by. */
  pages?: number[];
  revision?: string;
}

export interface DataRoomHit {
  fileId: string;
  documentId: string;
  name: string;
  link: string;
  modifiedTime: string;
  page?: number;
  location?: string;
  ambiguousName?: true;
  revision?: string;
  /** Position of the passage in the file, from 1. */
  passage: number;
  text: string;
}

export interface DataRoomFileView {
  fileId: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  size?: number;
  link: string;
  status: "indexed" | "duplicate" | "skipped";
  reason?: SkipReason;
  duplicateOf?: string;
  passages: number;
}

export interface DataRoomStatus {
  configured: true;
  folderId: string;
  serviceAccount?: string;
  syncing: boolean;
  syncedAt?: number;
  intervalMinutes: number;
  lastError?: { code: string; message: string; at: number };
  counts: { indexed: number; duplicates: number; skipped: number };
}

export interface DataRoomSearchOptions {
  limit?: number;
  masking?: Masking;
  signal?: AbortSignal;
  namedIn?: string;
  requireNamed?: boolean;
}

export interface DataRoomSync {
  /** One run at a time: a caller that arrives during a run gets that run's promise. Never rejects; a failure is kept in status(). */
  run(options?: { full?: boolean }): Promise<void>;
  status(): DataRoomStatus;
  files(): DataRoomFileView[];
  documents(): DataRoomDocument[];
  search(query: string, options?: DataRoomSearchOptions): DataRoomHit[];
  /** A PDF document's original, downloaded from Drive now and never kept: "changed" when Drive's bytes are no longer the
   * indexed revision, null when the document is gone or has no original to open. Drive's errors are thrown. */
  original(documentId: string, signal?: AbortSignal): Promise<Uint8Array | "changed" | null>;
}

interface Log {
  info(message: string): void;
  warn(message: string): void;
}

interface Counts { updated: number; removed: number; skipped: number }

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const PDF = "application/pdf";
/** A PDF indexed before passages kept their pages: read once more, so its sources can open on their page. */
const needsPages = (known: DataRoomState["files"][string]) => known.mimeType === PDF && known.content !== undefined && !known.pages;
const changed = (known: DataRoomState["files"][string] | undefined, file: DriveFile) =>
  !known || known.modifiedTime !== file.modifiedTime || known.md5 !== file.md5 || needsPages(known);

function namedDocuments(question: string, documents: readonly DataRoomDocument[]): Set<string> {
  const links = documents.filter(({ link }) => link.includes("/documents/") && question.includes(link));
  if (links.length) return new Set(links.map(({ id }) => id));
  const normalized = question.normalize("NFC");
  const matches = documents.flatMap(({ id, name }) => {
    if (!/\.[\p{L}\p{N}]+$/u.test(name)) return [];
    const literal = name.normalize("NFC").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const exact = new RegExp("(?<![\\p{L}\\p{N}_.-])" + literal + "(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])", "giu");
    return Array.from(normalized.matchAll(exact), (match) => ({ id, start: match.index, end: match.index + match[0].length }));
  });
  return new Set(matches.filter((match) => !matches.some((other) => other.start <= match.start && other.end >= match.end
    && (other.start < match.start || other.end > match.end))).map(({ id }) => id));
}

export function createDataRoomSync(deps: {
  config: { folderId: string; intervalMinutes: number; serviceAccount: () => string | null };
  drive: DriveClient;
  snapshotOnly?: boolean;
  useLayout?: boolean;
  onSynced?: () => void;
  index: DataRoomIndex;
  extract: Extract;
  now: () => number;
  log: Log;
}): DataRoomSync {
  const { config, drive, index, log } = deps;
  let state: DataRoomState | null = null;
  let running: Promise<void> | null = null;
  let verified = !deps.snapshotOnly;

  function current(): DataRoomState {
    if (!state) {
      let saved: DataRoomState | null = null;
      try {
        saved = index.read();
      } catch {
        log.warn("data-room: the saved index could not be read; the next sync starts over");
      }
      // A different folder than the one indexed: nothing of the old one is searched, and the next run starts over.
      state = saved && saved.folderId === config.folderId ? saved : emptyState(config.folderId);
    }
    return state;
  }

  async function ingest(draft: DataRoomState, file: DriveFile, counts: Counts): Promise<void> {
    let revision = file.md5;
    let result: Awaited<ReturnType<Extract>>;
    try {
      result = await deps.extract(file, async (mime) => {
        const bytes = await (mime ? drive.export(file.id, mime) : drive.download(file.id));
        if (deps.snapshotOnly && file.mimeType === PDF) revision = createHash("md5").update(bytes).digest("hex");
        return bytes;
      });
    } catch (error) {
      if (!(error instanceof DataRoomError && error.code === "coneshare_download_refused")) throw error;
      result = { skipped: "download-refused" };
    }
    const { id: _id, ...meta } = file;
    const entry: DataRoomState["files"][string] = { ...meta, ...(deps.useLayout && file.mimeType === PDF ? { layoutAttempted: true } : {}) };
    if ("passages" in result) {
      entry.content = sha256(result.passages.join("\0"));
      draft.contents[entry.content] = result.passages;
      if (result.pages) entry.pages = result.pages;
      if (result.layoutPending) entry.layoutPending = true;
      if (revision) entry.md5 = revision;
    } else {
      entry.skipped = result.skipped;
      counts.skipped++;
      log.info(`data-room: skipped ${file.id} (${result.skipped})`);
    }
    draft.files[file.id] = entry;
    counts.updated++;
  }

  function drop(draft: DataRoomState, fileId: string, counts: Counts): void {
    if (!draft.files[fileId]) return;
    delete draft.files[fileId];
    counts.removed++;
  }

  /** The listing diff: extract what is new or changed, drop what is gone. */
  async function relist(draft: DataRoomState, counts: Counts): Promise<void> {
    const tree = await drive.listTree(config.folderId);
    const listed = new Set(tree.files.map(({ id }) => id));
    for (const file of tree.files) {
      const prior = draft.files[file.id];
      const snapshotChanged = !prior || prior.modifiedTime !== file.modifiedTime || prior.name !== file.name
        || prior.mimeType !== file.mimeType
        || prior.skipped === "download-refused" || (deps.useLayout && (prior.layoutPending || prior.skipped === "layout-unavailable"
          || (file.mimeType === PDF && !prior.layoutAttempted)));
      if (deps.snapshotOnly ? snapshotChanged : changed(prior, file)) {
        await ingest(draft, file, counts);
      } else if (deps.snapshotOnly && prior) {
        prior.link = file.link;
        prior.parents = file.parents;
        if (file.location) prior.location = file.location;
        else delete prior.location;
      }
    }
    for (const fileId of Object.keys(draft.files)) if (!listed.has(fileId)) drop(draft, fileId, counts);
    draft.folders = tree.folders;
  }

  async function full(draft: DataRoomState, counts: Counts): Promise<void> {
    // The token is taken before the listing, so a change made during the listing is seen by the next incremental run.
    const token = await drive.startPageToken();
    await relist(draft, counts);
    draft.pageToken = token;
  }

  async function incremental(draft: DataRoomState, counts: Counts): Promise<void> {
    const { changes, newStartPageToken } = await drive.changes(draft.pageToken!);
    const known = new Set(draft.folders);
    let needsListing = false;
    for (const { fileId, removed, file } of changes) {
      if (removed || file?.trashed) {
        if (known.has(fileId)) needsListing = true;
        drop(draft, fileId, counts);
      } else if (file?.mimeType === FOLDER_MIME) {
        if (known.has(file.id) || file.parents.some((parent) => known.has(parent))) needsListing = true;
      } else if (file) {
        const { trashed: _trashed, ...plain } = file;
        if (!plain.parents.some((parent) => known.has(parent))) drop(draft, plain.id, counts);
        else if (changed(draft.files[plain.id], plain)) await ingest(draft, plain, counts);
      }
    }
    if (needsListing) await relist(draft, counts);
    draft.pageToken = newStartPageToken;
  }

  async function execute(forced: boolean): Promise<void> {
    let draft = structuredClone(current());
    const counts: Counts = { updated: 0, removed: 0, skipped: 0 };
    // Only a full listing sees an unchanged file, so one runs while a PDF still waits for its pages.
    let mode = forced || draft.pageToken === undefined || Object.values(draft.files).some(needsPages) ? "full" : "incremental";
    let failure: unknown;
    try {
      if (deps.snapshotOnly) {
        mode = "full";
        await relist(draft, counts);
      } else if (mode === "incremental") {
        try {
          await incremental(draft, counts);
        } catch (error) {
          if (!(error instanceof DataRoomError && error.code === "page_token_invalid")) throw error;
          mode = "full";
        }
      }
      if (mode === "full" && !deps.snapshotOnly) await full(draft, counts);
    } catch (error) {
      failure = error;
      if (deps.snapshotOnly) draft = emptyState(config.folderId);
    }
    // Work done before a failure is kept, with the old token: the next run repeats the rest and skips what is unchanged.
    if (failure === undefined) {
      draft.syncedAt = deps.now();
      delete draft.lastError;
      log.info(`data-room: synced (${mode}): ${counts.updated} updated, ${counts.removed} removed, ${counts.skipped} skipped`);
    } else {
      const code = failure instanceof DataRoomError ? failure.code : "sync_failed";
      draft.lastError = { code, at: deps.now() };
      log.warn(`data-room: sync failed (${code})`);
    }
    try {
      index.write(draft);
    } catch {
      log.warn("data-room: the index could not be saved");
    }
    state = draft;
    verified = true;
    if (failure === undefined) deps.onSynced?.();
  }

  /** One entry per distinct text; of files with the same text, the one whose name sorts first. */
  function groups(): { primary: string; others: string[] }[] {
    if (!verified) return [];
    const byContent = new Map<string, string[]>();
    const { files } = current();
    for (const [fileId, file] of Object.entries(files)) if (file.content) byContent.set(file.content, [...byContent.get(file.content) ?? [], fileId]);
    return [...byContent.values()].map((ids) => {
      ids.sort((a, b) => files[a]!.name < files[b]!.name ? -1 : files[a]!.name > files[b]!.name ? 1 : a < b ? -1 : 1);
      return { primary: ids[0]!, others: ids.slice(1) };
    });
  }

  function entries(): { document: DataRoomDocument; fileId: string; modifiedTime: string }[] {
    const { files, contents } = current();
    return groups().flatMap(({ primary }) => {
      const file = files[primary]!;
      const passages = contents[file.content!];
      if (!passages) return [];
      const original = file.mimeType === PDF && file.md5 && file.pages?.length === passages.length ? { pages: file.pages, revision: file.md5 } : {};
      return [{ document: { id: sha256(`drive\0${primary}\0${file.modifiedTime}`), name: file.name, passages, origin: "drive" as const, link: file.link, ...(file.location ? { location: file.location } : {}), ...original }, fileId: primary, modifiedTime: file.modifiedTime }];
    });
  }

  return {
    run(options) {
      running ??= execute(options?.full === true).finally(() => { running = null; });
      return running;
    },
    status() {
      const { syncedAt, lastError, files } = verified ? current() : emptyState(config.folderId);
      const duplicates = groups().reduce((sum, { others }) => sum + others.length, 0);
      const skipped = Object.values(files).filter((file) => file.skipped).length;
      const serviceAccount = config.serviceAccount();
      return {
        configured: true, folderId: config.folderId, ...(serviceAccount ? { serviceAccount } : {}), syncing: running !== null,
        ...(syncedAt !== undefined ? { syncedAt } : {}), intervalMinutes: config.intervalMinutes,
        ...(lastError ? { lastError: { ...lastError, message: dataRoomMessage(lastError.code) } } : {}),
        counts: { indexed: Object.values(files).filter((file) => file.content).length - duplicates, duplicates, skipped },
      };
    },
    files() {
      if (!verified) return [];
      const { files, contents } = current();
      const duplicateOf = new Map(groups().flatMap(({ primary, others }) => others.map((id) => [id, primary] as const)));
      return Object.entries(files).map(([fileId, file]): DataRoomFileView => {
        const status = file.skipped ? "skipped" : duplicateOf.has(fileId) ? "duplicate" : "indexed";
        return {
          fileId, name: file.name, mimeType: file.mimeType, modifiedTime: file.modifiedTime, ...(file.size !== undefined ? { size: file.size } : {}),
          link: file.link, status, ...(file.skipped ? { reason: file.skipped } : {}), ...(duplicateOf.has(fileId) ? { duplicateOf: duplicateOf.get(fileId)! } : {}),
          passages: file.content ? contents[file.content]?.length ?? 0 : 0,
        };
      }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.fileId < b.fileId ? -1 : 1);
    },
    documents: () => entries().map(({ document }) => document),
    search(query, options = {}) {
      options.signal?.throwIfAborted();
      const masking = options.masking ?? HOSTED_MASKING;
      const all = entries();
      const documents = all.map(({ document }) => document);
      const preferred = options.namedIn ? namedDocuments(options.namedIn, documents) : new Set<string>();
      const named = preferred.size ? preferred : namedDocuments(query, documents);
      if (options.requireNamed && !named.size) return [];
      const scoped = named.size ? documents.filter(({ id }) => named.has(id)) : documents;
      const nameCounts = new Map<string, number>();
      if (named.size) for (const { name } of scoped) {
        const key = name.normalize("NFC").toLowerCase();
        nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
      }
      const candidates = searchablePassages(scoped, masking);
      const scores = lexicalScores(query, candidates, masking);
      const ranked = retrieve(scores, candidates, undefined, options.limit);
      let found = ranked;
      if (named.size) {
        const selected = new Map<string, (typeof ranked)[number]>();
        const fallback: typeof ranked = [];
        for (const { id, pages } of scoped) {
          const excerpts = ranked.filter((part) => part.id === id);
          const firstByPage = new Set<number>();
          const opening = excerpts.length ? excerpts : candidates.filter((part) => {
            if (part.id !== id) return false;
            const page = pages?.[part.passage - 1] ?? part.passage;
            if (firstByPage.has(page)) return false;
            firstByPage.add(page);
            return true;
          });
          if (opening.length) selected.set(id, opening[0]!);
          if (!ranked.length) fallback.push(...opening);
        }
        const byPassage = new Map([...selected.values(), ...ranked, ...fallback].map((part) => [part.id + ":" + part.passage, part]));
        found = [...byPassage.values()].slice(0, options.limit ?? 8);
      }
      // In shadow (Slice 3c-2a of the Python migration), for the two maskings the app knows and a limit JSON carries: the
      // documents as ranked and the hits, unchanged.
      const known = !named.size && (masking === HOSTED_MASKING || masking === LOCAL_MASKING) &&
        (options.limit === undefined || Number.isFinite(options.limit)) && shadowRoom("rank");
      const large = known && tooLargeToShadow(all.map(({ document }) => document));
      if (large) shadowSkipped("rank", "large");
      // Unless the port could rebuild a held secret from the query or the passages as prepared above (heldInSentRanking
      // reads them from answer.ts's cache).
      const hits = known && !large
        ? shadowed("rank", {
          kind: "search", query, hosted: masking.hosted, limit: options.limit ?? null,
          documents: all.map(({ document: { id, name, passages } }) => ({ id, name, passages })),
        }, { hits: found }, (sent) => heldInSentRanking(sent)).hits
        : found;
      return hits.flatMap(({ id, name, passage, quote }) => {
        const entry = all.find(({ document }) => document.id === id);
        if (!entry) return [];
        const { pages, revision, link, location } = entry.document;
        const page = pages?.[passage - 1];
        const ambiguousName = (nameCounts.get(entry.document.name.normalize("NFC").toLowerCase()) ?? 0) > 1;
        return [{ fileId: entry.fileId, documentId: id, name, link, modifiedTime: entry.modifiedTime, passage, text: quote,
          ...(ambiguousName ? { ambiguousName: true as const } : {}), ...(location ? { location } : {}), ...(page !== undefined && revision ? { page, revision } : {}) }];
      });
    },
    async original(documentId, signal) {
      const entry = entries().find(({ document }) => document.id === documentId);
      const revision = entry?.document.revision;
      if (!entry || !revision) return null;
      const bytes = await drive.download(entry.fileId, signal);
      return createHash("md5").update(bytes).digest("hex") === revision ? bytes : "changed";
    },
  };
}
