// Run as its own process by ts.ts: reads one document from stdin and sends back its sections, so a file built to exhaust
// memory or time only ever takes this process down. pdf.js, tesseract's WebAssembly and the canvas allocate outside V8's
// heap, so a watcher thread kills the whole process once its resident memory passes the cap or its time is up, even
// while the main thread is busy. Its time grows with the pages it reads with OCR (read-budget.ts): it tells ts.ts how
// much once it has counted them, and stops OCR while there is still time to send back the pages read so far. The
// argument is a DocumentProcessOptions as JSON.
import { once } from "node:events";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import type { KnowledgeDocumentKind, KnowledgeSection } from "../../../shared/knowledge-document.ts";
import { decodeHtml, htmlText } from "./html.ts";
import { type CanvasModule, imageFormat, ocrImage, tiffFrames, tiffFramePng } from "./images.ts";
import { lazyOcr, type Ocr, ocrText, type OcrPaths } from "./ocr.ts";
import { docxSections, pptxSections, xlsxSections } from "./office.ts";
import { pdfSections } from "./pdf-pages.ts";
import { type DocumentReadLimits, ocrReserveMs, readBudgetMs } from "./read-budget.ts";
import { cleanText, type OcrClock, type ReadRefusal, Refused } from "./text.ts";

export interface DocumentProcessOptions {
  kind: KnowledgeDocumentKind;
  maxSections: number;
  memoryBytes: number;
  timeoutMs: number;
  /** DocumentReadLimits' `ocr`: absent, the read has `timeoutMs` whatever it reads with OCR. */
  ocrTime?: DocumentReadLimits["ocr"];
  /** When ts.ts started this process (Date.now()), which the time limits count from; else when this process started. */
  startedAt?: number;
  maxChars: number;
  /** Where the packaged app keeps native modules (data/engine.ts duckdbDirectory), or null for node_modules. */
  nativeDirectory: string | null;
  ocr: OcrPaths;
}

export type DocumentProcessReply = { sections: KnowledgeSection[]; ocr: boolean; ocrStopped?: true } | { refused: ReadRefusal };
/** What ts.ts receives: the time this read asks for, at most once and before its reply, then the reply. */
export type DocumentProcessMessage = DocumentProcessReply | { budgetMs: number };

/** The watcher kills this process this long after ts.ts should have: ts.ts then knows it was for time. */
const WATCHER_GRACE_MS = 2_000;

const WATCHER = `
const { parentPort, workerData } = require("node:worker_threads");
const stop = () => process.kill(process.pid, "SIGKILL");
let timer = setTimeout(stop, workerData.deadline - Date.now());
parentPort.on("message", (deadline) => { clearTimeout(timer); timer = setTimeout(stop, deadline - Date.now()); });
setInterval(() => { if (process.memoryUsage.rss() > workerData.memoryBytes) stop(); }, 10);
parentPort.postMessage("watching");
`;

/** createRequire resolves upwards from the anchor, so one inside <dir>/node_modules finds the staged packages first. */
function nativeRequire(directory: string | null): NodeJS.Require {
  return createRequire(directory ? join(directory, "node_modules", "openmausbot-native-anchor.js") : import.meta.url);
}

async function imageSections(bytes: Uint8Array, maxSections: number, ocr: Ocr, canvas: () => CanvasModule, clock: OcrClock): Promise<{ sections: KnowledgeSection[]; ocr: true; ocrStopped?: true }> {
  const format = imageFormat(bytes);
  if (!format) throw new Refused("unreadable");
  if (format !== "tiff") {
    clock.plan(1);
    return { sections: [{ page: 1, text: await ocrText(ocr, canvas, await ocrImage(canvas, format, bytes)) }], ocr: true };
  }
  const frames = tiffFrames(bytes);
  if (!frames.length) throw new Refused("unreadable");
  if (frames.length > maxSections) throw new Refused("too-many-pages");
  clock.plan(frames.length);
  const sections: KnowledgeSection[] = [];
  for (const [index, frame] of frames.entries()) {
    if (!clock.more()) return { sections, ocr: true, ocrStopped: true };
    sections.push({ page: index + 1, text: await ocrText(ocr, canvas, await tiffFramePng(canvas, bytes, frame)) });
  }
  return { sections, ocr: true };
}

