// Keeping secrets out of text that crosses a trust boundary: the native
// protocol log, tool titles, activity chips. The log keeps the shape (the
// name, the length) and loses the values.

/** Keep repeated redaction byte-for-byte stable. Persisted payloads can pass
 * through both a content scrub and the store-wide scrub; re-masking our own
 * marker would change its reported length (and any hash over the payload). */
const REDACTION_MARKER = /^«redacted \d+ chars»$/;

export const mask = (value: string) => (REDACTION_MARKER.test(value) ? value : `«redacted ${value.length} chars»`);

// High precision on purpose: a generic "long hex/base64" heuristic would
// rewrite real code in the transcript, so only shapes that are unmistakably
// credentials match.

const KEY_PREFIXES: RegExp[] = [
  /\bom[dg]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // desktop device and model-only credentials
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, // anthropic / openai
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // stripe secret and restricted keys
  /\bxai-[A-Za-z0-9_-]{20,}/g, // xai (grok)
  /\bgsk_[A-Za-z0-9]{40,}/g, // groq
  /\bcsk-[A-Za-z0-9]{32,}/g, // cerebras
  /\bLLM\|\d{6,}\|[A-Za-z0-9_-]{16,}/g, // meta model api
  /\bhf_[A-Za-z0-9]{30,}/g, // hugging face
  /\bpypi-AgE[A-Za-z0-9_-]{82,}/g, // pypi and testpypi api tokens (macaroons)
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, // github classic
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g, // github fine-grained
  /\bgl(?:pat|dt|rtr?)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*/g, // gitlab personal, deploy and runner tokens (routable ones carry .-parts)
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/g, // slack
  /\bxapp-\d-[A-Za-z0-9-]{20,}/g, // slack app-level (socket mode) tokens
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // aws access key id, long-term (AKIA) or temporary STS (ASIA)
  /\bAIza[0-9A-Za-z_-]{30,}/g, // google api key
  /\bnpm_[A-Za-z0-9]{20,}/g, // npm
  /\bntn_[A-Za-z0-9]{46}(?![A-Za-z0-9_-])/g, // notion integration tokens
  /\bpplx-[A-Za-z0-9]{48}(?![A-Za-z0-9_-])/g, // perplexity api keys
  /\bwhsec_[A-Za-z0-9_-]{20,}/g, // webhook secrets, alone or in an automation's address
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // sendgrid api keys
  /\bbak_[A-Za-z0-9_-]{20,}/g, // Bot API keys
];
const KEY_PREFIX_TESTS = KEY_PREFIXES.map((re) => new RegExp(re.source));
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** Security invariant: a sticky `pattern` that matches only in a text where `needs` finds, begins only where `start`
 * finds, and, failing at one start, fails at every later start in the same run of `run` characters but the last `tail`. */
interface RunPattern { pattern: RegExp; needs: RegExp; start: RegExp; run: RegExp; tail: number }

/** Security invariant: the matches of `pattern` made global, exactly, in time linear in the text. */
function* runMatches(text: string, { pattern, needs, start, run, tail }: RunPattern): Generator<RegExpExecArray> {
  if (!needs.test(text)) return;
  let at = 0;
  let next = -1;
  while (at < text.length) {
    if (next < at) {
      start.lastIndex = at;
      next = start.exec(text)?.index ?? text.length;
    }
    if (next >= text.length) return;
    pattern.lastIndex = next;
    const match = pattern.exec(text);
    if (match) {
      at = match.index + match[0].length;
      yield match;
      continue;
    }
    run.lastIndex = next;
    run.test(text);
    at = Math.max(next + 1, run.lastIndex - tail);
  }
}

function replaceRuns(text: string, runPattern: RunPattern, replace: (match: RegExpExecArray) => string): string {
  let out = "";
  let kept = 0;
  for (const match of runMatches(text, runPattern)) {
    out += text.slice(kept, match.index) + replace(match);
    kept = match.index + match[0].length;
  }
  return out + text.slice(kept);
}

