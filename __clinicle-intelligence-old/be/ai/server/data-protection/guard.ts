import type { ProviderInstance, TextGenerationOptions } from "../contracts.ts";
import { fishApiBase } from "../tts/fish.ts";
import type { OutboundRecord } from "./audit.ts";
import { deidentify } from "./deidentify.ts";
import { destinationOf, type Destination } from "./destination.ts";
import type { DataProtectionPolicy, Purpose } from "./policy.ts";
import { showDecision, showSpeech } from "./policy-shadow.ts";

type RefusalReason = NonNullable<OutboundRecord["reason"]>;
type InstanceEntry = Parameters<typeof destinationOf>[0];

const CONTENT: Record<Purpose, string> = { "knowledge-base": "Knowledge Base content", conversation: "conversations", speech: "recordings" };
const ALLOWANCE = { "knowledge-base": "knowledgeBase", conversation: "conversations", speech: "speech" } as const satisfies Record<Purpose, keyof DataProtectionPolicy>;

export class DataProtectionRefusal extends Error {
  readonly reason: RefusalReason;
  readonly engine: string;
  readonly purpose: Purpose;

  constructor(reason: RefusalReason, engine: string, purpose: Purpose) {
    super(reason === "unmasked-identifiers"
      ? "Data protection stopped this request: identifiers could not be removed from it."
      : `Data protection does not allow ${CONTENT[purpose]} to be sent to ${engine}.`);
    this.reason = reason;
    this.engine = engine;
    this.purpose = purpose;
  }
}

export type Decision = { allowed: true; destination: Destination } | { allowed: false; destination: Destination; reason: RefusalReason };

export interface SpeechTarget {
  provider: "local" | "fish";
  serviceUrl: string;
  engineUrl: string;
}

/** Every hop the audio takes: the speech service and the engine it forwards to, or Fish Audio. */
export function speechHops({ provider, serviceUrl, engineUrl }: SpeechTarget): { id: string; entry: InstanceEntry }[] {
  if (provider === "fish") return [{ id: "speech:fish", entry: { driver: "fish-audio", displayName: "Fish Audio", config: { url: fishApiBase() } } }];
  const local = (url: string) => ({ driver: "speech-local", displayName: "Local speech-to-text", config: { url } });
  return [{ id: "speech:local", entry: local(serviceUrl) }, { id: "speech:engine", entry: local(engineUrl) }];
}

export function decide(policy: DataProtectionPolicy, purpose: Purpose, instanceId: string, configured: Destination): Decision {
  const allowance = policy[ALLOWANCE[purpose]];
  const refusal = (reason: RefusalReason, destination: Destination): Decision => ({ allowed: false, destination, reason });
  if (allowance === "any") return { allowed: true, destination: configured };
  let destination = configured;
  if (policy.pinned) {
    const pin = policy.pinned.find(({ id }) => id === instanceId);
    if (!pin || pin.origin !== configured.origin) return refusal("not-pinned", { ...configured, kind: "hosted" });
    destination = { ...configured, kind: pin.destination };
  }
  if (destination.kind === "local") return { allowed: true, destination };
  if (allowance === "approved" && policy.approvedInstances.includes(instanceId)) return { allowed: true, destination };
  return refusal(policy.unreadable ? "policy-unreadable" : policy.untrusted ? "policy-untrusted" : allowance === "local-only" ? "local-only" : "not-approved", destination);
}

function decideFor(policy: DataProtectionPolicy, purpose: Purpose, instanceId: string, entry: InstanceEntry, model?: string): Decision {
  const configured = destinationOf(entry, model);
  const decision = decide(policy, purpose, instanceId, configured);
  showDecision(policy, purpose, instanceId, entry, model, configured, decision);
  return decision;
}

