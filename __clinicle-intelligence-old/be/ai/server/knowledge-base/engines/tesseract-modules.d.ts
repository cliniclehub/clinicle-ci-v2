// tesseract.js 7 and tesseract.js-core 7 ship no types for the worker side, which tesseract-worker.ts assembles itself.
declare module "tesseract.js/src/worker-script/index.js" {
  export function dispatchHandlers(packet: unknown, send: (message: unknown) => void): void;
  export function setAdapter(adapter: Record<string, unknown>): void;
}

declare module "tesseract.js-core/tesseract-core-simd-lstm.wasm.js" {
  const TesseractCore: (options: Record<string, unknown>) => Promise<unknown>;
  export default TesseractCore;
}
