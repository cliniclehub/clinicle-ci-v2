import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DOCUMENT_MESSAGES, formatMessage } from "../../shared/documents.ts";
import { documentsSettings, serviceLimits, type DocumentsConfig } from "../documents-config.ts";
import { DocumentsCallError, type DesignAnswer, type DocumentsClient, type RenderAnswer, type RunAnswer } from "../documents/client.ts";
import { keepSource, sourceOf } from "../documents/sources.ts";
import type { DocumentTurnState } from "../documents/turn.ts";
import type { ParkedTurnAttachment } from "../host/turn-attachments.ts";
import type { Message } from "../store.ts";
import { createDocumentToolRoutes, type DocumentToolDeps } from "./documents-tools.ts";
import { PASS } from "./table.ts";

const MIME = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
};
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const b64 = (text: string | Buffer) => Buffer.from(text).toString("base64");
const file = (name: string, mime: string, body: string | Buffer = name) => ({ name, mime, base64: b64(body) });
const rendered = (name = "report.docx", mime = MIME.docx, more: Partial<RenderAnswer> = {}): RenderAnswer =>
  ({ ok: true, kind: "document", file: file(name, mime), preview: mime === MIME.pdf ? null : file("report.pdf", MIME.pdf), pages: 2, problems: [], ...more });
const designed = (more: Partial<DesignAnswer> = {}): DesignAnswer =>
  ({ ...rendered("clinic-deck.pptx", MIME.pptx), kind: "presentation", missing: [], review: [file("1.png", "image/png", PNG)], ...more });
const ran = (more: Partial<RunAnswer> = {}): RunAnswer => ({ exitCode: 0, timedOut: false, stdout: "done", stderr: "", outputs: [], skipped: [], ...more });
const message = (key: keyof typeof DOCUMENT_MESSAGES, params?: Record<string, string | number>) => formatMessage(DOCUMENT_MESSAGES[key], params);

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness(options: { config?: DocumentsConfig; ready?: boolean; sandbox?: boolean; owns?: boolean; live?: boolean; sees?: boolean; held?: () => number; since?: string; messages?: Message[]; recordFails?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "omb-doc-tools-"));
  dirs.push(root);
  const attachments = join(root, "attachments");
  mkdirSync(attachments);
  let config: DocumentsConfig = { socket: "/run/d.sock", sandboxSocket: "/run/s.sock", ...options.config };
  const service = {
    render: vi.fn<DocumentsClient["render"]>(async () => rendered()),
    design: vi.fn<DocumentsClient["design"]>(async () => designed()),
    check: vi.fn<DocumentsClient["check"]>(async ({ file: checked }) => ({ ok: true, kind: "document", preview: checked.mime === MIME.pdf ? null : file("out.pdf", MIME.pdf), pages: 1, problems: [] })),
    run: vi.fn<DocumentsClient["run"]>(async () => ran()),
    health: vi.fn<DocumentsClient["health"]>(async () => ({ ok: true })),
  };
  const parked = new Map<string, ParkedTurnAttachment[]>();
  const removed: string[] = [];
  const records: unknown[] = [];
  const state = { live: options.live ?? true, active: true, messages: options.messages ?? [] };
  let saves = 0;
  const deps: DocumentToolDeps = {
    settings: () => documentsSettings({ documents: config }),
    ready: () => options.ready ?? true,
    sandboxReady: () => options.sandbox ?? true,
    client: () => service,
    owns: () => options.owns ?? true,
    messages: () => state.messages,
    attachmentsDir: attachments,
    dataDir: root,
    seesImages: () => options.sees ?? false,
    ...(options.held ? { imagesHeld: options.held } : {}),
    liveTurn: () => (state.live ? "turn-1" : undefined),
    key: (threadId, turnId) => `${threadId}:${turnId}`,
    park: (key, attachment) => parked.set(key, [...parked.get(key) ?? [], attachment]),
    unpark: (key, path) => parked.set(key, (parked.get(key) ?? []).filter((attachment) => attachment.path !== path)),
    save: async (bytes, name, mime) => {
      if (name === "store-full.docx") throw Object.assign(new Error("full"), { status: 507 });
      if (name === "preview-fails.pdf") throw new Error("no space for the preview");
      const path = join(attachments, `${++saves}-${name}`);
      writeFileSync(path, bytes);
      return { path, name, mime, bytes: bytes.length };
    },
    remove: (path) => { removed.push(path); },
    restrictedSince: () => options.since,
    record: (entry) => { if (options.recordFails) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); records.push(entry); },
    example: (rtl) => (rtl ? '{"deck":"rtl"}' : '{"deck":"ltr"}'),
  };
  const routes = createDocumentToolRoutes(deps);
  const turn: { documents?: DocumentTurnState; generation?: string } = {};
  const call = async (path: string, body: unknown, signal?: AbortSignal) => {
    let answer: { status: number; body: Record<string, unknown> } | undefined;
    const outcome = await routes.internal({
      method: "POST", path: `/api/internal/documents/${path}`, res: {} as ServerResponse, botId: "bot-1", threadId: "t-1", turn, signal,
      json: ((_res: ServerResponse, status: number, sent: Record<string, unknown>) => { answer = { status, body: sent }; }) as never,
      readBody: async () => body,
      requireActive: () => { if (!state.active) throw Object.assign(new Error("turn ended"), { status: 401 }); },
    });
    expect(outcome).not.toBe(PASS);
    return answer!;
  };
  const result = async (path: string, body: unknown) => {
    const answer = await call(path, body);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return JSON.parse(String(answer.body.text)) as Record<string, unknown>;
  };
  const files = () => [...parked.values()].flat();
  return { service, deps, routes, call, result, files, removed, records, state, turn, attachments, root, configure: (next: DocumentsConfig) => { config = { ...config, ...next }; } };
}

