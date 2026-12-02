// Run as its own process by pdf.ts: reads one PDF from stdin and sends back the text of each page, so a PDF built to
// exhaust memory or time only ever takes this process down. pdf.js decodes streams into ArrayBuffers, which V8's heap
// limits do not count; a watcher thread therefore kills the whole process once its resident memory passes the cap, or
// once the time is up, even while pdf.js keeps the main thread busy.
// Arguments: the most pages accepted, the memory cap in bytes, the time limit in ms, the most text characters sent back.
import { once } from "node:events";
import { Worker } from "node:worker_threads";

/** What pdf.ts receives: the texts of the pages, or why there are none. */
export type PdfTextReply = { texts: string[] } | { refused: "too-many-pages" | "too-much-text" | "unreadable" };

const WATCHER = `
const { parentPort, workerData } = require("node:worker_threads");
const stop = () => process.kill(process.pid, "SIGKILL");
setTimeout(stop, workerData.timeoutMs);
setInterval(() => { if (process.memoryUsage.rss() > workerData.memoryBytes) stop(); }, 10);
parentPort.postMessage("watching");
`;

const [maxPages, memoryBytes, timeoutMs, maxChars] = process.argv.slice(2).map(Number);
const watcher = new Worker(WATCHER, { eval: true, workerData: { memoryBytes, timeoutMs } });
await once(watcher, "message");

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const bytes = Buffer.concat(chunks);

let reply: PdfTextReply;
try {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  try {
    if (pdf.numPages > maxPages!) reply = { refused: "too-many-pages" };
    else {
      const texts = (await extractText(pdf, { mergePages: false })).text;
      reply = texts.reduce((size, text) => size + text.length, 0) > maxChars! ? { refused: "too-much-text" } : { texts };
    }
  } finally {
    await pdf.loadingTask.destroy();
  }
} catch {
  reply = { refused: "unreadable" };
}
process.send!(reply, () => process.exit(0));