export function createDataProtection(deps: {
  policy(): DataProtectionPolicy;
  audit(record: OutboundRecord): void;
  refusalError?(refusal: DataProtectionRefusal): Error;
  now?(): Date;
}) {
  const now = deps.now ?? (() => new Date());
  const refuse = (refusal: DataProtectionRefusal) => deps.refusalError?.(refusal) ?? refusal;

  function writeRow(policy: DataProtectionPolicy, purpose: Purpose, call: OutboundRecord["call"], instanceId: string, decision: Decision, botId: string | undefined, characters: number) {
    const base = { at: now().toISOString(), purpose, call, instanceId, destination: decision.destination.kind, ...(botId ? { botId } : {}), characters, ...(policy.fingerprint ? { policy: policy.fingerprint } : {}) };
    deps.audit(decision.allowed ? { ...base, decision: "sent" } : { ...base, decision: "refused", reason: decision.reason });
  }

  function record(purpose: Purpose, call: OutboundRecord["call"], instanceId: string, entry: InstanceEntry, botId: string | undefined, characters: number, model?: string): Decision {
    const policy = deps.policy();
    const decision = decideFor(policy, purpose, instanceId, entry, model);
    writeRow(policy, purpose, call, instanceId, decision, botId, characters);
    return decision;
  }

  function check(purpose: Purpose, call: OutboundRecord["call"], instanceId: string, entry: InstanceEntry, botId: string | undefined, characters: number, model?: string) {
    const decision = record(purpose, call, instanceId, entry, botId, characters, model);
    if (!decision.allowed) throw refuse(new DataProtectionRefusal(decision.reason, decision.destination.engine, purpose));
  }

  return {
    decide(purpose: Purpose, instanceId: string, entry: InstanceEntry, model?: string): Decision {
      return decideFor(deps.policy(), purpose, instanceId, entry, model);
    },

    authorizeHelper(service: string): boolean {
      return record("conversation", "helper", `helper:${service}`, { driver: service, displayName: service }, undefined, 0).allowed;
    },

    /** Allowed only if every hop is; one row, naming the first refused hop (or the first hop), hosted if any hop is. */
    authorizeSpeech(target: SpeechTarget): Decision {
      const policy = deps.policy();
      const hops = speechHops(target).map(({ id, entry }) => {
        const configured = destinationOf(entry);
        return { id, entry, configured, decision: decide(policy, "speech", id, configured) };
      });
      const refused = hops.find(({ decision }) => !decision.allowed);
      const decision = (refused ?? hops.find(({ decision }) => decision.destination.kind === "hosted") ?? hops[0]!).decision;
      const named = (refused ?? hops[0]!).id;
      showSpeech(policy, hops, named, decision);
      writeRow(policy, "speech", "transcribe", named, decision, undefined, 0);
      return decision;
    },

    authorizeKnowledge(botId: string, instanceId: string, entry: InstanceEntry, model?: string): Decision {
      return record("knowledge-base", "text", instanceId, entry, botId, 0, model);
    },

    guardInstance(instance: ProviderInstance, entry: InstanceEntry): ProviderInstance {
      const { instanceId } = instance;
      const adapter = instance.adapter;
      const modelOf = (model?: string) => model ?? instance.models?.default;
      const guarded: ProviderInstance["adapter"] = {
        ...adapter,
        sendTurn: async (input) => {
          check("conversation", "turn", instanceId, entry, input.botId, input.text.length, modelOf(input.model));
          return adapter.sendTurn(input);
        },
      };
      if (typeof adapter.respondToRequest === "function") {
        const respond = adapter.respondToRequest.bind(adapter);
        guarded.respondToRequest = async (threadId, requestId, decision, ...rest) => {
          const allowed = record("conversation", "respond", instanceId, entry, undefined, decision.message?.length ?? 0, modelOf()).allowed;
          return respond(threadId, requestId, allowed ? decision : { ...decision, behavior: decision.behavior === "answer" ? "deny" : decision.behavior, message: undefined }, ...rest);
        };
      }
      if (adapter.steer) {
        const steer = adapter.steer.bind(adapter);
        guarded.steer = async (threadId, text, images) => {
          check("conversation", "steer", instanceId, entry, undefined, text.length, modelOf());
          return steer(threadId, text, images);
        };
      }
      if (adapter.cacheKeepWarm) {
        const warm = adapter.cacheKeepWarm;
        guarded.cacheKeepWarm = {
          ...warm,
          ping: async (threadId, options) => {
            check("conversation", "keep-warm", instanceId, entry, undefined, 0, modelOf());
            return warm.ping(threadId, options);
          },
          ...(warm.compact ? {
            compact: async (threadId: string, options: Parameters<NonNullable<typeof warm.compact>>[1]) => {
              check("conversation", "keep-warm", instanceId, entry, undefined, options.instructions.length, modelOf());
              return warm.compact!(threadId, options);
            },
          } : {}),
        };
      }
      (instance as { adapter: ProviderInstance["adapter"] }).adapter = guarded;
      const wrapText = (call: "text" | "memory-text", generate: (prompt: string, options?: TextGenerationOptions) => Promise<string>) =>
        async (prompt: string, options?: TextGenerationOptions) => {
          check("conversation", call, instanceId, entry, undefined, prompt.length, modelOf(options?.model));
          return generate(prompt, options);
        };
      const mutable = instance as { -readonly [K in keyof ProviderInstance]: ProviderInstance[K] };
      if (instance.generateText) mutable.generateText = wrapText("text", instance.generateText.bind(instance));
      if (instance.generateMemoryText) mutable.generateMemoryText = wrapText("memory-text", instance.generateMemoryText.bind(instance));
      if (instance.warmModel) {
        const warmModel = instance.warmModel.bind(instance);
        mutable.warmModel = async (model, signal) => {
          check("conversation", "keep-warm", instanceId, entry, undefined, 0, model);
          return warmModel(model, signal);
        };
      }
      if (instance.reviewPermission) {
        const review = instance.reviewPermission.bind(instance);
        mutable.reviewPermission = async (prompt, signal) => {
          check("conversation", "permission-review", instanceId, entry, undefined, prompt.length, modelOf());
          return review(prompt, signal);
        };
      }
      return instance;
    },

    guardKnowledgeText(botId: string, instanceId: string, entry: InstanceEntry, generate: (prompt: string) => Promise<string>, model?: string) {
      return async (prompt: string) => {
        const { destination } = decideFor(deps.policy(), "knowledge-base", instanceId, entry, model);
        if (destination.kind === "hosted" && deidentify(prompt).text !== prompt) {
          const { fingerprint } = deps.policy();
          deps.audit({ at: now().toISOString(), purpose: "knowledge-base", call: "text", instanceId, destination: destination.kind, decision: "refused", reason: "unmasked-identifiers", botId, characters: prompt.length, ...(fingerprint ? { policy: fingerprint } : {}) });
          throw refuse(new DataProtectionRefusal("unmasked-identifiers", destination.engine, "knowledge-base"));
        }
        check("knowledge-base", "text", instanceId, entry, botId, prompt.length, model);
        return generate(prompt);
      };
    },
  };
}

export type DataProtection = ReturnType<typeof createDataProtection>;
