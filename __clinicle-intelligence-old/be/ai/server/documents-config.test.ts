import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FILE_MAX_BYTES, IMAGE_MAX_BYTES } from "../shared/upload-limits.ts";
import { RESTRICTED_DATA_DAYS } from "../shared/clinic-data.ts";
import { CHAT_IMAGE_BUDGET } from "./drivers/chat-images.ts";
import { agentsServerEnv, type AgentsConversation } from "./agents-turn.ts";
import { documentMessage, documentsConfigSchema, documentsForClient, documentsHostFlags, documentsPatchSchema, documentsReady, documentsSandboxReady, documentsSettings, documentsStatus, documentsToolTextEnv, serviceLimits } from "./documents-config.ts";

const ENV = ["OMB_DOCUMENTS_SOCKET", "OMB_DOCUMENTS_SANDBOX_SOCKET"] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const name of ENV) { saved[name] = process.env[name]; delete process.env[name]; } });
afterEach(() => { for (const name of ENV) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; } });

describe("the documents section", () => {
  it("fills every default in code", () => {
    expect(documentsSettings({})).toEqual({
      enabled: true, socket: "", sandboxSocket: "", renderTimeoutMs: 120_000, designTimeoutMs: 180_000, convertTimeoutMs: 120_000,
      slideTimeoutMs: 20_000, deckLayoutTimeoutMs: 120_000, queueMs: 30_000, healthTimeoutMs: 5000, maxFileBytes: 50 * 1024 * 1024,
      maxFilesPerTurn: 10, maxRendersPerFile: 2, maxDesignsPerTurn: 3, maxCodeRunsPerTurn: 3, maxInputFiles: 10, maxSlides: 20,
      maxSlideChars: 15_000, maxDeckChars: 200_000, maxCodeChars: 60_000, maxReviewImages: 4, maxReviewImagesPerTurn: 4, reviewImageMaxBytes: 1_572_864,
      boxOverlapPx: 8, maxProblems: 40, problemParamChars: 200, factCheckChars: 20_000, factSmallCount: 10, factYearWindow: 10, outline: "required", exampleInPlan: true,
      coverageWordsNeeded: 0.5, coverageWordsWithNumbers: 1 / 3, coverageMinWord: 3, defaultTheme: "clinic", themes: {}, fonts: [],
      coverageLists: {}, words: {}, problemTexts: {}, messages: {}, toolText: {}, retentionDays: RESTRICTED_DATA_DAYS,
      sandboxEnabled: true, sandboxTimeoutMs: 90_000, sandboxCpuSeconds: 60, sandboxMemoryMb: 1024, sandboxMaxOutputs: 10,
      sandboxOutputTypes: ["docx", "xlsx", "pptx", "pdf"], sandboxOutputChars: 4000,
    });
  });

  it("takes the two sockets from the environment as defaults, and a saved value wins", () => {
    process.env.OMB_DOCUMENTS_SOCKET = "/run/d/documents.sock";
    process.env.OMB_DOCUMENTS_SANDBOX_SOCKET = "/run/d/sandbox.sock";
    expect(documentsSettings({})).toMatchObject({ socket: "/run/d/documents.sock", sandboxSocket: "/run/d/sandbox.sock" });
    expect(documentsSettings({ documents: { socket: "/x.sock" } }).socket).toBe("/x.sock");
  });

  const bounds: [string, number, number][] = [
    ["renderTimeoutMs", 5000, 540_000], ["designTimeoutMs", 5000, 540_000], ["convertTimeoutMs", 5000, 540_000], ["slideTimeoutMs", 1000, 120_000],
    ["deckLayoutTimeoutMs", 5000, 540_000], ["queueMs", 0, 120_000], ["healthTimeoutMs", 500, 30_000], ["maxFileBytes", 1024 * 1024, FILE_MAX_BYTES],
    ["maxFilesPerTurn", 1, 20], ["maxRendersPerFile", 1, 5], ["maxDesignsPerTurn", 1, 10], ["maxCodeRunsPerTurn", 1, 10], ["maxInputFiles", 0, 20],
    ["maxSlides", 1, 60], ["maxSlideChars", 1000, 60_000], ["maxDeckChars", 10_000, 1_000_000], ["maxCodeChars", 1000, 200_000], ["maxReviewImages", 0, 8],
    ["maxReviewImagesPerTurn", 0, 16], ["reviewImageMaxBytes", 256 * 1024, IMAGE_MAX_BYTES], ["boxOverlapPx", 0, 100], ["maxProblems", 5, 200], ["problemParamChars", 40, 2000], ["factCheckChars", 0, 200_000], ["factSmallCount", 0, 1000], ["factYearWindow", 0, 200], ["coverageMinWord", 1, 10],
    ["coverageWordsNeeded", 0, 1], ["coverageWordsWithNumbers", 0, 1], ["retentionDays", 1, 3650], ["sandboxTimeoutMs", 5000, 540_000],
    ["sandboxCpuSeconds", 1, 3600], ["sandboxMemoryMb", 128, 8192], ["sandboxMaxOutputs", 1, 20], ["sandboxOutputChars", 500, 50_000],
  ];
  it.each(bounds)("%s accepts %i to %i and nothing outside", (key, min, max) => {
    // so the ones capped by these, and the review images under the turn's image budget, can reach their own limits
    const config = { renderTimeoutMs: 540_000, designTimeoutMs: 540_000, maxDesignsPerTurn: 1, maxReviewImages: 1, reviewImageMaxBytes: 256 * 1024 };
    for (const ok of [min, max]) expect(documentsConfigSchema.safeParse({ ...config, [key]: ok }).success, `${key}=${ok}`).toBe(true);
    for (const bad of [min - (min < 1 ? 0.1 : 1), max + (max <= 1 ? 0.1 : 1)]) {
      expect(documentsConfigSchema.safeParse({ ...config, [key]: bad }).success, `${key}=${bad}`).toBe(false);
      expect(documentsPatchSchema.safeParse({ ...config, [key]: bad }).success).toBe(false);
    }
  });

  it("holds the conversion and slide timeouts under the render and design ones", () => {
    expect(documentsConfigSchema.safeParse({ renderTimeoutMs: 60_000, convertTimeoutMs: 60_001 }).success).toBe(false);
    expect(documentsConfigSchema.safeParse({ renderTimeoutMs: 60_000, convertTimeoutMs: 60_000 }).success).toBe(true);
    expect(documentsConfigSchema.safeParse({ designTimeoutMs: 10_000, slideTimeoutMs: 10_001 }).success).toBe(false);
    expect(documentsConfigSchema.safeParse({ designTimeoutMs: 10_000, deckLayoutTimeoutMs: 10_001 }).success).toBe(false);
    expect(documentsConfigSchema.safeParse({ renderTimeoutMs: 5000 }).success).toBe(true); // the default convert timeout is clamped by it, not refused
    expect(documentsSettings({ documents: { renderTimeoutMs: 5000 } }).convertTimeoutMs).toBe(5000);
    expect(documentsSettings({ documents: { designTimeoutMs: 10_000 } })).toMatchObject({ slideTimeoutMs: 10_000, deckLayoutTimeoutMs: 10_000 });
  });

  it.each([
    ["an outline mode that is dropped", { outline: "off" }],
    ["a path over 512", { socket: `/${"a".repeat(512)}` }],
    ["a default theme over 64", { defaultTheme: "a".repeat(65) }],
    ["more than 32 fonts", { fonts: Array.from({ length: 33 }, (_, i) => `f${i}`) }],
    ["an output type that is not one", { sandboxOutputTypes: ["docx", "exe"] }],
    ["an override text over 2000", { messages: { sandboxBusy: "a".repeat(2001) } }],
    ["a tool text for a tool that is not one", { toolText: { delete_everything: "x" } }],
    ["an empty tool text", { toolText: { create_file: "" } }],
    ["a problem text over 2000", { problemTexts: { "sandbox.timeout": "a".repeat(2001) } }],
    ["a theme that is not an object", { themes: { dark: "black" } }],
    ["an unknown key", { sandboxCpus: 2 }],
    ["an unknown list in coverageLists", { coverageLists: { stop: [] } }],
  ])("refuses %s", (_name, value) => {
    expect(documentsConfigSchema.safeParse(value).success).toBe(false);
    expect(documentsPatchSchema.safeParse(value).success).toBe(false);
  });

  it("takes the lower of config.json's retention and the administrator's, which can only shorten it", () => {
    expect(documentsSettings({}, { documents: { retentionDays: 3 } }).retentionDays).toBe(3);
    expect(documentsSettings({ documents: { retentionDays: 2 } }, { documents: { retentionDays: 3 } }).retentionDays).toBe(2);
    expect(documentsSettings({ documents: { retentionDays: 30 } }, { documents: { retentionDays: 3 } }).retentionDays).toBe(3);
    // Never longer than the clinic data the file was made from, whatever config.json says.
    expect(documentsSettings({ documents: { retentionDays: 30 } }, { documents: {} }).retentionDays).toBe(RESTRICTED_DATA_DAYS);
    expect(documentsSettings({ documents: { retentionDays: 3650 } }, {}).retentionDays).toBe(RESTRICTED_DATA_DAYS);
  });

  it("accepts the wording and list overrides, and in a patch null to go back to a default", () => {
    const wording = {
      themes: { calm: { primary: "#112233", sizes: [10, 12] } }, fonts: ["Amiri"], coverageLists: { numberWords: { twice: "2", "مرتين": "2" }, filler: ["the"], prefixes: ["re"], monthWords: { brumaire: "11" }, pmWords: ["noonish"] },
      words: { ar: { page: "صفحة" } }, problemTexts: { "sandbox.timeout": "Too slow: {seconds}" }, messages: { sandboxBusy: "Wait." },
      toolText: { create_file: "Make a file.", plan_presentation: "Plan.", design_presentation: "Design.", run_python: "Run." }, sandboxOutputTypes: ["pdf"],
    };
    expect(documentsConfigSchema.parse(wording)).toEqual(wording);
    expect(documentsPatchSchema.parse({ socket: null, fonts: ["Amiri"] })).toEqual({ socket: null, fonts: ["Amiri"] });
    expect(documentsConfigSchema.parse({ toolText: { create_file: "Make a file." } })).toEqual({ toolText: { create_file: "Make a file." } });
    expect(documentsPatchSchema.parse({ toolText: { run_python: "Run." } })).toEqual({ toolText: { run_python: "Run." } });
    expect(documentsConfigSchema.parse({ toolText: { get_file_spec: "Read the spec." } })).toEqual({ toolText: { get_file_spec: "Read the spec." } });
    expect(documentsConfigSchema.safeParse({ socket: null }).success).toBe(false);
    // the engine maps each number word to its digits (deckplan.NUMBER_WORDS), so a bare list of words is refused
    expect(documentsConfigSchema.safeParse({ coverageLists: { numberWords: ["one"] } }).success).toBe(false);
    expect(documentsConfigSchema.safeParse({ coverageLists: { numberWords: { twice: "two" } } }).success).toBe(false);
    // a month word stands for its month's number, 1 to 12, as the fact check reads a date
    expect(documentsConfigSchema.safeParse({ coverageLists: { monthWords: { brumaire: "13" } } }).success).toBe(false);
  });
});