const doc = (title = "Report", more: object = {}) => ({ kind: "document", spec: { title, sections: [] }, ...more });
const planBody = { title: "Clinic", slides: [{ title: "Hours", points: ["Open 8 to 4", "Closed Friday"] }, { title: "Team", points: ["Six nurses"] }] };
const deck = { title: "Clinic deck", slides: [{ html: "<div class='slide'>Hours</div>" }] };
const userGrant = (path: string): Message => ({ id: "m-1", role: "user", kind: "text", text: `Use this\n\n<attached-file path="${path}" name="brief.docx" />`, at: 0 }) as Message;
const botFile = (path: string, preview?: string): Message =>
  ({ id: "m-2", role: "bot", kind: "text", text: "", at: 0, attachments: [{ kind: "file", path, mime: MIME.docx, name: "old.docx", ...(preview ? { preview } : {}) }] }) as Message;

describe("the documents routes' checks", () => {
  it("passes paths that are not its own", async () => {
    const { routes } = harness();
    expect(await routes.internal({ method: "POST", path: "/api/internal/images/generate" } as never)).toBe(PASS);
  });

  it("refuses a conversation the bot does not own, a server not set up and a turn that is not running", async () => {
    expect(await harness({ owns: false }).call("create-file", doc())).toMatchObject({ status: 403, body: { code: "not_owner" } });
    expect(await harness({ ready: false }).call("create-file", doc())).toEqual({ status: 409, body: { code: "not_ready", error: message("notReady") } });
    expect(await harness({ live: false }).call("create-file", doc())).toEqual({ status: 409, body: { code: "no_turn", error: message("noTurn") } });
    expect(await harness({ sandbox: false }).call("run", { code: "print(1)", purpose: "x" })).toEqual({ status: 409, body: { code: "sandbox_off", error: message("sandboxOff") } });
  });

  it("refuses a bad kind, a template for a pdf and a template that is not a file of the conversation", async () => {
    const h = harness();
    expect(await h.call("create-file", doc("R", { kind: "spreadsheet" }))).toMatchObject({ status: 400, body: { code: "bad_input" } });
    expect(await h.call("create-file", doc("R", { kind: "pdf", template: "/x.docx" }))).toMatchObject({ status: 400, body: { code: "bad_input" } });
    const stray = join(h.attachments, "stray.docx");
    writeFileSync(stray, "x");
    expect(await h.call("create-file", doc("R", { template: stray }))).toEqual({ status: 404, body: { code: "not_in_thread", error: message("notInThread", { ref: stray }) } });
    expect(h.service.render).not.toHaveBeenCalled();
  });

  it("words its refusals with documents.messages keys, so an installation can reword them", async () => {
    expect(await harness({ owns: false }).call("create-file", doc())).toEqual({ status: 403, body: { code: "not_owner", error: message("notOwner") } });
    expect((await harness().call("create-file", doc("R", { kind: "pdf", template: "/x.docx" }))).body.error).toBe(message("templateForPdf", { tool: "create_file" }));
    const h = harness({ config: { maxSlides: 1, maxCodeChars: 1000, maxInputFiles: 0, messages: { tooManySlides: "Keep it to {count} slides." } } });
    expect((await h.call("design", { ...deck, slides: [...deck.slides, ...deck.slides] })).body.error).toBe("Keep it to 1 slides.");
    expect((await h.call("run", { code: "x".repeat(1001), purpose: "p" })).body.error).toBe(message("codeTooLong", { tool: "run_python", count: 1000 }));
    expect((await h.call("run", { code: "x", purpose: "p", inputs: ["/a.xlsx"] })).body.error).toBe(message("tooManyInputs", { tool: "run_python", count: 0 }));
    const big = harness({ config: { maxSlideChars: 1000, maxDeckChars: 10_000 } });
    expect((await big.call("design", { title: "D", slides: [{ html: "x".repeat(1001) }] })).body.error).toBe(message("slideTooLong", { tool: "design_presentation", count: 1000 }));
    expect((await big.call("design", { title: "D", slides: Array.from({ length: 11 }, () => ({ html: "x".repeat(1000) })) })).body.error).toBe(message("deckTooLong", { tool: "design_presentation", count: 10_000 }));
    expect((await harness().call("create-file", doc("R", { spec: { title: "R", sections: [{ image: { path: "upload:/a.txt" } }] } }))).body.error).toBe(message("notPicture", { tool: "create_file", ref: "/a.txt" }));
  });

  it("asks the permission of the person the turn acts for first, with the turn's generation (roles-and-access §B-3.8)", async () => {
    const h = harness();
    const asked: unknown[] = [];
    h.deps.toolRefusal = (capability, key) => { asked.push([capability, key]); return "Not for this person."; };
    h.turn.generation = "gen-1";
    expect(await createDocumentToolRoutes({ ...h.deps, owns: () => false }).internal({
      method: "POST", path: "/api/internal/documents/create-file", res: {} as ServerResponse, botId: "bot-1", threadId: "t-1", turn: h.turn,
      json: ((_res: ServerResponse, status: number, sent: unknown) => { asked.push([status, sent]); }) as never, readBody: async () => doc(), requireActive: () => undefined,
    })).toBeUndefined();
    expect(asked).toEqual([[{ threadId: "t-1", generation: "gen-1" }, "documents.create"], [403, { error: "Not for this person.", code: "permission_denied" }]]);
    expect(h.service.render).not.toHaveBeenCalled();
  });

  it("lets the turn-ended refusal through", async () => {
    const h = harness();
    h.state.active = false;
    await expect(h.call("create-file", doc())).rejects.toMatchObject({ status: 401 });
  });
});

