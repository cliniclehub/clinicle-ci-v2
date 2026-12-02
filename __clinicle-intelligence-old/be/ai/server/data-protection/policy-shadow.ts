// The `policy` shadow: each read of the data-protection policy and each decision the guard makes (a recording's over
// every hop it takes, as one), shown to the Python port, which recomputes them and says only whether it agrees. The
// guard always uses its own answer.
//
// Security invariants:
// - An engine instance's entry crosses only as its `driver`, its `displayName` and the URL `destinationOf` reads,
//   rebuilt from what `destinationOf` reads of it (scheme and host; a blob URL's inner origin), under the key it came
//   from; its other settings (API keys among them) and the rest of the URL never cross. A decision is counted skipped
//   when its URL holds a `@` (a user name or password in any reading); when the host to be sent is not as it is written
//   in the URL (URL parsing lowercases it, makes punycode of it, percent-decodes it) while a secret is held or the URL
//   shows a credential's shape; when its instance, driver, display name or model holds `@`, `://`, `?` or `#`; or when
//   one of those, the rebuilt URL or a string of the policy's instances holds a held secret or a credential's shape, in
//   its text or any part `new URL` gives it.
// - A pinned origin's host is lowercase or punycode, as URL parsing writes it, so a held value in it matches no check.
//   While a secret is held (or a scrubber cannot say), nothing that could carry one crosses: a decision or recording
//   whose policy pins an origin, and a read with the administrator file's text, are counted skipped.
// - A decision or recording is counted skipped, too, when a pinned or approved instance's name holds URL syntax.
// - A recording's hops cross as a decision's entry does, one each; the whole comparison is counted skipped when any hop
//   would be held back. The speech service's and the engine's URLs never cross but as that rebuilt form.
// - A read crosses with the policy files' text, the restriction kept from before and the install's conversations
//   setting as it was given (checked as a policy file's string is). It is counted skipped when any of them, a string
//   JSON.parse decodes from them (read on past any point it refuses) or an origin as URL parsing reads it (the
//   administrator file's origins are the only strings the port parses as URLs) holds a held secret or a
//   credential's shape; or when a string, or the text as written, holds `@` or a URL going on past its host, or an
//   origin is more than a scheme and host.
// - Only what is cheap is done inside the guarded call (asking for room, projecting the entry); serialising and every
//   held check run on the next turn of the event loop, on the copy that is sent, so neither the guard's answer nor the
//   audit row's `at` waits on them.
// - Verdicts are remembered by SHA-256 digest, never by text, and only while the held secrets stay the same.
import { hash } from "node:crypto";

import { heldSecretsGeneration, heldSecretsState, redactSecretsInText, scrubHeldSecrets } from "../../shared/redact.ts";
import { shadowed, shadowLater, shadowRoom, shadowSkipped, type HeldCheck } from "../shadow-hook.ts";
import type { Destination } from "./destination.ts";
import type { DataProtectionPolicy } from "./policy.ts";
import type { CodeProtection, TrustedRead } from "./trust.ts";

/** What a read of the data-folder file gave. */
export type OwnFileRead = { state: "absent" } | { state: "read"; content: string } | { state: "unusable" };

/** The restriction a reader keeps from the last data-folder file it read. */
export interface KeptRestriction { restriction: unknown; sha: string }

/** What one read of the policy found and gave. */
export interface PolicyRead {
  administrator: TrustedRead;
  overridden: boolean;
  code: CodeProtection;
  file: OwnFileRead;
  kept: KeptRestriction | null;
  /** The install's conversations setting as it was given, only while one is set. */
  conversationsSetting?: string;
  policy: DataProtectionPolicy;
  change: { fingerprint: string; administrator: string; code: string; dataFolder: string; conversationsSetting?: string };
  keptAfter: KeptRestriction | null;
}

/** The most UTF-16 units of policy text a read is shown with; a read past it is counted dropped. */
export const POLICY_TEXT_MAX = 256 * 1024;

