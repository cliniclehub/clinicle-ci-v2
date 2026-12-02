import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readDocument, setAppDocumentReader, setDocumentEngineChoice } from "../knowledge-base/document-read.ts";
import { createAppDocumentReader, createDoclingStatus, documentEngineStatus, startAppDocumentReads } from "./document.ts";
import { PRINCIPAL_HEADER } from "./principal.ts";

const posix = process.platform !== "win32";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SECRET = "Quarterly-Secret-Words";
const BYTES = new TextEncoder().encode(`PK ${SECRET}`);
const LIMITS = { memoryBytes: 1024 ** 3, timeoutMs: 60_000 };

interface Seen { url: string; headers: IncomingMessage["headers"]; body: Buffer }

/** A stand-in for the app's socket, answering each call with `answer`. */
async function stubApp(answer: (res: ServerResponse, seen: Seen) => void): Promise<{ socket: string; seen: Seen[] }> {
  const dir = mkdtempSync(join(posix ? "/tmp" : tmpdir(), "omb-doc-"));
  const socket = join(dir, "app.sock");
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

function reader(socket: string, status: "ready" | "starting" = "ready") {
  const logs: string[] = [];
  const sidecar = { status: () => status, socketPath: () => socket, signInternal: () => "s1.x.y" };
  return { logs, read: createAppDocumentReader({ sidecar, log: (line) => logs.push(line) }), sidecar };
}

const quiet = (logs: readonly string[], why: string) => {
  expect(logs).toEqual([`python-app: the app did not read a document (${why}): reading it here`]);
  for (const line of logs) expect(line).not.toContain(SECRET);
};

describe.runIf(posix)("a document read by the Python app", () => {
  it("posts the raw bytes with the kind and the most sections, and keeps the sections it gets back", async () => {
    const sections = [{ page: 1, label: "Branches", text: "| a | b |\n| --- | --- |\n| 1 | 2 |" }, { page: 2, text: "" }];
    const app = await stubApp(replying(200, { sections, ocr: false }));
    const { read, logs } = reader(app.socket);
    expect(await read("xlsx", BYTES, 5, LIMITS)).toEqual({ sections, ocr: false });
    expect(app.seen).toHaveLength(1);
    expect(app.seen[0]!.url).toBe("/internal/kb-docling?kind=xlsx&maxPages=5&timeoutMs=60000");
    expect(app.seen[0]!.headers["content-type"]).toBe("application/octet-stream");
    expect(app.seen[0]!.headers[PRINCIPAL_HEADER]).toBe("s1.x.y");
    expect(app.seen[0]!.body.equals(Buffer.from(BYTES))).toBe(true);
    expect(logs).toEqual([]);
  });

  it("keeps the OCR flag and a section without a label", async () => {
    const app = await stubApp(replying(200, { sections: [{ page: 1, text: "نص" }], ocr: true }));
    expect(await reader(app.socket).read("image", BYTES, 1, LIMITS)).toEqual({ sections: [{ page: 1, text: "نص" }], ocr: true });
  });

  it("keeps a read the app cut short with its text as one with pages left unread, and asks for the time this server waits", async () => {
    const app = await stubApp(replying(200, { sections: [{ page: 1, text: "Typed page." }, { page: 2, text: "" }], ocr: false, partial: true }));
    const limits = { memoryBytes: 512 * 1024 ** 2, timeoutMs: 300_000, ocr: { baseMs: 60_000, pageMs: 6_000, ceilingMs: 900_000 } };
    expect(await reader(app.socket).read("pdf", BYTES, 2, limits)).toEqual({ sections: [{ page: 1, text: "Typed page." }, { page: 2, text: "" }], ocr: false, ocrStopped: true });
    expect(app.seen[0]!.url).toBe("/internal/kb-docling?kind=pdf&maxPages=2&timeoutMs=900000");
  });

  it("gives the app's final refusals as they are", async () => {
    for (const refused of ["too-many-pages", "too-much-text", "stopped", "too-slow"]) {
      const app = await stubApp(replying(200, { refused }));
      const { read, logs } = reader(app.socket);
      expect(await read("pdf", BYTES, 3, LIMITS)).toEqual({ refused });
      expect(logs).toEqual([]);
    }
  });

  it("reads here when the app cannot: Docling or its models absent, or a file it could not open", async () => {
    for (const refused of ["unsupported", "unreadable"]) {
      const app = await stubApp(replying(200, { refused }));
      const { read, logs } = reader(app.socket);
      expect(await read("docx", BYTES, 3, LIMITS)).toBeNull();
      quiet(logs, refused);
    }
  });

  it("reads here when the app is busy, fails, or answers out of shape", async () => {
    const cases: Array<[number, unknown, string]> = [
      [429, { error: "busy" }, "429"],
      [500, { error: "the document could not be read" }, "500"],
      [200, { sections: [{ page: 1, text: "a" }] }, "unexpected reply"],
      [200, { sections: [{ page: 0, text: "a" }], ocr: false }, "unexpected reply"],
      [200, { sections: [{ page: 1.5, text: "a" }], ocr: false }, "unexpected reply"],
      [200, { sections: [{ page: 1, text: 3 }], ocr: false }, "unexpected reply"],
      [200, { sections: [{ page: 1, text: "a", label: 3 }], ocr: false }, "unexpected reply"],
      [200, { sections: [null], ocr: false }, "unexpected reply"],
      [200, { sections: [{ page: 1, text: "" }, { page: 2, text: "" }, { page: 3, text: "" }], ocr: false }, "unexpected reply"],
      [200, { refused: "nonsense" }, "unexpected reply"],
      [200, "text", "unexpected reply"],
    ];
    for (const [status, json, why] of cases) {
      const app = await stubApp(replying(status, json));
      const { read, logs } = reader(app.socket);
      expect(await read("pptx", BYTES, 2, LIMITS), JSON.stringify(json)).toBeNull();
      quiet(logs, why);
    }
  });

  it("reads here without calling while the app is not ready, and when its socket is gone", async () => {
    const app = await stubApp(replying(200, { sections: [], ocr: false }));
    const starting = reader(app.socket, "starting");
    expect(await starting.read("html", BYTES, 1, LIMITS)).toBeNull();
    expect(app.seen).toEqual([]);
    quiet(starting.logs, "not ready");
    const empty = mkdtempSync(join("/tmp", "omb-doc-"));
    cleanups.push(() => rmSync(empty, { recursive: true, force: true }));
    const gone = reader(join(empty, "none.sock"));
    expect(await gone.read("html", BYTES, 1, LIMITS)).toBeNull();
    quiet(gone.logs, "503");
  });

  it("serves readDocument while the python engine is chosen, until it is stopped", async () => {
    const sections = [{ page: 1, text: "from the app" }];
    const app = await stubApp(replying(200, { sections, ocr: false }));
    const { sidecar } = reader(app.socket);
    let engine: "python" | "typescript" = "python";
    setDocumentEngineChoice(() => engine);
    cleanups.push(() => setDocumentEngineChoice(() => "typescript"));
    const { stop } = startAppDocumentReads({ sidecar, log: () => {} });
    cleanups.push(() => setAppDocumentReader(null));
    expect(await readDocument("docx", BYTES)).toEqual({ sections, ocr: false });
    expect(app.seen[0]!.url).toBe("/internal/kb-docling?kind=docx&maxPages=200&timeoutMs=60000");
    engine = "typescript";
    expect(await readDocument("docx", BYTES)).not.toEqual({ sections, ocr: false });
    engine = "python";
    stop();
    expect(await readDocument("docx", BYTES)).not.toEqual({ sections, ocr: false });
    expect(app.seen).toHaveLength(1);
  });

  it("sends a PDF Docling did not read to the app's pypdf reader, and keeps its pages", async () => {
    const texts = ["Gloves are changed between patients.", "Masks are worn in theatre."];
    const app = await stubApp((res, seen) => replying(200, seen.url.startsWith("/internal/kb-docling") ? { refused: "unsupported" } : { texts })(res));
    const { read, logs } = reader(app.socket);
    expect(await read("pdf", BYTES, 4, LIMITS)).toEqual({ sections: texts.map((text, index) => ({ page: index + 1, text })), ocr: false });
    expect(app.seen.map((one) => one.url)).toEqual(["/internal/kb-docling?kind=pdf&maxPages=4&timeoutMs=60000", "/internal/kb-pdf?maxPages=4"]);
    expect(logs).toEqual([]);
  });

  it("gives the pypdf reader's limits as refusals", async () => {
    for (const refused of ["too-many-pages", "too-much-text", "stopped"]) {
      const app = await stubApp((res, seen) => replying(200, seen.url.startsWith("/internal/kb-docling") ? { refused: "unreadable" } : { refused })(res));
      expect(await reader(app.socket).read("pdf", BYTES, 4, LIMITS)).toEqual({ refused });
    }
  });

  it("leaves a scan, a PDF with any page pypdf finds too few letters on, or one it cannot read, to this server", async () => {
    const typed = "Gloves are changed between patients.";
    for (const answer of [{ texts: [" ", ""] }, { texts: [typed, ""] }, { texts: [typed, "Page 2 of 3 stamped"] }, { refused: "unreadable" }]) {
      const app = await stubApp((res, seen) => replying(200, seen.url.startsWith("/internal/kb-docling") ? { refused: "unsupported" } : answer)(res));
      const { read, logs } = reader(app.socket);
      expect(await read("pdf", BYTES, 4, LIMITS)).toBeNull();
      expect(logs.at(-1)).toBe("python-app: the app did not read a document (unsupported): reading it here");
    }
  });

  it("waits for the app the longest time a read of its kind is granted and a margin, and answers too-slow past it without reading again", { timeout: 20_000 }, async () => {
    let closed = 0;
    const app = await stubApp((res) => res.on("close", () => { closed += 1; }));
    const { read, logs } = reader(app.socket);
    const started = Date.now();
    expect(await read("pdf", BYTES, 4, { memoryBytes: LIMITS.memoryBytes, timeoutMs: 100, ocr: { baseMs: 0, pageMs: 100, ceilingMs: 300 } })).toEqual({ refused: "too-slow" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(5_300);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(app.seen.map((one) => one.url)).toEqual([`/internal/kb-docling?kind=pdf&maxPages=4&timeoutMs=300`]);
    expect(logs).toEqual([]);
    await expect.poll(() => closed).toBe(1);
  });

  it("closes the call once its signal aborts, so the app sees its caller gone, and reads nothing more", async () => {
    let closed = 0;
    const app = await stubApp((res) => res.on("close", () => { closed += 1; }));
    const { read } = reader(app.socket);
    const abort = new AbortController();
    const pending = read("pdf", BYTES, 4, LIMITS, abort.signal);
    await expect.poll(() => app.seen.length).toBe(1);
    abort.abort();
    expect(await pending).toEqual({ refused: "stopped" });
    await expect.poll(() => closed).toBe(1);
    expect(await read("docx", BYTES, 4, LIMITS, abort.signal)).toEqual({ refused: "stopped" });
    expect(app.seen).toHaveLength(1);
  });

  it("never asks pypdf for anything but a PDF, nor while the app is not ready", async () => {
    const app = await stubApp(replying(200, { refused: "unsupported" }));
    expect(await reader(app.socket).read("docx", BYTES, 4, LIMITS)).toBeNull();
    expect(await reader(app.socket, "starting").read("pdf", BYTES, 4, LIMITS)).toBeNull();
    expect(app.seen.map((one) => one.url)).toEqual(["/internal/kb-docling?kind=docx&maxPages=4&timeoutMs=60000"]);
  });

  it("asks the app whether it has Docling, keeps the answer a minute, and never waits for it", async () => {
    let docling = false;
    const app = await stubApp((res) => replying(200, { docling })(res));
    let clock = 0;
    const { sidecar } = reader(app.socket);
    const status = createDoclingStatus({ sidecar, now: () => clock });
    expect(status.known()).toBeNull();
    await status.refresh();
    expect(status.known()).toBe(false);
    expect(app.seen.map((one) => one.url)).toEqual(["/internal/kb-docling/status"]);
    docling = true;
    clock = 59_999;
    expect(status.known()).toBe(false);
    expect(app.seen).toHaveLength(1);
    clock = 60_000;
    status.known();
    await status.refresh();
    expect(status.known()).toBe(true);
  });

  it("keeps the last answer when the app cannot say", async () => {
    const app = await stubApp(replying(500, { error: "x" }));
    const status = createDoclingStatus({ sidecar: reader(app.socket).sidecar });
    await status.refresh();
    expect(status.known()).toBeNull();
  });
});

describe("the document engine's status", () => {
  it("is the PDF switch's, or no-docling once the running app says so", () => {
    expect(documentEngineStatus("on", false)).toBe("no-docling");
    expect(documentEngineStatus("ready", false)).toBe("no-docling");
    expect(documentEngineStatus("app-off", false)).toBe("app-off");
    expect(documentEngineStatus("on", true)).toBe("on");
    expect(documentEngineStatus("ready", null)).toBe("ready");
  });
});
