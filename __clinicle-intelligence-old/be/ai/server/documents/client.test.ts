import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { documentsSettings, serviceLimits } from "../documents-config.ts";
import { createDocumentsClient, createRunQueue, DocumentsCallError, responseBound } from "./client.ts";

const limits = serviceLimits(documentsSettings({}));
const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }))); });

async function stub(handle: (body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void) {
  const socket = join(mkdtempSync(join(tmpdir(), "omb-docs-")), "s.sock");
  const seen: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    seen.push({ path: String(req.url), body });
    handle(body, req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return { socket, seen };
}
const answer = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const failure = (call: Promise<unknown>) => call.then(() => { throw new Error("the call succeeded"); }, (error: unknown) => error as DocumentsCallError);
const render = { kind: "document", spec: { title: "T" }, limits: limits.render, overrides: limits.overrides };
const FILE = { name: "report.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", base64: "ZG9jeA==" };
const RENDERED = { ok: true, kind: "document", file: FILE, preview: null, pages: 1, problems: [] };
const RAN = { exitCode: 0, timedOut: false, stdout: "", stderr: "", outputs: [], skipped: [] };
const run = (queueMs = limits.sandbox.queueMs, timeoutMs = limits.sandbox.timeoutMs) => ({ code: "print(1)", files: [], limits: { ...limits.sandbox, queueMs, timeoutMs }, overrides: limits.runOverrides });
const client = (socket: string, more: Partial<Parameters<typeof createDocumentsClient>[0]> = {}) =>
  createDocumentsClient({ socket, sandboxSocket: socket, maxResponseBytes: responseBound(documentsSettings({})), queue: createRunQueue(), ...more });

describe("the documents client", () => {
  it("posts JSON over the Unix socket and returns the answer", async () => {
    const service = await stub((_body, _req, res) => answer(res, 200, RENDERED));
    expect(await client(service.socket).render(render)).toEqual(RENDERED);
    expect(service.seen).toEqual([{ path: "/v1/render", body: render }]);
  });

  it.each([
    [422, { error: "invalid_spec", message: "", errors: ["title: required"] }, "invalid_spec", ["title: required"]],
    [413, { error: "too_large", message: "" }, "too_large", []],
    [504, { error: "timeout", message: "" }, "timeout", []],
    [500, { error: "engine_failed", message: "crashed" }, "service_failed", []],
    [503, { error: "busy", message: "" }, "busy", []],
    [400, { error: "bad_request", message: "a Node bug" }, "service_failed", []],
    [415, { error: "unsupported_type", message: "" }, "service_failed", []],
  ])("maps a %i to %s", async (status, body, code, errors) => {
    const service = await stub((_body, _req, res) => answer(res, status, body));
    expect(await failure(client(service.socket).render(render))).toMatchObject({ code, errors });
  });

  it("calls an unreachable service, an answer that is not JSON and one over the read bound a failed service", async () => {
    expect(await failure(client(join(tmpdir(), "omb-no-such.sock")).render(render))).toMatchObject({ code: "service_failed" });
    const text = await stub((_body, _req, res) => { res.writeHead(200); res.end("<html>"); });
    expect(await failure(client(text.socket).render(render))).toMatchObject({ code: "service_failed" });
    const big = await stub((_body, _req, res) => answer(res, 200, { pad: "x".repeat(4096) }));
    expect(await failure(client(big.socket, { maxResponseBytes: 1024 }).render(render))).toMatchObject({ code: "service_failed" });
  });

  it("calls a 200 answer without the fields its route promises a failed service, never handing it on", async () => {
    const design = { deck: { title: "T", slides: [] }, limits: limits.design, overrides: limits.overrides };
    const cases: Array<[unknown, (one: ReturnType<typeof client>) => Promise<unknown>]> = [
      [{ ok: true, kind: "document", pages: 1, problems: [] }, (one) => one.render(render)],
      [{ ...RENDERED, file: { name: "x" } }, (one) => one.render(render)],
      [{ ...RENDERED, kind: "presentation", review: [] }, (one) => one.design(design)],
      [{ ok: true, kind: "document", preview: null, problems: [] }, (one) => one.check({ file: FILE, limits: limits.render, overrides: limits.overrides })],
      [{ ...RAN, skipped: undefined }, (one) => one.run(run())],
      [{ ...RAN, outputs: [{ name: "a.docx" }] }, (one) => one.run(run())],
    ];
    for (const [body, send] of cases) {
      const service = await stub((_body, _req, res) => answer(res, 200, body));
      expect(await failure(send(client(service.socket))), JSON.stringify(body)).toMatchObject({ code: "service_failed" });
    }
  });

  it("bounds the read by the largest answer the settings allow", () => {
    const settings = documentsSettings({});
    expect(responseBound(settings)).toBe(Math.ceil(settings.maxFileBytes * 11 * 4 / 3) + 1024 * 1024 + Math.ceil(4 * 1_572_864 * 4 / 3));
  });

  it("gives up after the call's timeout, its queue wait and five seconds", async () => {
    const service = await stub(() => undefined);
    const started = Date.now();
    const slow = { ...render, limits: { ...limits.render, timeoutMs: 100, queueMs: 0 } };
    expect(await failure(client(service.socket, { graceMs: 50 }).render(slow))).toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("aborts the request when the turn stops", async () => {
    let closed = false;
    const service = await stub((_body, req) => { req.socket.on("close", () => { closed = true; }); });
    const stop = new AbortController();
    const call = failure(client(service.socket).render(render, stop.signal));
    await expect.poll(() => service.seen.length).toBe(1);
    stop.abort(new Error("stopped"));
    expect((await call).message).toBe("stopped");
    await expect.poll(() => closed).toBe(true);
  });

  it("reads health within its own timeout", async () => {
    const service = await stub((_body, _req, res) => answer(res, 200, { ok: true, role: "render", version: "1" }));
    expect(await client(service.socket).health("render", 1000)).toEqual({ ok: true, role: "render", version: "1" });
    const silent = await stub(() => undefined);
    expect(await failure(client(silent.socket).health("sandbox", 100))).toMatchObject({ code: "timeout" });
  });
});

describe("one code run at a time on this server (S-6.1)", () => {
  it("sends a second run only once the first has answered, and refuses one that waited past queueMs", async () => {
    const pending: ServerResponse[] = [];
    const service = await stub((_body, _req, res) => { pending.push(res); });
    const queue = createRunQueue();
    const first = client(service.socket, { queue }).run(run());
    const second = client(service.socket, { queue }).run(run());
    await expect.poll(() => service.seen.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(service.seen).toHaveLength(1);
    answer(pending.shift()!, 200, { ...RAN, n: 1 });
    expect(await first).toMatchObject({ n: 1 });
    await expect.poll(() => service.seen.length).toBe(2);
    const third = failure(client(service.socket, { queue }).run(run(50)));
    expect(await third).toMatchObject({ code: "sandbox_busy" });
    answer(pending.shift()!, 200, { ...RAN, n: 2 });
    expect(await second).toMatchObject({ n: 2 });
    expect(service.seen).toHaveLength(2);
  });

  it("keeps the run's place after a stopped turn until the service has surely ended its code", async () => {
    const service = await stub(() => undefined);
    const queue = createRunQueue();
    const stop = new AbortController();
    const stopped = failure(client(service.socket, { queue, graceMs: 0 }).run(run(0, 5000), stop.signal));
    await expect.poll(() => service.seen.length).toBe(1);
    stop.abort(new Error("stopped"));
    await stopped;
    expect(await failure(client(service.socket, { queue }).run(run(50)))).toMatchObject({ code: "sandbox_busy" });
    expect(service.seen).toHaveLength(1);
  });

  it("frees the place at once when the run failed before any code could start", async () => {
    const queue = createRunQueue();
    const missing = join(tmpdir(), "omb-no-such.sock");
    expect(await failure(client(missing, { queue }).run(run()))).toMatchObject({ code: "service_failed" });
    const service = await stub((_body, _req, res) => answer(res, 200, RAN));
    expect(await client(service.socket, { queue }).run(run(0))).toEqual(RAN);
  });
});

it("is a DocumentsCallError with the route's code", () => {
  expect(new DocumentsCallError("timeout")).toMatchObject({ code: "timeout", errors: [] });
});
