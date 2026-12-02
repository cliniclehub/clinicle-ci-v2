// For tests of what an upload does with a document's read, whichever engine is built: PDFs read by pdf.js here
// (knowledge-base/pdf.ts), and any other kind answered by the test.
import type { KnowledgeDocumentKind, KnowledgeRead } from "../../shared/knowledge-document.ts";
import { setAppDocumentReader, setDocumentEngineChoice } from "../knowledge-base/document-read.ts";
import { PdfReadStopped, PdfTooManyPages, PdfTooMuchText, pdfPageTexts } from "../knowledge-base/pdf.ts";

export type TestDocumentReader = (kind: KnowledgeDocumentKind, bytes: Uint8Array, maxSections: number, signal?: AbortSignal) => Promise<KnowledgeRead | null>;

export async function readPdfHere(bytes: Uint8Array, maxSections: number): Promise<KnowledgeRead> {
  try {
    return { sections: (await pdfPageTexts(bytes, maxSections)).map((text, index) => ({ page: index + 1, text })), ocr: false };
  } catch (error) {
    if (error instanceof PdfTooManyPages) return { refused: "too-many-pages" };
    if (error instanceof PdfTooMuchText) return { refused: "too-much-text" };
    if (error instanceof PdfReadStopped) return { refused: "stopped" };
    return { refused: "unreadable" };
  }
}

/** Installs a reader as the engine every read goes to: `others` first, then for a PDF pdf.js here; any other kind it
 * leaves unanswered is unsupported. Returns what puts the default engine back. */
export function useTestDocumentReader(others?: TestDocumentReader): () => void {
  setAppDocumentReader(async (kind, bytes, maxSections, _limits, signal) => {
    const answered = await others?.(kind, bytes, maxSections, signal);
    if (answered) return answered;
    return kind === "pdf" ? readPdfHere(bytes, maxSections) : { refused: "unsupported" };
  });
  setDocumentEngineChoice(() => "python");
  return () => {
    setAppDocumentReader(null);
    setDocumentEngineChoice(() => "typescript");
  };
}