describe("readiness", () => {
  const cfg = { documents: { socket: "/run/d.sock", sandboxSocket: "/run/s.sock" } };

  it("needs the switch and a socket, and does not probe", () => {
    expect(documentsReady({})).toBe(false);
    expect(documentsReady(cfg)).toBe(true);
    expect(documentsReady({ documents: { ...cfg.documents, enabled: false } })).toBe(false);
  });

  it("needs the sandbox's own switch and socket, and a policy that neither forbids it nor is untrustworthy", () => {
    expect(documentsSandboxReady(cfg, {})).toBe(true);
    expect(documentsSandboxReady({ documents: { socket: "/run/d.sock" } }, {})).toBe(false);
    expect(documentsSandboxReady({ documents: { ...cfg.documents, sandboxEnabled: false } }, {})).toBe(false);
    expect(documentsSandboxReady({ documents: { ...cfg.documents, enabled: false } }, {})).toBe(false);
    expect(documentsSandboxReady(cfg, { documents: { sandbox: false } })).toBe(false);
    expect(documentsSandboxReady(cfg, { documents: {} })).toBe(true);
    expect(documentsSandboxReady(cfg, { unreadable: true })).toBe(false);
    expect(documentsSandboxReady(cfg, { untrusted: true })).toBe(false);
  });

  it("switches a turn's tools on by readiness, the administrator's file and the bot's own switch, which turns both off", () => {
    const base: AgentsConversation["host"] = { skillAuthoring: false, sharedComputers: false, cloudHome: false, team: false, voiceNotes: false, x: false, research: false, imageGeneration: false };
    const env = (config: Parameters<typeof documentsHostFlags>[0], policy: Parameters<typeof documentsHostFlags>[1], bot?: { documents?: boolean }) => {
      const all = agentsServerEnv({ threadId: "t", bot: { id: "b" }, room: false, teamComputer: false, host: { ...base, ...documentsHostFlags(config, policy, bot) } },
        { generation: "g", depth: 0, skillAuthoring: false }, () => "token", "http://127.0.0.1:1");
      return [all.OMB_DOCUMENTS, all.OMB_DOCUMENTS_SANDBOX];
    };
    expect(env(cfg, {}, {})).toEqual(["1", "1"]);
    expect(env(cfg, {}, undefined)).toEqual(["1", "1"]);
    expect(env(cfg, {}, { documents: true })).toEqual(["1", "1"]);
    expect(env(cfg, {}, { documents: false })).toEqual(["0", "0"]);
    expect(env(cfg, { documents: { sandbox: false } }, {})).toEqual(["1", "0"]);
    expect(env(cfg, { unreadable: true }, {})).toEqual(["1", "0"]);
    expect(env(cfg, { untrusted: true }, {})).toEqual(["1", "0"]);
    expect(env({ documents: { socket: "/run/d.sock" } }, {}, {})).toEqual(["1", "0"]);
    expect(env({}, {}, {})).toEqual(["0", "0"]);
    expect(documentsHostFlags({ documents: { ...cfg.documents, toolText: { run_python: "Run it." } } }, {}, {}).documentsToolText).toBe('{"run_python":"Run it."}');
  });

  it("shows an admin the administrator's tightening beside the settings it overrides", () => {
    expect(documentsStatus(cfg, {})).toEqual({ ...documentsSettings(cfg), ready: true, sandboxReady: true });
    expect(documentsStatus({ documents: { ...cfg.documents, retentionDays: 30 } }, { documents: { retentionDays: 3, sandbox: false } }))
      .toMatchObject({ retentionDays: 3, sandboxEnabled: true, sandboxReady: false, adminRetentionDays: 3, adminSandboxOff: true });
  });

  it("hands the proxy the tool wording as JSON only when some is set", () => {
    expect(documentsToolTextEnv(documentsSettings({}))).toBeUndefined();
    expect(documentsToolTextEnv(documentsSettings({ documents: { toolText: { run_python: "Run it." } } }))).toBe('{"run_python":"Run it."}');
  });

  it("tells a client only whether documents are ready", () => {
    const status = { ready: true, sandboxReady: true, socket: "/run/d.sock" };
    expect(documentsForClient(status)).toEqual({ ready: true });
  });
});