describe("create_file", () => {
  it("sends the settings of this moment with the spec, parks the file with its PDF rendition and says it is attached", async () => {
    const h = harness();
    expect(await h.result("create-file", doc())).toEqual({ ok: true, name: "report.docx", pages: 2, note: message("attached", { name: "report.docx" }) });
    const limits = serviceLimits(h.deps.settings());
    expect(h.service.render).toHaveBeenCalledWith({ kind: "document", spec: { title: "Report", sections: [] }, assets: [], limits: limits.render, overrides: limits.overrides, userText: "" }, undefined);
    expect(h.files()).toEqual([{ kind: "file", path: expect.stringMatching(/report\.docx$/), mime: MIME.docx, name: "report.docx", preview: expect.stringMatching(/report\.pdf$/) }]);
    h.configure({ renderTimeoutMs: 60_000 });
    await h.result("create-file", doc("Other"));
    expect(h.service.render.mock.calls[1]![0].limits.timeoutMs).toBe(60_000);
  });

  it("sends what the person wrote in this conversation, newest first and cut to factCheckChars, for the fact check", async () => {
    const said = (id: string, text: string): Message => ({ id, role: "user", kind: "text", text, at: 0 }) as Message;
    const messages = [said("m-1", "Make a price list: cleaning 350"), { ...said("m-2", "Done: 999"), role: "bot" } as Message, said("m-3", "add whitening 1,500")];
    const h = harness({ messages, config: { factCheckChars: 30, outline: "offered" } });
    await h.result("create-file", doc());
    await h.result("design", deck);
    expect(h.service.render.mock.calls[0]![0].userText).toBe("add whitening 1,500\nMake a pri");
    expect(h.service.design.mock.calls[0]![0].userText).toBe("add whitening 1,500\nMake a pri");
  });

  it("sends after the person's words what tools returned and the bot's earlier replies, but not the documents tools' own results", async () => {
    const row = (id: string, fields: Partial<Message>): Message => ({ id, role: "bot", kind: "text", at: 0, ...fields }) as Message;
    const tool = (id: string, name: string, output: string) => row(id, { kind: "activity", tool: { name, ok: true, output } });
    const messages = [
      row("m-1", { role: "user", text: "what is on today?" }), tool("m-2", "calendar_list", "09:30 Sara, 0551234567"), row("m-3", { text: "Two visits: 09:30 and 14:15" }),
      row("m-4", { role: "user", text: "make a PDF of it" }), row("m-5", { text: "Making it: 999" }), tool("m-6", "create_file", "not in what the user gave: 777"),
      tool("m-7", "mcp__documents__get_file_spec", "{\"text\": \"888\"}"), tool("m-8", "run_python", "total 1234"),
    ];
    const h = harness({ messages, config: { outline: "offered" } });
    await h.result("create-file", doc());
    expect(h.service.render.mock.calls[0]![0].userText).toBe("make a PDF of it\nwhat is on today?\ntotal 1234\nTwo visits: 09:30 and 14:15\n09:30 Sara, 0551234567");
  });

  it("sends no text, so nothing is fact-checked, when factCheckChars is 0 or the person attached a file that may hold the figures", async () => {
    for (const h of [harness({ config: { factCheckChars: 0, outline: "offered" } }), harness({ messages: [userGrant("/x/brief.docx")], config: { outline: "offered" } })]) {
      await h.result("create-file", doc());
      await h.result("design", deck);
      expect(h.service.render.mock.calls[0]![0]).not.toHaveProperty("userText");
      expect(h.service.design.mock.calls[0]![0]).not.toHaveProperty("userText");
    }
  });

  it("parks a pdf without a preview, and a file whose preview could not be saved still lands", async () => {
    const h = harness();
    h.service.render.mockResolvedValueOnce(rendered("report.pdf", MIME.pdf));
    await h.result("create-file", doc("R", { kind: "pdf" }));
    h.service.render.mockResolvedValueOnce(rendered("preview-fails.docx"));
    await h.result("create-file", doc("Preview fails"));
    expect(h.files().map((attachment) => [attachment.mime, "preview" in attachment])).toEqual([[MIME.pdf, false], [MIME.docx, false]]);
  });

  it("uses up no render for an invalid spec and gives the model the service's sentences", async () => {
    const h = harness({ config: { maxRendersPerFile: 1 } });
    h.service.render.mockRejectedValueOnce(new DocumentsCallError("invalid_spec", ["sections: required"]));
    expect(await h.result("create-file", doc())).toEqual({ ok: false, errors: ["sections: required"], hint: message("invalidHint", { tool: "create_file" }) });
    expect((await h.result("create-file", doc())).ok).toBe(true);
    expect(h.files()).toHaveLength(1);
  });

  it("replaces the parked file on a repair, then lets the last file stand; another title is another file", async () => {
    const h = harness();
    h.service.render.mockResolvedValueOnce(rendered("report.docx", MIME.docx, { ok: false, problems: [{ code: "check.empty_document", text: "the document has no content" }] }));
    expect(await h.result("create-file", doc())).toMatchObject({ ok: false, problems: ["the document has no content"], hint: message("repairHint") });
    const first = h.files()[0]!;
    h.service.render.mockResolvedValueOnce(rendered("report.docx", MIME.docx, { ok: false, problems: [{ code: "check.empty_document", text: "still empty" }] }));
    expect(await h.result("create-file", doc(" report "))).toMatchObject({ ok: false, hint: message("finalHint") });
    expect(h.removed).toEqual([first.path, (first as { preview?: string }).preview]);
    expect(h.files()).toHaveLength(1);
    expect(await h.result("create-file", doc())).toEqual({ ok: false, error: message("renderCap", { count: 2 }), hint: message("finalHint") });
    expect(h.service.render).toHaveBeenCalledTimes(2);
    await h.result("create-file", doc("Another"));
    expect(h.files()).toHaveLength(2);
  });

  it("refuses a file too many, also when the calls run at once", async () => {
    const h = harness({ config: { maxFilesPerTurn: 2 } });
    const answers = await Promise.all(["A", "B", "C"].map((title) => h.call("create-file", doc(title))));
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 200, 429]);
    expect(answers.find((answer) => answer.status === 429)!.body).toEqual({ code: "cap", error: message("filesCap", { count: 2 }) });
    expect(h.files()).toHaveLength(2);
  });

  it.each([
    [new DocumentsCallError("service_failed"), 502, "service_failed", message("serviceFailed")],
    [new DocumentsCallError("timeout"), 504, "timeout", message("timeout", { seconds: 120 })],
    [new DocumentsCallError("too_large"), 413, "too_large", message("tooLarge", { mb: 50 })],
  ])("answers a failed call (%s) with the sentence for it, using up nothing", async (error, status, code, sentence) => {
    const h = harness({ config: { maxFilesPerTurn: 1 } });
    h.service.render.mockRejectedValueOnce(error);
    expect(await h.call("create-file", doc())).toEqual({ status, body: { code, error: sentence } });
    expect((await h.call("create-file", doc("Other"))).status).toBe(200);
  });

  it("refuses a service file over maxFileBytes and a full store", async () => {
    const h = harness({ config: { maxFileBytes: 1024 * 1024 } });
    h.service.render.mockResolvedValueOnce({ ...rendered(), file: file("report.docx", MIME.docx, Buffer.alloc(1024 * 1024 + 1)) });
    expect(await h.call("create-file", doc())).toEqual({ status: 413, body: { code: "too_large", error: message("tooLarge", { mb: 1 }) } });
    h.service.render.mockResolvedValueOnce(rendered("store-full.docx"));
    expect(await h.call("create-file", doc())).toEqual({ status: 507, body: { code: "store_full", error: message("storeFull") } });
    expect(h.files()).toEqual([]);
  });

  it("passes the turn's stop signal to the service, and parks nothing for a turn that ended meanwhile", async () => {
    const h = harness();
    const stop = new AbortController();
    h.service.render.mockImplementationOnce(async () => { h.state.live = false; return rendered(); });
    expect(await h.call("create-file", doc(), stop.signal)).toMatchObject({ status: 409, body: { code: "no_turn" } });
    expect(h.service.render.mock.calls[0]![1]).toBe(stop.signal);
    expect(h.files()).toEqual([]);
    expect(h.removed).toHaveLength(2);
  });

  it("reads a template and the pictures a spec names from the conversation's files", async () => {
    const h = harness();
    const template = join(h.attachments, "brief.docx");
    const logo = join(h.attachments, "logo.png");
    writeFileSync(template, "template bytes");
    writeFileSync(logo, PNG);
    h.state.messages = [userGrant(template), botFile(logo)];
    await h.result("create-file", doc("R", { template, spec: { title: "R", sections: [{ image: { path: `upload:${logo}` } }] } }));
    expect(h.service.render.mock.calls[0]![0]).toMatchObject({
      template: { name: "brief.docx", mime: MIME.docx, base64: b64("template bytes") },
      spec: { sections: [{ image: { path: "upload:a1" } }] },
      assets: [{ id: "a1", name: "logo.png", mime: "image/png", base64: PNG.toString("base64") }],
    });
  });

  it("refuses more conversation files than maxInputFiles in one call", async () => {
    const h = harness({ config: { maxInputFiles: 1 } });
    const spec = { title: "R", sections: [{ image: { path: "upload:/a.png" } }, { image: { path: "upload:/b.png" } }] };
    expect(await h.call("create-file", doc("R", { spec }))).toMatchObject({ status: 400, body: { code: "bad_input" } });
  });
});

