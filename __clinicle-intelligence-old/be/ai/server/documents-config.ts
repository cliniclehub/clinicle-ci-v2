import { z } from "zod";
import type { DataProtectionPolicy } from "./data-protection/policy.ts";
import { RESTRICTED_DATA_DAYS } from "../shared/clinic-data.ts";
import { FILE_MAX_BYTES, IMAGE_MAX_BYTES } from "../shared/upload-limits.ts";
import { CHAT_IMAGE_BUDGET } from "./drivers/chat-images.ts";
import { DOCUMENT_MESSAGES, formatMessage, messageParams, type DocumentMessageKey } from "../shared/documents.ts";

const MIB = 1024 * 1024;
const int = (min: number, max: number) => z.number().int().min(min).max(max);
const path = z.string().trim().max(512);
const text = z.string().max(2000);
const OUTPUT_TYPES = ["docx", "xlsx", "pptx", "pdf"] as const;
const TOOLS = ["create_file", "plan_presentation", "design_presentation", "run_python", "get_file_spec"] as const;
const list = z.array(z.string().max(200)).max(1000);
/** A number word and the digits it stands for ("twice" -> "2"), as the engine's coverage check reads them. */
const numberWords = z.record(z.string().min(1).max(200), z.string().regex(/^\d+(?:\.\d+)?$/)).refine((words) => Object.keys(words).length <= 1000, "At most 1000 number words");
/** A month name and its number ("November" -> "11"), as the fact check reads a date the person wrote in words. */
const monthWords = z.record(z.string().min(1).max(200), z.string().regex(/^(?:[1-9]|1[0-2])$/)).refine((words) => Object.keys(words).length <= 1000, "At most 1000 month words");

const shape = {
  enabled: z.boolean(),
  socket: path,
  sandboxSocket: path,
  renderTimeoutMs: int(5000, 540_000),
  designTimeoutMs: int(5000, 540_000),
  convertTimeoutMs: int(5000, 540_000),
  slideTimeoutMs: int(1000, 120_000),
  deckLayoutTimeoutMs: int(5000, 540_000),
  queueMs: int(0, 120_000),
  healthTimeoutMs: int(500, 30_000),
  maxFileBytes: int(MIB, FILE_MAX_BYTES),
  maxFilesPerTurn: int(1, 20),
  maxRendersPerFile: int(1, 5),
  maxDesignsPerTurn: int(1, 10),
  maxCodeRunsPerTurn: int(1, 10),
  maxInputFiles: int(0, 20),
  maxSlides: int(1, 60),
  maxSlideChars: int(1000, 60_000),
  maxDeckChars: int(10_000, 1_000_000),
  maxCodeChars: int(1000, 200_000),
  maxReviewImages: int(0, 8),
  /** All designs of a turn together, so the chat stays under the engine's images per request (vLLM `--limit-mm-per-prompt`). */
  maxReviewImagesPerTurn: int(0, 16),
  reviewImageMaxBytes: int(256 * 1024, IMAGE_MAX_BYTES),
  /** How far, in CSS px, a designed slide's box may overlap another box or cross the slide edge before it is a problem. */
  boxOverlapPx: int(0, 100),
  maxProblems: int(5, 200),
  problemParamChars: int(40, 2000),
  /** How much of what the person wrote in the conversation, newest first, the fact check compares a file's numbers with; 0 turns it off. */
  factCheckChars: int(0, 200_000),
  /** The fact check leaves whole numbers up to this unchecked (counts, steps), and years this near one the person gave. */
  factSmallCount: int(0, 1000),
  factYearWindow: int(0, 200),
  outline: z.enum(["required", "offered"]),
  exampleInPlan: z.boolean(),
  coverageWordsNeeded: z.number().min(0).max(1),
  coverageWordsWithNumbers: z.number().min(0).max(1),
  coverageMinWord: int(1, 10),
  defaultTheme: z.string().trim().max(64),
  /** Each theme is checked by the documents service, which owns its shape. */
  themes: z.record(z.string().max(64), z.record(z.string(), z.json())),
  fonts: z.array(z.string().max(200)).max(32),
  coverageLists: z.object({ numberWords, filler: list, prefixes: list, monthWords, pmWords: list }).partial().strict(),
  words: z.record(z.string().max(16), z.record(z.string().max(64), text)),
  problemTexts: z.record(z.string().max(64), text),
  /** Only a sentence the tools say, with its default's parameters (B-3.5). */
  messages: z.record(z.string().max(64), text).superRefine((messages, ctx) => {
    for (const [key, template] of Object.entries(messages)) {
      const params = key in DOCUMENT_MESSAGES ? messageParams(DOCUMENT_MESSAGES[key as DocumentMessageKey]) : null;
      if (!params) ctx.addIssue({ code: "custom", path: [key], message: "It is not a documents message" });
      else if (messageParams(template).some((name) => !params.includes(name))) ctx.addIssue({ code: "custom", path: [key], message: `It may use only ${params.map((name) => `{${name}}`).join(", ") || "no parameters"}` });
    }
  }),
  toolText: z.partialRecord(z.enum(TOOLS), z.string().min(1).max(2000)),
  retentionDays: int(1, 3650),
  sandboxEnabled: z.boolean(),
  sandboxTimeoutMs: int(5000, 540_000),
  sandboxCpuSeconds: int(1, 3600),
  sandboxMemoryMb: int(128, 8192),
  sandboxMaxOutputs: int(1, 20),
  sandboxOutputTypes: z.array(z.enum(OUTPUT_TYPES)).max(OUTPUT_TYPES.length),
  sandboxOutputChars: int(500, 50_000),
};