describe("the review images' budget", () => {
  it("keeps a turn's review images inside the chat image budget, and the defaults fit", () => {
    const worst = (s: { maxDesignsPerTurn: number; maxReviewImages: number; reviewImageMaxBytes: number }) => s.maxDesignsPerTurn * s.maxReviewImages * s.reviewImageMaxBytes * 4 / 3;
    expect(worst(documentsSettings({}))).toBeLessThan(CHAT_IMAGE_BUDGET);
    for (const schema of [documentsConfigSchema, documentsPatchSchema]) {
      expect(schema.safeParse({ maxReviewImages: 8 }).success).toBe(false);
      expect(schema.safeParse({ reviewImageMaxBytes: 4 * 1024 * 1024 }).success).toBe(false);
      expect(schema.safeParse({ maxDesignsPerTurn: 10, maxReviewImages: 1, reviewImageMaxBytes: 1024 * 1024 }).success).toBe(true);
    }
  });
});

describe("the model's wording", () => {
  it("fills a default sentence, and an installation's override replaces it", () => {
    expect(documentMessage(documentsSettings({}), "tooLarge", { mb: 50 })).toBe("The file came out larger than 50 MB, the most allowed. Make it smaller.");
    expect(documentMessage(documentsSettings({ documents: { messages: { tooLarge: "Over {mb} MB." } } }), "tooLarge", { mb: 50 })).toBe("Over 50 MB.");
  });

  it("refuses an override for a sentence that is not one, or with a parameter its default lacks", () => {
    for (const messages of [{ notASentence: "x" }, { tooLarge: "Over {seconds} s." }]) {
      expect(documentsConfigSchema.safeParse({ messages }).success, JSON.stringify(messages)).toBe(false);
      expect(documentsPatchSchema.safeParse({ messages }).success).toBe(false);
    }
    expect(documentsConfigSchema.safeParse({ messages: { tooLarge: "Too big.", filesCap: "{count} files at most." } }).success).toBe(true);
  });
});