describe("plan_presentation and design_presentation", () => {
  it("returns the plan's counts, its hint and the example deck in the plan's direction", async () => {
    const h = harness();
    expect(await h.result("plan", planBody)).toEqual({ ok: true, slides: 2, points: 3, hint: message("plannedHint"), example: '{"deck":"ltr"}', exampleNote: message("exampleNote") });
    expect((await h.result("plan", { title: "العيادة", slides: [{ title: "الساعات", points: ["٨ إلى ٤"] }] })).example).toBe('{"deck":"rtl"}');
    h.configure({ exampleInPlan: false });
    expect(await h.result("plan", planBody)).not.toHaveProperty("example");
    expect((await h.call("plan", { title: "x", slides: Array.from({ length: 21 }, () => ({ title: "s", points: [] })) })).status).toBe(400);
  });

  it("refuses the first design without a plan once, using up nothing, and then designs", async () => {
    const h = harness({ config: { maxDesignsPerTurn: 1 } });
    expect(await h.result("design", deck)).toEqual({ ok: false, error: message("noPlan"), hint: message("planHint") });
    expect(h.service.design).not.toHaveBeenCalled();
    expect((await h.result("design", deck)).ok).toBe(true);
    expect(h.service.design.mock.calls[0]![0]).not.toHaveProperty("plan");
  });

  it("never refuses when the outline is only offered", async () => {
    const h = harness({ config: { outline: "offered" } });
    expect((await h.result("design", deck)).ok).toBe(true);
  });

  it("sends the plan and the coverage settings, turns missing points into problems and stops after maxDesignsPerTurn", async () => {
    const h = harness({ config: { coverageWordsNeeded: 0.7 } });
    await h.result("plan", planBody);
    h.service.design.mockResolvedValueOnce(designed({ missing: [{ slide: 2, point: "Six nurses" }] }));
    expect(await h.result("design", deck)).toMatchObject({
      ok: false, name: "clinic-deck.pptx", slides: 2, problems: [message("missingPoint", { n: 2, point: "Six nurses" })], hint: message("designRepairHint"), review: message("noReviewNote"),
    });
    const sent = h.service.design.mock.calls[0]![0];
    expect(sent).toMatchObject({ deck: { title: "Clinic deck", slides: deck.slides }, plan: planBody.slides });
    expect(sent.limits.coverage.wordsNeeded).toBe(0.7);
    await h.result("design", deck);
    expect(await h.result("design", deck)).not.toHaveProperty("hint");
    expect(await h.result("design", deck)).toEqual({ ok: false, error: message("designCap", { count: 3 }), hint: message("finalHint") });
    expect(h.files()).toHaveLength(1);
  });

  it("refuses a deck over its slide and size limits", async () => {
    const h = harness({ config: { outline: "offered", maxSlides: 1, maxSlideChars: 1000 } });
    expect((await h.call("design", { ...deck, slides: [...deck.slides, ...deck.slides] })).status).toBe(400);
    expect((await h.call("design", { ...deck, slides: [{ html: "x".repeat(1001) }] })).status).toBe(400);
  });

  it("resolves an upload: picture in the slides and the CSS, and refuses one that is not in the conversation", async () => {
    const h = harness({ config: { outline: "offered" } });
    const photo = join(h.attachments, "photo.png");
    writeFileSync(photo, PNG);
    h.state.messages = [userGrant(photo)];
    await h.result("design", { ...deck, css: `.a{background:url(upload:${photo})}`, slides: [{ html: `<img src="upload:${photo}">` }] });
    expect(h.service.design.mock.calls[0]![0]).toMatchObject({ deck: { css: ".a{background:url(upload:a1)}", slides: [{ html: '<img src="upload:a1">' }] }, assets: [{ id: "a1", mime: "image/png" }] });
    expect(await h.call("design", { ...deck, slides: [{ html: '<img src="upload:/elsewhere.png">' }] })).toMatchObject({ status: 404, body: { code: "not_in_thread" } });
  });

  it("shows an engine that sees images at most maxReviewImages PNGs after the text, and drops what is not a PNG", async () => {
    const h = harness({ sees: true, config: { outline: "offered", maxReviewImages: 2 } });
    h.service.design.mockResolvedValueOnce(designed({ review: [file("1.png", "image/png", PNG), file("2.png", "image/png", "not a png"), file("3.png", "image/png", PNG), file("4.png", "image/png", PNG)] }));
    const answer = await h.call("design", deck);
    expect(answer.status).toBe(200);
    const content = answer.body.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    expect(content.map((part) => part.type)).toEqual(["text", "text", "image", "image"]);
    expect(JSON.parse(content[0]!.text!)).toMatchObject({ ok: true, review: message("reviewNote") });
    expect(content[1]!.text).toBe(message("review", { name: "clinic-deck.pptx" }));
    expect(content[2]).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
  });

  it("shows at most maxReviewImagesPerTurn images across a turn's designs, and then gives the note", async () => {
    const h = harness({ sees: true, config: { outline: "offered", maxReviewImagesPerTurn: 5 } });
    h.service.design.mockResolvedValue(designed({ review: Array.from({ length: 4 }, (_, n) => file(`${n}.png`, "image/png", PNG)) }));
    const images = async () => ((await h.call("design", deck)).body.content as Array<{ type: string }> | undefined)?.filter((part) => part.type === "image").length ?? 0;
    expect([await images(), await images()]).toEqual([4, 1]);
    const last = await h.call("design", deck);
    expect(last.body).not.toHaveProperty("content");
    expect(JSON.parse(String(last.body.text)).review).toBe(message("noReviewNote"));
  });

  it("counts the images the chat already holds this turn, the person's and screenshots, against maxReviewImagesPerTurn", async () => {
    let held = 1;
    const h = harness({ sees: true, held: () => held, config: { outline: "offered" } });
    h.service.design.mockResolvedValue(designed({ review: Array.from({ length: 4 }, (_, n) => file(`${n}.png`, "image/png", PNG)) }));
    const images = async () => ((await h.call("design", deck)).body.content as Array<{ type: string }> | undefined)?.filter((part) => part.type === "image").length ?? 0;
    expect(await images()).toBe(3);
    held = 4;
    expect(await images()).toBe(0);
  });

  it("gives a text-only engine the note instead of images", async () => {
    const h = harness({ config: { outline: "offered" } });
    const answer = await h.call("design", deck);
    expect(answer.body).not.toHaveProperty("content");
    expect(JSON.parse(String(answer.body.text)).review).toBe(message("noReviewNote"));
  });
});