const JWT: RunPattern = {
  pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/y,
  needs: /eyJ/,
  start: /\beyJ/g,
  run: /[A-Za-z0-9_-]*/y,
  tail: 0,
};

/** Only shapes that are unmistakably a credential (a provider's key prefix, a private key block), never a name or a
 * placeholder: text holding one is a credential store, not instructions. */
export function holdsCredential(text: string): boolean {
  return PRIVATE_KEY_BLOCK.test(text) || KEY_PREFIX_TESTS.some((re) => re.test(text)) || !runMatches(text, JWT).next().done;
}
const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{12,})/g;
/** `Authorization: Basic dXNlcjpwYXNz`: the base64 is `user:password` in the clear. Only after an
 * Authorization header, so prose like "Basic configuration" stays. */
const BASIC_AUTH = /(\bAuthorization["']?\s*[:=]\s*["']?Basic\s+)([A-Za-z0-9+/]{4,}={0,2})(?![A-Za-z0-9._~+/=-])/gi;
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/g;

/** Security invariant: replaces exactly what `/(-----BEGIN [A-Z ]*PRIVATE KEY-----)([\s\S]*?)(-----END [A-Z ]*PRIVATE
 * KEY-----)/g` matches, in time linear in the text. */
function maskPemBlocks(text: string): string {
  let out = "";
  let kept = 0;
  PEM_BEGIN.lastIndex = 0;
  for (let open = PEM_BEGIN.exec(text); open; open = PEM_BEGIN.exec(text)) {
    PEM_END.lastIndex = PEM_BEGIN.lastIndex;
    const close = PEM_END.exec(text);
    if (!close) break;
    out += `${text.slice(kept, open.index)}${open[0]}\n${mask(text.slice(PEM_BEGIN.lastIndex, close.index).trim())}\n${close[0]}`;
    kept = PEM_BEGIN.lastIndex = PEM_END.lastIndex;
  }
  return out + text.slice(kept);
}

const SECRET_NAMES = "api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key";
/** key=value / key: value / key="value" where the key is secret-shaped.
 * The value must be a single token of some length; prose after a colon
 * ("password: leave blank…") has spaces and does not match. */
const KEY_VALUE: RunPattern = {
  pattern: new RegExp(String.raw`\b((?:[A-Za-z0-9_-]*_)?(?:${SECRET_NAMES})s?)(["']?\s*[=:]\s*)(["']?)([A-Za-z0-9._~+/=-]{8,})\3`, "iy"),
  needs: new RegExp(String.raw`(?:${SECRET_NAMES})s?["']?\s*[=:]`, "i"),
  start: /\b[A-Za-z0-9_-]/gi,
  run: /[A-Za-z0-9_-]*/iy,
  tail: "authorizations".length,
};
/** `X_KEY=value`, `xai-key=value`: an assignment to a name that ENDS in key
 * is a credential whatever the value looks like, so no length floor. The
 * separator before `key` is what keeps `hotkey=` and `keyboard=` out. */
const KEY_SUFFIX_ASSIGNMENT: RunPattern = {
  pattern: /\b([A-Za-z][A-Za-z0-9_-]*[_-]key)s?(=)(["']?)([A-Za-z0-9._~+/=-]+)\3/iy,
  needs: /[_-]keys?=/i,
  start: /\b[A-Za-z]/gi,
  run: /[A-Za-z0-9_-]*/iy,
  tail: 0,
};
/** `--token abc`, `--password=abc`: the flag names a secret; the value is
 * whatever single token follows, never another flag. */
const SECRET_FLAG = /(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|\s+))(["']?)(?!-)([A-Za-z0-9._~+/=-]+)\2/gi;
/** `scheme://user:secret@host` — the password in a URL's userinfo. */
const URL_USERINFO: RunPattern = {
  pattern: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:)([^\s/@'"«»]+)(@)/iy,
  needs: /:\/\/[^\s/:@'"]+:[^\s/@'"«»]+@/,
  start: /\b[a-z]/gi,
  run: /[a-z0-9+.-]*/iy,
  tail: 0,
};

// A saved website password has no shape: it is known by value. The server
// registers a scrubber for the values it holds, and every redaction below
// runs it first. Nothing registers one in a client, where this is a no-op.

/** What a held secret becomes wherever it would have appeared. */
export const HELD_SECRET_MASK = "••••••";

/** What a scrubber holds now. `generation` changes whenever what it holds does: when it starts holding a value it did
 * not hold before, and when it lets one go (it may change at other times too); `holds` is false only while it would
 * mask nothing. `forms`, where it can list them: every text it masks wherever it is a substring (a one-time code too,
 * though it masks one only where no digit touches it), for finding a held value no one text holds whole
 * (knowledge-base/held-cuts.ts). */
export interface HeldSecretsState { generation: number; holds: boolean; forms?: readonly string[] }

/** The texts a scrubber masks now: each of `forms` wherever it is a substring, each of `codes` (one-time codes) only
 * where no digit touches it. */
export interface HeldTexts { forms: readonly string[]; codes?: Iterable<string> }

/** A part of a text, from `start` up to `end`. */
export type Stretch = [start: number, end: number];

/** Adds the stretches of `text` that occurrences of `form` cover, one that runs into itself as one. Security invariant:
 * every place counts, one starting inside another too. Where the occurrences repeat, the repeat is walked unit by unit
 * instead of searched at each place, so a long repeating value costs no more than the text is long. */
function addStretches(text: string, form: string, stretches: Stretch[]): void {
  for (let at = form ? text.indexOf(form) : -1; at !== -1;) {
    const start = at;
    let next = text.indexOf(form, at + 1);
    while (next !== -1 && next < at + form.length) {
      const period = next - at;
      let reach = next + form.length;
      while (reach < text.length && text.charCodeAt(reach) === text.charCodeAt(reach - period)) reach++;
      at = next + Math.floor((reach - form.length - next) / period) * period;
      next = text.indexOf(form, at + 1);
    }
    stretches.push([start, at + form.length]);
    at = next;
  }
}

/** Every place in `text` that one of `forms` covers, overlapping places of one form as one (maskHeld's `also`). */
export function placesOf(text: string, forms: Iterable<string>): Stretch[] {
  const places: Stretch[] = [];
  for (const form of forms) addStretches(text, form, places);
  return places;
}

/** What a masked stretch becomes: the one of `length` characters that starts at `from` and ends before `to`. */
type Fill = (length: number, from: number, to: number) => string;

/** `text` with each stretch replaced by its `fill`, overlapping ones as one; two that only touch stay two. */
function replaceStretches(text: string, stretches: Stretch[], fill: Fill): string {
  let out = "";
  let kept = 0;
  let from = 0;
  let to = 0;
  for (const [start, end] of stretches.sort((a, b) => a[0] - b[0])) {
    if (start < to) {
      to = Math.max(to, end);
      continue;
    }
    if (to) {
      out += text.slice(kept, from) + fill(to - from, from, to);
      kept = to;
    }
    from = start;
    to = end;
  }
  return to ? out + text.slice(kept, from) + fill(to - from, from, to) + text.slice(to) : text;
}

const DIGIT = /\d/;

/** `text` with the held texts masked, and with them the stretches in `also` (places in `text` its caller knows to hold
 * part of a value). Security invariant: every occurrence is found in the text as given, and those
 * that overlap are masked as one, so no value's mask leaves part of a longer one, or of one it runs into, whichever
 * scrubber holds either. A code counts only where no digit touches it, a digit masked here aside. `fill`: what a masked
 * stretch becomes (held-cuts.ts keeps each character's place). */
export function maskHeld(text: string, held: readonly HeldTexts[], also: readonly Stretch[] = [], fill: Fill = () => HELD_SECRET_MASK): string {
  const stretches: Stretch[] = [...also];
  for (const { forms } of held) for (const form of forms) addStretches(text, form, stretches);
  // `text` as masked so far, place for place: what a code's neighbours are read in.
  let shown: string | undefined;
  for (const { codes } of held) {
    for (const code of codes ?? []) {
      let found = false;
      for (let at = code ? text.indexOf(code) : -1; at !== -1; at = text.indexOf(code, at + 1)) {
        shown ??= replaceStretches(text, stretches, (length) => "\u2022".repeat(length));
        if (DIGIT.test(shown.charAt(at - 1)) || DIGIT.test(shown.charAt(at + code.length))) continue;
        stretches.push([at, at + code.length]);
        found = true;
      }
      if (found) shown = undefined;
    }
  }
  return replaceStretches(text, stretches, fill);
}

const heldSecretScrubbers = new Map<(text: string) => string, { registration: number; state: (() => HeldSecretsState) | null; texts: (() => HeldTexts) | null }>();
let registrations = 0;

/** Register a scrubber for held secret values, with what it holds if it can say; returns its removal. `texts`: what
 * `scrub` masks, as maskHeld reads it. scrubHeldSecrets then masks those itself, together with every other scrubber's,
 * and does not call `scrub`; every scrubber the server registers gives it. */
export function addHeldSecretScrubber(scrub: (text: string) => string, state?: () => HeldSecretsState, texts?: () => HeldTexts): () => void {
  registrations += 1;
  heldSecretScrubbers.set(scrub, { registration: registrations, state: state ?? null, texts: texts ?? null });
  return () => { heldSecretScrubbers.delete(scrub); };
}

/** What every registered scrubber holds, or null when one cannot say. A text found to hold no secret holds none for
 * as long as `generation` stays the same: it names each registered scrubber that holds a value, with its generation,
 * so it changes once one starts holding another value or lets one go, and not for a scrubber that holds none (it
 * masks nothing). "" exactly while none holds anything, when scrubHeldSecrets changes no text. */
export function heldSecretsState(): { generation: string; holds: boolean } | null {
  const holding: string[] = [];
  for (const { registration, state } of heldSecretScrubbers.values()) {
    if (!state) return null;
    const now = state();
    if (now.holds) holding.push(`${registration}:${now.generation}`);
  }
  return { generation: holding.join(","), holds: holding.length > 0 };
}

/** Every form the scrubbers holding a value mask (HeldSecretsState.forms), longest first whichever scrubber holds
 * each (so replacing them one by one never breaks a longer one that contains a shorter), or null when one cannot list
 * them or saying throws. */
export function heldSecretForms(): readonly string[] | null {
  try {
    return listedForms();
  } catch {
    return null;
  }
}

/** heldSecretForms, but throwing where saying throws, which a caller may tell from a scrubber that lists nothing. */
function listedForms(): string[] | null {
  const forms: string[] = [];
  for (const { state } of heldSecretScrubbers.values()) {
    const now = state?.();
    if (!now) return null;
    if (!now.holds) continue;
    if (!now.forms) return null;
    forms.push(...now.forms);
  }
  return forms.sort((a, b) => b.length - a.length);
}

/** `masked`, a text already masked, as it may follow `lead` (a model's fixed instruction): the mask alone where a held
 * value runs from the end of `lead` into it as far as its first mask. Security invariant: another value's mask hides
 * the rest of that one, so what shows of it, before the mask or after, must not be sent (CONTINUE C4). The values are
 * those the scrubbers list (heldSecretForms; every scrubber the server registers lists its own): while saying what one
 * holds throws, any masked text after a `lead` becomes the mask alone. */
export function maskHeldAfter(lead: string, masked: string): string {
  const at = masked.indexOf(HELD_SECRET_MASK);
  if (!lead || at === -1) return masked;
  let forms: string[] | null;
  try {
    forms = listedForms();
  } catch {
    return HELD_SECRET_MASK;
  }
  if (forms === null) return masked;
  const head = masked.slice(0, at);
  const runsIn = (form: string) => {
    for (let size = Math.min(form.length - 1, lead.length); size > 0; size--) {
      if (lead.endsWith(form.slice(0, size)) && form.startsWith(head, size)) return true;
    }
    return false;
  };
  return forms.some(runsIn) ? HELD_SECRET_MASK : masked;
}

/** Every form the scrubbers mask wherever it is a substring (HeldTexts.forms: saved passwords and secrets, passwords
 * filled this run), one-time codes left out, or null when a scrubber cannot list them or listing throws. */
export function heldLastingForms(): readonly string[] | null {
  try {
    const forms: string[] = [];
    for (const { texts } of heldSecretScrubbers.values()) {
      if (!texts) return null;
      forms.push(...texts().forms);
    }
    return forms;
  } catch {
    return null;
  }
}

/** The shortest first part of a held value that a cut leaves which is still hidden (DECISIONS 108). */
export const HELD_CUT_MIN = 6;

/** `text`, cut to a length at its end, masked where the first HELD_CUT_MIN or more characters of a held value (one-time
 * codes aside) end exactly there: that part, any held value running into it, and the text before it as
 * scrubHeldSecrets masks it (DECISIONS 108). `trimmed`: how many characters of whitespace a trim took from the cut
 * end, so the value goes on with exactly that much whitespace there. Null when no such part ends there, nothing held
 * included. */
export function scrubHeldCut(text: string, trimmed = 0): string | null {
  const lasting = text.length >= HELD_CUT_MIN ? heldLastingForms() : null;
  let from = text.length;
  for (const form of lasting ?? []) {
    if (trimmed && !/\s/u.test(form)) continue;
    for (let size = Math.min(form.length - (trimmed || 1), text.length); size >= HELD_CUT_MIN && text.length - size < from; size--) {
      if (text.endsWith(form.slice(0, size)) && (!trimmed || /^\s+$/u.test(form.slice(size, size + trimmed)))) from = text.length - size;
    }
  }
  if (from === text.length) return null;
  // A held value that runs into the masked end is masked with it, so no part of it is left before the mask.
  const all = heldSecretForms() ?? lasting!;
  for (let moved = true; moved;) {
    moved = false;
    for (const form of all) {
      const at = form ? text.lastIndexOf(form, from - 1) : -1;
      if (at !== -1 && at + form.length > from) { from = at; moved = true; }
    }
  }
  return scrubHeldSecrets(text.slice(0, from)) + HELD_SECRET_MASK;
}

/** A stored text as it is read out: one cut to `max` characters, as scrubHeldCut masks it. `trimmed`: the text was
 * trimmed after its cut (a schema's `.trim()`), so one that is shorter by whitespace the held value goes on with was
 * cut there too. */
export const readCut = <Text>(text: Text, max: number, { trimmed = false } = {}): Text => typeof text !== "string" ? text
  : text.length === max ? (scrubHeldCut(text) ?? text) as Text
  : trimmed && text.length < max ? (scrubHeldCut(text, max - text.length) ?? text) as Text : text;

/** Whether any string of a JSON value (its keys too) holds the first HELD_CUT_MIN characters of a lasting held value
 * longer than that, which a cut may have left (DECISIONS 108); true when what is held cannot be listed. */
export function holdsHeldStart(value: unknown): boolean {
  const lasting = heldLastingForms();
  if (!lasting) return true;
  const starts = lasting.filter((form) => form.length > HELD_CUT_MIN).map((form) => form.slice(0, HELD_CUT_MIN));
  const holds = (item: unknown): boolean => typeof item === "string" ? starts.some((start) => item.includes(start))
    : Boolean(item) && typeof item === "object" && Object.entries(item as object).some(([key, one]) => holds(key) || holds(one));
  return starts.length > 0 && holds(value);
}

/** heldSecretsState's generation, or null when a scrubber cannot say what it holds or saying throws. */
export function heldSecretsGeneration(): string | null {
  try {
    return heldSecretsState()?.generation ?? null;
  } catch {
    return null;
  }
}

export function scrubHeldSecrets(text: string): string {
  return scrubHeldSecretsAnd(text, []);
}

/** scrubHeldSecrets, masking `also` with the held values (maskHeld). A caller that finds a value respelled must give its
 * place here: masking it first, or after, could leave part of a value that overlaps it. */
export function scrubHeldSecretsAnd(text: string, also: readonly Stretch[], fill?: Fill): string {
  if (!text || (heldSecretScrubbers.size === 0 && also.length === 0)) return text;
  const held: HeldTexts[] = [];
  for (const { texts } of heldSecretScrubbers.values()) if (texts) held.push(texts());
  let out = maskHeld(text, held, also, fill);
  // One that lists no texts masks what is left, on its own.
  for (const [scrub, { texts }] of heldSecretScrubbers) if (!texts) out = scrub(out);
  return out;
}

/** Asked of masks in text order: whether one of `places`, each part of the stretches masked, is part of the mask over
 * `from` to `to`. Such a place starts in it, so one pass over the places answers every mask. */
export function inMask(places: readonly Stretch[]): (from: number, to: number) => boolean {
  const starts = places.map(([start]) => start).sort((a, b) => a - b);
  let next = 0;
  return (from, to) => {
    while (next < starts.length && starts[next]! < from) next++;
    return next < starts.length && starts[next]! < to;
  };
}

/** The masking another masker (a webhook secret's pattern, a configured value) shares with the held values: `own` is
 * where it matches in `text`, and a mask that covers any of that is `label` of its length. Security invariant: both are
 * found in the text as given and overlapping places are masked as one, so neither is masked first and leaves the rest
 * of the other. */
export function scrubHeldSecretsBeside(text: string, own: readonly Stretch[], label: (length: number) => string): string {
  const isOwn = inMask(own);
  return scrubHeldSecretsAnd(text, own, (length, from, to) => isOwn(from, to) ? label(length) : HELD_SECRET_MASK);
}

/** The places of `text` that scrubHeldSecrets masks. */
export function heldPlaces(text: string): Stretch[] {
  const places: Stretch[] = [];
  scrubHeldSecretsAnd(text, [], (_length, from, to) => { places.push([from, to]); return ""; });
  return places;
}

/** Whether any string of a JSON value (its keys aside) holds a held value now. */
export function holdsHeldSecret(value: unknown): boolean {
  if (typeof value === "string") return scrubHeldSecrets(value) !== value;
  return Boolean(value) && typeof value === "object" && Object.values(value as object).some(holdsHeldSecret);
}

/** scrubHeldSecretsBeside for a text redactSecretsInText's shapes read next (`own` may be empty). Security invariant: a
 * value masked on its own can cut a shape short (a token's start, a value's name) and leave the rest of that other
 * secret shown. So where anything is masked, the shapes are found too, in the text as given and as those masks leave
 * it, and overlapping places are masked as one: each alone as ever. */
export function scrubHeldBeforeShapes(text: string, own: readonly Stretch[] = [], label: (length: number) => string = () => HELD_SECRET_MASK): string {
  const isOwn = inMask(own);
  const first: Stretch[] = [];
  const held = new Set<string>();
  const out = scrubHeldSecretsAnd(text, own, (length, from, to) => {
    first.push([from, to]);
    if (isOwn(from, to)) return label(length);
    held.add(`${from} ${to}`);
    return HELD_SECRET_MASK;
  });
  if (!first.length) return out;
  // Bullets, as a held mask is written: a database address's password is read through them.
  const shapes = [...shapePlaces(text), ...shapePlaces(maskHeld(text, [], first, (length) => "\u2022".repeat(length)))];
  const ownAgain = inMask(own);
  const masked = inMask(first);
  return scrubHeldSecretsAnd(text, [...own, ...shapes], (length, from, to) => {
    const covers = masked(from, to);
    if (ownAgain(from, to)) return label(length);
    if (held.has(`${from} ${to}`)) return HELD_SECRET_MASK;
    return covers ? `«redacted ${length} chars»` : mask(text.slice(from, to));
  });
}

export function redactSecretsInText(text: string): string {
  if (!text) return text;
  // Held values first: a short one-time code is still a secret.
  const held = scrubHeldBeforeShapes(text);
  if (held.length < 8) return held;
  let out = held;
  out = maskPemBlocks(out);
  for (const re of KEY_PREFIXES) out = out.replace(re, (m) => mask(m));
  out = replaceRuns(out, JWT, ([token]) => mask(token));
  out = out.replace(BEARER, (_m, lead: string, tok: string) => `${lead}${mask(tok)}`);
  out = out.replace(BASIC_AUTH, (_m, lead: string, creds: string) => `${lead}${mask(creds)}`);
  out = replaceRuns(out, KEY_VALUE, ([, key, sep, quote, value]) => `${key}${sep}${quote}${mask(value)}${quote}`);
  out = replaceRuns(out, KEY_SUFFIX_ASSIGNMENT, ([, key, sep, quote, value]) => `${key}${sep}${quote}${mask(value)}${quote}`);
  out = out.replace(SECRET_FLAG, (_m, flag: string, quote: string, value: string) => `${flag}${quote}${mask(value)}${quote}`);
  out = replaceRuns(out, URL_USERINFO, ([, lead, secret, at]) => `${lead}${mask(secret)}${at}`);
  return out;
}

/** Where redactSecretsInText's shapes find a credential in `text` as given, in its order: for a caller that must mask
 * them as one with other places, since a mask made first can cut a shape short and leave the rest of the credential.
 * `whole`: each match from its name or BEGIN line through its closing quote, @ or END line, for a caller that must not
 * cut the text inside one. */
export function shapePlaces(text: string, whole = false): Stretch[] {
  const places: Stretch[] = [];
  const matched: Stretch[] = [];
  // `text` as each shape finds it: what an earlier one found is blanked place for place, ending a token as its mask does.
  let seen = text;
  const blank = (found: Stretch[]) => {
    for (const place of found) places.push(place);
    seen = replaceStretches(seen, found, (length) => "\u00ab".repeat(length));
  };
  /** Each match's group `at`, the credential: only a quote or an @ follows it, so it is its last occurrence. */
  const shape = (matches: Iterable<RegExpExecArray>, at = 0) => blank(Array.from(matches, (match): Stretch => {
    matched.push([match.index, match.index + match[0].length]);
    const from = match.index + match[0].lastIndexOf(match[at]!);
    return [from, from + match[at]!.length];
  }));
  const blocks: Stretch[] = [];
  PEM_BEGIN.lastIndex = 0;
  for (let open = PEM_BEGIN.exec(text); open; open = PEM_BEGIN.exec(text)) {
    PEM_END.lastIndex = PEM_BEGIN.lastIndex;
    const close = PEM_END.exec(text);
    if (!close) break;
    const body = text.slice(PEM_BEGIN.lastIndex, close.index);
    const from = close.index - body.trimStart().length;
    if (body.trim()) blocks.push([from, from + body.trim().length]);
    matched.push([open.index, PEM_END.lastIndex]);
    PEM_BEGIN.lastIndex = PEM_END.lastIndex;
  }
  blank(blocks);
  for (const re of KEY_PREFIXES) shape(seen.matchAll(re));
  shape(runMatches(seen, JWT));
  shape(seen.matchAll(BEARER), 2);
  shape(seen.matchAll(BASIC_AUTH), 2);
  shape(runMatches(seen, KEY_VALUE), 4);
  shape(runMatches(seen, KEY_SUFFIX_ASSIGNMENT), 4);
  shape(seen.matchAll(SECRET_FLAG), 3);
  shape(runMatches(seen, URL_USERINFO), 2);
  return whole ? matched : places;
}

/** Security invariant: a sentence's params are scrubbed like the English they fill, so a secret survives in neither. */
export function redactParams<T extends Record<string, string | number>>(params: T): T {
  return Object.fromEntries(Object.entries(params).map(([name, value]) => [name, typeof value === "string" ? redactSecretsInText(value) : value])) as T;
}
