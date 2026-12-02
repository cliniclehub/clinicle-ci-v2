// The writer RPC: while the Python app is the Knowledge Base's writer, the two writes this server still starts itself go
// to it, so the store keeps one writer and one per-agent lock (the app's). A document's upload is read here (or by the
// engine this server asks) and its kind, passages, pages, labels and bytes handed over; an agent's deletion asks the app to remove its files. A
// backup or a move asks it to finish what it is writing and hold every later write (`quiesce`) until it is let go.
//
// Security invariants:
// - On the app's own socket, under this server's own principal (`s1.`, as the shadow's comparisons are), bound to the
//   method and the `/internal/kb-write/<op>` path. A forwarded request's principal never opens `/internal`.
// - A document's request is held in flight under the caller's own auth and the upload route's path, in the `knowledge-write`
//   group, so the host socket answers the app's questions about that caller and that agent only (host.ts), and only
//   until the RPC settles. An agent's deletion and a quiesce hold no request in flight: the app may ask nothing about
//   them.
// - The app refuses every write unless it was launched as the writer.
// - The app's reply is read up to KNOWLEDGE_WRITE_REPLY_MAX bytes, then dropped as a reply that cannot be read.
//
// A document's body is framed, not JSON: four bytes (big-endian) giving the length of a JSON header ({bot, name, kind,
// replaces?, passages, pages, labels?}), the header, then the file's own bytes. As base64 in JSON a 30 MiB file would be
// 40 MiB. The route hands over no more passages than KNOWLEDGE_PDF_PASSAGES_LIMIT, which bounds the header.
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";

import { KNOWLEDGE_PDF_PASSAGES_LIMIT, KNOWLEDGE_PDF_TEXT_LIMIT } from "../../shared/knowledge-base.ts";
import { KNOWLEDGE_DOCUMENT_LIMITS, KNOWLEDGE_DOCUMENT_SECTIONS, type KnowledgeDocumentKind } from "../../shared/knowledge-document.ts";
import { KnowledgeStoreUnavailable, KnowledgeStoreVersionError, LABEL_MAX, PASSAGE_CHARS, TABLE_HEADER_MAX, type KnowledgeStore } from "../knowledge-base/store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PYTHON_APP_BAD_REPLY, PYTHON_APP_TIMEOUT, PYTHON_APP_UNAVAILABLE } from "./forward.ts";
import { KNOWLEDGE_WRITE_GROUP, KNOWLEDGE_WRITE_TIMEOUT_MS } from "./groups.ts";
import type { InflightRequest, InflightRequests } from "./host.ts";
import { PRINCIPAL_HEADER } from "./principal.ts";
import type { PythonSidecar } from "./sidecar.ts";

export { KNOWLEDGE_WRITE_TIMEOUT_MS };
export const KNOWLEDGE_WRITE_PATH = "/internal/kb-write";
/** The most UTF-16 units, and UTF-8 bytes, of passages pagePassages makes from `textBytes` of page text. A table's
 * header, of at most TABLE_HEADER_MAX characters of three bytes each, is repeated in each of its passages, and its rows
 * give at least one passage for every PASSAGE_CHARS / 4 of their bytes: past KNOWLEDGE_PDF_PASSAGES_LIMIT for the most
 * page text, which is why the route refuses such a PDF while the app writes. */
export function passagesMax(textBytes: number): number {
  const header = Math.min(textBytes / 2, 3 * TABLE_HEADER_MAX);
  return Math.ceil((header * (textBytes - header)) / (PASSAGE_CHARS / 4)) + textBytes + header;
}
/** The longest header the app reads (write_routes.py HEADER_MAX): more than the route can make one. JSON writes a byte
 * of a passage as at most six (a C0 control character as \u00XX; a lone surrogate, three bytes, as six too). Each
 * passage takes at least one character of the page text, so there are at most KNOWLEDGE_PDF_TEXT_LIMIT of them, each
 * adding its quotes and comma (3) and its page, up to 200, and comma (4). There is a label for each section at most,
 * of at most LABEL_MAX code points, each at most six bytes as JSON writes it, with its quotes and comma (3). The agent's id (128
 * characters), the name (180), the kind, the replaced file's id and the keys fit in the last 4 KiB. */
