// Runs the Node server's own Knowledge Base chunking over the cases test_kb_chunk_parity.py sends: chunk
// (knowledge-base/store.ts), every export of knowledge-base/tables.ts, runningLines, withoutRunningLines and
// pagePassages (knowledge-base/pdf.ts), and node:path's extname, which picks the CSV path.
import { readFileSync } from "node:fs";
import { extname } from "node:path";

import { pagePassages, runningLines, withoutRunningLines } from "../../../ai/server/knowledge-base/pdf.ts";
import { chunk } from "../../../ai/server/knowledge-base/store.ts";
import { csvFields, csvRecords, isTableStart, labelledCsvPassage, labelledRow, labelledTables } from "../../../ai/server/knowledge-base/tables.ts";

interface Request {
  chunks: { name: string; text: string; balanced: boolean }[];
  names: string[];
  csv: string[];
  fields: string[];
  tables: string[];
  rows: [string[], string[]][];
  starts: [string[], number[]][];
  pdfs: { name: string; texts: string[] }[];
}

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
// A throw is an answer: chunk overflows the call stack (RangeError) on about 124,000 segments of one paragraph, which
// the corpus stays far below; the test fails on any.
const shown = (answer: () => unknown) => {
  try {
    return JSON.stringify(answer());
  } catch (error) {
    return `threw ${error instanceof Error ? error.name : String(error)}`;
  }
};
process.stdout.write(JSON.stringify({
  chunks: request.chunks.map(({ name, text, balanced }) => shown(() => chunk(name, text, { balanced }))),
  names: request.names.map((name) => extname(name)),
  csv: request.csv.map((text) => JSON.stringify({ records: csvRecords(text), labelled: labelledCsvPassage(text) })),
  fields: request.fields.map((record) => JSON.stringify(csvFields(record))),
  tables: request.tables.map((text) => JSON.stringify(labelledTables(text))),
  rows: request.rows.map(([header, cells]) => JSON.stringify(labelledRow(header, cells))),
  starts: request.starts.map(([lines, indices]) => indices.map((index) => isTableStart(lines, index))),
  pdfs: request.pdfs.map(({ name, texts }) => shown(() => {
    const running = runningLines(texts);
    return { running: [...running], without: texts.map((text) => withoutRunningLines(text, running)), ...pagePassages(name, texts) };
  })),
}));
