// A PDF's text page by page as pdf-text-process.ts reads it (unpdf, Arabic put back into reading order), with OCR of
// each page that has (almost) no text layer: a scan, or a scanned page inside a typed document.
import type { KnowledgeSection } from "../../../shared/knowledge-document.ts";
import { arabicReadingOrder } from "../arabic-pdf.ts";
import { type CanvasModule, checkSize, ocrScale } from "./images.ts";
import { type Ocr, ocrText } from "./ocr.ts";
import { letterCount as letters, OCR_LETTERS_MIN, type OcrClock, Refused } from "./text.ts";

/** Enough for OCR of body text; a page larger than A3 is rendered at less (images.ts OCR_PIXELS). */
export const RENDER_DPI = 200;

export async function pdfSections(bytes: Uint8Array, maxSections: number, maxChars: number, ocr: Ocr, canvas: () => CanvasModule, clock: OcrClock): Promise<{ sections: KnowledgeSection[]; ocr: boolean; ocrStopped?: true }> {
  const { extractText, getDocumentProxy, renderPageAsImage } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(bytes)).catch(() => {
    throw new Refused("unreadable");
  });
  try {
    if (pdf.numPages > maxSections) throw new Refused("too-many-pages");
    const texts = (await extractText(pdf, { mergePages: false })).text;
    if (texts.reduce((size, text) => size + text.length, 0) > maxChars) throw new Refused("too-much-text");
    const layers = texts.map(arabicReadingOrder);
    clock.plan(layers.filter((text) => letters(text) < OCR_LETTERS_MIN).length);
    const sections: KnowledgeSection[] = [];
    let ocrUsed = false;
    let ocrStopped = false;
    for (const [index, layer] of layers.entries()) {
      let text = layer;
      const needsOcr = letters(text) < OCR_LETTERS_MIN;
      if (needsOcr && !ocrStopped && !clock.more()) ocrStopped = true;
      if (needsOcr && !ocrStopped) {
        const page = await pdf.getPage(index + 1);
        const { width, height } = page.getViewport({ scale: RENDER_DPI / 72 });
        checkSize({ width, height });
        const scale = (RENDER_DPI / 72) * ocrScale({ width, height });
        const png = await renderPageAsImage(pdf, index + 1, { canvasImport: () => Promise.resolve(canvas()), scale });
        const read = await ocrText(ocr, canvas, new Uint8Array(png));
        if (letters(read) > letters(text)) {
          text = read;
          ocrUsed = true;
        }
      }
      sections.push({ page: index + 1, text });
    }
    return { sections, ocr: ocrUsed, ...(ocrStopped ? { ocrStopped: true as const } : {}) };
  } finally {
    await pdf.loadingTask.destroy();
  }
}
