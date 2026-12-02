import { join } from "node:path";

/** Read together: a page of Arabic often holds English words and numbers, and the reverse. */
export const OCR_LANGUAGES = ["ara", "eng"] as const;
export type OcrLanguage = (typeof OCR_LANGUAGES)[number];

/** Tesseract's integer "best" LSTM models, as @tesseract.js-data/<lang> ships them. */
export const TESSDATA_MODEL = "4.0.0_best_int";

/** The packaged server keeps the same layout under its own tessdata folder. */
export function tessdataFile(root: string, language: OcrLanguage): string {
  return join(root, language, TESSDATA_MODEL, `${language}.traineddata.gz`);
}
