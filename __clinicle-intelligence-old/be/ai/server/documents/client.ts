// The documents services' client (A-3.4): JSON over HTTP/1.1 on their Unix sockets. Every call has a deadline and a
// bounded read, and the sandbox gets one call at a time from this server, so no other conversation's code or files are
// ever sent while model code runs (S-6.1).
import http from "node:http";
import { z } from "zod";

import type { DocumentsSettings, ServiceLimits } from "../documents-config.ts";

export type DocumentsCallCode = "service_failed" | "timeout" | "too_large" | "invalid_spec" | "sandbox_busy" | "busy";

export class DocumentsCallError extends Error {
  readonly code: DocumentsCallCode;
  /** invalid_spec: the sentences the model reads. */
  readonly errors: string[];
  constructor(code: DocumentsCallCode, errors: string[] = [], detail: string = code) {
    super(detail);
    this.code = code;
    this.errors = errors;
  }
}

export interface ServiceFile { name: string; mime: string; base64: string }
export interface ServiceProblem { code: string; text: string; slide?: number }
export interface RenderAnswer { ok: boolean; kind: string; file: ServiceFile; preview: ServiceFile | null; pages: number; problems: ServiceProblem[] }
export interface DesignAnswer extends RenderAnswer { missing: Array<{ slide: number; point: string }>; review: ServiceFile[] }
export type CheckAnswer = Omit<RenderAnswer, "file">;
export interface RunAnswer {
  exitCode: number; timedOut: boolean; stdout: string; stderr: string; outputs: ServiceFile[];
  skipped: Array<{ name: string; size: number; problem: ServiceProblem }>;
}

/** What each route promises on a 200 (A-3.4): an answer without it is a failed service, never a crash further on. */
const fileShape = z.looseObject({ name: z.string(), mime: z.string(), base64: z.string() });
const problemShape = z.looseObject({ code: z.string(), text: z.string(), slide: z.number().optional() });
const checkShape = z.looseObject({ ok: z.boolean(), kind: z.string(), preview: fileShape.nullable(), pages: z.number(), problems: z.array(problemShape) });
const renderShape = checkShape.extend({ file: fileShape });
const designShape = renderShape.extend({ missing: z.array(z.looseObject({ slide: z.number(), point: z.string() })), review: z.array(fileShape) });
const runShape = z.looseObject({
  exitCode: z.number(), timedOut: z.boolean(), stdout: z.string(), stderr: z.string(), outputs: z.array(fileShape),
  skipped: z.array(z.looseObject({ name: z.string(), size: z.number(), problem: problemShape })),
});

type Limits = { timeoutMs: number; queueMs: number };
const MIB = 1024 * 1024;

/** The largest answer the settings allow: a file and the outputs of a run with their previews, base64, and the review images. */
export function responseBound(settings: Pick<DocumentsSettings, "maxFileBytes" | "sandboxMaxOutputs" | "maxReviewImages" | "reviewImageMaxBytes">): number {
  return Math.ceil(settings.maxFileBytes * (1 + Math.max(settings.sandboxMaxOutputs, 1)) * 4 / 3) + MIB
    + Math.ceil(settings.maxReviewImages * settings.reviewImageMaxBytes * 4 / 3);
}

/** First come, first served; a call that waited `queueMs` is refused. */
export function createRunQueue() {
  let busy = false;
  const waiting: Array<() => void> = [];
  const free = () => {
    const next = waiting.shift();
    if (next) next(); else busy = false;
  };
  const once = () => { let done = false; return () => { if (!done) { done = true; free(); } }; };
  return {
    take(queueMs: number, signal?: AbortSignal): Promise<() => void> {
      signal?.throwIfAborted();
      if (!busy) { busy = true; return Promise.resolve(once()); }
      return new Promise((resolve, reject) => {
        const leave = (error: unknown) => {
          waiting.splice(waiting.indexOf(go), 1);
          clearTimeout(timer);
          signal?.removeEventListener("abort", stop);
          reject(error);
        };
        const go = () => { clearTimeout(timer); signal?.removeEventListener("abort", stop); resolve(once()); };
        const stop = () => leave(signal!.reason);
        const timer = setTimeout(() => leave(new DocumentsCallError("sandbox_busy")), queueMs);
        signal?.addEventListener("abort", stop, { once: true });
        waiting.push(go);
      });
    },
  };
}

export type RunQueue = ReturnType<typeof createRunQueue>;
/** The one queue of this server process. */
export const serverRunQueue = createRunQueue();

