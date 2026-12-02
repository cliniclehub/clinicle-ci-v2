// A PDF's text page by page (unpdf's pdf.js, no OCR), cut so that every passage lies on exactly one page: a source can
// then open the original on the page it quotes. Used for Data Room PDFs and for PDFs uploaded to an agent's own files.
import { spawn } from "node:child_process";

import { resolveProxy } from "../proxy-paths.ts";
import { shadowed, shadowing } from "../shadow-hook.ts";
import { arabicReadingOrder } from "./arabic-pdf.ts";
import { unshadowedChunk } from "./store.ts";
import type { PdfTextReply } from "./pdf-text-process.ts";

/** The PDF has more pages than the caller accepts; nothing past the page count was read. */
export class PdfTooManyPages extends Error {}

/** The PDF holds more text than any caller keeps (TEXT_CHARS_MAX). */
export class PdfTooMuchText extends Error {}

/** Reading the PDF passed its memory or time limit, or its process died: it may be built to exhaust the server. */
export class PdfReadStopped extends Error {}

/** Limits of one read, each in its own process. Memory is the process's resident memory, so it counts the ArrayBuffers
 * pdf.js decodes streams into, which V8's heap limit does not. */
export const PDF_READ_LIMITS = { memoryBytes: 1024 ** 3, timeoutMs: 60_000 };
/** Far above what either caller keeps (512 KB, 2 MB), and small enough to send back between processes. */
export const TEXT_CHARS_MAX = 16 * 1024 * 1024;

/** The Python app's read of a PDF (python-app/pdf.ts, OMB_PYTHON_PDF): its page texts, or null when this server reads
 * it instead. Rejects only with PdfTooManyPages, PdfTooMuchText or PdfReadStopped. */
export type AppPdfReader = (bytes: Uint8Array, maxPages: number, limits: typeof PDF_READ_LIMITS) => Promise<string[] | null>;
let appReader: AppPdfReader | null = null;

export function setAppPdfReader(reader: AppPdfReader | null): void {
  appReader = reader;
}

/** The text of each page: index 0 is physical page 1. A page without a text layer gives "". Read in a separate process
 * killed past `limits`: throws PdfReadStopped then, PdfTooManyPages past `maxPages`, PdfTooMuchText past 16 M characters,
 * and an Error when pdf.js cannot read the file. */
export function pdfPageTexts(bytes: Uint8Array, maxPages = Number.POSITIVE_INFINITY, limits = PDF_READ_LIMITS): Promise<string[]> {
  const reader = appReader;
  if (!reader) return pdfPageTextsHere(bytes, maxPages, limits);
  return reader(bytes, maxPages, limits).then((texts) => texts ?? pdfPageTextsHere(bytes, maxPages, limits));
}

function pdfPageTextsHere(bytes: Uint8Array, maxPages: number, limits: typeof PDF_READ_LIMITS): Promise<string[]> {
  const script = resolveProxy("knowledge-base/pdf-text-process");
  return new Promise((resolve, reject) => {
    // No environment of the server's (its keys, NODE_OPTIONS): packaged, execPath is Electron and runs as Node.
    const child = spawn(process.execPath, [...(script.endsWith(".ts") ? ["--experimental-strip-types"] : []), script,
      String(maxPages), String(limits.memoryBytes), String(limits.timeoutMs), String(TEXT_CHARS_MAX)], {
      stdio: ["pipe", "ignore", "ignore", "ipc"],
      env: { ELECTRON_RUN_AS_NODE: "1", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
      windowsHide: true,
    });
    let reply: PdfTextReply | undefined;
    // The child's watcher stops it too, should this process be gone by then.
    const timer = setTimeout(() => child.kill("SIGKILL"), limits.timeoutMs);
    child.on("message", (message: PdfTextReply) => { reply ??= message; });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    // Settled once the process is gone and its reply is in, so no read outlives its call.
    child.on("close", () => {
      clearTimeout(timer);
      if (!reply) reject(new PdfReadStopped("The PDF could not be read safely"));
      else if ("texts" in reply) resolve(reply.texts.map(arabicReadingOrder));
      else if (reply.refused === "too-many-pages") reject(new PdfTooManyPages());
      else if (reply.refused === "too-much-text") reject(new PdfTooMuchText());
      else reject(new Error("pdf.js could not read the PDF"));
    });
    // A child that died early closes its stdin: the read is settled by "close" above.
    child.stdin!.on("error", () => {});
    child.stdin!.end(bytes);
  });
}

/** A running header or footer is a line of at least this many characters ("PAGE 2 OF 7" is shorter, and stays)... */
const RUNNING_LINE_MIN = 12;
/** ...on at least this many pages... */
const RUNNING_PAGES_MIN = 3;
/** ...and on at least this share of the pages that have text. */
const RUNNING_SHARE_MIN = 0.6;

/** A line as it repeats from page to page: a page number or date in it may change. */
const runningKey = (line: string) => line.replace(/\s+/gu, " ").trim().replace(/\p{Nd}+/gu, "#");

/** The running headers and footers of a PDF (a disclaimer or title repeated on most pages), as runningKey gives them.
 * Left in, they fill the start of every page's passages, match every question about their words, and move the cuts.
 * Security invariant: a table line (`| ... |`) is never one, however often it repeats: without its header and rule
 * line a table's rows lose the column labels that de-identification masks names by. */
export function runningLines(texts: readonly string[]): Set<string> {
  const counts = new Map<string, number>();
  const pages = texts.filter((text) => /[\p{L}\p{N}]/u.test(text));
  for (const text of pages) {
    for (const key of new Set(text.split("\n").map(runningKey))) {
      if (key.length >= RUNNING_LINE_MIN && !key.startsWith("|")) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const needed = Math.max(RUNNING_PAGES_MIN, Math.ceil(pages.length * RUNNING_SHARE_MIN));
  return new Set([...counts].flatMap(([key, count]) => count >= needed ? [key] : []));
}

export function withoutRunningLines(text: string, running: ReadonlySet<string>): string {
  return running.size ? text.split("\n").filter((line) => !running.has(runningKey(line))).join("\n") : text;
}

/** Each page cut into passages on its own, so `pages[i]` is the 1-based page of `passages[i]`. Blank pages leave gaps.
 * A PDF's running headers and footers are left out of the passages only: the original, which a source opens, keeps
 * them. Sections of other documents (sheets, slides) have none: `printed` false keeps every line. */
export function pagePassages(name: string, texts: readonly string[], printed = true): { passages: string[]; pages: number[] } {
  const passages: string[] = [];
  const pages: number[] = [];
  const running = printed ? runningLines(texts) : new Set<string>();
  texts.forEach((text, index) => {
    for (const passage of unshadowedChunk(name, withoutRunningLines(text, running), true)) {
      passages.push(passage);
      pages.push(index + 1);
    }
  });
  // In shadow (Slice 3c-1), once for the whole PDF rather than once a page.
  return printed && shadowing("chunk") ? shadowed("chunk", { kind: "pages", name, texts }, { passages, pages }) : { passages, pages };
}
