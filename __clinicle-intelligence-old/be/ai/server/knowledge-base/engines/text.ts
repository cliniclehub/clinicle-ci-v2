/** Why a reader gives up on a file, as the engine answers it (KnowledgeRead's `refused`). */
export type ReadRefusal = "too-many-pages" | "too-much-text" | "unreadable" | "stopped" | "too-slow";

export class Refused extends Error {
  readonly refusal: ReadRefusal;

  constructor(refusal: ReadRefusal) {
    super(refusal);
    this.refusal = refusal;
  }
}

/** Control characters other than tab and line feed, C1 controls included. */
const CONTROL = /(?![\t\n])\p{Cc}/gu;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Text as every section stores it: lines end in "\n", no control characters or lone surrogates, NFC, no trailing
 * spaces, at most one blank line in a row. The order of the characters is never changed. */
export function cleanText(text: string): string {
  return text.replace(LONE_SURROGATE, "\uFFFD")
    .replace(/\r\n?|[\u2028\u2029\u0085]/gu, "\n")
    .replace(CONTROL, "")
    .normalize("NFC")
    .replace(/[^\S\n]+$/gmu, "")
    .replace(/\n{3,}/gu, "\n\n")
    .replace(/^\n+|\n+$/gu, "");
}

export const letterCount = (text: string) => text.match(/\p{L}/gu)?.length ?? 0;

/** A page with fewer letters in its text layer is read with OCR ("Page 3" stamped on a scan is not its text). */
export const OCR_LETTERS_MIN = 16;

/** The time of a read that uses OCR (document-process.ts). */
export interface OcrClock {
  /** Called once, when the pages or frames to read with OCR are counted. */
  plan(ocrPages: number): void;
  /** Whether OCR may start another page and still send back what was read in time. */
  more(): boolean;
}

/** One cell as a table row holds it: on one line, and without the `|` that separates cells. */
function cellText(cell: string): string {
  return cell.replace(/\s+/gu, " ").replace(/\|/gu, "¦").trim();
}

/** Rows as `| a | b |` lines with the first row as the header, above a `| --- | --- |` line: the form the chunker keeps
 * whole and reads each row of by its columns. Empty rows and empty trailing columns are left out; a single column is
 * a list, one line a row, since its first line names nothing. */
export function markdownTable(rows: readonly (readonly string[])[]): string {
  const kept = rows.map((row) => row.map(cellText)).filter((row) => row.some(Boolean));
  const width = Math.max(0, ...kept.map((row) => row.findLastIndex(Boolean) + 1));
  if (width <= 1) return kept.map((row) => row[0]).join("\n");
  const line = (cells: readonly string[]) => `| ${Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ")} |`;
  return [line(kept[0]!), line(Array<string>(width).fill("---")), ...kept.slice(1).map(line)].join("\n");
}
