// The documents tools' internal routes (B-3.4): create_file, plan_presentation, design_presentation, get_file_spec and
// run_python, called by a live turn's agents capability. Files are parked on the turn and land on its reply when it
// settles; a repair replaces its earlier version. Every sentence of their own the model reads is a `documents.messages`
// key (B-3.5); an input the schema refuses is answered with the schema's own issues.
import { existsSync } from "node:fs";
import { basename, extname } from "node:path";
import type { ServerResponse } from "node:http";
import { z } from "zod";

import { DOCUMENT_KINDS, type DocumentMessageKey } from "../../shared/documents.ts";
import { IMAGE_MAX_BYTES } from "../../shared/upload-limits.ts";
import type { SavedFile } from "../attachments.ts";
import { documentMessage, serviceLimits, type DocumentsSettings } from "../documents-config.ts";
import { createDocumentsClient, DocumentsCallError, responseBound, type DocumentsClient, type ServiceFile } from "../documents/client.ts";
import type { RetentionEntry } from "../documents/retention.ts";
import { keepSource, readSource, removeSource } from "../documents/sources.ts";
import { release, reserve, slotOf, turnState, type DocumentTurnState } from "../documents/turn.ts";
import type { json } from "../harness/http.ts";
import type { ParkedTurnAttachment } from "../host/turn-attachments.ts";
import { messageAttachmentName, openMessageFile } from "../message-file.ts";
import type { ToolRefusal } from "../permissions/tool-words.ts";
import type { Message } from "../store.ts";
import { PASS } from "./table.ts";

export interface DocumentToolDeps {
  settings: () => DocumentsSettings;
  /** Readiness and the bot's own switch, checked here although the proxy lists the tools only when they hold. */
  ready: (botId: string) => boolean;
  sandboxReady: (botId: string) => boolean;
  client?: (settings: DocumentsSettings) => DocumentsClient;
  owns: (botId: string, threadId: string) => boolean;
  messages: (threadId: string) => readonly Message[];
  attachmentsDir: string;
  /** Where each file's source is kept (`documents/sources.ts`). */
  dataDir: string;
  /** The bot's engine takes images in a tool result (`nativeImageInput`). */
  seesImages: (botId: string) => boolean;
  /** Images the turn's chat already holds, where its driver reports them (`SendTurnInput.noteImages`), review images included. */
  imagesHeld?: (threadId: string) => number;
  liveTurn: (threadId: string) => string | undefined;
  key: (threadId: string, turnId: string) => string;
  park: (key: string, file: ParkedTurnAttachment) => void;
  unpark: (key: string, path: string) => void;
  save: (bytes: Buffer, name: string, mime: string) => Promise<SavedFile>;
  remove: (path: string) => void;
  restrictedSince: (botId: string, threadId: string) => string | undefined;
  record: (entry: RetentionEntry) => void;
  /** The example deck of the presentations skill, as text. */
  example: (rtl: boolean) => string | undefined;
  /** documents.create for the person the turn acts for (roles-and-access §B-3.8), asked first; null lets it run. */
  toolRefusal?: ToolRefusal;
  /** A teammate asked in this same turn (`asked`) has not replied, and a file made now would be built without it. */
  waiting?(botId: string, threadId: string, asked: ReadonlySet<string> | undefined): boolean;
}

export interface DocumentRouteContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: typeof json;
  readBody: () => Promise<unknown>;
  botId: string;
  threadId: string;
  turn: { documents?: DocumentTurnState; generation?: string; delegatedThisTurn?: ReadonlySet<string> };
  requireActive: () => void;
  signal?: AbortSignal;
}

type Outcome = { status: number; body: { text: string } | { content: unknown[] } | { error: string; code: string } };
type Code = "permission_denied" | "bad_input" | "not_owner" | "not_in_thread" | "not_ready" | "sandbox_off" | "no_turn" | "waiting" | "too_large" | "cap" | "sandbox_busy" | "busy" | "service_failed" | "timeout" | "store_full";

