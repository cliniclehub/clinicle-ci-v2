// Hearing speech: a recording from the composer's microphone becomes text, through the speech service (which forwards
// to the STT engine) or Fish Audio, and the admin's Test of that service. Data protection judges every hop the audio
// takes before a byte leaves. The audio lives only in the request's Buffer: never on disk, never in a log line.
import type { IncomingMessage } from "node:http";
import type { AppConfig } from "../config.ts";
import { speechHops, type DataProtection } from "../data-protection/guard.ts";
import { sttSettings } from "../stt-config.ts";
import * as fish from "../tts/fish.ts";
import { userError, userErrorFields } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

/** The Test asks only whether the service answers, so it waits no longer than this, not a whole clip's timeout. */
const HEALTH_TIMEOUT_MS = 5000;
/** 16 kHz mono 16-bit PCM, the speech service's contract (SPEC.md C-3.3). */
const BYTES_PER_SECOND = 32_000;
/** Room for a WAV header with extra chunks above the samples the setting allows. */
const HEADER_BYTES = 44 + 4096;

export interface SpeechRouteDeps {
  config(): AppConfig;
  dataProtection: Pick<DataProtection, "authorizeSpeech" | "decide">;
}

/** Reads the whole body, so an early answer still reaches the client (answering mid-upload resets the connection on
 * Windows), and keeps it only while it fits under `cap`. */