describe("run_python", () => {
  const code = { code: "print(1)", purpose: "a report" };

  it("checks each output, parks it with its preview and reports the skipped ones", async () => {
    const h = harness();
    h.service.run.mockResolvedValueOnce(ran({
      outputs: [file("summary.xlsx", MIME.xlsx), file("letter.pdf", MIME.pdf)],
      skipped: [{ name: "chart.png", size: 10, problem: { code: "output.type", text: "not a docx, xlsx, pptx or pdf file" } }, { name: "big.docx", size: 9, problem: { code: "output.too_large", text: "larger than 50 MB" } }],
    }));
    expect(await h.result("run", code)).toEqual({
      ok: true, exitCode: 0, timedOut: false, stdout: "done", stderr: "",
      files: [{ name: "summary.xlsx", pages: 1 }, { name: "letter.pdf", pages: 1 }],
      skipped: [{ name: "chart.png", size: 10, note: message("notDelivered", { types: "docx, xlsx, pptx, pdf" }) }, { name: "big.docx", size: 9, note: "larger than 50 MB" }],
      note: message("attached", { name: "summary.xlsx, letter.pdf" }),
    });
    const limits = serviceLimits(h.deps.settings());
    expect(h.service.run).toHaveBeenCalledWith({ code: "print(1)", files: [], limits: limits.sandbox, overrides: limits.runOverrides }, undefined);
    expect(h.service.check.mock.calls[0]![0]).toEqual({ file: file("summary.xlsx", MIME.xlsx), limits: limits.render, overrides: limits.overrides });
    expect(h.files().map((attachment) => [attachment.mime, "preview" in attachment])).toEqual([[MIME.xlsx, true], [MIME.pdf, false]]);
  });

  it("names the delivered types of this installation when it skips a file of another type", async () => {
    const h = harness({ config: { sandboxOutputTypes: ["pdf"] } });
    h.service.run.mockResolvedValueOnce(ran({ skipped: [{ name: "summary.xlsx", size: 10, problem: { code: "output.type", text: "not a pdf file" } }] }));
    expect((await h.result("run", code)).skipped).toEqual([{ name: "summary.xlsx", size: 10, note: message("notDelivered", { types: "pdf" }) }]);
    expect(message("notDelivered", { types: "pdf" })).toBe("Only pdf files reach the user; put this inside one of them.");
  });

  it("gives the repair hint once, then the final hint, and no files on exit 0 the no-output hint", async () => {
    const h = harness();
    h.service.run.mockResolvedValueOnce(ran({ exitCode: 1, stderr: "NameError" }));
    expect(await h.result("run", code)).toMatchObject({ ok: false, exitCode: 1, hint: message("codeRepairHint") });
    h.service.run.mockResolvedValueOnce(ran({ exitCode: 1 }));
    expect(await h.result("run", code)).toMatchObject({ ok: false, hint: message("finalHint") });
    expect(await h.result("run", code)).toMatchObject({ ok: true, files: [], hint: message("noOutputHint") });
    expect(await h.call("run", code)).toEqual({ status: 429, body: { code: "cap", error: message("codeCap", { count: 3 }) } });
  });

  it("mounts the conversation's files as inputs and refuses one that is not", async () => {
    const h = harness();
    const data = join(h.attachments, "data.xlsx");
    writeFileSync(data, "cells");
    h.state.messages = [botFile(join(h.attachments, "other.docx"), data)];
    await h.result("run", { ...code, inputs: [data] });
    expect(h.service.run.mock.calls[0]![0].files).toEqual([{ name: "data.xlsx", mime: MIME.xlsx, base64: b64("cells") }]);
    expect(await h.call("run", { ...code, inputs: ["/etc/passwd"] })).toMatchObject({ status: 404, body: { code: "not_in_thread" } });
  });

  it("mounts each input under the name the model was shown, not the store's file name", async () => {
    const h = harness();
    const [upload, made, shown] = ["3f2a0c.xlsx", "9b1d77.docx", "c4e8aa.pdf"].map((name) => join(h.attachments, name));
    for (const path of [upload!, made!, shown!]) writeFileSync(path, "bytes");
    h.state.messages = [
      { id: "m-1", role: "user", kind: "text", text: `Use this\n\n<attached-file path="${upload}" name="brief.xlsx" />`, at: 0 } as Message,
      botFile(made!, shown),
    ];
    await h.result("run", { ...code, inputs: [upload, made, shown] });
    expect(h.service.run.mock.calls[0]![0].files.map((input) => input.name)).toEqual(["brief.xlsx", "old.docx", "old.pdf"]);
  });

  it("answers a full render queue with busy, not a failed service, so the model waits instead of retrying into it", async () => {
    const h = harness();
    h.service.render.mockRejectedValueOnce(new DocumentsCallError("busy"));
    expect(await h.call("create-file", { kind: "document", spec: { title: "Letter", sections: [{ paragraphs: ["Hello."] }] } }))
      .toEqual({ status: 429, body: { code: "busy", error: message("busy") } });
  });

  it("makes no file while the turn still waits on a teammate's reply, so none is built from figures that have not arrived", async () => {
    const h = harness();
    const sent = new Set(["node-1"]);
    (h.turn as { delegatedThisTurn?: Set<string> }).delegatedThisTurn = sent;
    h.deps.waiting = (botId, threadId, asked) => botId === "bot-1" && threadId === "t-1" && asked === sent;
    expect(await h.call("create-file", { kind: "document", spec: { title: "Letter", sections: [{ paragraphs: ["Hello."] }] } }))
      .toEqual({ status: 409, body: { code: "waiting", error: message("waiting") } });
    expect(h.service.render).not.toHaveBeenCalled();
  });

  it("answers a run the server's queue could not take with sandbox_busy, using up no run", async () => {
    const h = harness({ config: { maxCodeRunsPerTurn: 1 } });
    h.service.run.mockRejectedValueOnce(new DocumentsCallError("sandbox_busy"));
    expect(await h.call("run", code)).toEqual({ status: 429, body: { code: "sandbox_busy", error: message("sandboxBusy") } });
    expect((await h.call("run", code)).status).toBe(200);
  });

  it("refuses code over maxCodeChars", async () => {
    const h = harness({ config: { maxCodeChars: 1000 } });
    expect((await h.call("run", { ...code, code: "x".repeat(1001) })).status).toBe(400);
  });
});