export function createDocumentsClient(options: {
  socket: string;
  sandboxSocket: string;
  maxResponseBytes: number;
  request?: typeof http.request;
  queue?: RunQueue;
  /** Past the call's own timeout and queue wait, for the answer to arrive. */
  graceMs?: number;
}) {
  const { request = http.request, queue = serverRunQueue, graceMs = 5000 } = options;

  const call = <T>(socketPath: string, method: "GET" | "POST", path: string, body: unknown, waitMs: number, signal?: AbortSignal, shape?: z.ZodType) => new Promise<T>((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    let settled = false;
    const settle = (error: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (error) { req.destroy(); reject(error); } else resolve(value!);
    };
    const stop = () => settle(signal!.reason);
    const timer = setTimeout(() => settle(new DocumentsCallError("timeout")), waitMs);
    const req = request({ socketPath, method, path, headers: payload ? { "content-type": "application/json", "content-length": payload.length } : {} }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > options.maxResponseBytes) settle(new DocumentsCallError("service_failed", [], `${path}: the answer is over ${options.maxResponseBytes} bytes`));
        else chunks.push(chunk);
      });
      res.on("error", (error) => settle(new DocumentsCallError("service_failed", [], `${path}: ${error.message}`)));
      res.on("end", () => {
        let parsed: unknown;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { parsed = null; }
        const answer = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) as Record<string, unknown>;
        const status = res.statusCode ?? 0;
        if (status === 200 && parsed === answer) {
          if (!shape || shape.safeParse(answer).success) return settle(null, answer as T);
          console.warn(`[documents] ${path}: a 200 answer without the fields it promises`);
          return settle(new DocumentsCallError("service_failed", [], `${path}: a malformed answer`));
        }
        const detail = `${path}: ${status} ${String(answer.error ?? "not JSON")} ${String(answer.message ?? "")}`.trim();
        if (status === 422) return settle(new DocumentsCallError("invalid_spec", Array.isArray(answer.errors) ? answer.errors.map(String) : [], detail));
        if (status === 413) return settle(new DocumentsCallError("too_large", [], detail));
        if (status === 504) return settle(new DocumentsCallError("timeout", [], detail));
        // Its queue was full for queueMs: the service works but is busy with other files.
        if (status === 503) return settle(new DocumentsCallError("busy", [], detail));
        console.warn(`[documents] ${detail}`); // 400, 404 and 415 are a bug on this side; the service's message is for the log only
        settle(new DocumentsCallError("service_failed", [], detail));
      });
    });
    req.on("error", (error) => settle(new DocumentsCallError("service_failed", [], `${path}: ${error.message}`)));
    if (signal?.aborted) return stop();
    signal?.addEventListener("abort", stop, { once: true });
    req.end(payload);
  });

  const post = <T>(socketPath: string, path: string, body: { limits: Limits }, shape: z.ZodType, signal?: AbortSignal) =>
    call<T>(socketPath, "POST", path, body, body.limits.timeoutMs + body.limits.queueMs + graceMs, signal, shape);

  return {
    render: (body: { kind: string; spec: unknown; template?: ServiceFile; assets?: unknown[]; limits: ServiceLimits["render"]; overrides: ServiceLimits["overrides"]; userText?: string }, signal?: AbortSignal) =>
      post<RenderAnswer>(options.socket, "/v1/render", body, renderShape, signal),
    design: (body: { deck: unknown; plan?: unknown; assets?: unknown[]; limits: ServiceLimits["design"]; overrides: ServiceLimits["overrides"]; userText?: string }, signal?: AbortSignal) =>
      post<DesignAnswer>(options.socket, "/v1/design", body, designShape, signal),
    check: (body: { file: ServiceFile; limits: ServiceLimits["render"]; overrides: ServiceLimits["overrides"] }, signal?: AbortSignal) =>
      post<CheckAnswer>(options.socket, "/v1/check", body, checkShape, signal),
    /** After a stop the service ends the code within a moment, but nothing says when: the place is kept until the
     * service has surely stopped it, at the call's deadline. */
    async run(body: { code: string; files: ServiceFile[]; limits: ServiceLimits["sandbox"]; overrides: ServiceLimits["runOverrides"] }, signal?: AbortSignal) {
      const release = await queue.take(body.limits.queueMs, signal);
      const deadline = Date.now() + body.limits.timeoutMs + body.limits.queueMs + graceMs;
      let held = false;
      try {
        return await post<RunAnswer>(options.sandboxSocket, "/v1/run", body, runShape, signal);
      } catch (error) {
        held = signal?.aborted === true;
        if (held) setTimeout(release, Math.max(0, deadline - Date.now())).unref();
        throw error;
      } finally {
        if (!held) release();
      }
    },
    health: (role: "render" | "sandbox", timeoutMs: number) =>
      call<Record<string, unknown>>(role === "render" ? options.socket : options.sandboxSocket, "GET", "/v1/health", undefined, timeoutMs),
  };
}

export type DocumentsClient = ReturnType<typeof createDocumentsClient>;
