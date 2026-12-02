import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { PdfReadStopped, PdfTooManyPages, PdfTooMuchText, pdfPageTexts } from "../knowledge-base/pdf.ts";
import { createPythonApp } from "./index.ts";
import { pythonPdfReaderChosen, startAppPdfReads } from "./pdf.ts";
import { PRINCIPAL_HEADER } from "./principal.ts";

const posix = process.platform !== "win32";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SECRET = "Quarterly-Secret-Words";

/** A one-page PDF whose only text is `text`, in Helvetica. */
function textPdf(text: string): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ].map((body, index) => `${index + 1} 0 obj\n${body}\nendobj\n`);
  let at = "%PDF-1.4\n".length;
  const offsets = objects.map((object) => (at += object.length) - object.length);
  const xref = `xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(`%PDF-1.4\n${objects.join("")}${xref}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${at}\n%%EOF`, "latin1");
}

interface Seen { url: string; headers: IncomingMessage["headers"]; body: Buffer }

/** A stand-in for the app's socket, answering each call with `answer`. */
async function stubApp(answer: (res: ServerResponse, seen: Seen) => void): Promise<{ socket: string; seen: Seen[] }> {
  const dir = mkdtempSync(join(posix ? "/tmp" : tmpdir(), "omb-pdf-"));
  const socket = posix ? join(dir, "app.sock") : `\\\\.\\pipe\\omb-pdf-${process.pid}-${Date.now()}`;
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const one = { url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(one);
      answer(res, one);
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { socket, seen };
}

const replying = (status: number, json: unknown) => (res: ServerResponse) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(json));
};

function readsThroughApp(socket: string, status: () => "ready" | "starting", env: NodeJS.ProcessEnv, saved?: () => boolean | undefined) {
  const logs: string[] = [];
  const reads = startAppPdfReads({ env, log: (line) => logs.push(line), sidecar: { status, socketPath: () => socket, signInternal: () => "s1.x.y" }, ...(saved ? { saved } : {}) });
  cleanups.push(reads.stop);
  return { logs, status: reads.status };
}

function readThroughApp(socket: string, status: "ready" | "starting" = "ready", env: NodeJS.ProcessEnv = { OMB_PYTHON_PDF: "1" }) {
  return readsThroughApp(socket, () => status, env).logs;
}

const quiet = (logs: readonly string[]) => {
  for (const line of logs) {
    expect(line).toMatch(/^python-app: the app did not read a PDF \([\w -]+\): reading it here$/u);
    expect(line).not.toContain(SECRET);
  }
};

describe("the Python PDF reader switch", () => {
  it("is off by default, on with OMB_PYTHON_PDF=1, and a saved choice wins either way", () => {
    for (const value of [undefined, "", "0", "true"]) expect(pythonPdfReaderChosen(undefined, { OMB_PYTHON_PDF: value }), `${value}`).toBe(false);
    expect(pythonPdfReaderChosen(undefined, { OMB_PYTHON_PDF: " 1 " })).toBe(true);
    expect(pythonPdfReaderChosen(false, { OMB_PYTHON_PDF: "1" })).toBe(false);
    expect(pythonPdfReaderChosen(true, {})).toBe(true);
  });

  it("is refused, and logged, when the Python app is not started at all", async () => {
    const logs: string[] = [];
    const app = createPythonApp({ dataDir: join(tmpdir(), "omb-pdf-none"), env: { OMB_PYTHON_PDF: "1" }, log: (line) => logs.push(line) });
    await app.close();
    expect(logs).toContain("python-app: OMB_PYTHON_PDF is off: the Python app is not started (OMB_PYTHON_APP)");
  });

  it("says the app is off, and reads here, when turned on while the Python app is not started", async () => {
    let saved: boolean | undefined;
    const logs: string[] = [];
    const app = createPythonApp({ dataDir: join(tmpdir(), "omb-pdf-none"), env: {}, log: (line) => logs.push(line), pdfReaderSaved: () => saved });
    cleanups.push(() => app.close());
    expect(app.pdfReader()).toEqual({ pythonPdfReader: false, pythonPdfReaderStatus: "app-off" });
    saved = true;
    expect(app.pdfReader()).toEqual({ pythonPdfReader: true, pythonPdfReaderStatus: "app-off" });
    expect((await pdfPageTexts(textPdf(SECRET))).join("")).toContain(SECRET);
    expect(logs.filter((line) => line.includes("PDF"))).toEqual([]);
  });
});

describe.runIf(posix)("a PDF read by the Python app", () => {
  it("with the flag off, reads here only and never calls the app", async () => {
    const app = await stubApp(replying(200, { texts: ["from the app"] }));
    const logs = readThroughApp(app.socket, "ready", {});
    const texts = await pdfPageTexts(textPdf(SECRET), 5);
    expect(texts.join("")).toContain(SECRET);
    expect(app.seen).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("follows the saved choice at every read, without a restart, and reports it", async () => {
    const app = await stubApp(replying(200, { texts: ["from the app"] }));
    let saved: boolean | undefined;
    let status: "ready" | "starting" = "ready";
    const reads = readsThroughApp(app.socket, () => status, {}, () => saved);
    expect(reads.status()).toEqual({ pythonPdfReader: false, pythonPdfReaderStatus: "ready" });
    expect((await pdfPageTexts(textPdf(SECRET))).join("")).toContain(SECRET);
    expect(app.seen).toHaveLength(0);

    saved = true;
    expect(reads.status()).toEqual({ pythonPdfReader: true, pythonPdfReaderStatus: "on" });
    expect(await pdfPageTexts(textPdf(SECRET))).toEqual(["from the app"]);
    expect(app.seen).toHaveLength(1);

    status = "starting";
    expect(reads.status()).toEqual({ pythonPdfReader: true, pythonPdfReaderStatus: "app-off" });
    status = "ready";

    saved = false;
    expect(reads.status()).toEqual({ pythonPdfReader: false, pythonPdfReaderStatus: "ready" });
    expect((await pdfPageTexts(textPdf(SECRET))).join("")).toContain(SECRET);
    expect(app.seen).toHaveLength(1);
    expect(reads.logs).toEqual([]);
  });

  it("lets a saved off win over OMB_PYTHON_PDF=1", async () => {
    const app = await stubApp(replying(200, { texts: ["from the app"] }));
    const reads = readsThroughApp(app.socket, () => "ready", { OMB_PYTHON_PDF: "1" }, () => false);
    expect(reads.status()).toEqual({ pythonPdfReader: false, pythonPdfReaderStatus: "ready" });
    expect((await pdfPageTexts(textPdf(SECRET))).join("")).toContain(SECRET);
    expect(app.seen).toEqual([]);
  });

  it("returns the app's texts as they are, sending the bytes and the page limit", async () => {
    const app = await stubApp(replying(200, { texts: ["  one ", "", "two"] }));
    readThroughApp(app.socket);
    const bytes = textPdf(SECRET);
    expect(await pdfPageTexts(bytes, 7)).toEqual(["  one ", "", "two"]);
    expect(await pdfPageTexts(bytes)).toEqual(["  one ", "", "two"]);
    expect(app.seen.map(({ url }) => url)).toEqual(["/internal/kb-pdf?maxPages=7", "/internal/kb-pdf"]);
    for (const { headers, body } of app.seen) {
      expect(headers["content-type"]).toBe("application/pdf");
      expect(headers[PRINCIPAL_HEADER]).toBe("s1.x.y");
      expect(body.equals(bytes)).toBe(true);
    }
  });

  it("maps the app's final refusals to this server's errors, without reading here", async () => {
    for (const [refused, error] of [["too-many-pages", PdfTooManyPages], ["too-much-text", PdfTooMuchText], ["stopped", PdfReadStopped]] as const) {
      const app = await stubApp(replying(200, { refused }));
      const logs = readThroughApp(app.socket);
      await expect(pdfPageTexts(textPdf(SECRET), 3), refused).rejects.toBeInstanceOf(error);
      expect(logs).toEqual([]);
    }
  });

  it("reads here when the app finds it unreadable, fails, answers oddly, or gives more pages than allowed", async () => {
    const answers = [
      replying(200, { refused: "unreadable" }), replying(500, { error: "boom" }), replying(400, { error: "bad maxPages" }),
      replying(200, { refused: "other" }), replying(200, { texts: [1] }), replying(200, { texts: ["a", "b", "c", "d"] }),
      (res: ServerResponse) => { res.writeHead(200); res.end("not json"); },
    ];
    for (const answer of answers) {
      const app = await stubApp(answer);
      const logs = readThroughApp(app.socket);
      expect((await pdfPageTexts(textPdf(SECRET), 3)).join("")).toContain(SECRET);
      expect(app.seen).toHaveLength(1);
      expect(logs).toHaveLength(1);
      quiet(logs);
    }
  });

  it("reads here when the app's socket fails, or the app is not ready", async () => {
    const dir = mkdtempSync(join("/tmp", "omb-pdf-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const missing = readThroughApp(join(dir, "none.sock"));
    expect((await pdfPageTexts(textPdf(SECRET))).join("")).toContain(SECRET);
    expect(missing).toEqual(["python-app: the app did not read a PDF (503): reading it here"]);

    const app = await stubApp(replying(200, { texts: ["from the app"] }));
    const starting = readThroughApp(app.socket, "starting");
    expect((await pdfPageTexts(textPdf(SECRET))).join("")).toContain(SECRET);
    expect(app.seen).toEqual([]);
    expect(starting).toEqual(["python-app: the app did not read a PDF (not ready): reading it here"]);
  });

  it("reads here once the app passes the read's time limit and a margin", async () => {
    const app = await stubApp(() => {});
    const logs = readThroughApp(app.socket);
    const started = Date.now();
    expect((await pdfPageTexts(textPdf(SECRET), 3, { memoryBytes: 1024 ** 3, timeoutMs: 5_000 })).join("")).toContain(SECRET);
    expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
    expect(logs).toEqual(["python-app: the app did not read a PDF (504): reading it here"]);
  }, 30_000);
});
