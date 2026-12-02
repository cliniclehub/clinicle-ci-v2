// Uploaded PDFs read by the Python app (features.pythonPdfReader, else OMB_PYTHON_PDF=1) instead of this server's pdf.js process. The app's answer is
// used when it gives texts or a final refusal; anything else is read here, so a read is never worse than without it.
//
// Security invariant: the log lines never carry a PDF's name or any of its content.
import { PdfReadStopped, PdfTooManyPages, PdfTooMuchText, setAppPdfReader, TEXT_CHARS_MAX, type AppPdfReader } from "../knowledge-base/pdf.ts";
import { callApp } from "./internal-call.ts";
import type { PythonSidecar } from "./sidecar.ts";

const PDF_PATH = "/internal/kb-pdf";
/** Above the app's own read limit, so its refusal arrives before this server gives up on the call. */
const PDF_CALL_MARGIN_MS = 5_000;
/** The longest texts a read keeps, each character escaped as JSON may (`\uXXXX`), with room for the pages around them. */
const PDF_REPLY_MAX = TEXT_CHARS_MAX * 6 + 16 * 1024 * 1024;

const FINAL_REFUSALS: Record<string, () => Error> = {
  "too-many-pages": () => new PdfTooManyPages(),
  "too-much-text": () => new PdfTooMuchText(),
  stopped: () => new PdfReadStopped("The PDF could not be read safely"),
};

/** Whether PDFs go to the Python app: an admin's saved choice (features.pythonPdfReader), else OMB_PYTHON_PDF=1. */
export function pythonPdfReaderChosen(saved: boolean | undefined, env: NodeJS.ProcessEnv): boolean {
  return saved ?? env.OMB_PYTHON_PDF?.trim() === "1";
}

/** What Settings shows: the app is not running here, it runs with the switch off, or it reads the PDFs. */
export type PdfReaderStatus = "app-off" | "ready" | "on";
/** The switch as GET /api/config's `features` carries it. */
export interface PdfReaderSwitch { pythonPdfReader: boolean; pythonPdfReaderStatus: PdfReaderStatus }

export function createAppPdfReader({ sidecar, log }: {
  sidecar: Pick<PythonSidecar, "status" | "socketPath" | "signInternal">;
  log: (line: string) => void;
}): AppPdfReader {
  const here = (why: string) => {
    log(`python-app: the app did not read a PDF (${why}): reading it here`);
    return null;
  };
  return async (bytes, maxPages, limits) => {
    if (sidecar.status() !== "ready") return here("not ready");
    const reply = await callApp(sidecar, null, {
      path: PDF_PATH,
      ...(Number.isFinite(maxPages) ? { search: `?maxPages=${maxPages}` } : {}),
      body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      contentType: "application/pdf",
      timeoutMs: limits.timeoutMs + PDF_CALL_MARGIN_MS,
      replyMax: PDF_REPLY_MAX,
    });
    if ("failed" in reply) return here(String(reply.failed));
    if (reply.status !== 200) return here(String(reply.status));
    const { texts, refused } = (typeof reply.json === "object" && reply.json !== null ? reply.json : {}) as { texts?: unknown; refused?: unknown };
    if (Array.isArray(texts) && texts.length <= maxPages && texts.every((text) => typeof text === "string")) return texts as string[];
    if (typeof refused === "string" && Object.hasOwn(FINAL_REFUSALS, refused)) throw FINAL_REFUSALS[refused]!();
    return here(refused === "unreadable" ? "unreadable" : "unexpected reply");
  };
}

/** Sets this process's PDF reader to one that asks the app while the choice is on, read again at every PDF; `stop` takes
 * it away again. */
export function startAppPdfReads({ env, log, sidecar, appRefusal = null, saved = () => undefined }: {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  sidecar?: Pick<PythonSidecar, "status" | "socketPath" | "signInternal">;
  appRefusal?: string | null;
  saved?: () => boolean | undefined;
}): { stop(): void; status(): PdfReaderSwitch } {
  const chosen = () => pythonPdfReaderChosen(saved(), env);
  const refusal = sidecar ? appRefusal : appRefusal ?? "the Python app is not started (OMB_PYTHON_APP)";
  if (refusal || !sidecar) {
    if (refusal && chosen()) log(`python-app: OMB_PYTHON_PDF is off: ${refusal}`);
    return { stop: () => {}, status: () => ({ pythonPdfReader: chosen(), pythonPdfReaderStatus: "app-off" }) };
  }
  const read = createAppPdfReader({ sidecar, log });
  setAppPdfReader((bytes, maxPages, limits) => chosen() ? read(bytes, maxPages, limits) : Promise.resolve(null));
  return {
    stop: () => setAppPdfReader(null),
    status: () => {
      const on = chosen();
      return { pythonPdfReader: on, pythonPdfReaderStatus: sidecar.status() !== "ready" ? "app-off" : on ? "on" : "ready" };
    },
  };
}
