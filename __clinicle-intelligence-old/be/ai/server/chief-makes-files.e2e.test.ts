// The Chief of Staff's file flow end to end, with a scripted model and a stub documents service: it asks a teammate
// only for the data, then makes the file in the person's own conversation; and the teammate's restricted-data date
// carries to that file.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../../../devops/scripts/agent-app/control-omb.ts";
import { MAKE_FILES_YOURSELF } from "./chief-of-staff.ts";

type ChatRequest = { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function: { name: string } }> };
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const LOADED = new Date(Date.now() - 60_000).toISOString();

const listen = (server: Server, at: number | string) => new Promise<void>((resolve) => { if (typeof at === "string") server.listen(at, resolve); else server.listen(at, "127.0.0.1", resolve); });
const close = (server: Server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });

it("asks a teammate only for the data, makes the file in the person's conversation, and dates it by the teammate's restricted data", async () => {
  const requests: ChatRequest[] = [];
  let teammate = "";
  const upstream = createServer(async (req, res) => {
    if (req.url === "/v1/models") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "fixture-model" }] })); return; }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw || "{}") as ChatRequest;
    requests.push(request);
    const all = JSON.stringify(request.messages ?? []);
    const system = JSON.stringify((request.messages ?? []).filter((message) => message.role === "system"));
    const ran = (request.messages ?? []).some((message) => message.role === "tool");
    const tool = (name: string) => request.tools?.find((offered) => offered.function.name.endsWith(name))?.function.name;
    const frame = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const say = (content: string) => res.end(frame({ content }, "stop") + "data: [DONE]\n\n");
    const call = (name: string, args: unknown) => res.end(frame({ tool_calls: [{ index: 0, id: `call-${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls") + "data: [DONE]\n\n");
    // The server's own small calls take a whole JSON answer. Its router would hand the whole request to Records; a file
    // request must reach the Chief's own turn instead.
    if (!(request as { stream?: boolean }).stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: all.includes("Pick the specialist") ? '{"specialist":1}' : "{}" }, finish_reason: "stop" }] }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (!system.includes("their one point of contact")) return say("Visits today: 12.");
    if (all.includes("attached to your reply")) return say("Here is your report.");
    // Having asked, it tries to build the file at once from figures that have not arrived: the server refuses.
    if (ran && !all.includes("Visits today: 12.")) return all.includes("has not replied yet") ? say("I asked Records for the numbers.") : call(tool("create_file")!, { kind: "document", spec: { title: "Early", sections: [{ paragraphs: ["Visits today: 111."] }] } });
    if (all.includes("Visits today: 12.")) return call(tool("create_file")!, { kind: "document", spec: { title: "Visits", sections: [{ paragraphs: ["Visits today: 12."] }] } });
    return call(tool("coordinate_bots")!, { bot_ids: [teammate], message: "Reply with today's visit count as text." });
  });
  await listen(upstream, 0);
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("fixture provider address missing");
  const socket = join(mkdtempSync(join(tmpdir(), "omb-chief-files-")), "documents.sock");
  const service = createServer(async (req, res) => {
    for await (const _chunk of req) { /* the spec is not needed */ }
    const file = (name: string, mime: string) => ({ name, mime, base64: Buffer.from(name).toString("base64") });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, kind: "document", file: file("visits.docx", DOCX), preview: file("preview.pdf", "application/pdf"), pages: 1, problems: [] }));
  });
  await listen(service, socket);
  const fixture = await launchVerificationServer();
  const control = (args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json() as any;
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  };
  try {
    await api("PATCH", "/api/config", { openaiCompat: { key: "synthetic-fixture-key", url: `http://127.0.0.1:${address.port}/v1`, model: "fixture-model" }, documents: { socket } });
    await api("POST", "/api/instances/openaiCompat/refresh-models", {});
    const make = async (name: string) => {
      const { bot } = await control(["new-bot", "--name", name]);
      await control(["set-model", "--bot", bot.id, "--instance", "openaiCompat", "--model", "fixture-model"]);
      return bot;
    };
    const records = await make("Records");
    const chief = await make("Atlas");
    teammate = records.id;
    await api("PATCH", `/api/bots/${records.id}`, { description: "Keeps the clinic visit counts and the report of today's visits." });
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, acknowledgePeerScope: true });
    // The teammate holds restricted data: the marker a SQL Server load of a restricted table leaves on its sheet.
    mkdirSync(join(fixture.info.dataDir, "bots", records.id), { recursive: true });
    writeFileSync(join(fixture.info.dataDir, "bots", records.id, "sheet.json"), JSON.stringify({ restrictedSince: LOADED }));

    await control(["send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Make me a PDF report of today's visits."]);
    let reply: any;
    await expect.poll(async () => {
      const { messages } = await api("GET", `/api/threads/${chief.activeTaskId}/messages`);
      reply = messages.find((message: any) => message.text === "Here is your report.");
      return Boolean(reply);
    }, { timeout: 60_000, interval: 500 }).toBe(true);

    expect(JSON.stringify(requests.find((request) => JSON.stringify(request.messages ?? []).includes("their one point of contact"))!.messages)).toContain(JSON.stringify(MAKE_FILES_YOURSELF).slice(1, -1));
    // Records was asked by the Chief's own turn, for the data only: not handed the person's request by the router.
    const asked = (await api("GET", `/api/threads/${chief.activeTaskId}/messages`)).messages.filter((message: any) => message.tool?.name === "agents_coordinate_bots");
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(requests)).toContain("has not replied yet");
    // Records reads the person's own words in the hand-off, so on a file request it is not offered the file tools at all.
    const theirs = requests.filter((request) => request.tools?.length && !JSON.stringify(request.messages).includes("their one point of contact"));
    expect(theirs.length).toBeGreaterThan(0);
    expect(theirs.flatMap((request) => request.tools!.map((offered) => offered.function.name)).filter((name) => /create_file|design_presentation/.test(name))).toEqual([]);
    expect(reply.attachments).toEqual([expect.objectContaining({ kind: "file", name: "visits.docx" })]);
    const retention = JSON.parse(readFileSync(join(fixture.info.dataDir, "documents", "retention.json"), "utf8"));
    expect(retention.entries).toEqual([expect.objectContaining({ botId: chief.id, threadId: chief.activeTaskId, since: LOADED })]);
  } finally {
    await fixture.close();
    await close(service);
    await close(upstream);
  }
}, 120_000);
