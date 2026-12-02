// What one Knowledge Base answer (answer.ts) records for its shadows: the model, ranking and cached calls it made, and
// whether what they returned survives JSON as itself.
import type { KnowledgeRanking } from "./embeddings.ts";

/** Whether what `rank` returned survives JSON as itself: a NaN, an infinity or a hole in a similarity row, or an
 * infinity among the cached flags (truthy here, null and falsy there), would arrive as something else. */
export function jsonSafeRanking(rows: unknown, cached: unknown): boolean {
  const finite = (row: unknown) => {
    if (!Array.isArray(row)) return true;
    for (let index = 0; index < row.length; index += 1) {
      const value: unknown = row[index];
      if (typeof value !== "number" || !Number.isFinite(value)) return false;
    }
    return true;
  };
  const flags = !Array.isArray(cached) || cached.every((flag: unknown) => typeof flag !== "number" || Number.isFinite(flag));
  return flags && (!Array.isArray(rows) || rows.every(finite));
}

/** A model, ranking or cached call of one answer, with what it returned, kept while the `answer` shadow (Slice 4 step b1
 * of the Python migration) watches: the Python port answers from these, in order, and asks no model. */
export type AnswerCall =
  | { kind: "generate"; prompt: string; reply: unknown }
  | { kind: "cached"; passages: string[]; output: unknown }
  | { kind: "rank"; queries: string[]; passages: string[]; output: unknown };

export interface Recording { calls: AnswerCall[]; failed: boolean }

/** `call()`, kept once it resolves. Not async, so a call that throws throws as the caller's own does; a call that
 * fails marks the recording failed (an abort or a model failure shows nothing). */
function watch<T>(recording: Recording, call: () => T, kept: (value: Awaited<T>) => AnswerCall): Promise<Awaited<T>> {
  let pending: T;
  try {
    pending = call();
  } catch (error) {
    recording.failed = true;
    throw error;
  }
  return Promise.resolve(pending).then((value) => {
    recording.calls.push(kept(value));
    return value;
  }, (error: unknown) => {
    recording.failed = true;
    throw error;
  });
}

export function watched(generate: (prompt: string) => Promise<string>, rank: KnowledgeRanking | undefined, recording: Recording) {
  const asked = (prompt: string) => watch(recording, () => generate(prompt), (reply) => ({ kind: "generate", prompt, reply }));
  if (!rank) return { generate: asked, rank };
  const ranking = ((queries: string[], passages: string[]) => {
    const shown = { queries: [...queries], passages: [...passages] };
    return watch(recording, () => rank(queries, passages), (output) => ({ kind: "rank", ...shown, output }));
  }) as KnowledgeRanking;
  if (rank.cached !== undefined && rank.cached !== null) {
    ranking.cached = (passages: string[]) => {
      const shown = [...passages];
      return watch(recording, () => rank.cached!(passages), (output) => ({ kind: "cached", passages: shown, output }));
    };
  }
  return { generate: asked, rank: ranking };
}

/** Whether `value` reads back from JSON as itself: no NaN, infinity, hole, undefined, function or class instance. */
function survivesJson(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) if (!(index in value) || !survivesJson(value[index])) return false;
    return true;
  }
  if (typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.values(value as object).every(survivesJson);
}

export const callSurvivesJson = (call: AnswerCall) =>
  call.kind === "generate" ? typeof call.reply === "string" : call.output === undefined || survivesJson(call.output);