/** A refusal the model reads; thrown from the helpers and answered by `refusal`. */
class Refusal extends Error {
  readonly status: number;
  readonly code: Code;
  constructor(status: number, code: Code, sentence: string) {
    super(sentence);
    this.status = status;
    this.code = code;
  }
}

const MIB = 1024 * 1024;
const PDF = "application/pdf";
const PNG_MAGIC = Buffer.from("89504e470d0a1a0a", "hex");
/** The service's asset allow-list (S-8). */
const PICTURES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml" };
const UPLOAD = /upload:([^\s"'()<>]+)/g;
const ARABIC = /[؀-ۿ]/;
const ATTACHED = /<attached-(?:image|file)[\t ]+path=/;
const ROUTES = { "create-file": "create_file", plan: "plan_presentation", design: "design_presentation", spec: "get_file_spec", run: "run_python" } as const;

const createSchema = z.object({ kind: z.enum(DOCUMENT_KINDS), spec: z.record(z.string(), z.unknown()), template: z.string().min(1).max(4096).optional() });
const planSchema = z.object({ title: z.string(), slides: z.array(z.object({ title: z.string(), points: z.array(z.string()) })).min(1) });
const designSchema = z.object({
  title: z.string().trim().min(1), direction: z.enum(["ltr", "rtl"]).optional(), css: z.string().optional(),
  slides: z.array(z.object({ html: z.string(), notes: z.string().optional() })).min(1),
});
const specSchema = z.object({ name: z.string().trim().min(1).max(512) });
const runSchema = z.object({ code: z.string().min(1), purpose: z.string(), inputs: z.array(z.string().min(1).max(4096)).optional() });

const text = (fields: object): Outcome => ({ status: 200, body: { text: JSON.stringify(fields) } });

function parsed<T>(schema: z.ZodType<T>, raw: unknown, tool: string): T {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  throw new Refusal(400, "bad_input", `${tool}: ${result.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}`);
}

/** The documents tools whose results hold the model's own figures (its spec, the fact check's findings), not given ones. */
const OWN_RESULTS = new Set<string>([ROUTES["create-file"], ROUTES.plan, ROUTES.design, ROUTES.spec]);

/** What the person wrote in the conversation, newest first, then what tools returned (connectors, run_python) and the
 * bot's replies before the person's last message, newest first, cut to `chars`, for the fact check (A-3.4 `userText`);
 * none when the check is off, or when they attached a file, whose figures the service does not see. */
function userText(messages: readonly Message[], chars: number): { userText?: string } {
  const said = messages.filter((message) => message.role === "user" && message.kind === "text").map((message) => message.text ?? "");
  if (chars === 0 || said.some((text) => ATTACHED.test(text))) return {};
  const asked = messages.findLastIndex((message) => message.role === "user" && message.kind === "text");
  const seen = messages.flatMap((message, at) => {
    if (message.role !== "bot") return [];
    if (message.kind === "activity") return message.tool?.output && !OWN_RESULTS.has(message.tool.name.split("__").at(-1)!) ? [message.tool.output] : [];
    return message.kind === "text" && at < asked ? [message.text ?? ""] : [];
  });
  return { userText: [...said.reverse(), ...seen.reverse()].join("\n").slice(0, chars) };
}

/** The name a message shows for a ref it grants, by the message file route's two rules (`routes/threads.ts`): a person's
 * attached-file tag, or a file a bot reply carries, its PDF rendition included (as `<stem>.pdf`); null when none does. */
function granted(messages: readonly Message[], ref: string): string | null {
  for (const message of messages) {
    if (message.role === "user") {
      const name = message.kind === "text" ? messageAttachmentName(message.text ?? "", ref) : null;
      if (name !== null) return name;
      continue;
    }
    for (const attachment of message.attachments ?? []) {
      if (attachment.path === ref) return ("name" in attachment && attachment.name) || basename(ref);
      if (attachment.kind === "file" && attachment.preview === ref) return `${basename(attachment.name, extname(attachment.name))}.pdf`;
    }
  }
  return null;
}

export function createDocumentToolRoutes(deps: DocumentToolDeps) {
  const clientFor = deps.client ?? ((settings: DocumentsSettings) => createDocumentsClient({ socket: settings.socket, sandboxSocket: settings.sandboxSocket, maxResponseBytes: responseBound(settings) }));

  async function handle(route: keyof typeof ROUTES, ctx: DocumentRouteContext): Promise<Outcome> {
    const settings = deps.settings();
    const say = (key: DocumentMessageKey, params?: Record<string, string | number>) => documentMessage(settings, key, params);
    const tool = ROUTES[route];
    const limits = serviceLimits(settings);
    const client = clientFor(settings);
    const { botId, threadId, signal } = ctx;

    const refusal = (error: unknown, seconds: number): Outcome => {
      const failed = error instanceof DocumentsCallError
        ? { invalid_spec: null, too_large: new Refusal(413, "too_large", say("tooLarge", { mb: settings.maxFileBytes / MIB })),
          timeout: new Refusal(504, "timeout", say("timeout", { seconds })), sandbox_busy: new Refusal(429, "sandbox_busy", say("sandboxBusy")),
          busy: new Refusal(429, "busy", say("busy")),
          service_failed: new Refusal(502, "service_failed", say("serviceFailed")) }[error.code]
        : (error as { status?: unknown } | null)?.status === 507 && !(error instanceof Refusal) ? new Refusal(507, "store_full", say("storeFull")) : error;
      if (failed === null) return text({ ok: false, errors: (error as DocumentsCallError).errors, hint: say("invalidHint", { tool }) });
      if (failed instanceof Refusal) return { status: failed.status, body: { error: failed.message, code: failed.code } };
      throw failed;
    };

    const denied = deps.toolRefusal?.({ threadId, generation: ctx.turn.generation }, "documents.create");
    if (denied) throw new Refusal(403, "permission_denied", denied);
    if (!deps.owns(botId, threadId)) throw new Refusal(403, "not_owner", say("notOwner"));
    if (route === "run" ? !deps.sandboxReady(botId) : !deps.ready(botId)) throw route === "run" ? new Refusal(409, "sandbox_off", say("sandboxOff")) : new Refusal(409, "not_ready", say("notReady"));
    if ((route === "create-file" || route === "design" || route === "run") && deps.waiting?.(botId, threadId, ctx.turn.delegatedThisTurn)) throw new Refusal(409, "waiting", say("waiting"));
    const raw = await ctx.readBody();
    const state = turnState(ctx.turn);

    if (route === "plan") {
      const plan = parsed(planSchema, raw, tool);
      if (plan.slides.length > settings.maxSlides) throw new Refusal(400, "bad_input", say("tooManySlides", { tool, count: settings.maxSlides }));
      state.plan = plan;
      const words = [plan.title, ...plan.slides.flatMap((slide) => [slide.title, ...slide.points])].join(" ");
      const example = settings.exampleInPlan ? deps.example(ARABIC.test(words)) : undefined;
      return text({ ok: true, slides: plan.slides.length, points: plan.slides.reduce((total, slide) => total + slide.points.length, 0), hint: say("plannedHint"),
        ...(example ? { example, exampleNote: say("exampleNote") } : {}) });
    }

    const turnId = deps.liveTurn(threadId);
    if (!turnId) throw new Refusal(409, "no_turn", say("noTurn"));
    const key = deps.key(threadId, turnId);

    /** The file under the name the conversation shows it by, which the model also sees (run_python's /work/in/<name>);
     * the store's own name when that one has another extension. */
    const threadFile = async (ref: string): Promise<ServiceFile> => {
      const shown = granted(deps.messages(threadId), ref);
      if (shown === null) throw new Refusal(404, "not_in_thread", say("notInThread", { ref }));
      let opened;
      try {
        opened = await openMessageFile(ref, [deps.attachmentsDir], settings.maxFileBytes);
      } catch (error) {
        throw (error as { status?: unknown }).status === 413 ? new Refusal(413, "too_large", say("tooLarge", { mb: settings.maxFileBytes / MIB })) : new Refusal(404, "not_in_thread", say("notInThread", { ref }));
      }
      try {
        const name = shown && extname(shown).toLowerCase() === extname(opened.name).toLowerCase() ? shown : opened.name;
        return { name, mime: opened.mime, base64: (await opened.handle.readFile()).toString("base64") };
      } finally {
        await opened.handle.close().catch(() => undefined);
      }
    };
    const refs = (count: number) => { if (count > settings.maxInputFiles) throw new Refusal(400, "bad_input", say("tooManyInputs", { tool, count: settings.maxInputFiles })); };
    /** Each `upload:<ref>` becomes `upload:<id>` of an asset the service writes beside the job. */
    const assetsOf = async (found: string[], others: number) => {
      const unique = [...new Set(found)];
      refs(unique.length + others);
      const ids = new Map(unique.map((ref, index) => [ref, `a${index + 1}`]));
      const assets = [];
      for (const ref of unique) {
        const mime = PICTURES[extname(ref).toLowerCase()];
        if (!mime) throw new Refusal(400, "bad_input", say("notPicture", { tool, ref }));
        assets.push({ id: ids.get(ref)!, ...await threadFile(ref), mime });
      }
      return { assets, rewrite: (value: string) => value.replace(UPLOAD, (whole, ref: string) => (ids.has(ref) ? `upload:${ids.get(ref)}` : whole)) };
    };

    const decode = (file: ServiceFile) => {
      const bytes = Buffer.from(file.base64, "base64");
      if (bytes.length > settings.maxFileBytes) throw new Refusal(413, "too_large", say("tooLarge", { mb: settings.maxFileBytes / MIB }));
      return bytes;
    };
    /** Saves the file and its PDF rendition, replaces the slot's earlier file, and parks it on the turn with the model's
     * input it was made from, if any (`source`). */
    const publish = async (slot: string, file: ServiceFile, preview: ServiceFile | null, source?: Record<string, unknown>): Promise<string> => {
      const saved = await deps.save(decode(file), file.name, file.mime);
      let shown: string | undefined;
      if (preview && file.mime !== PDF) {
        try { shown = (await deps.save(decode(preview), `${basename(saved.name, extname(saved.name))}.pdf`, PDF)).path; } catch { /* the file is still offered for download */ }
      }
      try {
        ctx.requireActive();
        if (deps.liveTurn(threadId) !== turnId) throw new Refusal(409, "no_turn", say("noTurn"));
      } catch (error) {
        deps.remove(saved.path);
        if (shown) deps.remove(shown);
        throw error;
      }
      // Recorded before it is parked: a file made from restricted data is never delivered without its retention entry.
      try {
        const since = deps.restrictedSince(botId, threadId);
        if (since) deps.record({ path: saved.path, ...(shown ? { preview: shown } : {}), threadId, botId, since });
      } catch (error) {
        deps.remove(saved.path);
        if (shown) deps.remove(shown);
        throw error;
      }
      const earlier = state.parked.get(slot);
      if (earlier) {
        deps.unpark(key, earlier.path);
        deps.remove(earlier.path);
        if (earlier.preview) deps.remove(earlier.preview);
        removeSource(deps.dataDir, earlier.path);
      }
      deps.park(key, { kind: "file", path: saved.path, mime: saved.mime, name: saved.name, ...(shown ? { preview: shown } : {}) });
      state.parked.delete(slot); // a repair moves its file to the newest place, for get_file_spec
      state.parked.set(slot, { path: saved.path, name: saved.name, ...(shown ? { preview: shown } : {}) });
      // The file lands without it when it cannot be kept: get_file_spec then says so.
      if (source) try { keepSource(deps.dataDir, saved.path, source); } catch { /* the file still lands */ }
      return saved.name;
    };
    const filesCap = () => new Refusal(429, "cap", say("filesCap", { count: settings.maxFilesPerTurn }));

    if (route === "create-file") {
      const body = parsed(createSchema, raw, tool);
      if (body.template && body.kind === "pdf") throw new Refusal(400, "bad_input", say("templateForPdf", { tool }));
      const slot = slotOf(body.kind, String(body.spec.title ?? ""));
      if ((state.renders.get(slot) ?? 0) >= settings.maxRendersPerFile) return text({ ok: false, error: say("renderCap", { count: settings.maxRendersPerFile }), hint: say("finalHint") });
      if (!reserve(state, slot, settings.maxFilesPerTurn)) throw filesCap();
      try {
        const pictures = (each: (path: string) => string) => JSON.parse(JSON.stringify(body.spec), (name, value: unknown) =>
          (name === "path" && typeof value === "string" && value.startsWith("upload:") ? each(value) : value)) as Record<string, unknown>;
        const paths: string[] = [];
        pictures((path) => { paths.push(path.slice("upload:".length)); return path; });
        const { assets, rewrite } = await assetsOf(paths, body.template ? 1 : 0);
        const spec = pictures(rewrite);
        const template = body.template ? await threadFile(body.template) : undefined;
        const answer = await client.render({ kind: body.kind, spec, ...(template ? { template } : {}), assets, limits: limits.render, overrides: limits.overrides,
          ...userText(deps.messages(threadId), settings.factCheckChars) }, signal);
        const name = await publish(slot, answer.file, answer.preview, { tool, kind: body.kind, spec: body.spec, ...(body.template ? { template: body.template } : {}) });
        const left = (state.renders.get(slot) ?? 0) < settings.maxRendersPerFile;
        return text({ ok: answer.ok, name, pages: answer.pages, ...(answer.problems.length ? { problems: answer.problems.map((problem) => problem.text), hint: say(left ? "repairHint" : "finalHint") } : {}),
          note: say("attached", { name }) });
      } catch (error) {
        release(state, slot);
        return refusal(error, limits.render.timeoutMs / 1000);
      }
    }

    if (route === "design") {
      const deck = parsed(designSchema, raw, tool);
      const chars = (deck.css ?? "").length + deck.slides.reduce((total, slide) => total + slide.html.length + (slide.notes ?? "").length, 0);
      if (deck.slides.length > settings.maxSlides) throw new Refusal(400, "bad_input", say("tooManySlides", { tool, count: settings.maxSlides }));
      if (deck.slides.some((slide) => slide.html.length > settings.maxSlideChars)) throw new Refusal(400, "bad_input", say("slideTooLong", { tool, count: settings.maxSlideChars }));
      if (chars > settings.maxDeckChars) throw new Refusal(400, "bad_input", say("deckTooLong", { tool, count: settings.maxDeckChars }));
      if (!state.plan && settings.outline === "required" && !state.askedForPlan) {
        state.askedForPlan = true;
        return text({ ok: false, error: say("noPlan"), hint: say("planHint") });
      }
      if (state.designs >= settings.maxDesignsPerTurn) return text({ ok: false, error: say("designCap", { count: settings.maxDesignsPerTurn }), hint: say("finalHint") });
      const slot = slotOf("presentation", deck.title);
      if (!reserve(state, slot, settings.maxFilesPerTurn)) throw filesCap();
      state.designs++;
      try {
        const { assets, rewrite } = await assetsOf([deck.css ?? "", ...deck.slides.map((slide) => slide.html)].flatMap((part) => [...part.matchAll(UPLOAD)].map((match) => match[1]!)), 0);
        const sent = { ...deck, ...(deck.css === undefined ? {} : { css: rewrite(deck.css) }), slides: deck.slides.map((slide) => ({ ...slide, html: rewrite(slide.html) })) };
        const answer = await client.design({ deck: sent, ...(state.plan ? { plan: state.plan.slides } : {}), assets, limits: limits.design, overrides: limits.overrides,
          ...userText(deps.messages(threadId), settings.factCheckChars) }, signal);
        const name = await publish(slot, answer.file, answer.preview, { tool, title: deck.title, ...(deck.direction ? { direction: deck.direction } : {}), ...(deck.css === undefined ? {} : { css: deck.css }), slides: deck.slides });
        const problems = [...answer.problems.map((problem) => problem.text), ...answer.missing.map((missing) => say("missingPoint", { n: missing.slide, point: missing.point }))];
        const ok = answer.ok && answer.missing.length === 0;
        const fields = { ok, name, slides: answer.pages, problems, ...(ok ? {} : { hint: say(state.designs < settings.maxDesignsPerTurn ? "designRepairHint" : "finalHint") }), note: say("attached", { name }) };
        const room = Math.min(settings.maxReviewImages, settings.maxReviewImagesPerTurn - Math.max(state.reviewImages, deps.imagesHeld?.(threadId) ?? 0));
        const images = room > 0 && deps.seesImages(botId)
          ? answer.review.map((image) => Buffer.from(image.base64, "base64")).filter((bytes) => bytes.length <= IMAGE_MAX_BYTES && bytes.subarray(0, 8).equals(PNG_MAGIC)).slice(0, room)
          : [];
        state.reviewImages += images.length;
        if (!images.length) return text({ ...fields, review: say("noReviewNote") });
        return { status: 200, body: { content: [
          { type: "text", text: JSON.stringify({ ...fields, review: say("reviewNote") }) }, { type: "text", text: say("review", { name }) },
          ...images.map((bytes) => ({ type: "image", data: bytes.toString("base64"), mimeType: "image/png" })),
        ] } };
      } catch (error) {
        state.designs--;
        release(state, slot);
        return refusal(error, limits.design.timeoutMs / 1000);
      }
    }

    if (route === "spec") {
      const { name } = parsed(specSchema, raw, tool);
      // Looked up by the name the conversation shows, among this conversation's files only: a path the model gives is never read.
      const made = [...deps.messages(threadId)].reverse().flatMap((message) => (message.role === "user" ? [] : [...message.attachments ?? []].reverse()))
        .filter((attachment) => attachment.kind === "file" && attachment.name === name).map((attachment) => attachment.path);
      const path = [...state.parked.values()].reverse().find((parked) => parked.name === name)?.path ?? made[0];
      const source = path && existsSync(path) ? readSource(deps.dataDir, path) : null;
      return source ? text({ ok: true, name, ...source }) : text({ ok: false, error: say("noSpec", { name }) });
    }

    const run = parsed(runSchema, raw, tool);
    if (run.code.length > settings.maxCodeChars) throw new Refusal(400, "bad_input", say("codeTooLong", { tool, count: settings.maxCodeChars }));
    refs(run.inputs?.length ?? 0);
    if (state.codeRuns >= settings.maxCodeRunsPerTurn) throw new Refusal(429, "cap", say("codeCap", { count: settings.maxCodeRunsPerTurn }));
    state.codeRuns++;
    let answer;
    try {
      const files = [];
      for (const ref of run.inputs ?? []) files.push(await threadFile(ref));
      answer = await client.run({ code: run.code, files, limits: limits.sandbox, overrides: limits.runOverrides }, signal);
    } catch (error) {
      state.codeRuns--;
      return refusal(error, limits.sandbox.timeoutMs / 1000);
    }
    const files: Array<{ name: string; pages: number; problems?: string[] }> = [];
    const skipped = answer.skipped.map(({ name, size, problem }) => ({ name, size, note: problem.code === "output.type" ? say("notDelivered", { types: settings.sandboxOutputTypes.join(", ") }) : problem.text }));
    let checked = true;
    for (const output of answer.outputs) {
      const slot = slotOf("code", output.name);
      if (!reserve(state, slot, settings.maxFilesPerTurn)) {
        skipped.push({ name: output.name, size: Buffer.byteLength(output.base64, "base64"), note: say("filesCap", { count: settings.maxFilesPerTurn }) });
        continue;
      }
      try {
        const report = await client.check({ file: output, limits: limits.render, overrides: limits.overrides }, signal);
        const name = await publish(slot, output, report.preview);
        checked &&= report.ok;
        files.push({ name, pages: report.pages, ...(report.problems.length ? { problems: report.problems.map((problem) => problem.text) } : {}) });
      } catch (error) {
        release(state, slot);
        return refusal(error, limits.render.timeoutMs / 1000);
      }
    }
    const ok = answer.exitCode === 0 && !answer.timedOut && checked;
    let hint: DocumentMessageKey | undefined;
    if (ok && !files.length) hint = "noOutputHint";
    else if (!ok) { hint = state.codeRepaired ? "finalHint" : "codeRepairHint"; state.codeRepaired = true; }
    return text({ ok, exitCode: answer.exitCode, timedOut: answer.timedOut, stdout: answer.stdout, stderr: answer.stderr, files, ...(skipped.length ? { skipped } : {}),
      ...(hint ? { hint: say(hint) } : {}), ...(files.length ? { note: say("attached", { name: files.map((made) => made.name).join(", ") }) } : {}) });
  }

  return {
    async internal(ctx: DocumentRouteContext): Promise<typeof PASS | void> {
      const route = ctx.method === "POST" && ctx.path.startsWith("/api/internal/documents/") ? ctx.path.slice("/api/internal/documents/".length) : "";
      if (!(route in ROUTES)) return PASS;
      let outcome: Outcome;
      try {
        outcome = await handle(route as keyof typeof ROUTES, ctx);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        outcome = { status: error.status, body: { error: error.message, code: error.code } };
      }
      ctx.json(ctx.res, outcome.status, outcome.body);
    },
    /** Settings → Documents: both services' health, within healthTimeoutMs, each with its own ceilings and self-check.
     * Admin only: it is not in CLIENT_ALLOW. */
    async health(ctx: { method: string; path: string; res: ServerResponse; json: typeof json }): Promise<typeof PASS | void> {
      if (ctx.method !== "GET" || ctx.path !== "/api/documents/health") return PASS;
      const settings = deps.settings();
      const client = clientFor(settings);
      const probe = (role: "render" | "sandbox", socket: string) => socket
        ? client.health(role, settings.healthTimeoutMs).then((body) => ({ body }), (error: unknown) => ({ reason: error instanceof Error ? error.message : String(error) }))
        : Promise.resolve({ reason: "no socket is set" });
      const [render, sandbox] = await Promise.all([probe("render", settings.socket), probe("sandbox", settings.sandboxSocket)]);
      const body = "body" in render ? render.body : undefined;
      const selfCheck = (answer: Record<string, unknown>) => (answer.checks as { selfCheck?: unknown } | undefined)?.selfCheck;
      ctx.json(ctx.res, 200, {
        reachable: Boolean(body), sandboxReachable: "body" in sandbox,
        ...(body ? { version: body.version, ceilings: body.ceilings, themes: body.themes, fonts: body.fonts, selfCheck: selfCheck(body) } : { reason: (render as { reason: string }).reason }),
        ...("body" in sandbox ? { sandboxCeilings: sandbox.body.ceilings, sandboxSelfCheck: selfCheck(sandbox.body) } : { sandboxReason: sandbox.reason }),
      });
    },
  };
}
