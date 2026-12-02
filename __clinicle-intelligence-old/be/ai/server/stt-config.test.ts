import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Decision } from "./data-protection/guard.ts";
import { describeStt, sttConfigSchema, sttForClient, sttPatchSchema, sttSettings } from "./stt-config.ts";

const ENV = ["OMB_SPEECH_URL", "OMB_STT_URL", "OMB_SPEECH_TOKEN"] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const name of ENV) { saved[name] = process.env[name]; delete process.env[name]; } });
afterEach(() => { for (const name of ENV) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; } });

const allowed = (): Decision => ({ allowed: true, destination: { kind: "local", engine: "x", origin: "http://x" } as Decision["destination"] });
const refused = (): Decision => ({ allowed: false, reason: "not-pinned", destination: { kind: "hosted", engine: "x", origin: "http://x" } as Decision["destination"] });

describe("the stt section", () => {
  it("fills every default in code, nested objects field by field", () => {
    expect(sttSettings({})).toEqual({
      provider: "local", serviceUrl: "", engineUrl: "", model: "cohere-transcribe-arabic", languages: ["ar", "en"], defaultLanguage: "auto",
      maxClipSeconds: 300, timeoutMs: 60_000, chunkSeconds: 30, stretchLanguages: ["en"], retries: 1, runawayRatio: 0.5, splitMinSeconds: 1, mergeSeconds: 1, tokensPerSecond: 12, tokensExtra: 10, capWarningSeconds: 15, livePauseMs: 900,
      vad: { threshold: 0.5, endThreshold: 0.35, minGapSeconds: 0.3, minSpeechSeconds: 0.25, padSeconds: 0.1 },
      lid: { minSeconds: 2, shortSeconds: 1, sureMargin: 6, maxSeconds: 10 },
      repeats: { charMax: 5, wordMax: 3, phraseMax: 3 }, phraseFilter: true,
    });
    expect(sttSettings({ stt: { vad: { threshold: 0.7 }, timeoutMs: 5000 } })).toMatchObject({ timeoutMs: 5000, vad: { threshold: 0.7, endThreshold: 0.35, padSeconds: 0.1 } });
  });

  it("takes the two URLs from the environment as defaults, and a saved value wins", () => {
    process.env.OMB_SPEECH_URL = "http://speech:8000";
    process.env.OMB_STT_URL = "http://stt:8000";
    expect(sttSettings({})).toMatchObject({ serviceUrl: "http://speech:8000", engineUrl: "http://stt:8000" });
    expect(sttSettings({ stt: { serviceUrl: "http://127.0.0.1:9" } }).serviceUrl).toBe("http://127.0.0.1:9");
  });

  it.each([
    ["a URL with a password", { serviceUrl: "http://user:pw@host/" }],
    ["a URL that is not http", { engineUrl: "ftp://host/" }],
    ["a URL over 2048 characters", { serviceUrl: `http://h/${"a".repeat(2048)}` }],
    ["a model with a control character", { model: "a\nb" }],
    ["a model that is not ASCII", { model: "نموذج" }],
    ["no languages", { languages: [] }],
    ["a language tag that is not one", { languages: ["Arabic"] }],
    ["a default language outside the list", { languages: ["ar"], defaultLanguage: "en" }],
    ["maxClipSeconds 0", { maxClipSeconds: 0 }],
    ["timeoutMs over 290 000", { timeoutMs: 290_001 }],
    ["capWarningSeconds over 120", { capWarningSeconds: 121 }],
    ["capWarningSeconds below 0", { capWarningSeconds: -1 }],
    ["livePauseMs over 10 000", { livePauseMs: 10_001 }],
    ["livePauseMs below 0", { livePauseMs: -1 }],
    ["livePauseMs not whole", { livePauseMs: 900.5 }],
    ["livePauseMs of 1 ms, inside a word", { livePauseMs: 1 }],
    ["livePauseMs under 300", { livePauseMs: 299 }],
    ["chunkSeconds 0", { chunkSeconds: 0 }],
    ["chunkSeconds over 32", { chunkSeconds: 32.5 }],
    ["a stretch language that is not a tag", { stretchLanguages: ["English!"] }],
    ["more than 20 stretch languages", { stretchLanguages: Array.from({ length: 21 }, () => "en") }],
    ["retries over 3", { retries: 4 }],
    ["a fractional retries", { retries: 0.5 }],
    ["runawayRatio over 1", { runawayRatio: 1.5 }],
    ["splitMinSeconds over 32", { splitMinSeconds: 33 }],
    ["a negative mergeSeconds", { mergeSeconds: -1 }],
    ["an end threshold above the threshold", { vad: { threshold: 0.3, endThreshold: 0.4 } }],
    ["an unknown key", { key: "secret" }],
    ["an unknown nested key", { vad: { gap: 1 } }],
    ["repeats over 50", { repeats: { charMax: 51 } }],
    ["a phrase repeat limit of 0", { repeats: { phraseMax: 0 } }],
  ])("refuses %s", (_name, value) => {
    expect(sttConfigSchema.safeParse(value).success).toBe(false);
    expect(sttPatchSchema.safeParse(value).success).toBe(false);
  });

  it("accepts the bounds and, in a patch, null to go back to a default", () => {
    expect([0, 300].map((livePauseMs) => [sttConfigSchema.safeParse({ livePauseMs }).success, sttPatchSchema.safeParse({ livePauseMs }).success])).toEqual([[true, true], [true, true]]);
    expect(sttConfigSchema.safeParse({ timeoutMs: 290_000, chunkSeconds: 32, stretchLanguages: [], retries: 0, runawayRatio: 0, splitMinSeconds: 32, mergeSeconds: 0, maxClipSeconds: 3600, capWarningSeconds: 120, livePauseMs: 10_000, languages: ["ar", "en-us"], defaultLanguage: "en-us", vad: { threshold: 0.35, endThreshold: 0.35 } }).success).toBe(true);
    expect(sttPatchSchema.parse({ serviceUrl: null, vad: { threshold: 0.9 } })).toEqual({ serviceUrl: null, vad: { threshold: 0.9 } });
    expect(sttConfigSchema.safeParse({ serviceUrl: null }).success).toBe(false);
  });
});