describe("retention of files made from restricted clinic data", () => {
  it("records every published file with its preview: create_file, design and run outputs", async () => {
    const h = harness({ since: "2026-11-20T00:00:00.000Z", config: { outline: "offered" } });
    await h.result("create-file", doc());
    await h.result("design", deck);
    h.service.run.mockResolvedValueOnce(ran({ outputs: [file("out.docx", MIME.docx)] }));
    await h.result("run", { code: "x", purpose: "y" });
    expect(h.records).toEqual(h.files().map((attachment) => ({
      path: attachment.path, preview: (attachment as { preview?: string }).preview, threadId: "t-1", botId: "bot-1", since: "2026-11-20T00:00:00.000Z",
    })));
    expect(h.records).toHaveLength(3);
    expect(h.records.every((entry) => (entry as { preview?: string }).preview)).toBe(true);
  });

  it("delivers no file whose retention could not be recorded: it is removed, not parked", async () => {
    const h = harness({ since: "2026-11-20T00:00:00.000Z", recordFails: true });
    await expect(h.call("create-file", doc())).rejects.toThrow("ENOSPC");
    expect(h.files()).toEqual([]);
    expect(h.removed).toHaveLength(2);
    expect(h.removed.every((path) => path.startsWith(h.attachments))).toBe(true);
    expect(h.turn.documents?.parked.size ?? 0).toBe(0);
  });

  it("records nothing for a conversation without restricted data", async () => {
    const h = harness();
    await h.result("create-file", doc());
    expect(h.records).toEqual([]);
  });
});

