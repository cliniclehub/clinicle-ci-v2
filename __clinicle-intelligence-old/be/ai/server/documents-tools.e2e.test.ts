import { existsSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../../../devops/scripts/agent-app/control-omb.ts";

type ChatMessage = { role: string; content?: string | unknown[]; tool_call_id?: string };
type ChatRequest = { messages: ChatMessage[]; tools?: Array<{ function: { name: string } }> };

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const MIME = { pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
const b64 = (text: string) => Buffer.from(text).toString("base64");

/** The render role of the documents service, as A-3.4 has it, on a socket in a temp folder. */
async function stubDocumentsService() {
  const socket = join(mkdtempSync(join(tmpdir(), "omb-docs-e2e-")), "documents.sock");
  const seen: Array<{ path: string; body: Record<string, any> }> = [];
  const server: Server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}") as Record<string, any>;
    seen.push({ path: String(req.url), body });
    const preview = { name: "preview.pdf", mime: "application/pdf", base64: b64("%PDF-1.7 preview") };
    const answer = req.url === "/v1/design"
      ? { ok: true, kind: "presentation", file: { name: "clinic-hours.pptx", mime: MIME.pptx, base64: b64("pptx bytes") }, preview, pages: 1, problems: [], missing: [], review: [{ name: "1.png", mime: "image/png", base64: PNG }] }
      : { ok: true, kind: "document", file: { name: "clinic-letter.docx", mime: MIME.docx, base64: b64("docx bytes") }, preview, pages: 1, problems: [] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return { socket, seen, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

const STEPS: Array<[string, unknown]> = [
  ["plan_presentation", { title: "Clinic hours", slides: [{ title: "Hours", points: ["Open 8 to 4"] }] }],
  ["design_presentation", { title: "Clinic hours", slides: [{ html: "<div class='slide'><h1>Hours</h1><p>Open 8 to 4</p></div>" }] }],
  ["create_file", { kind: "document", spec: { title: "Clinic letter", sections: [{ paragraphs: ["Open 8 to 4."] }] } }],
];

it("makes a deck and a document in an Ask-level openai-compat turn with no approval card, the files landing on the reply; with the service down the chat still answers", async () => {
  const requests: ChatRequest[] = [];
  let steps = STEPS;
  const upstream = createServer(async (req, res) => {
    if (req.url === "/v1/models") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "fixture-model" }] })); return; }
    if (req.method !== "POST") { res.writeHead(404); res.end(); return; }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw) as ChatRequest;
    requests.push(request);
    const done = request.messages.filter((message) => message.role === "tool").length;
    const frame = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const step = steps[done];
    const tool = step && request.tools?.find((offered) => offered.function.name.endsWith(step[0]))?.function.name;
    if (!step || !tool) { res.end(frame({ content: "Here are your files." }, "stop") + "data: [DONE]\n\n"); return; }
    res.end(frame({ tool_calls: [{ index: 0, id: `call-${done}`, type: "function", function: { name: tool, arguments: JSON.stringify(step[1]) } }] }, "tool_calls") + "data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("fixture provider address missing");
  const service = await stubDocumentsService();
  const fixture = await launchVerificationServer();
  const control = (args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json() as any;
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  };
  const ask = async (name: string) => {
    const { bot } = await control(["new-bot", "--name", name]);
    await control(["set-model", "--bot", bot.id, "--instance", "openaiCompat", "--model", "fixture-model"]);
    await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" });
    await control(["send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "Make a deck and a letter about the clinic hours."]);
    const settled = await control(["wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "30"]);
    const { messages } = await api("GET", `/api/threads/${bot.activeTaskId}/messages`);
    return { status: settled.status as string, messages: messages as any[], threadId: bot.activeTaskId as string };
  };
  try {
    await api("PATCH", "/api/config", { openaiCompat: { key: "synthetic-fixture-key", url: `http://127.0.0.1:${address.port}/v1`, model: "fixture-model" }, documents: { socket: service.socket } });
    await api("POST", "/api/instances/openaiCompat/refresh-models", {});

    const made = await ask("Documents maker");
    expect(made.status, JSON.stringify(made.messages)).toBe("settled");
    expect(made.messages.some((message) => message.card)).toBe(false);
    expect(service.seen.map((call) => call.path)).toEqual(["/v1/design", "/v1/render"]);
    expect(service.seen[0]!.body).toMatchObject({ plan: [{ title: "Hours", points: ["Open 8 to 4"] }], limits: { maxSlides: 20, reviewImages: 4 } });
    const results = requests.at(-1)!.messages.filter((message) => message.role === "tool").map((message) => String(message.content));
    expect(results[0], JSON.stringify(results)).toContain('"ok":true');
    // This engine sees images (nativeImageInput) on a loopback endpoint, so the rendered slides come back after the text.
    expect(results[1]).toContain("The rendered slides follow; check them.");
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain(`data:image/png;base64,${PNG}`);
    expect(results[2]).toContain("clinic-letter.docx is attached to your reply when the turn ends");
    const reply = made.messages.find((message) => message.role === "bot" && message.text === "Here are your files.");
    expect(reply?.attachments).toEqual([
      { kind: "file", path: expect.stringMatching(/\.pptx$/), mime: MIME.pptx, name: "clinic-hours.pptx", preview: expect.stringMatching(/\.pdf$/) },
      { kind: "file", path: expect.stringMatching(/\.docx$/), mime: MIME.docx, name: "clinic-letter.docx", preview: expect.stringMatching(/\.pdf$/) },
    ]);
    for (const file of reply.attachments) for (const path of [file.path, file.preview]) expect(existsSync(path), path).toBe(true);
    // The chat's PDF preview and its Save read the rendition through the reply, named after the Office file.
    const rendition = await fetch(`${fixture.info.url}/api/threads/${made.threadId}/messages/${reply.id}/file`, {
      method: "POST", headers: { "content-type": "application/json", origin: fixture.info.url }, body: JSON.stringify({ path: reply.attachments[0].preview }),
    });
    expect(rendition.status).toBe(200);
    expect(rendition.headers.get("content-type")).toBe("application/pdf");
    expect(rendition.headers.get("content-disposition")).toContain("clinic-hours.pdf");
    expect(await rendition.text()).toBe("%PDF-1.7 preview");

    await service.close();
    steps = [STEPS[2]!];
    const down = await ask("Documents without a service");
    // A failed tool step ends the turn as failed, as for any tool; the model still answers, and nothing is parked.
    expect(down.status).toBe("failed");
    expect(down.messages.find((message) => message.tool?.name === "agents_create_file")?.tool).toMatchObject({ ok: false, output: expect.stringContaining("The documents service did not answer, so no file was made.") });
    expect(down.messages.some((message) => message.text === "Here are your files.")).toBe(true);
    expect(down.messages.flatMap((message) => message.attachments ?? [])).toEqual([]);
  } finally {
    await fixture.close();
    await service.close().catch(() => undefined);
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
}, 120_000);