export const KNOWLEDGE_WRITE_HEADER_MAX = 6 * KNOWLEDGE_PDF_PASSAGES_LIMIT + 7 * KNOWLEDGE_PDF_TEXT_LIMIT + KNOWLEDGE_DOCUMENT_SECTIONS * (6 * LABEL_MAX + 3) + 4 * 1024;
/** The largest file handed over: the largest any kind may be. */
export const KNOWLEDGE_WRITE_FILE_MAX = Math.max(...Object.values(KNOWLEDGE_DOCUMENT_LIMITS));
/** The longest reply read from the app: its answers are a few hundred bytes. */
export const KNOWLEDGE_WRITE_REPLY_MAX = 32 * 1024 * 1024;
export const KNOWLEDGE_WRITE_DOCUMENT_TYPE = "application/x-clinicle-kb-doc";
/** As the shadow's comparisons are signed: the server itself, never a client. */
const SERVICE_AUTH = { kind: "loopback", scopes: ["admin"], trust: "service" } as const;

export type KnowledgeDocumentResult = ReturnType<KnowledgeStore["addDocument"]>;
/** What this server's own steps answer instead of the app: its failure as forward.ts answers it. */
export interface KnowledgeWriteFailure { failed: 502 | 503 | 504; error: string }
/** The app's answer to a document: the store's result (same-name with the id the app read under its lock), or the
 * refusal the TypeScript route answers there (403 no longer allowed to edit, 409 switched off). */
export type KnowledgeDocumentAnswer = { result: KnowledgeDocumentResult; documentId?: string } | { status: number; body: unknown } | KnowledgeWriteFailure;

export interface KnowledgeDocumentWrite {
  bot: string;
  name: string;
  kind: KnowledgeDocumentKind;
  replaces?: string;
  passages: string[];
  pages: number[];
  labels?: string[];
  bytes: Uint8Array;
}

/** The app did not answer a deletion (gone, too slow, or a reply that cannot be read): it may or may not have run. */
export class KnowledgeWriterUnreachable extends Error {
  readonly failure: KnowledgeWriteFailure;
  constructor(failure: KnowledgeWriteFailure) {
    super(`the Python app did not delete the Knowledge Base files: ${failure.error}`);
    this.failure = failure;
  }
}

export interface KnowledgeWriterClient {
  /** The upload route's `addDocument`, made by the app under its lock after it checked `auth` may still edit and the
   * Knowledge Base is on. A store that is newer or cannot be read or saved throws the store's own error, as
   * `addDocument` would. */
  addDocument(auth: RequestAuth, path: string, write: KnowledgeDocumentWrite): Promise<KnowledgeDocumentAnswer>;
  /** `deleteForBot`, made by the app under the agent's lock. Throws KnowledgeWriterUnreachable when it did not answer,
   * and an error with the file system's `code` when it could not remove the files. */
  deleteBot(bot: string): Promise<void>;
  /** `hold`: the app finishes every write it has begun or queued and refuses every later one until it is let go
   * (`hold: false`). True once that is so, or when no app is ready (none can write); false when a ready app did not say
   * so in time. */
  quiesce(hold: boolean): Promise<boolean>;
}

const RESULTS: ReadonlySet<string> = new Set(["added", "unchanged", "replace-missing", "same-name", "same-content", "unsearchable", "full"]);

type Reply = { status: number; json: unknown } | KnowledgeWriteFailure;

/** A document's request body: the header's length, the header, the bytes. */
export function framedDocument(header: unknown, bytes: Uint8Array): Buffer {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  return Buffer.concat([length, json, bytes]);
}

