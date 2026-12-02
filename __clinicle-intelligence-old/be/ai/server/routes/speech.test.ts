import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.ts";
import type { OutboundRecord } from "../data-protection/audit.ts";
import { createDataProtection } from "../data-protection/guard.ts";
import { DEFAULT_POLICY, type DataProtectionPolicy } from "../data-protection/policy.ts";
import { json, readBody } from "../harness/http.ts";
import * as fish from "../tts/fish.ts";
import { userErrorThrown } from "../user-errors.ts";
import { createSpeechRoutes, wavPcm16Mono16k } from "./speech.ts";
import { PASS } from "./table.ts";

/** A WAV header and `dataBytes` of samples; the defaults are what the composer records (16 kHz mono PCM16). */
function wav(dataBytes: number, { format = 1, channels = 1, rate = 16_000, bits = 16 } = {}) {
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1"); head.writeUInt32LE(36 + dataBytes, 4); head.write("WAVE", 8, "latin1");
  head.write("fmt ", 12, "latin1"); head.writeUInt32LE(16, 16); head.writeUInt16LE(format, 20); head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * channels * bits / 8, 28); head.writeUInt16LE(channels * bits / 8, 32); head.writeUInt16LE(bits, 34);
  head.write("data", 36, "latin1"); head.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([head, Buffer.alloc(dataBytes, 7)]);
}

type Upstream = { method?: string; url?: string; headers: IncomingMessage["headers"]; body: Buffer; closed: boolean };
let reply: (req: IncomingMessage) => { status: number; body?: unknown; headers?: Record<string, string> } | "hang";
const upstream: Upstream[] = [];
let speech: Server;
let speechUrl: string;
let route: Server;
let routeUrl: string;
let cfg: AppConfig;
let policy: DataProtectionPolicy;
const rows: OutboundRecord[] = [];
const protection = createDataProtection({ policy: () => policy, audit: (row) => rows.push(row) });

