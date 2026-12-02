// The Node server's own data-protection policy code, one JSON request a line on stdin and one answer a line on
// stdout. Readers live across lines, so the files can change between reads. Every comparison the `policy` shadow would
// send is recorded as it would be sent, by a hook with room for all of them, once it is shown on the next turn.
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";

import { setShadowHook, type HeldCheck } from "../../../ai/server/shadow-hook.ts";
import { destinationOf } from "../../../ai/server/data-protection/destination.ts";
import { createDataProtection, decide, speechHops, type SpeechTarget } from "../../../ai/server/data-protection/guard.ts";
import { parseAdministratorPolicy, parsePolicy, policyReader, tighten, type DataProtectionPolicy, type PolicyChange } from "../../../ai/server/data-protection/policy.ts";
import { projectedEntry } from "../../../ai/server/data-protection/policy-shadow.ts";
import { enforcingCodeProtected, readAdministratorFile, serverIdentity, type TrustEnvironment } from "../../../ai/server/data-protection/trust.ts";

type Json = unknown;
const SPECIAL: Record<string, unknown> = { undefined, NaN: Number.NaN, "-0": -0 };

function revive(value: Json): unknown {
  if (Array.isArray(value)) return value.map(revive);
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value);
  if (entries.length === 1 && entries[0]![0] === "$js" && typeof entries[0]![1] === "string" && entries[0]![1] in SPECIAL) return SPECIAL[entries[0]![1]];
  const out: Record<string, unknown> = {};
  for (const [key, inner] of entries) out[key] = revive(inner);
  return out;
}

function answer(run: () => unknown): string {
  try {
    const value = run();
    return value === undefined ? "undefined" : JSON.stringify(value);
  } catch (error) {
    return `threw ${error instanceof Error ? error.constructor.name : typeof error}`;
  }
}

interface Shown { input: string; held: boolean }
let shown: Shown[] = [];
const hook = Object.assign((library: string, input: unknown, output: unknown, held?: HeldCheck) => {
  if (library !== "policy") return;
  const body = JSON.stringify({ input, output });
  shown.push({ input: body, held: held ? held((JSON.parse(body) as { input: unknown }).input) : false });
}, { wants: (library: string) => library === "policy", room: () => true, skipped: () => { shown.push({ input: "skipped", held: true }); } });
setShadowHook(hook);

function identityOf(value: unknown): TrustEnvironment {
  return revive(value) as TrustEnvironment;
}

const readers = new Map<string, { read: () => DataProtectionPolicy; changes: PolicyChange[] }>();
const protections = new Map<string, ReturnType<typeof createDataProtection>>();

const turn = () => new Promise((resolve) => setImmediate(resolve));

/** A recording's target with the OMB_FISH_AUDIO_API in force for it (`fishApi` absent: unset), which speechHops reads. */
function speechTarget(value: unknown): SpeechTarget {
  const { fishApi, ...target } = value as SpeechTarget & { fishApi?: string };
  if (fishApi === undefined) delete process.env.OMB_FISH_AUDIO_API;
  else process.env.OMB_FISH_AUDIO_API = fishApi;
  return target;
}

const handlers: Record<string, (request: Record<string, unknown>) => unknown> = {
  pure: (request) => ({
    parse: (request.parse as string[]).map((body) => [answer(() => parseAdministratorPolicy(body)), answer(() => parsePolicy(body))]),
    tighten: (request.tighten as Json[][]).map(([base, restriction]) => answer(() => tighten(revive(base) as DataProtectionPolicy, revive(restriction) as Parameters<typeof tighten>[1]))),
    destination: (request.destination as Json[][]).map(([entry, model]) => answer(() => destinationOf(revive(entry) as Parameters<typeof destinationOf>[0], revive(model) as string))),
    decide: (request.decide as Json[][]).map(([policy, purpose, id, configured]) => answer(() => decide(revive(policy) as DataProtectionPolicy, purpose as "conversation", id as string, revive(configured) as ReturnType<typeof destinationOf>))),
    dirname: (request.dirname as string[]).map((path) => dirname(path)),
    join: (request.join as string[][]).map((parts) => join(...parts)),
  }),
  projection: (request) => (request.cases as Json[][]).map(([entry, model]) => {
    const revived = revive(entry) as Parameters<typeof destinationOf>[0];
    const projected = projectedEntry(revived);
    return [answer(() => destinationOf(revived, revive(model) as string)),
      projected ? answer(() => destinationOf(projected.entry as Parameters<typeof destinationOf>[0], revive(model) as string)) : "held back"];
  }),
  speech: (request) => (request.cases as Json[][]).map(([policy, asked]) => {
    const target = speechTarget(asked);
    const rows: Array<{ instanceId: string; destination: string }> = [];
    const protection = createDataProtection({ policy: () => revive(policy) as DataProtectionPolicy, audit: (row) => rows.push(row) });
    return {
      hops: speechHops(target),
      answer: answer(() => {
        const decision = protection.authorizeSpeech(target);
        if (rows.length !== 1) throw new Error(`${rows.length} rows`);
        return { decision, instanceId: rows[0]!.instanceId, destination: rows[0]!.destination };
      }),
    };
  }),
  identity: () => serverIdentity(),
  trust: (request) => ({
    admin: (request.admin as Json[][]).map(([path, identity]) => answer(() => readAdministratorFile(path as string, identityOf(identity)))),
    code: (request.code as Json[][]).map(([identity, paths]) => answer(() => enforcingCodeProtected(identityOf(identity), paths as string[]))),
  }),
  reader: (request) => {
    const changes: PolicyChange[] = [];
    const options = request.options as { dataDir: string; administratorFile: string; administratorOverride?: string; identity: Json; codePaths: string[]; conversationsSetting?: string };
    const identity = identityOf(options.identity);
    const read = policyReader({
      dataDir: options.dataDir, administratorFile: options.administratorFile,
      ...(options.administratorOverride === undefined ? {} : { administratorOverride: options.administratorOverride }),
      ...(options.conversationsSetting === undefined ? {} : { conversationsSetting: options.conversationsSetting }),
      identity, codeProtection: () => enforcingCodeProtected(identity, options.codePaths), onChange: (change) => changes.push(change),
    });
    readers.set(request.id as string, { read, changes });
    protections.set(request.id as string, createDataProtection({ policy: read, audit: () => {} }));
    return null;
  },
  read: async (request) => {
    const reader = readers.get(request.id as string)!;
    shown = [];
    const policy = answer(() => reader.read());
    const changes = reader.changes.splice(0);
    await turn();
    return { policy, changes, shown };
  },
  guard: async (request) => {
    const protection = protections.get(request.id as string)!;
    const out: unknown[] = [];
    // A "speech" call's second part is its target.
    for (const [call, purpose, id, entry, model] of request.calls as Json[][]) {
      shown = [];
      const revived = revive(entry) as Parameters<typeof destinationOf>[0];
      const decision = answer(() => call === "speech" ? protection.authorizeSpeech(speechTarget(purpose))
        : call === "decide" ? protection.decide(purpose as "conversation", id as string, revived, revive(model) as string)
        : call === "helper" ? protection.authorizeHelper(id as string) : protection.authorizeKnowledge("bot", id as string, revived, revive(model) as string));
      await turn();
      out.push({ decision, shown });
    }
    return out;
  },
};

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const request = JSON.parse(line) as Record<string, unknown>;
  let reply: unknown;
  try {
    reply = await handlers[request.op as string]!(request);
  } catch (error) {
    reply = { error: String(error) };
  }
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}
