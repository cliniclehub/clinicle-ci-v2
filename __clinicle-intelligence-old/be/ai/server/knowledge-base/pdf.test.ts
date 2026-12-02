import { createDeflate } from "node:zlib";
import { expect, it } from "vitest";

import { PdfReadStopped, pdfPageTexts } from "./pdf.ts";

const MB = 1024 * 1024;

/** A one-page PDF whose content stream inflates to `megabytes` MB of zeros (about 1 KB per MB in the file), deflated a
 * megabyte at a time so that building it never holds the inflated stream. */
async function flateBomb(megabytes: number): Promise<Buffer> {
  const deflate = createDeflate({ level: 9 });
  const parts: Buffer[] = [];
  deflate.on("data", (part: Buffer) => parts.push(part));
  const zeros = Buffer.alloc(MB);
  for (let written = 0; written < megabytes; written++) {
    if (!deflate.write(zeros)) await new Promise((resolve) => deflate.once("drain", resolve));
  }
  await new Promise((resolve) => deflate.end(resolve));
  const stream = Buffer.concat(parts);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << >> >>",
  ].map((body, index) => Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`));
  objects.push(Buffer.concat([Buffer.from(`4 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`), stream, Buffer.from("\nendstream\nendobj\n")]));
  let at = "%PDF-1.4\n".length;
  const offsets = objects.map((object) => (at += object.length) - object.length);
  const xref = `xref\n0 5\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.concat([Buffer.from("%PDF-1.4\n"), ...objects, Buffer.from(`${xref}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${at}\n%%EOF`)]);
}

it("stops reading a PDF built to exhaust memory at its process's cap, long before the time limit, and the server does not grow", async () => {
  const bomb = await flateBomb(768);
  expect(bomb.length).toBeLessThan(MB);
  const before = process.memoryUsage.rss();
  const started = Date.now();
  await expect(pdfPageTexts(bomb, Number.POSITIVE_INFINITY, { memoryBytes: 256 * MB, timeoutMs: 15_000 })).rejects.toBeInstanceOf(PdfReadStopped);
  expect(Date.now() - started, "stopped by the memory cap, not the time limit").toBeLessThan(10_000);
  expect(process.memoryUsage.rss() - before).toBeLessThan(64 * MB);
});