const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  // A stub of the speech service (C-3.3) on a free loopback port: it records what Node sent and answers as told.
  speech = createServer((req, res) => {
    const seen: Upstream = { method: req.method, url: req.url, headers: req.headers, body: Buffer.alloc(0), closed: false };
    upstream.push(seen);
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("close", () => { if (!res.writableEnded) seen.closed = true; });
    req.on("end", () => {
      seen.body = Buffer.concat(chunks);
      const answer = reply(req);
      if (answer === "hang") return;
      res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
      res.end(JSON.stringify(answer.body ?? {}));
    });
  });
  speechUrl = await listen(speech);
  const handle = createSpeechRoutes({ config: () => cfg, dataProtection: protection });
  route = createServer((req, res) => {
    const address = new URL(req.url ?? "/", "http://localhost");
    void handle({ req, res, url: address, path: address.pathname, method: req.method ?? "GET", json, readBody,
      auth: { kind: "loopback", scopes: ["admin", "client"] } }).then((out) => { if (out === PASS) json(res, 404, { pass: true }); });
  });
  routeUrl = await listen(route);
});
afterAll(async () => {
  speech.closeAllConnections();
  route.closeAllConnections();
  await Promise.all([speech, route].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

const ENGINE = "http://127.0.0.1:8651/v1";
beforeEach(() => {
  vi.stubEnv("OMB_SPEECH_TOKEN", "speech-token");
  vi.stubEnv("OMB_STT_KEY", "");
  vi.stubEnv("OMB_SPEECH_URL", "");
  vi.stubEnv("OMB_STT_URL", "");
  cfg = { stt: { serviceUrl: speechUrl, engineUrl: ENGINE } };
  policy = DEFAULT_POLICY;
  reply = () => ({ status: 200, body: { text: "  marhaba  ", languages: ["ar"], seconds: 1, chunks: 1 } });
  upstream.length = 0;
  rows.length = 0;
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const transcribe = (body: NonNullable<RequestInit["body"]>, { query = "", type = "audio/wav", signal }: { query?: string; type?: string; signal?: AbortSignal } = {}) =>
  fetch(`${routeUrl}/api/speech/transcribe${query}`, { method: "POST", headers: { "content-type": type }, body, signal, ...(body instanceof ReadableStream ? { duplex: "half" } : {}) } as RequestInit);
const answer = async (response: Response) => [response.status, await response.json()] as const;
const keyed = (status: number, errorKey: string, errorParams?: unknown) => [status, expect.objectContaining({ errorKey, ...(errorParams ? { errorParams } : {}) })];

describe("POST /api/speech/transcribe", () => {
  it("refuses in the table's order: off, not set up, the type, the language", async () => {
    // Each request breaks every later step too (the type, the language, the 1 s byte cap, the WAV shape), so a step
    // moved ahead of an earlier one changes the answer.
    const junk = Buffer.alloc(40_000, 7);
    const worse = { type: "text/plain", query: "?language=fr" };
    cfg = { stt: { provider: "off", maxClipSeconds: 1 } };
    expect(await answer(await transcribe(junk, worse))).toEqual(keyed(409, "serverError.speech.off"));
    cfg = { stt: { engineUrl: ENGINE, maxClipSeconds: 1 } };
    expect(await answer(await transcribe(junk, worse))).toEqual(keyed(409, "serverError.speech.notConfigured"));
    cfg = { stt: { serviceUrl: speechUrl, maxClipSeconds: 1 } };
    expect(await answer(await transcribe(junk, worse))).toEqual(keyed(409, "serverError.speech.notConfigured"));
    cfg = { stt: { serviceUrl: speechUrl, engineUrl: ENGINE, maxClipSeconds: 1 } };
    vi.stubEnv("OMB_SPEECH_TOKEN", "");
    expect(await answer(await transcribe(junk, worse))).toEqual(keyed(409, "serverError.speech.notConfigured"));
    vi.stubEnv("OMB_SPEECH_TOKEN", "speech-token");
    cfg = { stt: { provider: "fish", maxClipSeconds: 1 } };
    expect(await answer(await transcribe(junk, worse))).toEqual(keyed(409, "serverError.voice.fishKeyRequired"));
    cfg = { stt: { serviceUrl: speechUrl, engineUrl: ENGINE, maxClipSeconds: 1 } };
    expect(await answer(await transcribe(junk, { type: "audio/webm", query: "?language=fr" }))).toEqual(keyed(400, "serverError.speech.badAudio"));
    expect(await answer(await transcribe(junk, { query: "?language=fr" }))).toEqual(keyed(400, "serverError.speech.badLanguage"));
    expect(upstream).toEqual([]);
    expect(rows).toEqual([]);
  });

  it("answers 413 from the setting's byte cap only after the body is read to its end, declared or chunked", async () => {
    cfg = { stt: { serviceUrl: speechUrl, engineUrl: ENGINE, maxClipSeconds: 1 } };
    const over = Buffer.alloc(44 + 32_000 + 4096 + 1);
    expect(await answer(await transcribe(over))).toEqual(keyed(413, "serverError.speech.tooLong", { seconds: 1 }));
    let pulled = 0;
    const chunked = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled++ < 8) controller.enqueue(new Uint8Array(8192)); else controller.close();
      },
    });
    expect(await answer(await transcribe(chunked))).toEqual(keyed(413, "serverError.speech.tooLong", { seconds: 1 }));
    expect(pulled).toBe(9);
    expect(upstream).toEqual([]);
    expect(rows).toEqual([]);
  });

  it("refuses a WAV that is not 16 kHz mono PCM16, and a clip longer than the setting, not 300 s", async () => {
    for (const shape of [{ rate: 44_100 }, { channels: 2 }, { bits: 8 }, { format: 3 }]) {
      expect(await answer(await transcribe(wav(3200, shape)))).toEqual(keyed(400, "serverError.speech.badAudio"));
    }
    expect(await answer(await transcribe(Buffer.from("RIFF not a wave")))).toEqual(keyed(400, "serverError.speech.badAudio"));
    cfg = { stt: { serviceUrl: speechUrl, engineUrl: ENGINE, maxClipSeconds: 1 } };
    expect(await answer(await transcribe(wav(33_600)))).toEqual(keyed(413, "serverError.speech.tooLong", { seconds: 1 }));
    expect(upstream).toEqual([]);
    expect(rows).toEqual([]);
  });

  it("sends nothing when data protection refuses a hop, and writes one refused row; an allowed call writes one sent row", async () => {
    cfg = { stt: { serviceUrl: speechUrl, engineUrl: "https://stt.example/v1" } };
    expect(await answer(await transcribe(wav(3200)))).toEqual(keyed(403, "serverError.dataProtection.speechNotAllowed", { name: "Local speech-to-text" }));
    expect(upstream).toEqual([]);
    expect(rows).toMatchObject([{ purpose: "speech", call: "transcribe", instanceId: "speech:engine", decision: "refused", reason: "local-only" }]);
    rows.length = 0;
    cfg = { stt: { serviceUrl: "http://speech:8000", engineUrl: "http://stt:8000/v1" } };
    policy = { ...DEFAULT_POLICY, pinned: [{ id: "speech:local", origin: "http://speech:8000", destination: "local" }] };
    expect((await transcribe(wav(3200))).status).toBe(403);
    expect(rows).toMatchObject([{ instanceId: "speech:engine", decision: "refused", reason: "not-pinned" }]);
    rows.length = 0;
    policy = DEFAULT_POLICY;
    cfg = { stt: { serviceUrl: speechUrl, engineUrl: ENGINE } };
    expect(await answer(await transcribe(wav(3200)))).toEqual([200, { text: "marhaba" }]);
    expect(rows).toMatchObject([{ purpose: "speech", call: "transcribe", instanceId: "speech:local", destination: "local", characters: 0, decision: "sent" }]);
  });

  it("sends the clip with the bearer token, the options header from the settings and the asked language, and no redirect", async () => {
    vi.stubEnv("OMB_STT_KEY", "engine-key");
    cfg = { stt: { serviceUrl: `${speechUrl}/`, engineUrl: ENGINE, languages: ["en", "ar"], maxClipSeconds: 120, timeoutMs: 9000, vad: { threshold: 0.6 }, phraseFilter: false } };
    const clip = wav(3200);
    expect(await answer(await transcribe(clip, { query: "?language=ar" }))).toEqual([200, { text: "marhaba" }]);
    expect(upstream).toHaveLength(1);
    const [sent] = upstream;
    expect(sent).toMatchObject({ method: "POST", url: "/v1/transcribe" });
    expect(sent!.body.equals(clip)).toBe(true);
    expect(sent!.headers).toMatchObject({ "content-type": "audio/wav", authorization: "Bearer speech-token", "x-clinicle-stt-key": "engine-key" });
    expect(JSON.parse(String(sent!.headers["x-clinicle-speech-options"]))).toEqual({
      language: "ar", languages: ["en", "ar"], maxSeconds: 120, timeoutMs: 9000, stt: { url: ENGINE, model: "cohere-transcribe-arabic" },
      chunkSeconds: 30, stretchLanguages: ["en"], retries: 1, runawayRatio: 0.5, splitMinSeconds: 1, mergeSeconds: 1, tokensPerSecond: 12, tokensExtra: 10,
      vad: { threshold: 0.6, endThreshold: 0.35, minGapSeconds: 0.3, minSpeechSeconds: 0.25, padSeconds: 0.1 },
      lid: { minSeconds: 2, shortSeconds: 1, sureMargin: 6, maxSeconds: 10 }, repeats: { charMax: 5, wordMax: 3, phraseMax: 3 }, phraseFilter: false,
    });
    upstream.length = 0;
    vi.stubEnv("OMB_STT_KEY", "");
    await transcribe(clip);
    expect(JSON.parse(String(upstream[0]!.headers["x-clinicle-speech-options"])).language).toBe("auto");
    expect(upstream[0]!.headers).not.toHaveProperty("x-clinicle-stt-key");
    upstream.length = 0;
    reply = (req) => (req.url === "/v1/transcribe" ? { status: 307, headers: { location: "/elsewhere" } } : { status: 200, body: { text: "relayed" } });
    expect(await answer(await transcribe(clip))).toEqual(keyed(502, "serverError.speech.failed"));
    expect(upstream.map(({ url }) => url)).toEqual(["/v1/transcribe"]);
  });

  it.each([
    [413, "speech.too-long", 413, "serverError.speech.tooLong"],
    [415, "speech.unsupported-audio", 400, "serverError.speech.badAudio"],
    [400, "speech.bad-audio", 400, "serverError.speech.badAudio"],
    [400, "speech.bad-options", 502, "serverError.speech.failed"],
    [401, "speech.unauthorized", 502, "serverError.speech.failed"],
    [502, "speech.stt-failed", 502, "serverError.speech.failed"],
    [503, "speech.stt-unavailable", 502, "serverError.speech.failed"],
    [504, "speech.timeout", 502, "serverError.speech.failed"],
  ])("maps the service's %i %s to %i %s", async (status, code, nodeStatus, errorKey) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    reply = () => ({ status, body: { error: "x", code } });
    expect(await answer(await transcribe(wav(3200)))).toEqual(keyed(nodeStatus, errorKey));
    const configurationBug = code === "speech.bad-options" || code === "speech.unauthorized";
    expect(warn.mock.calls.flat().join(" ")).toBe(configurationBug ? `speech service refused the request: ${code}` : "");
  });

  it("answers 502 when the service is not there or takes longer than the timeout", async () => {
    const closed = createServer();
    const gone = await listen(closed);
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    cfg = { stt: { serviceUrl: gone, engineUrl: ENGINE } };
    expect(await answer(await transcribe(wav(3200)))).toEqual(keyed(502, "serverError.speech.failed"));
    cfg = { stt: { serviceUrl: speechUrl, engineUrl: ENGINE, timeoutMs: 1000 } };
    reply = () => "hang";
    const started = Date.now();
    expect(await answer(await transcribe(wav(3200)))).toEqual(keyed(502, "serverError.speech.failed"));
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
    await vi.waitFor(() => expect(upstream[0]!.closed).toBe(true));
  }, 10_000);

  it("stops the service's call when the person's request goes away", async () => {
    reply = () => "hang";
    const gone = new AbortController();
    const pending = transcribe(wav(3200), { signal: gone.signal }).catch(() => "aborted");
    await vi.waitFor(() => expect(upstream).toHaveLength(1));
    gone.abort();
    expect(await pending).toBe("aborted");
    await vi.waitFor(() => expect(upstream[0]!.closed).toBe(true));
  });

  it("never logs the audio or the transcript", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    const clip = wav(3200);
    for (const [status, body] of [[200, { text: "secret words" }], [400, { code: "speech.bad-options" }], [503, { code: "speech.stt-unavailable" }]] as const) {
      reply = () => ({ status, body });
      await transcribe(clip);
    }
    const logged = spies.flatMap((spy) => spy.mock.calls.flat()).map((value) => (Buffer.isBuffer(value) ? value.toString("latin1") : String(value))).join("\n");
    expect(logged).not.toContain("secret words");
    expect(logged).not.toContain(clip.subarray(44, 80).toString("latin1"));
  });

  it("sends a Fish clip through fish.transcribe with a signal, and passes Fish's own errors through", async () => {
    policy = { ...DEFAULT_POLICY, speech: "any" };
    cfg = { stt: { provider: "fish" }, tts: { fishKey: "fish-key" } };
    const heard = vi.spyOn(fish, "transcribe").mockResolvedValue(" hi bot ");
    const clip = wav(3200);
    expect(await answer(await transcribe(clip))).toEqual([200, { text: "hi bot" }]);
    expect(heard).toHaveBeenCalledWith(expect.any(Buffer), "audio/wav", "fish-key", expect.any(AbortSignal));
    expect((heard.mock.calls[0]![0] as Buffer).equals(clip)).toBe(true);
    expect(rows).toMatchObject([{ instanceId: "speech:fish", decision: "sent" }]);
    heard.mockRejectedValue(userErrorThrown("serverError.voice.fishTranscribeConnection"));
    expect(await answer(await transcribe(clip))).toEqual([502, {
      error: "Couldn't reach Fish Audio to hear you — check your connection.", errorKey: "serverError.voice.fishTranscribeConnection",
    }]);
    policy = DEFAULT_POLICY;
    heard.mockClear();
    expect(await answer(await transcribe(clip))).toEqual(keyed(403, "serverError.dataProtection.speechNotAllowed", { name: "Fish Audio" }));
    expect(heard).not.toHaveBeenCalled();
    expect(upstream).toEqual([]);
  });
});

