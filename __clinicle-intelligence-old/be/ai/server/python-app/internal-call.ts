// This server's own call to the Python app on the app's socket: a JSON body under this server's principal (`s1.`,
// principal.ts signInternalPrincipal), bound to the method and the `/internal/*` path, which a forwarded request's
// principal never opens. While it runs, its request may be held in flight (host.ts) so the app can ask the host
// socket about it, and only until it settles.
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";

import type { RequestAuth } from "../request-auth.ts";
import { PYTHON_APP_BAD_REPLY, PYTHON_APP_TIMEOUT, PYTHON_APP_UNAVAILABLE } from "./forward.ts";
import type { InflightRequest, InflightRequests } from "./host.ts";
import { PRINCIPAL_HEADER } from "./principal.ts";
import type { PythonSidecar } from "./sidecar.ts";

/** As the shadow's comparisons are signed: the server itself, never a client. */
export const SERVICE_AUTH = { kind: "loopback", scopes: ["admin"], trust: "service" } as const;

/** This server's failure to get an answer, as forward.ts answers its own. */
export interface InternalCallFailure { failed: 502 | 503 | 504; error: string }
export type InternalReply = { status: number; json: unknown } | InternalCallFailure;

export interface InternalCall {
  path: string;
  /** Sent after `path`, which alone is signed, as a forwarded request's query is. */
  search?: string;
  body: Buffer;
  contentType?: string;
  timeoutMs: number;
  /** The longest reply read; a longer one is a reply that cannot be read. */
  replyMax: number;
  /** What the app is told with the call, in the signed claims (principal.ts `ctx`). */
  ctx?: Record<string, unknown>;
  /** Held in flight under this rid while the call runs, for the host socket's questions about it. */
  entry?: { group: string; auth?: RequestAuth; vectorQuestion?: InflightRequest["vectorQuestion"] };
  /** Closes the request once aborted, so the app sees its caller gone; the call then settles as a 502. */
  signal?: AbortSignal;
}

export function callApp(sidecar: Pick<PythonSidecar, "status" | "socketPath" | "signInternal">, inflight: InflightRequests | null, call: InternalCall,
  now: () => number = Date.now): Promise<InternalReply> {
  return new Promise((resolve) => {
    if (sidecar.status() !== "ready") return resolve({ failed: 503, error: PYTHON_APP_UNAVAILABLE });
    if (call.signal?.aborted) return resolve({ failed: 502, error: PYTHON_APP_BAD_REPLY });
    const rid = randomUUID();
    let principal: string;
    try {
      principal = sidecar.signInternal({ rid, iat: now(), method: "POST", path: call.path, auth: SERVICE_AUTH, ...(call.ctx ? { ctx: call.ctx } : {}) });
    } catch {
      return resolve({ failed: 503, error: PYTHON_APP_UNAVAILABLE });
    }
    let settled = false;
    const settle = (reply: InternalReply) => {
      if (settled) return;
      settled = true;
      if (call.entry) inflight?.delete(rid);
      resolve(reply);
    };
    if (call.entry) inflight?.set(rid, { auth: call.entry.auth ?? SERVICE_AUTH, path: call.path, method: "POST", group: call.entry.group, vectorQuestion: call.entry.vectorQuestion });
    let timedOut = false;
    const broken = (): InternalReply => (timedOut ? { failed: 504, error: PYTHON_APP_TIMEOUT } : { failed: 502, error: PYTHON_APP_BAD_REPLY });
    const upstream = httpRequest({
      socketPath: sidecar.socketPath(), path: call.path + (call.search ?? ""), method: "POST", timeout: call.timeoutMs,
      headers: { host: "python-app", [PRINCIPAL_HEADER]: principal, "x-request-id": rid, "content-type": call.contentType ?? "application/json", "content-length": call.body.length },
    });
    upstream.on("timeout", () => { timedOut = true; upstream.destroy(); });
    const abort = () => {
      upstream.destroy();
      settle({ failed: 502, error: PYTHON_APP_BAD_REPLY });
    };
    call.signal?.addEventListener("abort", abort, { once: true });
    upstream.on("close", () => call.signal?.removeEventListener("abort", abort));
    upstream.on("error", (error: NodeJS.ErrnoException) => {
      if (timedOut) return settle({ failed: 504, error: PYTHON_APP_TIMEOUT });
      const unreachable = error.code === "ECONNREFUSED" || error.code === "ENOENT";
      settle(unreachable ? { failed: 503, error: PYTHON_APP_UNAVAILABLE } : { failed: 502, error: PYTHON_APP_BAD_REPLY });
    });
    upstream.on("response", (reply) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const tooLong = () => {
        settle({ failed: 502, error: PYTHON_APP_BAD_REPLY });
        reply.destroy();
        upstream.destroy();
      };
      if (Number(reply.headers["content-length"] ?? 0) > call.replyMax) return tooLong();
      reply.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > call.replyMax) return tooLong();
        chunks.push(chunk);
      });
      reply.on("error", () => settle(broken()));
      reply.on("close", () => settle(broken()));
      reply.on("end", () => {
        try {
          settle({ status: reply.statusCode ?? 502, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown });
        } catch {
          settle({ failed: 502, error: PYTHON_APP_BAD_REPLY });
        }
      });
    });
    upstream.end(call.body);
  });
}