export function createKnowledgeWriterClient(options: {
  sidecar: Pick<PythonSidecar, "status" | "socketPath" | "signInternal">;
  inflight: InflightRequests;
  timeoutMs?: number;
  now?: () => number;
}): KnowledgeWriterClient {
  const timeoutMs = options.timeoutMs ?? KNOWLEDGE_WRITE_TIMEOUT_MS;
  const now = options.now ?? Date.now;

  /** One RPC, its request held in flight as `entry` (when given) until it settles. */
  const call = (op: string, type: string, body: Buffer, entry?: { auth: RequestAuth; path: string; method: string }): Promise<Reply> => new Promise((resolve) => {
    if (options.sidecar.status() !== "ready") return resolve({ failed: 503, error: PYTHON_APP_UNAVAILABLE });
    const path = `${KNOWLEDGE_WRITE_PATH}/${op}`;
    const rid = randomUUID();
    let principal: string;
    try {
      principal = options.sidecar.signInternal({ rid, iat: now(), method: "POST", path, auth: SERVICE_AUTH });
    } catch {
      return resolve({ failed: 503, error: PYTHON_APP_UNAVAILABLE });
    }
    let settled = false;
    const settle = (reply: Reply) => {
      if (settled) return;
      settled = true;
      if (extension) clearTimeout(extension);
      if (entry) options.inflight.delete(rid);
      resolve(reply);
    };
    const held: InflightRequest | undefined = entry ? { auth: entry.auth, path: entry.path, method: entry.method, group: KNOWLEDGE_WRITE_GROUP } : undefined;
    if (held) options.inflight.set(rid, held);
    let timedOut = false;
    let extension: NodeJS.Timeout | null = null;
    const broken = (): Reply => (timedOut ? { failed: 504, error: PYTHON_APP_TIMEOUT } : { failed: 502, error: PYTHON_APP_BAD_REPLY });
    const upstream = httpRequest({
      socketPath: options.sidecar.socketPath(), path, method: "POST", timeout: timeoutMs,
      headers: { host: "python-app", [PRINCIPAL_HEADER]: principal, "x-request-id": rid, "content-type": type, "content-length": body.length },
    });
    const timeOut = () => {
      timedOut = true;
      // Out of flight before the connection goes: the 'error' that settles comes later, and a commit granted meanwhile
      // would land a write answered 504.
      if (entry) options.inflight.delete(rid);
      upstream.destroy();
    };
    /** The extra timeout is over, unless a commit granted since still has some of its own. */
    const expire = () => {
      const left = (held?.committedAt ?? -Infinity) + timeoutMs - performance.now();
      if (left > 0) extension = setTimeout(expire, left);
      else timeOut();
    };
    upstream.on("timeout", () => {
      if (extension) return;
      // The app said it commits this write (/v1/kb-commit): one timeout more to answer, and a whole one from every later
      // commit, so a write that landed is not answered 504 for being slow.
      if (held?.committing) {
        extension = setTimeout(expire, timeoutMs);
        return;
      }
      timeOut();
    });
    upstream.on("error", (error: NodeJS.ErrnoException) => {
      if (timedOut) return settle({ failed: 504, error: PYTHON_APP_TIMEOUT });
      const unreachable = error.code === "ECONNREFUSED" || error.code === "ENOENT";
      settle(unreachable ? { failed: 503, error: PYTHON_APP_UNAVAILABLE } : { failed: 502, error: PYTHON_APP_BAD_REPLY });
    });
    upstream.on("response", (reply) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const tooLong = () => {
        settle({ failed: 502, error: PYTHON_APP_BAD_REPLY });
        reply.destroy();
        upstream.destroy();
      };
      if (Number(reply.headers["content-length"] ?? 0) > KNOWLEDGE_WRITE_REPLY_MAX) return tooLong();
      reply.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > KNOWLEDGE_WRITE_REPLY_MAX) return tooLong();
        chunks.push(chunk);
      });
      reply.on("error", () => settle(broken()));
      reply.on("close", () => settle(broken()));
      reply.on("end", () => {
        // The app not ready to write yet (another process still holds the writer's lease): as when it is down.
        if (reply.statusCode === 503) return settle({ failed: 503, error: PYTHON_APP_UNAVAILABLE });
        try {
          settle({ status: reply.statusCode ?? 502, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown });
        } catch {
          settle({ failed: 502, error: PYTHON_APP_BAD_REPLY });
        }
      });
    });
    upstream.end(body);
  });

  /** A store refusal the app read under its lock, thrown as this server's store would throw it (routes answer 409/503). */
  const refusal = (answer: Record<string, unknown>) => {
    if (answer.refused === "newer") throw new KnowledgeStoreVersionError("Knowledge Base format is newer than this app supports");
    if (answer.refused === "unavailable") {
      const code = typeof answer.code === "string" ? answer.code : undefined;
      throw new KnowledgeStoreUnavailable("Knowledge Base file could not be read or saved by the Python app", { cause: { code } });
    }
  };
  const object = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null);

  return {
    async addDocument(auth, path, { bot, name, kind, replaces, passages, pages, labels, bytes }) {
      // The upload route reads no more than this; the header is a string this server built, so it always fits.
      if (bytes.length > KNOWLEDGE_DOCUMENT_LIMITS[kind]) return { failed: 502, error: PYTHON_APP_BAD_REPLY };
      let body: Buffer;
      try {
        body = framedDocument({ bot, name, kind, ...(replaces !== undefined ? { replaces } : {}), passages, pages, ...(labels ? { labels } : {}) }, bytes);
      } catch (error) {
        // Passages whose JSON is longer than V8's longest string: the store could not save its index either, which it
        // answers as a file it could not save.
        if (error instanceof RangeError) throw new KnowledgeStoreUnavailable("Knowledge Base file could not be saved", { cause: error });
        throw error;
      }
      const reply = await call("add-document", KNOWLEDGE_WRITE_DOCUMENT_TYPE, body, { auth, path, method: "POST" });
      if ("failed" in reply) return reply;
      const answer = object(reply.json);
      if (reply.status !== 200 || !answer) return { failed: 502, error: PYTHON_APP_BAD_REPLY };
      refusal(answer);
      if (typeof answer.result === "string" && RESULTS.has(answer.result)) {
        const documentId = typeof answer.documentId === "string" ? answer.documentId : undefined;
        return { result: answer.result as KnowledgeDocumentResult, ...(documentId !== undefined ? { documentId } : {}) };
      }
      if (typeof answer.status === "number" && Number.isInteger(answer.status) && answer.status >= 400 && answer.status <= 599 && "body" in answer) {
        return { status: answer.status, body: answer.body };
      }
      return { failed: 502, error: PYTHON_APP_BAD_REPLY };
    },
    async deleteBot(bot) {
      const reply = await call("delete-bot", "application/json", Buffer.from(JSON.stringify({ bot }), "utf8"));
      if ("failed" in reply) throw new KnowledgeWriterUnreachable(reply);
      const answer = object(reply.json);
      if (reply.status !== 200 || !answer) throw new KnowledgeWriterUnreachable({ failed: 502, error: PYTHON_APP_BAD_REPLY });
      if (answer.failed !== undefined) {
        throw Object.assign(new Error(`the Python app could not delete the Knowledge Base files (${String(answer.failed)})`), { code: String(answer.failed) });
      }
    },
    async quiesce(hold) {
      if (options.sidecar.status() !== "ready") return true;
      const reply = await call("quiesce", "application/json", Buffer.from(JSON.stringify({ hold }), "utf8"));
      // An app that went away meanwhile writes nothing more: as for one that is not ready.
      if ("failed" in reply) return reply.failed === 503 && options.sidecar.status() !== "ready";
      return reply.status === 200 && object(reply.json)?.quiet === hold;
    },
  };
}

