// How long one read of a document may take. The process that reads the file counts the pages or frames it must read
// with OCR and asks for the time they need; the process that kills it past its time grants no more than the ceiling.

/** Limits of one read of one document, each in its own process (the same shape as PDF_READ_LIMITS, plus `ocr`). */
export interface DocumentReadLimits {
  memoryBytes: number;
  /** The least time a read has. */
  timeoutMs: number;
  /** For a kind read with OCR: `baseMs` plus `pageMs` for each page or frame read with OCR, when that is more than
   * `timeoutMs`, and never more than `ceilingMs`. */
  ocr?: { baseMs: number; pageMs: number; ceilingMs: number };
}

export function readBudgetMs({ timeoutMs, ocr }: DocumentReadLimits, ocrPages: number): number {
  if (!ocr) return timeoutMs;
  return Math.min(Math.max(timeoutMs, ocr.ceilingMs), Math.max(timeoutMs, ocr.baseMs + ocr.pageMs * ocrPages));
}

/** The most time a read of these limits is ever granted. */
export function longestReadMs({ timeoutMs, ocr }: DocumentReadLimits): number {
  return ocr ? Math.max(timeoutMs, ocr.ceilingMs) : timeoutMs;
}

/** OCR starts no page with less time than this left, so the pages already read are sent back before the read is
 * killed: twice a page's share, since a page with ruling lines is read twice. */
export function ocrReserveMs({ ocr }: DocumentReadLimits): number {
  return 2 * (ocr?.pageMs ?? 0);
}
