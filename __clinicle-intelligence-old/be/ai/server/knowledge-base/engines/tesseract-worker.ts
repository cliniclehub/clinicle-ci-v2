// The thread tesseract.js runs its WebAssembly in (its `workerPath`), in place of the package's own Node worker script:
// that one picks a core by CPU features through files beside itself, and falls back to fetching over the network. This
// one has a single core built in, reads nothing but the bundled language data, and has no network.
import { readFile } from "node:fs/promises";
import { parentPort } from "node:worker_threads";
import { gunzipSync } from "node:zlib";
import TesseractCore from "tesseract.js-core/tesseract-core-simd-lstm.wasm.js";
import { dispatchHandlers, setAdapter } from "tesseract.js/src/worker-script/index.js";

import { OCR_LANGUAGES, tessdataFile } from "./ocr-languages.ts";

const refused = (what: string) => () => Promise.reject(new Error(`${what} is not available to the OCR worker`));

/** tesseract.js asks its cache for `<cachePath>/<lang>.traineddata` before anything else; the cache path is the folder
 * laid out as the @tesseract.js-data packages are, and nothing else may be read. */
function readLanguage(path: string): Promise<Buffer> {
  const match = /^(.*)[\\/]([a-z]+)\.traineddata$/u.exec(path);
  const language = OCR_LANGUAGES.find((known) => known === match?.[2]);
  return match && language ? readFile(tessdataFile(match[1]!, language)) : Promise.reject(new Error(`No OCR data at ${path}`));
}

setAdapter({
  getCore: () => Promise.resolve(TesseractCore),
  gunzip: gunzipSync,
  fetch: refused("The network"),
  readCache: readLanguage,
  writeCache: refused("Writing to disk"),
  deleteCache: () => Promise.resolve(),
  checkCache: () => Promise.resolve(false),
});

parentPort!.on("message", (packet: unknown) => {
  dispatchHandlers(packet, (message) => parentPort!.postMessage(message));
});
