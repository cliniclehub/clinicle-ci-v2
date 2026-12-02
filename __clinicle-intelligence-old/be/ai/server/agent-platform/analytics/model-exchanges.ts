// What the local model was sent and answered for one JsonModel call, attempt by attempt, kept only while the
// `analytics` shadow (Slice 5 step b of devops/docs/system_docs/python-backend-migration-analysis.md) watches that call:
// the Python port replays ollama.ts's attempts (its JSON.parse, the schema's parse and the one retry turn) from these.
// A call the shadow does not watch has no entry, so ollama.ts records nothing for it.

/** One attempt: the messages added after the system and user prompts (the retry turn), the reply's content, and the
 * model the reply names (or the one asked). */
export interface ModelExchange { sent: Array<{ role: string; content: string }>; content: string; model: string }

const watched = new WeakMap<object, ModelExchange[]>();

/** Starts keeping the attempts of `call`. */
export function watchExchanges(call: object): ModelExchange[] {
  const exchanges: ModelExchange[] = [];
  watched.set(call, exchanges);
  return exchanges;
}

/** Where ollama.ts keeps the attempts of `call`, when the shadow watches it. */
export const exchangesOf = (call: object): ModelExchange[] | undefined => watched.get(call);
