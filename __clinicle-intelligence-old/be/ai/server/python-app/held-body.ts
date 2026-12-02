// A request body as the Python app may read it: each field that carries a secret this server keeps (a SQL password, a
// task tool's signing secret) replaced by a stand-in, so the value never leaves this process while the route's own
// checks still answer the same.
//
// Security invariant: a stand-in holds nothing of the value but its JSON type and which side of each length the routes
// check it against it is on (HELD_LENGTHS): a string's length in code points (what zod 4's `min` and `max` count), an
// array's, and an object's own `length` as the number those checks compare (zod 4 runs them on any value with a
// `length`, even one of the wrong type). That is all the routes' schemas and checks (`!password`) read of it, so each
// answers as it would for the value, whose own length stays here with it. The value stays in the request's entry in
// flight, for this server to keep in the Vault when the app asks (host.ts `/v1/platform-secret`).
import { HELD_SECRET_MASK, heldSecretForms, scrubHeldSecrets } from "../../shared/redact.ts";

/** A stand-in string's one character, a single code point. */
export const HELD_CHARACTER = "•";

/** The lengths a held field is checked against: at least 1 (agent-platform/schemas.ts connectorInput's password, and
 * every route's `!password`), at least 16 (taskToolInput's signingSecret) and at most 512 (all three, and Settings →
 * Databases' password). A stand-in's length is the least of the class its value's is in, so it is on the same side of
 * each: under 1, under 16, at most 512, or more. */
export const HELD_LENGTHS = { min: [1, 16], max: 512 } as const;

export function heldLength(length: number): number {
  if (length < HELD_LENGTHS.min[0]) return 0;
  if (length < HELD_LENGTHS.min[1]) return HELD_LENGTHS.min[0];
  return length <= HELD_LENGTHS.max ? HELD_LENGTHS.min[1] : HELD_LENGTHS.max + 1;
}

export function standIn(value: unknown): unknown {
  if (typeof value === "string") return HELD_CHARACTER.repeat(heldLength([...value].length));
  if (typeof value === "number") return 0;
  if (typeof value === "boolean") return false;
  if (Array.isArray(value)) return Array.from({ length: heldLength(value.length) }, () => null);
  if (value !== null && typeof value === "object") {
    if (!Object.hasOwn(value, "length")) return {};
    // A number JSON can carry: NaN and the infinities as the text that compares as they do.
    const length = Number((value as { length: unknown }).length);
    return { length: Number.isFinite(length) ? heldLength(length) : String(length) };
  }
  return value;
}

/** `body` with each of `fields` present at its top level replaced by its stand-in, and the values taken out. A body
 * that is not a plain object holds no field, and is shown as it is. */
export function heldBody(body: unknown, fields: readonly string[]): { shown: unknown; held: Record<string, unknown> } {
  const held: Record<string, unknown> = {};
  if (!fields.length || body === null || typeof body !== "object" || Array.isArray(body)) return { shown: body, held };
  const shown: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  for (const field of fields) {
    if (!Object.hasOwn(shown, field)) continue;
    held[field] = shown[field];
    shown[field] = standIn(shown[field]);
  }
  return { shown, held };
}

/** An object's key on the walk's stack: listed as it is, never read as JSON. */
class Key { readonly text: string; constructor(text: string) { this.text = text; } }

/** Whether any text of `value` (a key, a string, a number, or JSON a string holds) holds a secret this server keeps:
 * looked for in all of them together, listed twice, so a value split across fields reads on from one into the next:
 * every key first and then every value in the order it is written (value to value), and everything as it is written
 * (a key into its own value, a value into the next key). */