describe("what each service call carries", () => {
  it("sends every per-call setting to its request field", () => {
    const settings = documentsSettings({ documents: {
      renderTimeoutMs: 100_000, designTimeoutMs: 200_000, convertTimeoutMs: 90_000, slideTimeoutMs: 15_000, deckLayoutTimeoutMs: 110_000, queueMs: 7000,
      maxFileBytes: 2 * 1024 * 1024, maxSlides: 12, maxSlideChars: 9000, maxDeckChars: 90_000, maxReviewImages: 2, reviewImageMaxBytes: 300_000,
      boxOverlapPx: 12, maxProblems: 9, problemParamChars: 80, factSmallCount: 3, factYearWindow: 2, coverageWordsNeeded: 0.4, coverageWordsWithNumbers: 0.2, coverageMinWord: 4, defaultTheme: "calm",
      themes: { calm: { primary: "#112233" } }, fonts: ["Amiri"], coverageLists: { filler: ["the"] }, words: { ar: { page: "صفحة" } },
      problemTexts: { "sandbox.timeout": "Slow: {seconds}" }, sandboxTimeoutMs: 30_000, sandboxCpuSeconds: 20, sandboxMemoryMb: 512,
      sandboxMaxOutputs: 4, sandboxOutputTypes: ["pdf"], sandboxOutputChars: 900,
    } });
    const render = { timeoutMs: 100_000, convertTimeoutMs: 90_000, maxFileBytes: 2 * 1024 * 1024, queueMs: 7000, maxProblems: 9, paramChars: 80, factSmallCount: 3, factYearWindow: 2 };
    expect(serviceLimits(settings)).toEqual({
      render,
      design: { ...render, timeoutMs: 200_000, slideTimeoutMs: 15_000, deckLayoutTimeoutMs: 110_000, maxSlides: 12, maxSlideChars: 9000, maxDeckChars: 90_000,
        reviewImages: 2, reviewImageMaxBytes: 300_000, boxOverlapPx: 12, coverage: { wordsNeeded: 0.4, wordsWithNumbers: 0.2, minWord: 4 } },
      sandbox: { timeoutMs: 30_000, cpuSeconds: 20, memoryMb: 512, maxOutputs: 4, maxFileBytes: 2 * 1024 * 1024, outputTypes: ["pdf"], outputChars: 900,
        queueMs: 7000, maxProblems: 9, paramChars: 80 },
      overrides: { themes: { calm: { primary: "#112233" } }, defaultTheme: "calm", fonts: ["Amiri"], messages: { "sandbox.timeout": "Slow: {seconds}" },
        words: { ar: { page: "صفحة" } }, coverage: { filler: ["the"] } },
      runOverrides: { messages: { "sandbox.timeout": "Slow: {seconds}" } },
    });
  });

  it("leaves the fonts out while none is chosen, which means every installed one", () => {
    expect(serviceLimits(documentsSettings({})).overrides).not.toHaveProperty("fonts");
  });
});