describe("the source of a file the model made, and get_file_spec", () => {
  const source = (h: { root: string }, path: string) => JSON.parse(readFileSync(sourceOf(h.root, path), "utf8")) as Record<string, unknown>;
  const sent = (name: string, path: string): Message =>
    ({ id: `m-${path}`, role: "bot", kind: "text", text: "", at: 0, attachments: [{ kind: "file", path, mime: MIME.docx, name }] }) as Message;

  it("keeps the input of create_file and design_presentation as sent, owner-only, and removes it with the file it belongs to", async () => {
    const h = harness({ config: { outline: "offered" } });
    const picture = join(h.attachments, "a.png");
    const spec = { title: "Report", sections: [{ image: { path: `upload:${picture}` } }] };
    writeFileSync(picture, PNG);
    h.state.messages = [userGrant(picture)];
    h.service.render.mockResolvedValueOnce(rendered("report.docx", MIME.docx, { ok: false, problems: [{ code: "check.empty_document", text: "empty" }] }));
    await h.result("create-file", { kind: "document", spec });
    const first = h.files()[0]!;
    expect(source(h, first.path)).toEqual({ tool: "create_file", kind: "document", spec });
    expect(statSync(sourceOf(h.root, first.path)).mode & 0o777).toBe(0o600);
    expect(statSync(join(h.root, "documents", "sources")).mode & 0o777).toBe(0o700);
    await h.result("create-file", { kind: "document", spec: { title: "Report", sections: [] } });
    expect(existsSync(sourceOf(h.root, first.path))).toBe(false);
    expect(source(h, h.files()[0]!.path)).toEqual({ tool: "create_file", kind: "document", spec: { title: "Report", sections: [] } });
    await h.result("design", { ...deck, css: ".slide{}" });
    expect(source(h, h.files()[1]!.path)).toEqual({ tool: "design_presentation", title: "Clinic deck", css: ".slide{}", slides: deck.slides });
    h.service.run.mockResolvedValueOnce(ran({ outputs: [file("out.docx", MIME.docx)] }));
    await h.result("run", { code: "x", purpose: "y" });
    expect(existsSync(sourceOf(h.root, h.files()[2]!.path))).toBe(false);
  });

  it("returns the source of the newest file of that name in this conversation, this turn's files included", async () => {
    const h = harness();
    const [older, newer] = [join(h.attachments, "1-hours.docx"), join(h.attachments, "2-hours.docx")];
    for (const path of [older, newer]) writeFileSync(path, "docx");
    keepSource(h.root, older, { tool: "create_file", kind: "document", spec: { title: "Hours", sections: ["old"] } });
    keepSource(h.root, newer, { tool: "create_file", kind: "document", spec: { title: "Hours", sections: ["new"] } });
    h.state.messages = [sent("hours.docx", older), sent("other.docx", join(h.attachments, "x.docx")), sent("hours.docx", newer)];
    expect(await h.result("spec", { name: "hours.docx" })).toEqual({ ok: true, name: "hours.docx", tool: "create_file", kind: "document", spec: { title: "Hours", sections: ["new"] } });
    await h.result("create-file", doc());
    expect(await h.result("spec", { name: "report.docx" })).toEqual({ ok: true, name: "report.docx", tool: "create_file", kind: "document", spec: { title: "Report", sections: [] } });
  });

  it("finds a repaired file as the newest of its name in this turn, after another file of the same name", async () => {
    const h = harness();
    await h.result("create-file", doc());
    h.service.run.mockResolvedValueOnce(ran({ outputs: [file("report.docx", MIME.docx)] }));
    await h.result("run", { code: "x", purpose: "y" });
    await h.result("create-file", doc());
    expect(await h.result("spec", { name: "report.docx" })).toMatchObject({ ok: true, tool: "create_file" });
  });

  it("refuses a name it does not know, one only another conversation has, a path, and a file that is gone; it never reads a path it is given", async () => {
    const h = harness();
    const elsewhere = join(h.attachments, "9-secret.docx");
    writeFileSync(elsewhere, "docx");
    keepSource(h.root, elsewhere, { tool: "create_file", kind: "document", spec: { title: "Secret" } });
    const gone = join(h.attachments, "1-hours.docx");
    keepSource(h.root, gone, { tool: "create_file", kind: "document", spec: { title: "Hours" } });
    h.state.messages = [sent("hours.docx", gone)];
    for (const name of ["secret.docx", basename(elsewhere), elsewhere, "hours.docx"]) {
      expect(await h.result("spec", { name }), name).toEqual({ ok: false, error: message("noSpec", { name }) });
    }
    expect(await harness({ owns: false }).call("spec", { name: "hours.docx" })).toMatchObject({ status: 403, body: { code: "not_owner" } });
    expect(await harness({ live: false }).call("spec", { name: "hours.docx" })).toMatchObject({ status: 409, body: { code: "no_turn" } });
    expect(await h.call("spec", {})).toMatchObject({ status: 400, body: { code: "bad_input" } });
  });
});