/** Who holds the app's Knowledge Base writes still. The two are told apart here, yet as index.ts wires them they never
 * overlap in a way that needs it: a move's routes are counted requests, so one is answered 503 while a backup or restore
 * runs and a backup is refused while one runs (workspace-backup-maintenance.ts; test_knowledge_write_faults.py), and the
 * one hold both can be after, a frozen copy's export, is kept by `frozen` whoever lets go. So naming the wrong holder in
 * index.ts changes nothing the app is told; only a change to that gate would make it matter. */
export type KnowledgeHolder = "backup" | "move";
export const KNOWLEDGE_HOLD_RETRY_MS: readonly number[] = [1_000, 5_000, 30_000];

export interface KnowledgeHolds {
  /** `holder` starts (`true`) or stops holding the app's writes still. A hold is true once the app has finished its
   * writes; a release is true once the app was let go, or stays held for another holder. */
  set(hold: boolean, holder: KnowledgeHolder): Promise<boolean>;
  /** A new app is ready, holding nothing: held again while anyone still holds it. */
  reassert(): Promise<void>;
  close(): void;
}

/** The app's `quiesce` is one switch; here it is on while any holder has it, and while this copy is frozen by a move
 * (`frozen`, which outlives a restart of either process). One call to the app at a time, so a release never overtakes a
 * hold. A release, or a new app's hold, that the app did not confirm is logged and tried again until it does. */