function readCapped(req: IncomingMessage, cap: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    req.on("data", (chunk: Buffer) => {
      received += chunk.byteLength;
      if (received <= cap) chunks.push(chunk);
    });
    req.on("end", () => resolve(received > cap ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** The sample bytes of a 16 kHz mono PCM16 WAV (as many as arrived, when the clip was cut short), or null. */
export function wavPcm16Mono16k(buf: Buffer): { dataBytes: number } | null {
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WAVE") return null;
  let format = false;
  for (let at = 12; at + 8 <= buf.length;) {
    const id = buf.toString("latin1", at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === "data") return format ? { dataBytes: Math.min(size, buf.length - body) } : null;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > buf.length) return null;
      format = buf.readUInt16LE(body) === 1 && buf.readUInt16LE(body + 2) === 1 && buf.readUInt32LE(body + 4) === 16_000 && buf.readUInt16LE(body + 14) === 16;
      if (!format) return null;
    }
    at = body + size + (size % 2);
  }
  return null;
}

export function createSpeechRoutes(deps: SpeechRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, json }) => {
    if (method !== "POST" || (path !== "/api/speech/transcribe" && path !== "/api/speech/test")) return PASS;
    const cfg = deps.config();
    const stt = sttSettings(cfg);
    const { provider, serviceUrl, engineUrl } = stt;
    const fishKey = cfg.tts?.fishKey?.trim();
    const base = serviceUrl.replace(/\/+$/, "");

    if (path === "/api/speech/test") {
      if (provider === "off") return json(res, 409, userError("serverError.speech.off"));
      if (provider === "fish") return json(res, 200, { ok: Boolean(fishKey) });
      if (!serviceUrl || !engineUrl || !process.env.OMB_SPEECH_TOKEN) return json(res, 409, userError("serverError.speech.notConfigured"));
      // No audio and no row: the verdicts are what a clip sent now would get.
      const hops = speechHops({ provider, serviceUrl, engineUrl }).map(({ id, entry }) => {
        const decision = deps.dataProtection.decide("speech", id, entry);
        return { id, allowed: decision.allowed, ...(decision.allowed ? {} : { reason: decision.reason }) };
      });
      try {
        const health = await fetch(`${base}/health`, { redirect: "error", signal: AbortSignal.timeout(Math.min(stt.timeoutMs, HEALTH_TIMEOUT_MS)) });
        const body = Object(await health.json()) as { ok?: unknown; version?: unknown; supportedLanguages?: unknown };
        if (!health.ok || body.ok !== true) return json(res, 200, { ok: false, hops });
        const supportedLanguages = Array.isArray(body.supportedLanguages) ? body.supportedLanguages.filter((tag) => typeof tag === "string") : [];
        return json(res, 200, { ok: true, version: typeof body.version === "string" ? body.version : "", supportedLanguages, hops });
      } catch {
        return json(res, 200, { ok: false, hops });
      }
    }

    const refuse = async (status: number, body: object) => {
      await readCapped(req, 0);
      return json(res, status, body);
    };
    if (provider === "off") return refuse(409, userError("serverError.speech.off"));
    const token = process.env.OMB_SPEECH_TOKEN;
    if (provider === "local" && (!serviceUrl || !engineUrl || !token)) return refuse(409, userError("serverError.speech.notConfigured"));
    if (provider === "fish" && !fishKey) return refuse(409, userError("serverError.voice.fishKeyRequired"));
    const rawType = req.headers["content-type"];
    if ((Array.isArray(rawType) ? rawType[0] : rawType)?.split(";")[0]?.trim().toLowerCase() !== "audio/wav") {
      return refuse(400, userError("serverError.speech.badAudio"));
    }
    const language = url.searchParams.get("language") ?? stt.defaultLanguage;
    if (language !== "auto" && !stt.languages.includes(language)) return refuse(400, userError("serverError.speech.badLanguage"));
    const tooLong = userError("serverError.speech.tooLong", { seconds: stt.maxClipSeconds });
    const cap = HEADER_BYTES + stt.maxClipSeconds * BYTES_PER_SECOND;
    if (Number(req.headers["content-length"] ?? 0) > cap) return refuse(413, tooLong);
    const audio = await readCapped(req, cap);
    if (!audio) return json(res, 413, tooLong);
    const wav = wavPcm16Mono16k(audio);
    if (!wav) return json(res, 400, userError("serverError.speech.badAudio"));
    if (wav.dataBytes / BYTES_PER_SECOND > stt.maxClipSeconds) return json(res, 413, tooLong);
    // The one place a speech row is written, sent or refused.
    const decision = deps.dataProtection.authorizeSpeech({ provider, serviceUrl, engineUrl });
    if (!decision.allowed) return json(res, 403, userError("serverError.dataProtection.speechNotAllowed", { name: decision.destination.engine }));

    const closed = new AbortController();
    const cancel = () => { if (!res.writableEnded) closed.abort(); };
    res.on("close", cancel);
    const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(stt.timeoutMs + 2000)]);
    try {
      if (provider === "fish") {
        try {
          return json(res, 200, { text: (await fish.transcribe(audio, "audio/wav", fishKey!, signal)).trim() });
        } catch (e) {
          if (closed.signal.aborted) return;
          return json(res, 502, { error: e instanceof Error ? e.message : String(e), ...userErrorFields(e) });
        }
      }
      const failed = userError("serverError.speech.failed");
      let answer: Response;
      try {
        const sttKey = process.env.OMB_STT_KEY;
        const options = {
          language, languages: stt.languages, maxSeconds: stt.maxClipSeconds, timeoutMs: stt.timeoutMs, stt: { url: engineUrl, model: stt.model },
          chunkSeconds: stt.chunkSeconds, stretchLanguages: stt.stretchLanguages, retries: stt.retries,
          runawayRatio: stt.runawayRatio, splitMinSeconds: stt.splitMinSeconds, mergeSeconds: stt.mergeSeconds, tokensPerSecond: stt.tokensPerSecond, tokensExtra: stt.tokensExtra,
          vad: stt.vad, lid: stt.lid, repeats: stt.repeats, phraseFilter: stt.phraseFilter,
        };
        answer = await fetch(`${base}/v1/transcribe`, {
          method: "POST",
          body: audio,
          redirect: "error",
          signal,
          headers: {
            "content-type": "audio/wav",
            authorization: `Bearer ${token}`,
            "x-clinicle-speech-options": JSON.stringify(options),
            ...(sttKey ? { "x-clinicle-stt-key": sttKey } : {}),
          },
        });
      } catch {
        if (closed.signal.aborted) return;
        return json(res, 502, failed);
      }
      const body = Object(await answer.json().catch(() => null)) as { text?: unknown; code?: unknown };
      if (closed.signal.aborted) return;
      if (answer.ok) return typeof body.text === "string" ? json(res, 200, { text: body.text.trim() }) : json(res, 502, failed);
      if (answer.status === 413) return json(res, 413, tooLong);
      if (answer.status === 415 || (answer.status === 400 && body.code === "speech.bad-audio")) return json(res, 400, userError("serverError.speech.badAudio"));
      // Node sent options or a token the service refuses: a configuration bug, logged by its code alone.
      if (answer.status === 401 || body.code === "speech.bad-options") console.warn(`speech service refused the request: ${String(body.code ?? answer.status).slice(0, 64)}`);
      return json(res, 502, failed);
    } finally {
      res.off("close", cancel);
    }
  };
}