export const DOCUMENTS_DEFAULTS = {
  enabled: true, renderTimeoutMs: 120_000, designTimeoutMs: 180_000, convertTimeoutMs: 120_000, slideTimeoutMs: 20_000, deckLayoutTimeoutMs: 120_000,
  queueMs: 30_000, healthTimeoutMs: 5000, maxFileBytes: 50 * MIB, maxFilesPerTurn: 10, maxRendersPerFile: 2, maxDesignsPerTurn: 3, maxCodeRunsPerTurn: 3,
  maxInputFiles: 10, maxSlides: 20, maxSlideChars: 15_000, maxDeckChars: 200_000, maxCodeChars: 60_000, maxReviewImages: 4, maxReviewImagesPerTurn: 4, reviewImageMaxBytes: 1_572_864,
  boxOverlapPx: 8, maxProblems: 40, problemParamChars: 200, factCheckChars: 20_000, factSmallCount: 10, factYearWindow: 10, outline: "required" as "required" | "offered", exampleInPlan: true,
  coverageWordsNeeded: 0.5, coverageWordsWithNumbers: 1 / 3, coverageMinWord: 3, defaultTheme: "clinic",
  themes: {} as Record<string, Record<string, unknown>>, fonts: [] as string[], coverageLists: {} as z.output<typeof shape.coverageLists>,
  words: {} as Record<string, Record<string, string>>, problemTexts: {} as Record<string, string>, messages: {} as Record<string, string>,
  toolText: {} as Partial<Record<(typeof TOOLS)[number], string>>, retentionDays: RESTRICTED_DATA_DAYS,
  sandboxEnabled: true, sandboxTimeoutMs: 90_000, sandboxCpuSeconds: 60, sandboxMemoryMb: 1024, sandboxMaxOutputs: 10,
  sandboxOutputTypes: [...OUTPUT_TYPES] as (typeof OUTPUT_TYPES)[number][], sandboxOutputChars: 4000,
};