describe("the admin health check", () => {
  it("reports both services, and an unreachable one within healthTimeoutMs", async () => {
    const h = harness();
    h.service.health.mockImplementation(async (role) => {
      if (role === "sandbox") throw new DocumentsCallError("timeout");
      return { ok: true, version: "1", ceilings: { concurrency: 1 }, themes: ["clinic"], fonts: ["Cairo"], checks: { selfCheck: [] } };
    });
    let answer: unknown;
    await h.routes.health({ method: "GET", path: "/api/documents/health", res: {} as ServerResponse, json: ((_res: ServerResponse, status: number, body: unknown) => { answer = { status, body }; }) as never } as never);
    expect(answer).toEqual({ status: 200, body: { reachable: true, sandboxReachable: false, version: "1", ceilings: { concurrency: 1 }, themes: ["clinic"], fonts: ["Cairo"], selfCheck: [], sandboxReason: "timeout" } });
    expect(h.service.health).toHaveBeenCalledWith("render", 5000);
  });

  it("reports the sandbox's own ceilings and self-check, which differ from the render role's", async () => {
    const h = harness();
    h.service.health.mockImplementation(async (role) => (role === "sandbox"
      ? { ok: true, role: "sandbox", version: "1", ceilings: { memoryBytes: 536_870_912, workBytes: 1024 }, checks: { selfCheck: ["a writable mount besides /work, /tmp, /dev/shm and /dev/mqueue: /srv"] } }
      : { ok: true, role: "render", version: "1", ceilings: { memoryBytes: 2_147_483_648 }, themes: [], fonts: [], checks: { selfCheck: [] } }));
    let answer: { body: Record<string, unknown> } | undefined;
    await h.routes.health({ method: "GET", path: "/api/documents/health", res: {} as ServerResponse, json: ((_res: ServerResponse, _status: number, body: Record<string, unknown>) => { answer = { body }; }) as never } as never);
    expect(answer!.body).toMatchObject({
      reachable: true, sandboxReachable: true, ceilings: { memoryBytes: 2_147_483_648 }, selfCheck: [],
      sandboxCeilings: { memoryBytes: 536_870_912, workBytes: 1024 }, sandboxSelfCheck: ["a writable mount besides /work, /tmp, /dev/shm and /dev/mqueue: /srv"],
    });
  });
});
