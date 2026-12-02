import { execFile } from "node:child_process";
import { isAbsolute, join } from "node:path";

import { pythonAppSettings } from "../python-app/sidecar.ts";

export const DOCLING_EXTENSIONS: Record<string, string> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/tiff": "tiff",
  "image/bmp": "bmp",
  "image/webp": "webp",
};

export type DocumentLayout = (mime: string, bytes: Uint8Array) => Promise<string[] | null>;

export function localDocumentLayout(env: NodeJS.ProcessEnv): DocumentLayout | undefined {
  const python = env.CONESHARE_DOCLING_PYTHON?.trim();
  const artifacts = env.CONESHARE_DOCLING_MODELS?.trim();
  if (!python || !artifacts || !isAbsolute(python) || !isAbsolute(artifacts)) return undefined;
  const script = join(pythonAppSettings(env).appDir, "src", "clinicle_app", "dataroom", "docling_extract.py");
  return (mime, bytes) => new Promise((resolve) => {
    const extension = DOCLING_EXTENSIONS[mime];
    if (!extension) return resolve(null);
    const child = execFile(python, ["-I", script, extension, artifacts], {
      encoding: "utf8", timeout: 180_000, killSignal: "SIGKILL", maxBuffer: 14 * 1024 * 1024,
      env: { PATH: env.PATH, TESSDATA_PREFIX: env.TESSDATA_PREFIX, PYTHONIOENCODING: "utf-8", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" },
    }, (error, stdout) => {
      if (error) return resolve(null);
      try {
        const pages: unknown = JSON.parse(stdout);
        resolve(Array.isArray(pages) && pages.length <= 200 && pages.every((page) => typeof page === "string") ? pages : null);
      } catch {
        resolve(null);
      }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(bytes);
  });
}