describe("describeStt", () => {
  const ready = { stt: { serviceUrl: "http://speech:8000", engineUrl: "http://stt:8000" } };
  const seen: string[] = [];
  const decide = (answer: () => Decision) => (id: string) => { seen.push(id); return answer(); };

  it("gives one reason, in order", () => {
    process.env.OMB_SPEECH_TOKEN = "t";
    expect(describeStt({ stt: { provider: "off" } }, decide(allowed))).toEqual({ ready: false, reason: "off" });
    delete process.env.OMB_SPEECH_TOKEN;
    expect(describeStt(ready, decide(allowed))).toEqual({ ready: false, reason: "not-configured" });
    process.env.OMB_SPEECH_TOKEN = "t";
    expect(describeStt({}, decide(allowed))).toEqual({ ready: false, reason: "not-configured" });
    expect(describeStt({ stt: { serviceUrl: "http://speech:8000" } }, decide(allowed))).toEqual({ ready: false, reason: "not-configured" });
    expect(describeStt({ stt: { provider: "fish" } }, decide(allowed))).toEqual({ ready: false, reason: "no-key" });
  });

  it("is ready when every hop is allowed, and names the first refused hop otherwise", () => {
    process.env.OMB_SPEECH_TOKEN = "t";
    seen.length = 0;
    expect(describeStt(ready, decide(allowed))).toEqual({ ready: true });
    expect(seen).toEqual(["speech:local", "speech:engine"]);
    expect(describeStt(ready, (id) => (id === "speech:engine" ? refused() : allowed()))).toEqual({ ready: false, reason: "data-protection", hop: "speech:engine" });
    seen.length = 0;
    expect(describeStt({ stt: { provider: "fish" }, tts: { fishKey: "k" } }, decide(refused))).toEqual({ ready: false, reason: "data-protection", hop: "speech:fish" });
    expect(seen).toEqual(["speech:fish"]);
  });

  it("does not need the speech token for Fish", () => {
    expect(describeStt({ stt: { provider: "fish" }, tts: { fishKey: "k" } }, decide(allowed))).toEqual({ ready: true });
  });

  it("gives a client the few fields it needs and no address, model or reason", () => {
    const status = { ready: true, ...sttSettings(ready) };
    expect(sttForClient(status)).toEqual({ ready: true, provider: "local", languages: ["ar", "en"], defaultLanguage: "auto", maxClipSeconds: 300, capWarningSeconds: 15, livePauseMs: 900, timeoutMs: 60_000, lidMinSeconds: 2 });
  });
});
