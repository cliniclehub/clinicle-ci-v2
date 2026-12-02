// OCR with tesseract.js, Arabic and English together. The worker thread is tesseract-worker.ts, the language data the
// bundled @tesseract.js-data models: nothing is fetched and nothing is cached on disk.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Worker } from "tesseract.js";

import type { CanvasModule } from "./images.ts";
import { OCR_LANGUAGES } from "./ocr-languages.ts";
import { withoutRulings } from "./rulings.ts";
import { letterCount } from "./text.ts";

/** Tesseract marks the direction of each line with LRM, RLM and ALM, which are not text and split words for search. */
const DIRECTION_MARKS = /[\u200E\u200F\u061C]/gu;

export interface OcrPaths {
  /** tesseract-worker.ts, or its bundle. */
  worker: string;
  /** The folder laid out as node_modules/@tesseract.js-data is: <lang>/4.0.0_best_int/<lang>.traineddata.gz. */
  tessdata: string;
}

export interface Ocr {
  /** The text of a PNG, JPEG or BMP, in reading order (Arabic logically, as typed). */
  read(image: Uint8Array): Promise<string>;
  close(): Promise<void>;
}

/** Started on the first picture: a document with a text layer on every page never loads the models. */
export function lazyOcr(paths: OcrPaths): Ocr {
  let worker: Promise<Worker> | null = null;
  const start = async () => {
    // tesseract.js 7 computes its default worker path from CommonJS's __dirname when it loads, which an ES module
    // bundle has not got; the path is never used, since workerPath is given below.
    (globalThis as { __dirname?: string }).__dirname ??= dirname(fileURLToPath(import.meta.url));
    const { createWorker, OEM } = await import("tesseract.js");
    return createWorker([...OCR_LANGUAGES], OEM.LSTM_ONLY, {
      workerPath: paths.worker,
      // The worker reads <cachePath>/<lang>.traineddata from the bundled models and never writes.
      cachePath: paths.tessdata,
      cacheMethod: "readOnly",
      langPath: paths.tessdata,
      gzip: true,
      workerBlobURL: false,
      errorHandler: () => {},
    });
  };
  return {
    async read(image) {
      worker ??= start();
      const { data } = await (await worker).recognize(Buffer.from(image.buffer, image.byteOffset, image.byteLength));
      return data.text.replace(DIRECTION_MARKS, "");
    },
    async close() {
      if (worker) await (await worker).terminate();
    },
  };
}

/** A picture's text; one with ruling lines is read again without them, and the reading with more letters is kept. */
export async function ocrText(ocr: Ocr, canvas: () => CanvasModule, image: Uint8Array): Promise<string> {
  const plain = await ocr.read(image);
  const cleaned = await withoutRulings(canvas(), image);
  if (!cleaned) return plain;
  const ruled = await ocr.read(cleaned);
  return letterCount(ruled) > letterCount(plain) ? ruled : plain;
}
