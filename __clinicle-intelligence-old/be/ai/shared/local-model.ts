/** A model a server on this machine or network holds, as that server describes it: bytes on disk, parameter count
 * and quantization in its own words, and whether it can call tools or see images when it says. */
export interface LocalModelFacts {
  bytes?: number;
  parameters?: string;
  quantization?: string;
  tools?: boolean;
  vision?: boolean;
}

/** A model's thinking controls: `described` when its server listed them, not only that the model thinks. */
export interface LocalModelThinking {
  choices: string[];
  described: boolean;
}

export interface LocalModel extends LocalModelFacts {
  name: string;
  thinking?: LocalModelThinking;
}

/** `ready`: running with models. `no-models`: running, nothing pulled. `not-running`: nothing listens there.
 * `unreachable`: no answer in time, the host or network is unknown, or something else answers there. */
export type OllamaState = "ready" | "no-models" | "not-running" | "unreachable";

/** What looking for Ollama at one address found (GET /api/instances/ollama). */
export interface OllamaStatus {
  state: OllamaState;
  /** The server's own address, without /v1. */
  url: string;
  version?: string;
  models: LocalModel[];
  /** Why an `unreachable` server could not be used. */
  problem?: "timeout" | "network" | "not-ollama";
}

/** Why an Ollama cannot answer now, for the engine list to say in the reader's language. */
export type OllamaProblem = Pick<OllamaStatus, "state" | "url" | "problem">;

/** How long Ollama keeps a model in memory after a request, sent as `keep_alive` on every chat and embedding call to an
 * Ollama server. -1 keeps it until Ollama itself stops, 0 unloads it after each answer, n keeps it n minutes. Unset means
 * the default, -1: the first question after a quiet spell no longer waits for the whole model to load. */
export const DEFAULT_KEEP_LOADED_MINUTES = -1;
export const MAX_KEEP_LOADED_MINUTES = 1440;
/** The choices Settings offers besides the default; a value saved another way still shows. */
export const KEEP_LOADED_CHOICES = [5, 30, 120, 0] as const;

/** One model the server warmed when it started: a 1-token call loads it, a second measures a loaded answer. */
export interface OllamaWarmModel {
  model: string;
  kind: "chat" | "embedding";
  /** `waiting` until the first try, `warming` while a try runs, `skipped` when the data-protection policy refuses it. */
  state: "waiting" | "warming" | "ready" | "failed" | "skipped";
  attempts: number;
  /** Seconds the first call took (loading the model), and the second (a loaded answer). */
  loadSeconds?: number;
  warmSeconds?: number;
  /** Why the last try failed: nothing listened, Ollama refused the request (a model not pulled), or another error. */
  problem?: "not-running" | "refused" | "error";
}

/** A model Ollama holds in memory now (its /api/ps): the share on the GPU, and until when; null until Ollama stops. */
export interface OllamaLoadedModel {
  name: string;
  gpuPercent: number;
  until: string | null;
}

/** GET /api/instances/:id/ollama: what the start-up warm-up did, and what Ollama holds in memory now. */
export interface OllamaKeepWarmStatus {
  keepLoadedMinutes: number;
  warmOnStart: boolean;
  warmup: OllamaWarmModel[];
  loaded: { reachable: boolean; models: OllamaLoadedModel[] };
}