export function createKnowledgeHolds({ quiesce, frozen, log, retryMs = KNOWLEDGE_HOLD_RETRY_MS }: {
  quiesce: KnowledgeWriterClient["quiesce"];
  frozen(): boolean;
  log(line: string): void;
  retryMs?: readonly number[];
}): KnowledgeHolds {
  const holders = new Set<KnowledgeHolder>();
  const held = () => holders.size > 0 || frozen();
  let tail: Promise<unknown> = Promise.resolve();
  let retry: NodeJS.Timeout | null = null;
  let failures = 0;
  let closed = false;
  const tell = (hold: boolean): Promise<boolean> => {
    // Overtaken by the time its turn comes (another holder since, or the last one gone): nothing to say.
    const told = tail.then(async () => closed || hold !== held() || await quiesce(hold).catch(() => false));
    tail = told;
    return told;
  };
  const stopRetry = () => {
    if (retry) clearTimeout(retry);
    retry = null;
  };
  /** Tells the app what the holders now come to, until it confirms it. */
  const settle = async (): Promise<boolean> => {
    stopRetry();
    const hold = held();
    if (await tell(hold)) {
      failures = 0;
      return true;
    }
    if (closed) return false;
    const delay = retryMs[Math.min(failures++, retryMs.length - 1)] ?? 30_000;
    log(`python-app: the Knowledge Base writer was not ${hold ? "held again" : "let go"}; trying again in ${delay} ms`);
    stopRetry();
    retry = setTimeout(() => void settle(), delay);
    retry.unref();
    return false;
  };
  return {
    async set(hold, holder) {
      if (hold) {
        holders.add(holder);
        return tell(true);
      }
      holders.delete(holder);
      return held() || settle();
    },
    async reassert() {
      if (held()) await settle();
    },
    close() {
      closed = true;
      stopRetry();
    },
  };
}

interface DeleteKnowledgeFiles {
  store: Pick<KnowledgeStore, "writer" | "deleteForBot">;
  writes: Pick<KnowledgeWriterClient, "deleteBot"> | null;
  sidecar: Pick<PythonSidecar, "status"> | null;
  forget(): void;
  warn(error: unknown): void;
  settleMs?: number;
}

/** An agent's Knowledge Base files removed once the agent is deleted, then `forget` (the agent platform's forgetBot).
 * While this server writes the store: `deleteForBot` then `forget`, each run whatever the other did, a failure told to
 * `warn`, all before this returns (nothing to wait for). While the app writes it: the writer RPC, awaited; if the app's child
 * is not ready, or went away during the call (its status leaves "ready" within `settleMs`), nothing else can write, so
 * this server removes the files itself in one synchronous block; `forget` runs whatever the removal did. */
export function deleteKnowledgeFiles(bot: string, options: DeleteKnowledgeFiles): Promise<void> | undefined {
  const { store, writes, sidecar, forget, warn } = options;
  if (store.writer === "here" || !writes || !sidecar) {
    for (const step of [() => store.deleteForBot(bot), forget]) {
      try {
        step();
      } catch (error) {
        warn(error);
      }
    }
    return undefined;
  }
  return deleteThroughTheApp(bot, { ...options, writes, sidecar });
}

async function deleteThroughTheApp(bot: string, options: DeleteKnowledgeFiles & { writes: Pick<KnowledgeWriterClient, "deleteBot">; sidecar: Pick<PythonSidecar, "status"> }): Promise<void> {
  const { store, writes, sidecar, forget, warn } = options;
  try {
    if (sidecar.status() !== "ready") {
      store.deleteForBot(bot, { appGone: true });
      return;
    }
    try {
      await writes.deleteBot(bot);
    } catch (error) {
      if (!(error instanceof KnowledgeWriterUnreachable) || !(await leftReady(sidecar, options.settleMs ?? 2_000))) throw error;
      store.deleteForBot(bot, { appGone: true });
    }
  } catch (error) {
    warn(error);
  } finally {
    forget();
  }
}

/** Whether the child's status leaves "ready" within `ms`: it went away, and none is ready to write in its place. */
async function leftReady(sidecar: Pick<PythonSidecar, "status">, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (sidecar.status() === "ready") {
    if (Date.now() >= until) return false;
    await new Promise((done) => setTimeout(done, 25));
  }
  return true;
}