export function holdsHeldSecret(value: unknown, held: (text: string) => boolean = (text) => scrubHeldSecrets(text) !== text): boolean {
  const left: unknown[] = [value];
  const keys: string[] = [];
  const texts: string[] = [];
  const written: string[] = [];
  while (left.length) {
    const next = left.pop();
    if (next instanceof Key) {
      written.push(next.text);
    } else if (typeof next === "string") {
      written.push(next);
      texts.push(next);
      // Arguments and steps may arrive as JSON text (runtime-tools.ts), where a secret may be written escaped.
      if (/^\s*[[{"]/u.test(next)) { try { left.push(JSON.parse(next) as unknown); } catch { /* not JSON: its text is looked at */ } }
    } else if (typeof next === "number") {
      texts.push(String(next));
      written.push(String(next));
    } else if (typeof next === "object" && next !== null) {
      const entries = Object.entries(next);
      const object = !Array.isArray(next);
      if (object) for (const [key] of entries) keys.push(key);
      for (let at = entries.length - 1; at >= 0; at--) {
        left.push(entries[at]![1]);
        if (object) left.push(new Key(entries[at]![0]));
      }
    }
  }
  // With no key the two lists are the same.
  return keys.length + texts.length > 0 && (held([...keys, ...texts].join("\u0000")) || (keys.length > 0 && held(written.join("\u0000"))));
}

/** `text` with each %XX run decoded on its own, so a bad escape elsewhere hides nothing. */
const percentDecoded = (text: string) => text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"));

/** Whether a text `shows` a held secret, as written or as an address percent-encodes it: each %XX run decoded on its
 * own, so a bad escape elsewhere hides nothing, and again while that changes it. One encoded deeper than five times is
 * taken to hold one. */
export function holdsHeld(value: string, shows: (text: string) => boolean = (text) => scrubHeldSecrets(text) !== text): boolean {
  let text = value;
  for (let round = 0; round <= 5; round++) {
    if (shows(text)) return true;
    const decoded = percentDecoded(text);
    if (decoded === text) return false;
    text = decoded;
  }
  return true;
}

/** The most the check of a value cut in two may cost a request, which runs on this server's one thread and whose caller
 * chooses what it reads: held forms times the address's characters, and the characters looked through for the other
 * halves. A request past either is refused as one that holds a value. */
export const SPLIT_ADDRESS_WORK = 8_000_000;
export const SPLIT_SEARCH_WORK = 128_000_000;

/** Whether a held form is cut in two between a text of `address` and any other text of the request (`address`'s too,
 * and `others`', each parted from the next by "\0"), in either order; a cut may take a space. True while a scrubber
 * cannot list what it masks, and past the bounds above. */
function splitFromAddress(address: readonly string[], others: string): boolean {
  const forms = heldSecretForms();
  if (forms === null) return true;
  const size = (list: readonly string[]) => list.reduce((sum, text) => sum + text.length + 1, 0);
  // Far past the bound already with each text counted as often as it is listed: a deep path's tails, costly to hash.
  if (forms.length && size(address) > 4 * SPLIT_ADDRESS_WORK) return true;
  const texts = [...new Set(address)];
  if (forms.length * size(texts) > SPLIT_ADDRESS_WORK) return true;
  let all: string | undefined;
  let work = 0;
  /** Whether a text starts or ends with a half ("\0" marks which), or looking for it is past the bound. */
  const among = (half: string) => {
    all ??= `\0${texts.join("\0")}\0${others}\0`;
    work += half.length + all.length;
    return work > SPLIT_SEARCH_WORK || all.includes(half);
  };
  return forms.some((form) => {
    // The cuts (characters before them) where a text of the address ends with what is before the cut, and those where
    // one starts with what is after it: each looked for once, however many texts share it.
    const ending = new Set<number>();
    const starting = new Set<number>();
    for (const text of texts) {
      for (let at = text.indexOf(form[0]!, Math.max(0, text.length - form.length + 1)); at !== -1; at = text.indexOf(form[0]!, at + 1)) {
        if (form.startsWith(text.slice(at))) ending.add(text.length - at);
      }
      for (let at = text.indexOf(form.at(-1)!); at !== -1 && at < form.length - 1; at = text.indexOf(form.at(-1)!, at + 1)) {
        if (form.endsWith(text.slice(0, at + 1))) starting.add(form.length - at - 1);
      }
    }
    // The other half then starts a text (or follows a space the cut took), or ends one.
    return [...ending].some((cut) => among(`\0${form.slice(cut)}`) || (form[cut] === " " && cut + 1 < form.length && among(`\0${form.slice(cut + 1)}`)))
      || [...starting].some((cut) => among(`${form.slice(0, cut)}\0`) || (cut > 1 && form[cut - 1] === " " && among(`${form.slice(0, cut - 1)}\0`)));
  });
}

/** `parts` joined by "/" from each of them to the end: where a value holding "/" may start. */
function tails(parts: readonly string[]): string[] {
  const whole = parts.join("/");
  let from = 0;
  return parts.map((part) => {
    const tail = whole.slice(from);
    from += part.length + 1;
    return tail;
  });
}

/** Whether a request's path and query, or any text of its body, holds a held secret: percent-encoded, as JSON text,
 * split across fields (read on with nothing or a space between, as waits-owner.ts reads a wait's words), or split
 * between the path, the query and the body: read on in that order, or in two parts in any order, one of them the
 * address's, as written or decoded. A feature's own `/api/features/<name>` is no part of any value: the caller does not
 * choose it. Best effort: three or more parts out of that order are not put together. */
export function heldInRequest(pathAndQuery: string, body: unknown): boolean {
  const shows = (t: string) => holdsHeld(t) || holdsHeld(t.replaceAll("\0", "")) || holdsHeld(t.replaceAll("\0", " "));
  const read: string[] = [];
  if (holdsHeld(pathAndQuery) || holdsHeldSecret(body, (t) => (read.push(t), shows(t)))) return true;
  const mark = pathAndQuery.indexOf("?");
  const chosen = (mark === -1 ? pathAndQuery : pathAndQuery.slice(0, mark)).replace(/^\/api\/features\/[^/]*\/?/u, "");
  const path = chosen ? chosen.split("/") : [];
  const search = mark === -1 ? "" : pathAndQuery.slice(mark + 1);
  const query = [...new URLSearchParams(search)];
  // With nothing of the caller's in the address, the body is all there is, and it has been read.
  if (!path.length && !search) return heldSecretForms() === null;
  const decoded = path.map(percentDecoded);
  if (holdsHeldSecret([...decoded, ...query.map(([name, value]) => ({ [name]: value })), body], shows)) return true;
  // Each parameter as written: whole, its name, and its value (all after the first "=").
  const written = search.split("&").flatMap((pair) => {
    const equals = pair.indexOf("=");
    return equals === -1 ? [pair] : [pair, pair.slice(0, equals), pair.slice(equals + 1)];
  });
  const address = [
    ...path, ...decoded, ...tails(path), ...tails(decoded),
    ...written, ...written.map(percentDecoded), ...query.flat(), ...query.flat().map(percentDecoded),
  ];
  // The first text the walk looked at is every key and text of the body.
  const texts = read[0] ?? "";
  const unescaped = percentDecoded(texts);
  return splitFromAddress(address, unescaped === texts ? texts : `${texts}\0${unescaped}`);
}

/** A reply of a `refusesHeld` group as it is answered: every text, key and number holding a value this server keeps
 * masked, so one the app stored before it was held is not shown (nothing it stored is changed). Throws as a scrubber
 * does, and on a reply too deep to walk. */
export function maskedReply(value: unknown): unknown {
  if (typeof value === "string") return scrubHeldSecrets(value);
  if (typeof value === "number") return scrubHeldSecrets(String(value)) === String(value) ? value : HELD_SECRET_MASK;
  if (Array.isArray(value)) return value.map(maskedReply);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [scrubHeldSecrets(key), maskedReply(one)]));
}