/** A limit that must stay under another is checked when both are set (saveConfig checks the merged section too); the defaults are clamped under it in `documentsSettings`. */
function related(value: Partial<Record<"renderTimeoutMs" | "convertTimeoutMs" | "designTimeoutMs" | "slideTimeoutMs" | "deckLayoutTimeoutMs" | "maxDesignsPerTurn" | "maxReviewImages" | "reviewImageMaxBytes", number | null>>, ctx: z.RefinementCtx) {
  const under = (key: "convertTimeoutMs" | "slideTimeoutMs" | "deckLayoutTimeoutMs", cap: "renderTimeoutMs" | "designTimeoutMs") => {
    const [own, limit] = [value[key], value[cap]];
    if (own != null && limit != null && own > limit) ctx.addIssue({ code: "custom", path: [key], message: `It cannot exceed ${cap}` });
  };
  under("convertTimeoutMs", "renderTimeoutMs");
  under("slideTimeoutMs", "designTimeoutMs");
  under("deckLayoutTimeoutMs", "designTimeoutMs");
  // A turn's review images, base64, stay inside what a chat turn may hold (B-3.6); an unset key counts at its default.
  const images = (["maxDesignsPerTurn", "maxReviewImages", "reviewImageMaxBytes"] as const).map((key) => value[key] ?? DOCUMENTS_DEFAULTS[key]);
  if (images[0]! * images[1]! * images[2]! * 4 / 3 >= CHAT_IMAGE_BUDGET) {
    ctx.addIssue({ code: "custom", path: ["maxReviewImages"], message: "maxDesignsPerTurn × maxReviewImages × reviewImageMaxBytes cannot exceed a turn's 32 MiB image budget" });
  }
}

export const documentsConfigSchema = z.object(shape).partial().strict().superRefine(related);
/** A patch may send null to drop a stored value and return to its default. */
export const documentsPatchSchema = z.object(Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, value.nullable().optional()])) as { [K in keyof typeof shape]: z.ZodOptional<z.ZodNullable<(typeof shape)[K]>> }).strict().superRefine(related);

export type DocumentsConfig = z.output<typeof documentsConfigSchema>;

type Policy = Pick<DataProtectionPolicy, "documents" | "unreadable" | "untrusted">;

/** The administrator file's `documents` block (`policy`) can only shorten the retention, and a file made from restricted
 * data never outlives the clinic data it came from (RESTRICTED_DATA_DAYS), whatever config.json says. */
export function documentsSettings(cfg: { documents?: DocumentsConfig }, policy: Pick<Policy, "documents"> = {}) {
  const settings = { ...DOCUMENTS_DEFAULTS, socket: process.env.OMB_DOCUMENTS_SOCKET ?? "", sandboxSocket: process.env.OMB_DOCUMENTS_SANDBOX_SOCKET ?? "", ...cfg.documents };
  return {
    ...settings,
    retentionDays: Math.min(settings.retentionDays, policy.documents?.retentionDays ?? settings.retentionDays, RESTRICTED_DATA_DAYS),
    convertTimeoutMs: Math.min(settings.convertTimeoutMs, settings.renderTimeoutMs),
    slideTimeoutMs: Math.min(settings.slideTimeoutMs, settings.designTimeoutMs),
    deckLayoutTimeoutMs: Math.min(settings.deckLayoutTimeoutMs, settings.designTimeoutMs),
  };
}

export type DocumentsSettings = ReturnType<typeof documentsSettings>;

/** A sentence the model reads, in the installation's wording when it has one. */
export function documentMessage(settings: Pick<DocumentsSettings, "messages">, key: DocumentMessageKey, params?: Record<string, string | number>): string {
  return formatMessage(settings.messages[key] ?? DOCUMENT_MESSAGES[key], params);
}

