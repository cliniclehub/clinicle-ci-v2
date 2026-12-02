import { z } from "zod";
import { speechHops, type Decision } from "./data-protection/guard.ts";

const url = z.string().trim().max(2048).refine((value) => {
  if (!value) return true;
  try {
    const parsed = new URL(value);
    return /^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password;
  } catch { return false; }
}, "Use an http or https address without a user name or password");
const tag = z.string().regex(/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/);
const unit = z.number().min(0).max(1);
const seconds = z.number().min(0).max(10);

const vadShape = { threshold: unit, endThreshold: unit, minGapSeconds: seconds, minSpeechSeconds: seconds, padSeconds: seconds };
const lidShape = { minSeconds: z.number().min(0).max(60), shortSeconds: z.number().min(0).max(60), sureMargin: z.number().min(0).max(100), maxSeconds: z.number().min(1).max(60) };
const repeatsShape = { charMax: z.number().int().min(1).max(50), wordMax: z.number().int().min(1).max(50), phraseMax: z.number().int().min(1).max(50) };
const shape = {
  provider: z.enum(["local", "fish", "off"]),
  serviceUrl: url,
  engineUrl: url,
  model: z.string().trim().min(1).max(200).regex(/^[\x20-\x7e]+$/, "Use a model name in plain ASCII"),
  languages: z.array(tag).min(1).max(20),
  defaultLanguage: z.union([z.literal("auto"), tag]),
  maxClipSeconds: z.number().int().min(1).max(3600),
  capWarningSeconds: z.number().int().min(0).max(120),
  // 0 is off. vad.minGapSeconds takes 0.3 s as the shortest real pause; a shorter one cuts between syllables.
  livePauseMs: z.number().int().min(0).max(10_000).refine((ms) => ms === 0 || ms >= 300, "Use 0 (off) or at least 300 ms"),
  timeoutMs: z.number().int().min(1000).max(290_000),
  chunkSeconds: z.number().gt(0).max(32),
  stretchLanguages: z.array(tag).max(20),
  retries: z.number().int().min(0).max(3),
  runawayRatio: unit,
  splitMinSeconds: z.number().min(0).max(32),
  mergeSeconds: z.number().min(0).max(32),
  tokensPerSecond: z.number().min(1).max(100),
  tokensExtra: z.number().int().min(0).max(1000),
  vad: z.object(vadShape).partial().strict(),
  lid: z.object(lidShape).partial().strict(),
  repeats: z.object(repeatsShape).partial().strict(),
  phraseFilter: z.boolean(),
};

export const STT_DEFAULTS = {
  provider: "local" as "local" | "fish" | "off", model: "cohere-transcribe-arabic", languages: ["ar", "en"], defaultLanguage: "auto",
  maxClipSeconds: 300, capWarningSeconds: 15, livePauseMs: 900, timeoutMs: 60_000, chunkSeconds: 30, stretchLanguages: ["en"], retries: 1,
  runawayRatio: 0.5, splitMinSeconds: 1, mergeSeconds: 1, tokensPerSecond: 12, tokensExtra: 10,
  vad: { threshold: 0.5, endThreshold: 0.35, minGapSeconds: 0.3, minSpeechSeconds: 0.25, padSeconds: 0.1 },
  lid: { minSeconds: 2, shortSeconds: 1, sureMargin: 6, maxSeconds: 10 },
  repeats: { charMax: 5, wordMax: 3, phraseMax: 3 }, phraseFilter: true,
};

type Related = { languages?: string[] | null; defaultLanguage?: string | null; vad?: { threshold?: number; endThreshold?: number } | null };

/** A check on related values. A stored section has the defaults stand in for what is not set; a patch checks only what it sends, and
 * saveConfig checks the merged section against `sttConfigSchema` (the stored values are not known here). */
const related = (defaults: { languages?: string[]; vad: { threshold?: number; endThreshold?: number } }) => (value: Related, ctx: z.RefinementCtx) => {
  const languages = value.languages ?? defaults.languages;
  if (languages && value.defaultLanguage && value.defaultLanguage !== "auto" && !languages.includes(value.defaultLanguage)) {
    ctx.addIssue({ code: "custom", path: ["defaultLanguage"], message: "The default language must be one of the languages" });
  }
  const [end, start] = [value.vad?.endThreshold ?? defaults.vad.endThreshold, value.vad?.threshold ?? defaults.vad.threshold];
  if (end !== undefined && start !== undefined && end > start) {
    ctx.addIssue({ code: "custom", path: ["vad", "endThreshold"], message: "The end threshold cannot exceed the threshold" });
  }
};

/** Every key is optional: what is not stored comes from `STT_DEFAULTS` through `sttSettings`. There is no key here, by design. */
export const sttConfigSchema = z.object(shape).partial().strict().superRefine(related(STT_DEFAULTS));
/** A patch may send null to drop a stored value and return to its default. */
export const sttPatchSchema = z.object(Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, value.nullable().optional()])) as { [K in keyof typeof shape]: z.ZodOptional<z.ZodNullable<(typeof shape)[K]>> }).strict().superRefine(related({ vad: {} }));

export type SttConfig = z.output<typeof sttConfigSchema>;

export function sttSettings(cfg: { stt?: SttConfig }) {
  const stored = cfg.stt ?? {};
  return {
    ...STT_DEFAULTS, serviceUrl: process.env.OMB_SPEECH_URL ?? "", engineUrl: process.env.OMB_STT_URL ?? "", ...stored,
    vad: { ...STT_DEFAULTS.vad, ...stored.vad }, lid: { ...STT_DEFAULTS.lid, ...stored.lid }, repeats: { ...STT_DEFAULTS.repeats, ...stored.repeats },
  };
}

export type SttSettings = ReturnType<typeof sttSettings>;
export type SttStatus = { ready: boolean; reason?: "off" | "not-configured" | "no-key" | "data-protection"; hop?: string };

/** `decide` judges one hop without writing an audit row. The speech token never leaves the environment. */
export function describeStt(cfg: { stt?: SttConfig; tts?: { fishKey?: string } }, decide: (id: string, entry: ReturnType<typeof speechHops>[number]["entry"]) => Decision): SttStatus {
  const { provider, serviceUrl, engineUrl } = sttSettings(cfg);
  if (provider === "off") return { ready: false, reason: "off" };
  if (provider === "local" && (!serviceUrl || !engineUrl || !process.env.OMB_SPEECH_TOKEN)) return { ready: false, reason: "not-configured" };
  if (provider === "fish" && !cfg.tts?.fishKey?.trim()) return { ready: false, reason: "no-key" };
  const refused = speechHops({ provider, serviceUrl, engineUrl }).find(({ id, entry }) => !decide(id, entry).allowed);
  return refused ? { ready: false, reason: "data-protection", hop: refused.id } : { ready: true };
}

/** A client needs enough to show the microphone, and nothing about where the audio goes. */
export function sttForClient({ ready, provider, languages, defaultLanguage, maxClipSeconds, capWarningSeconds, livePauseMs, timeoutMs, lid }: SttStatus & Pick<SttSettings, "provider" | "languages" | "defaultLanguage" | "maxClipSeconds" | "capWarningSeconds" | "livePauseMs" | "timeoutMs" | "lid">) {
  // lidMinSeconds: the shortest live phrase the browser sends alone when the language is left to the service.
  return { ready, provider, languages, defaultLanguage, maxClipSeconds, capWarningSeconds, livePauseMs, timeoutMs, lidMinSeconds: lid.minSeconds };
}
