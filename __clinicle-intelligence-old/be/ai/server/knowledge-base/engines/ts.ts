import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import type { KnowledgeDocumentKind, KnowledgeRead } from "../../../shared/knowledge-document.ts";
import { duckdbDirectory } from "../../data/engine.ts";
import { resolveProxy, SERVER_ROOT } from "../../proxy-paths.ts";
import type { DocumentProcessMessage, DocumentProcessOptions } from "./document-process.ts";
import { OCR_LANGUAGES, tessdataFile } from "./ocr-languages.ts";
import { type DocumentReadLimits, longestReadMs } from "./read-budget.ts";

export type { DocumentReadLimits } from "./read-budget.ts";

/** Far above what any caller keeps, and small enough to send back between processes. */
export const DOCUMENT_TEXT_CHARS_MAX = 16 * 1024 * 1024;

/** The packaged server's copy (bundle-server.mjs), else the @tesseract.js-data packages in node_modules. */
export function tessdataRoot(): string {
  const complete = (root: string) => OCR_LANGUAGES.every((language) => existsSync(tessdataFile(root, language)));
  const packaged = join(SERVER_ROOT, "knowledge-base", "tessdata");
  if (complete(packaged)) return packaged;
  for (let directory = SERVER_ROOT; ; directory = dirname(directory)) {
    const installed = join(directory, "node_modules", "@tesseract.js-data");
    if (complete(installed)) return installed;
    if (dirname(directory) === directory) return packaged;
  }
}

/** The TypeScript engine: reads a file of any kind in this server's own processes, never in the Python app. `signal`
 * (the uploader gone) kills the read. */
export function readDocumentWithTypescript(kind: KnowledgeDocumentKind, bytes: Uint8Array, maxSections: number, limits: DocumentReadLimits, signal?: AbortSignal): Promise<KnowledgeRead> {
  return readInChild(kind, bytes, maxSections, limits, { signal });
}

/** `nodeArguments` go before the script, for tests that watch what the child does. The child is killed past
 * `limits.timeoutMs`, or past the longer time it asks for once it has counted its pages to read with OCR (never past
 * longestReadMs): that is a refusal "too-slow". Killed for its memory or dead otherwise, it is "stopped". */
export function readInChild(kind: KnowledgeDocumentKind, bytes: Uint8Array, maxSections: number, limits: DocumentReadLimits,
  { nodeArguments = [], signal }: { nodeArguments?: readonly string[]; signal?: AbortSignal } = {}): Promise<KnowledgeRead> {
  if (signal?.aborted) return Promise.resolve({ refused: "stopped" });
  const script = resolveProxy("knowledge-base/engines/document-process");
  const startedAt = Date.now();
  const options: DocumentProcessOptions = {
    kind,
    maxSections,
    memoryBytes: limits.memoryBytes,
    timeoutMs: limits.timeoutMs,
    ...(limits.ocr ? { ocrTime: limits.ocr } : {}),
    startedAt,
    maxChars: DOCUMENT_TEXT_CHARS_MAX,
    nativeDirectory: duckdbDirectory(),
    ocr: { worker: resolveProxy("knowledge-base/engines/tesseract-worker"), tessdata: tessdataRoot() },
  };
  return new Promise((resolve) => {
    // No environment of the server's (its keys, proxies, NODE_OPTIONS): packaged, execPath is Electron and runs as Node.
    const child = spawn(process.execPath, [...(script.endsWith(".ts") ? ["--experimental-strip-types"] : []), ...nodeArguments, script, JSON.stringify(options)], {
      stdio: ["pipe", "ignore", "ignore", "ipc"],
      env: { ELECTRON_RUN_AS_NODE: "1", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
      windowsHide: true,
    });
    let reply: KnowledgeRead | undefined;
    let timedOut = false;
    const kill = () => child.kill("SIGKILL");
    const killAt = (budgetMs: number) => setTimeout(() => {
      timedOut = true;
      kill();
    }, startedAt + budgetMs - Date.now());
    // The child's watcher stops it too, a little later, should this process be gone by then.
    let timer = killAt(limits.timeoutMs);
    signal?.addEventListener("abort", kill, { once: true });
    child.on("message", (message: DocumentProcessMessage) => {
      if ("budgetMs" in message) {
        if (reply || timedOut || !Number.isFinite(message.budgetMs)) return;
        clearTimeout(timer);
        timer = killAt(Math.min(Math.max(message.budgetMs, limits.timeoutMs), longestReadMs(limits)));
      } else reply ??= message;
    });
    const settle = (read: KnowledgeRead) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      resolve(read);
    };
    child.on("error", () => settle({ refused: "stopped" }));
    // Settled once the process is gone and its reply is in, so no read outlives its call.
    child.on("close", () => settle(reply ?? { refused: timedOut ? "too-slow" : "stopped" }));
    // A child that died early closes its stdin: the read is settled by "close" above.
    child.stdin!.on("error", () => {});
    child.stdin!.end(bytes);
  });
}