async function readDocument(options: DocumentProcessOptions, bytes: Uint8Array, ocr: Ocr, clock: OcrClock): Promise<DocumentProcessReply> {
  let canvasModule: CanvasModule | undefined;
  const canvas = () => canvasModule ??= nativeRequire(options.nativeDirectory)("@napi-rs/canvas") as CanvasModule;
  let read: { sections: KnowledgeSection[]; ocr: boolean; ocrStopped?: true };
  switch (options.kind) {
    case "pdf":
      read = await pdfSections(bytes, options.maxSections, options.maxChars, ocr, canvas, clock);
      break;
    case "image":
      read = await imageSections(bytes, options.maxSections, ocr, canvas, clock);
      break;
    case "docx":
      read = { sections: await docxSections(bytes), ocr: false };
      break;
    case "xlsx":
      read = { sections: await xlsxSections(bytes, options.maxSections), ocr: false };
      break;
    case "pptx":
      read = { sections: await pptxSections(bytes, options.maxSections), ocr: false };
      break;
    case "html":
      read = { sections: [{ page: 1, text: htmlText(decodeHtml(bytes)) }], ocr: false };
      break;
  }
  if (read.sections.length > options.maxSections) return { refused: "too-many-pages" };
  const sections = read.sections.map((section) => ({ ...section, text: cleanText(section.text) }));
  if (sections.reduce((size, { text }) => size + text.length, 0) > options.maxChars) return { refused: "too-much-text" };
  const hasText = sections.some(({ text }) => text);
  if (read.ocrStopped) return hasText ? { sections, ocr: read.ocr, ocrStopped: true } : { refused: "too-slow" };
  return { sections, ocr: read.ocr && hasText };
}

/** The read's clock: the time it has from options.startedAt, which plan() lengthens for the pages read with OCR (and
 * tells ts.ts and the watcher of), and whether OCR may start another page. */
function ocrClock(limits: DocumentReadLimits, startedAt: number, watcher: Worker): OcrClock {
  let deadline = startedAt + limits.timeoutMs;
  return {
    plan(ocrPages) {
      const budget = readBudgetMs(limits, ocrPages);
      if (budget <= limits.timeoutMs) return;
      deadline = startedAt + budget;
      process.send!({ budgetMs: budget } satisfies DocumentProcessMessage);
      watcher.postMessage(deadline + WATCHER_GRACE_MS);
    },
    more: () => Date.now() + ocrReserveMs(limits) < deadline,
  };
}

const options = JSON.parse(process.argv[2]!) as DocumentProcessOptions;
const limits: DocumentReadLimits = { memoryBytes: options.memoryBytes, timeoutMs: options.timeoutMs, ...(options.ocrTime ? { ocr: options.ocrTime } : {}) };
const startedAt = options.startedAt ?? Date.now();
const watcher = new Worker(WATCHER, { eval: true, workerData: { memoryBytes: limits.memoryBytes, deadline: startedAt + limits.timeoutMs + WATCHER_GRACE_MS } });
await once(watcher, "message");

globalThis.fetch = () => Promise.reject(new Error("Reading a document never uses the network"));

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const bytes = Buffer.concat(chunks);

const ocr = lazyOcr(options.ocr);
let reply: DocumentProcessReply;
try {
  reply = await readDocument(options, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), ocr, ocrClock(limits, startedAt, watcher));
} catch (error) {
  // ts.ts ignores stderr; whoever runs this process by hand (the packaged smoke) sees why a file was unreadable.
  if (!(error instanceof Refused)) process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  reply = { refused: error instanceof Refused ? error.refusal : "unreadable" };
}
await ocr.close().catch(() => {});
process.send!(reply, () => process.exit(0));
