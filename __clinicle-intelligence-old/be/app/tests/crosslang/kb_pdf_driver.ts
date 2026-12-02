// Reads each PDF test_kb_pdf_parity.py names the way the Node server does (pdfPageTexts: unpdf's pdf.js in its own
// process, then arabicReadingOrder), and once more with unpdf in this process, before the reading-order fix.
import { readFileSync } from "node:fs";

import { pdfPageTexts } from "../../../ai/server/knowledge-base/pdf.ts";

interface Request { name: string; path: string; maxPages: number }
type Read = { texts: string[]; ms: number } | { error: string; ms: number };

const requests = JSON.parse(readFileSync(0, "utf8")) as Request[];
const { extractText, getDocumentProxy } = await import("unpdf");

async function timed(read: () => Promise<string[]>): Promise<Read> {
  const start = performance.now();
  try {
    const texts = await read();
    return { texts, ms: performance.now() - start };
  } catch (error) {
    return { error: error instanceof Error ? error.constructor.name : String(error), ms: performance.now() - start };
  }
}

async function raw(bytes: Uint8Array, maxPages: number): Promise<string[]> {
  const pdf = await getDocumentProxy(bytes);
  try {
    if (pdf.numPages > maxPages) throw new RangeError("too many pages");
    return (await extractText(pdf, { mergePages: false })).text;
  } finally {
    await pdf.loadingTask.destroy();
  }
}

const answers: Record<string, { node: Read; raw: Read }> = {};
for (const { name, path, maxPages } of requests) {
  const bytes = new Uint8Array(readFileSync(path));
  answers[name] = {
    node: await timed(() => pdfPageTexts(bytes.slice(), maxPages)),
    raw: await timed(() => raw(bytes.slice(), maxPages)),
  };
}
process.stdout.write(JSON.stringify(answers));