/** What every service call carries (A-3.4), read from the settings at each call, so a saved change needs no restart. */
export function serviceLimits(settings: DocumentsSettings) {
  const shared = { maxFileBytes: settings.maxFileBytes, queueMs: settings.queueMs, maxProblems: settings.maxProblems, paramChars: settings.problemParamChars,
    factSmallCount: settings.factSmallCount, factYearWindow: settings.factYearWindow };
  const render = { timeoutMs: settings.renderTimeoutMs, convertTimeoutMs: settings.convertTimeoutMs, ...shared };
  return {
    render,
    design: {
      ...render, timeoutMs: settings.designTimeoutMs, slideTimeoutMs: settings.slideTimeoutMs, deckLayoutTimeoutMs: settings.deckLayoutTimeoutMs,
      maxSlides: settings.maxSlides, maxSlideChars: settings.maxSlideChars, maxDeckChars: settings.maxDeckChars, reviewImages: settings.maxReviewImages,
      reviewImageMaxBytes: settings.reviewImageMaxBytes, boxOverlapPx: settings.boxOverlapPx,
      coverage: { wordsNeeded: settings.coverageWordsNeeded, wordsWithNumbers: settings.coverageWordsWithNumbers, minWord: settings.coverageMinWord },
    },
    sandbox: {
      timeoutMs: settings.sandboxTimeoutMs, cpuSeconds: settings.sandboxCpuSeconds, memoryMb: settings.sandboxMemoryMb, maxOutputs: settings.sandboxMaxOutputs,
      maxFileBytes: settings.maxFileBytes, outputTypes: settings.sandboxOutputTypes, outputChars: settings.sandboxOutputChars, queueMs: settings.queueMs,
      maxProblems: settings.maxProblems, paramChars: settings.problemParamChars,
    },
    overrides: {
      themes: settings.themes, defaultTheme: settings.defaultTheme, ...(settings.fonts.length ? { fonts: settings.fonts } : {}), messages: settings.problemTexts,
      words: settings.words, coverage: settings.coverageLists,
    },
    runOverrides: { messages: settings.problemTexts },
  };
}

export type ServiceLimits = ReturnType<typeof serviceLimits>;

/** The switch and a socket; it does not probe, so a stopped service shows as a failed call. */
export function documentsReady(cfg: { documents?: DocumentsConfig }): boolean {
  const { enabled, socket } = documentsSettings(cfg);
  return enabled && socket !== "";
}

/** The administrator file can switch the sandbox off, and a policy file that cannot be trusted keeps it off. */
export function documentsSandboxReady(cfg: { documents?: DocumentsConfig }, policy: Policy): boolean {
  const { sandboxEnabled, sandboxSocket } = documentsSettings(cfg);
  return documentsReady(cfg) && sandboxEnabled && sandboxSocket !== "" && policy.documents?.sandbox !== false && !policy.unreadable && !policy.untrusted;
}

/** A turn's documents host flags (B-3.2): readiness, the administrator's sandbox switch and the bot's own switch, which
 * turns both off. The routes behind the tools check the same. */
export function documentsHostFlags(cfg: { documents?: DocumentsConfig }, policy: Policy, bot: { documents?: boolean } | null | undefined) {
  const on = bot?.documents !== false;
  return { documents: documentsReady(cfg) && on, documentsSandbox: documentsSandboxReady(cfg, policy) && on, documentsToolText: documentsToolTextEnv(documentsSettings(cfg)) };
}

/** What the bundled documents skills need (B-3.8): the host flags, and none on a turn that mounts no agents tools. */
export function documentsCapabilities(cfg: { documents?: DocumentsConfig }, policy: Policy, bot: { documents?: boolean } | null | undefined, agentsMounted: boolean): string[] {
  if (!agentsMounted) return [];
  const flags = documentsHostFlags(cfg, policy, bot);
  return [...(flags.documents ? ["documents"] : []), ...(flags.documentsSandbox ? ["documentsSandbox"] : [])];
}

/** The tool wording the agents proxy is given, as JSON; none when nothing is overridden. */
export function documentsToolTextEnv(settings: Pick<DocumentsSettings, "toolText">): string | undefined {
  return Object.keys(settings.toolText).length > 0 ? JSON.stringify(settings.toolText) : undefined;
}

/** What `/api/config` shows an admin, with the administrator's tightening named so Settings can say why. */
export function documentsStatus(cfg: { documents?: DocumentsConfig }, policy: Policy) {
  const admin = policy.documents;
  return {
    ...documentsSettings(cfg, policy), ready: documentsReady(cfg), sandboxReady: documentsSandboxReady(cfg, policy),
    ...(admin?.retentionDays === undefined ? {} : { adminRetentionDays: admin.retentionDays }), ...(admin?.sandbox === false ? { adminSandboxOff: true } : {}),
  };
}

/** A client needs to know whether the feature is there, and nothing of where it runs. */
export const documentsForClient = ({ ready }: { ready: boolean }) => ({ ready });