const URL_PARTS = ["href", "origin", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"] as const;
const ESCAPES = new Map([['"', '"'], ["\\", "\\"], ["/", "/"], ["b", "\b"], ["f", "\f"], ["n", "\n"], ["r", "\r"], ["t", "\t"]]);
const LONE_SURROGATE = /[\uD800-\uDFFF]/gu;
const VERDICTS_MAX = 1_000;
/** What stands before a URL's host as written: the scheme (a blob URL's inner one too) and its slashes. */
const BEFORE_HOST = /^[^a-z]*(?:blob:)?[a-z]+:[/\\]*/iu;
/** A URL with a path, query or fragment after its host, in a policy file's strings. */
const PAST_HOST = /:[/\\]{2}[^\s/\\?#]*[/\\?#]\S/u;
/** All a policy's origin may be: a host, after `scheme://` or not, with at most one slash after it. */
const BARE_ORIGIN = /^(?:[a-z][a-z0-9+.-]*:(?:\/\/)?)?[^/\\?#]*\/?$/iu;
const LABEL_URL_SYNTAX = /@|:\/\/|[?#]/u;

let verdicts: { generation: string; held: Map<string, boolean> } | null = null;

function remembered(text: string, judge: () => boolean): boolean {
  const generation = heldSecretsGeneration();
  if (generation === null) return judge();
  if (verdicts?.generation !== generation || verdicts.held.size > VERDICTS_MAX) verdicts = { generation, held: new Map() };
  const key = hash("sha256", text, "base64");
  const known = verdicts.held.get(key);
  if (known !== undefined) return known;
  const held = judge();
  verdicts.held.set(key, held);
  return held;
}

const scrubOrRedactChanges = (text: string) => scrubHeldSecrets(text) !== text || redactSecretsInText(text) !== text;
/** Whether a secret is held now, or may be: a scrubber that cannot say what it holds. */
const mayHold = () => heldSecretsState()?.holds !== false;

function parsedUrl(text: string): URL | null {
  if (!text.includes(":")) return null;
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/** Whether `found` holds for `text`, for it as URL parsing reads it (each lone surrogate U+FFFD), or for any part of
 * the URL it parses to. */
function foundInText(text: string, found: (text: string) => boolean): boolean {
  if (found(text)) return true;
  const wellFormed = text.replace(LONE_SURROGATE, "�");
  if (wellFormed !== text && found(wellFormed)) return true;
  const url = parsedUrl(text);
  return url !== null && URL_PARTS.some((part) => found(url[part]));
}

/** Every string literal in `text` as JSON.parse decodes it, read on past any point it refuses. */
export function jsonStrings(text: string): string[] {
  const found: string[] = [];
  let at = text.indexOf('"');
  while (at !== -1) {
    const pieces: string[] = [];
    let from = at + 1;
    let index = from;
    for (; index < text.length && text[index] !== '"'; index += 1) {
      if (text[index] !== "\\") continue;
      pieces.push(text.slice(from, index));
      const escaped = ESCAPES.get(text[index + 1] ?? "");
      const code = text.slice(index + 2, index + 6);
      if (escaped !== undefined) {
        pieces.push(escaped);
        index += 1;
      } else if (text[index + 1] === "u" && /^[0-9a-fA-F]{4}$/u.test(code)) {
        pieces.push(String.fromCharCode(Number.parseInt(code, 16)));
        index += 5;
      } else {
        pieces.push("\\");
      }
      from = index + 1;
    }
    pieces.push(text.slice(from, index));
    found.push(pieces.join(""));
    at = index < text.length ? text.indexOf('"', index + 1) : -1;
  }
  return found;
}

/** The string values of every `origin` key in `text` read as JSON, at any depth; none when it is not JSON. */
export function originsIn(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const origins: string[] = [];
  const stack: unknown[] = [parsed];
  while (stack.length) {
    const item = stack.pop();
    if (Array.isArray(item)) stack.push(...item);
    else if (item && typeof item === "object") {
      for (const [key, value] of Object.entries(item)) {
        if (key === "origin" && typeof value === "string") origins.push(value);
        else stack.push(value);
      }
    }
  }
  return origins;
}

/** The decoded strings are checked as one text, a line each: a value inside one string is inside the text, and a
 * value only the joins make up holds the read back too, which costs a comparison, never a secret. */
function heldInPolicyText(text: unknown): boolean {
  if (typeof text !== "string") return false;
  return remembered(`text\0${text}`, () => {
    const strings = jsonStrings(text).join("\n");
    // As written too, for what malformed text holds outside any string; a quote ends a URL there.
    const written = text.replaceAll('"', "\n");
    return scrubOrRedactChanges(text) || scrubOrRedactChanges(strings) || [strings, written].some((shown) => shown.includes("@") || PAST_HOST.test(shown)) ||
      originsIn(text).some((origin) => !BARE_ORIGIN.test(origin) || foundInText(origin, scrubOrRedactChanges));
  });
}

/** Whether a read as it was sent shows, or lets the port build, a held secret, a credential's shape or more of a URL
 * than its scheme and host; one with the administrator file's text is held back whole while a secret may be held. */
export function heldInRead(sent: unknown): boolean {
  const { administrator, file, kept, conversationsSetting } = sent as { administrator?: { content?: unknown }; file?: { content?: unknown }; kept?: { restriction?: unknown } | null; conversationsSetting?: unknown };
  return (administrator?.content !== undefined && mayHold()) ||
    heldInPolicyText(administrator?.content) || heldInPolicyText(file?.content) || heldInPolicyText(JSON.stringify(kept?.restriction)) ||
    heldInPolicyText(JSON.stringify(conversationsSetting));
}

/** Whether a decision as it was sent shows a held secret or a credential's shape: in its instance, model, the entry's
 * driver, display name or URL, any part of what `new URL` makes of one, or the policy's instances; or URL syntax in
 * any of those labels. */
export function heldInDecision(sent: unknown): boolean {
  const { policy, instanceId, model, entry } = sent as { policy?: unknown; instanceId?: unknown; model?: unknown; entry?: { driver?: unknown; displayName?: unknown; config?: { url?: unknown; baseUrl?: unknown } } };
  const labels = [instanceId, model, entry?.driver, entry?.displayName];
  if (labels.some((label) => typeof label === "string" && LABEL_URL_SYNTAX.test(label))) return true;
  return heldInPolicy(policy) || [...labels, entry?.config?.url ?? entry?.config?.baseUrl]
    .some((text) => typeof text === "string" && remembered(`decision\0${text}`, () => foundInText(text, scrubOrRedactChanges)));
}

/** A decision's policy came from the files a read shows: it is held back for a pinned origin while a secret may be
 * held and for URL syntax in a name it pins or approves, and those names and origins are checked as one text. */
function heldInPolicy(policy: unknown): boolean {
  if (!policy) return false;
  const { pinned = [], approvedInstances } = policy as DataProtectionPolicy;
  if (pinned.some(({ origin }) => origin !== undefined) && mayHold()) return true;
  if ([...pinned.map(({ id }) => id), ...approvedInstances].some((id) => LABEL_URL_SYNTAX.test(id))) return true;
  const text = [...pinned.flatMap(({ id, origin }) => [id, origin ?? ""]), ...approvedInstances].join("\n");
  return remembered(`policy\0${text}`, () => scrubOrRedactChanges(text));
}

/** Whether the host that crosses for `raw` is not as `raw` writes it, with something it could hide: URL parsing
 * lowercases a host, makes punycode of it and percent-decodes it, and a value so changed matches no check of what is
 * sent. */
function heldInHost(raw: string): boolean {
  const url = parsedUrl(raw);
  if (!url || url.origin === "null") return false;
  const { host } = url.protocol === "blob:" ? new URL(url.origin) : url;
  if (raw.slice(BEFORE_HOST.exec(raw)?.[0].length).startsWith(host)) return false;
  return mayHold() || redactSecretsInText(raw) !== raw;
}

/** The URL `destinationOf` reads, rebuilt from only what it reads of it: "" for one that does not parse; `x:` for one
 * with an opaque origin, which `destinationOf` reads only as that, so not even its scheme or host crosses; else its
 * scheme and host, or a blob URL's inner origin. null for one holding `@`, which may carry a user name or password in
 * some reading (`user:pw@host` with no scheme parses as the scheme `user:`). */
export function rebuiltUrl(raw: string): string | null {
  if (raw.includes("@")) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "";
  }
  if (url.origin === "null") return "x:";
  return url.protocol === "blob:" ? `blob:${url.origin}` : `${url.protocol}//${url.host}/`;
}

/** The entry as it crosses (`entry`), with the URL it was rebuilt from (`raw`, which stays here), or null when it is
 * held back. */
export function projectedEntry(entry: unknown): { entry: unknown; raw?: string } | null {
  if (entry === undefined || entry === null) return { entry };
  if (typeof entry !== "object") return { entry: {} };
  const { driver, displayName, config } = entry as { driver?: unknown; displayName?: unknown; config?: unknown };
  const projected: Record<string, unknown> = {};
  let raw: string | undefined;
  if (typeof driver === "string") projected.driver = driver;
  if (typeof displayName === "string") projected.displayName = displayName;
  if (config && typeof config === "object") {
    const { url, baseUrl } = config as { url?: unknown; baseUrl?: unknown };
    const key = typeof url === "string" ? "url" : typeof baseUrl === "string" ? "baseUrl" : null;
    if (key === null) projected.config = {};
    else {
      raw = (key === "url" ? url : baseUrl) as string;
      const rebuilt = rebuiltUrl(raw);
      if (rebuilt === null) return null;
      projected.config = { [key]: rebuilt };
    }
  }
  return { entry: projected, ...(raw === undefined ? {} : { raw }) };
}

function later(input: unknown, output: unknown, held: HeldCheck): void {
  shadowLater("policy", () => shadowed("policy", input, output, held));
}

/** Shows one decision: the policy, purpose and instance, the instance's entry as projected, the model, and what
 * destinationOf and decide answered. A model that is not a string, and an entry held back, are counted skipped. */
export function showDecision(
  policy: DataProtectionPolicy, purpose: string, instanceId: string, entry: unknown, model: unknown, configured: Destination, decision: unknown,
): void {
  try {
    if (!shadowRoom("policy")) return;
    if (model !== undefined && typeof model !== "string") return shadowSkipped("policy");
    const projected = projectedEntry(entry);
    if (!projected) return shadowSkipped("policy");
    const input = { kind: "decide", policy, purpose, instanceId, entry: projected.entry, ...(model === undefined ? {} : { model }) };
    const { raw } = projected;
    later(input, { configured, decision }, (sent) => heldInDecision(sent) || (raw !== undefined && heldInHost(raw)));
  } catch {
    // The decision stands whatever the shadow does.
  }
}

/** Whether a recording's policy or any of its hops as they were sent shows what heldInDecision looks for. */
export function heldInSpeech(sent: unknown): boolean {
  const { policy, hops } = sent as { policy?: unknown; hops: unknown[] };
  return heldInPolicy(policy) || hops.some(heldInDecision);
}

/** Shows one recording's decision (authorizeSpeech): the policy, each hop's instance and entry as projected, and what
 * destinationOf and decide answered for each, the instance the audit row names and the decision given. A hop whose
 * entry is held back holds back the whole comparison, counted skipped once. */
export function showSpeech(
  policy: DataProtectionPolicy,
  hops: readonly { id: string; entry: unknown; configured: Destination; decision: unknown }[],
  instanceId: string,
  decision: unknown,
): void {
  try {
    if (!shadowRoom("policy")) return;
    const sent: { instanceId: string; entry: unknown }[] = [];
    const raws: string[] = [];
    for (const { id, entry } of hops) {
      const projected = projectedEntry(entry);
      if (!projected) return shadowSkipped("policy");
      sent.push({ instanceId: id, entry: projected.entry });
      if (projected.raw !== undefined) raws.push(projected.raw);
    }
    const answered = hops.map((hop) => ({ configured: hop.configured, decision: hop.decision }));
    later({ kind: "speech", policy, hops: sent }, { hops: answered, instanceId, decision }, (shown) => heldInSpeech(shown) || raws.some(heldInHost));
  } catch {
    // The decision stands whatever the shadow does.
  }
}

/** Shows one read: what the administrator file, the enforcing code's check and the data-folder file gave, the
 * restriction kept from before, and the policy, change and restriction the read gave. */
export function showRead(read: () => PolicyRead): void {
  try {
    if (!shadowRoom("policy")) return;
    const { administrator, overridden, code, file, kept, conversationsSetting, policy, change, keptAfter } = read();
    const units = (administrator.trusted ? administrator.content.length : 0) + (file.state === "read" ? file.content.length : 0) + (conversationsSetting?.length ?? 0);
    if (units > POLICY_TEXT_MAX) return shadowSkipped("policy", "large");
    const input = {
      kind: "read", administrator, overridden, code: code.protected ? code : { protected: false, reason: code.reason }, file, kept,
      ...(conversationsSetting === undefined ? {} : { conversationsSetting }),
    };
    later(input, { policy, change, kept: keptAfter }, heldInRead);
  } catch {
    // The policy stands whatever the shadow does.
  }
}