describe("POST /api/speech/test", () => {
  const test = async () => answer(await fetch(`${routeUrl}/api/speech/test`, { method: "POST" }));

  it("asks the service's health and says what data protection decides for each hop, writing no row", async () => {
    reply = () => ({ status: 200, body: { ok: true, service: "clinicle-speech", version: "1.2.3", supportedLanguages: ["ar", "en"] } });
    expect(await test()).toEqual([200, { ok: true, version: "1.2.3", supportedLanguages: ["ar", "en"], hops: [{ id: "speech:local", allowed: true }, { id: "speech:engine", allowed: true }] }]);
    expect(upstream).toMatchObject([{ method: "GET", url: "/health" }]);
    cfg = { stt: { serviceUrl: speechUrl, engineUrl: "https://stt.example/v1" } };
    reply = () => ({ status: 503 });
    expect(await test()).toEqual([200, { ok: false, hops: [{ id: "speech:local", allowed: true }, { id: "speech:engine", allowed: false, reason: "local-only" }] }]);
    expect(rows).toEqual([]);
  });

  it("answers a service that never replies within seconds, not a whole clip's timeout", async () => {
    cfg = { stt: { serviceUrl: speechUrl, engineUrl: ENGINE, timeoutMs: 60_000 } };
    reply = () => "hang";
    expect(await test()).toEqual([200, expect.objectContaining({ ok: false })]);
  }, 8000);

  it("says whether Fish has a key, and refuses while speech to text is off or not set up", async () => {
    cfg = { stt: { provider: "fish" }, tts: { fishKey: "fish-key" } };
    expect(await test()).toEqual([200, { ok: true }]);
    cfg = { stt: { provider: "fish" } };
    expect(await test()).toEqual([200, { ok: false }]);
    cfg = { stt: { provider: "off" } };
    expect(await test()).toEqual(keyed(409, "serverError.speech.off"));
    cfg = {};
    expect(await test()).toEqual(keyed(409, "serverError.speech.notConfigured"));
    // What a clip would get: no engine URL or no token is not set up, not a data-protection refusal.
    cfg = { stt: { serviceUrl: speechUrl } };
    expect(await test()).toEqual(keyed(409, "serverError.speech.notConfigured"));
    cfg = { stt: { serviceUrl: speechUrl, engineUrl: ENGINE } };
    vi.stubEnv("OMB_SPEECH_TOKEN", "");
    expect(await test()).toEqual(keyed(409, "serverError.speech.notConfigured"));
    expect(upstream).toEqual([]);
  });
});

it("leaves every other path to the next route", async () => {
  expect((await fetch(`${routeUrl}/api/speech/other`, { method: "POST" })).status).toBe(404);
  expect((await fetch(`${routeUrl}/api/speech/transcribe`)).status).toBe(404);
});

it("reads the data size of a 16 kHz mono PCM16 WAV, past other chunks, and of a clip cut short", () => {
  const list = Buffer.concat([Buffer.from("LIST", "latin1"), Buffer.from([3, 0, 0, 0]), Buffer.from("abc\0", "latin1")]);
  const clip = wav(100);
  const withList = Buffer.concat([clip.subarray(0, 36), list, clip.subarray(36)]);
  expect(wavPcm16Mono16k(clip)).toEqual({ dataBytes: 100 });
  expect(wavPcm16Mono16k(withList)).toEqual({ dataBytes: 100 });
  expect(wavPcm16Mono16k(clip.subarray(0, 94))).toEqual({ dataBytes: 50 });
  expect(wavPcm16Mono16k(clip.subarray(0, 36))).toBeNull();
});
