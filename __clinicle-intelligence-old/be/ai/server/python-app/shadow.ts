// Shadow mode (Slice 3 of devops/docs/system_docs/python-backend-migration-analysis.md): a library's input and answer,
// as this server computed them, are sent to the Python app's port of the same library, which says whether it agrees.
// This server always uses its own answer; the Python app's is never seen here, only whether it matched.
//
// Security invariants:
// - Off unless OMB_PYTHON_SHADOW names a library. Meant for the demo workspace and synthetic data only: the input is
//   the text a library was given, which may be a patient's, and it goes to the Python app on its owner-only socket.
// - A held secret's value never leaves this process: the text is sent as scrubHeldSecrets leaves it, with whether the
//   scrub changed it. A structured input (the router's request, calls and decision; a file's text and passages) is
//   checked as the JSON it would cross as, string by string, object keys and finite numbers' text too, and one in which
//   the scrub would change any is not sent at all, only counted as skipped: its comparison would be of another input.
//   That scrub, and a library's own check of what the port could rebuild (asked last, of the copy that is sent), are
//   done only once the comparison would otherwise be sent: the app is ready, a slot is free and it is under the size
//   cap. One queued while the app starts is checked when it leaves the queue, against the secrets held then; one with
//   no check of its own is not sent once a secret is held that was not when it was queued.
// - While a secret is held, one is also not sent if a text of it spells a held value another way (respelledCheck), or,
//   for the SQL guard, if its statement can build a text from pieces (SQL_PIECES): no exact check sees those.
// - No content is logged: a mismatch is logged as the library, which part differed, and counts; a comparison not made
//   (skipped, dropped or failed) as the library and counts.
// - Never in the library's way: at most MAX_IN_FLIGHT comparisons of each library at a time, the rest dropped and
//   counted; nothing waits on one, and a failure is counted, never thrown. Each library has its own budget, since one
//   library's call runs others (a file's passages are de-identified and redacted before the file's chunks are shown).
//   The app answers 503 when it is busy (it replays routes one at a time, and chunks two at a time): that one is
//   dropped, as here.
// - While the app starts or restarts, at most MAX_QUEUED structured comparisons of each library, MAX_QUEUED_BYTES in
//   all, wait in memory for at most QUEUE_MS; one not sent by then is dropped and counted.
import { hash, randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { domainToUnicode } from "node:url";

import { heldPlaces, heldSecretForms, heldSecretsGeneration, heldSecretsState, placesOf, scrubHeldBeforeShapes, scrubHeldSecrets, type Stretch } from "../../shared/redact.ts";
import { ARABIC_FOLD, heldAcrossPassages } from "../knowledge-base/answer.ts";
import { heldInPreparedTexts } from "../knowledge-base/held-cuts.ts";
import { asciiDigits } from "../knowledge-base/language.ts";
import { holds, SHADOW_STRUCTURED_MAX, skipDrops, type HeldCheck, type ShadowHook, type ShadowLibrary } from "../shadow-hook.ts";
import { PRINCIPAL_HEADER } from "./principal.ts";
import { appAgent, resetOnReuse, type PythonSidecar } from "./sidecar.ts";

export const SHADOW_LIBRARIES: readonly ShadowLibrary[] = ["deidentify", "redact", "route", "chunk", "rank", "schedule", "due", "answer", "tick", "analytics", "sql", "grants", "policy", "admit"];
const MAX_IN_FLIGHT = 8;
const MAX_INPUT = 256 * 1024;
/** A routed question carries every candidate's documents. A file is sent with its passages, so a 2 M-character file
 * is about 5 MB of JSON in ASCII but more than 8 MB in a script of three UTF-8 bytes a character: that one is dropped. */
const MAX_STRUCTURED_BYTES = SHADOW_STRUCTURED_MAX;
const TIMEOUT_MS = 5_000;
/** The first routed question indexes every candidate's documents in the app, as the first one here did. */
const STRUCTURED_TIMEOUT_MS = 30_000;
const LOG_EVERY_MS = 10_000;
const MAX_QUEUED = 8;
const MAX_QUEUED_BYTES = SHADOW_STRUCTURED_MAX;
const QUEUE_MS = 30_000;
/** Node's timers can fire a millisecond before Date.now reaches their time: a wait for the oldest queued item to expire
 * waits this much longer. */
const QUEUE_SLACK_MS = 50;

export interface ShadowCounts { compared: number; differed: number; dropped: number; failed: number; skipped: number }

/** Libraries whose input is a structure rather than one text. */
const STRUCTURED: ReadonlySet<ShadowLibrary> = new Set(["route", "chunk", "rank", "schedule", "due", "answer", "tick", "analytics", "sql", "grants", "policy", "admit"]);

/** The UTF-16 units of every string in `value` (object keys too), counted until they pass `limit`. */
function stringUnits(value: unknown, limit: number): number {
  let units = 0;
  const walk = (item: unknown): void => {
    if (units > limit) return;
    if (typeof item === "string") { units += item.length; return; }
    if (typeof item === "number") { units += String(item).length; return; }
    if (Array.isArray(item)) { for (const inner of item) walk(inner); return; }
    if (item && typeof item === "object") for (const [key, inner] of Object.entries(item)) { units += key.length; walk(inner); }
  };
  walk(value);
  return units;
}

/** Whether every held-secret scrubber says it holds nothing now. */
function nothingHeld(): boolean {
  try {
    return heldSecretsState()?.holds === false;
  } catch {
    return false;
  }
}

const ARABIC_FOLDED = new RegExp(`[${Object.keys(ARABIC_FOLD).join("")}]`, "gu");
/** A text in one case, its digits and compatibility forms (full width, ligatures, NFD) as one. */
const oneSpelling = (text: string) => asciiDigits(asciiDigits(text).normalize("NFKD")).toUpperCase().toLowerCase().replaceAll("\u03c2", "\u03c3");
/** oneSpelling of a text, a punycode label decoded and Arabic letters read as terms() reads them, then its letters and
 * digits only: no mark, space, punctuation or invisible character. */
const lettersAndDigits = (text: string) => oneSpelling(text.replace(/xn--[a-z0-9-]+/giu, (label) => domainToUnicode(label) || label))
  .replace(ARABIC_FOLDED, (letter) => ARABIC_FOLD[letter]!).replace(/[^\p{L}\p{N}]+/gu, "");
/** For a held value with fewer than four letters and digits, which lettersAndDigits would find nearly anywhere: its
 * punctuation stays. */
const unspaced = (text: string) => oneSpelling(text).replace(/[\s\p{M}\p{Cf}]+/gu, "");

/** Says whether a text spells a held value another way: in another case, normal form, digits or script width, with
 * other spacing, punctuation or marks, in punycode, or a one-time code beside a digit. Over-reports on purpose (a
 * comparison is then skipped). True of every text while a scrubber fails to say what it holds; one with no list of what
 * it masks (none the server registers) leaves only the scrub and the checks above.
 * `exact`: places of `text` a scrub masks (heldPlaces). A value written only inside such places is not found. Security
 * invariant: it is found where any of it is written outside them (also sharing letters with one), with the places that
 * hold it whole left out, and with those that hold no part of it left out.
 * shortcut: a value transliterated, stemmed or encoded some other way is not found; the shadows stay for synthetic data
 * until the PHI review. */
function respelledCheck(): (text: string, exact?: readonly Stretch[]) => boolean {
  const forms = heldSecretForms();
  if (forms === null) {
    try {
      heldSecretsState();
      return () => false;
    } catch {
      return () => true;
    }
  }
  const long = new Set<string>();
  const short = new Set<string>();
  for (const form of forms) {
    const folded = lettersAndDigits(form);
    if (folded.length >= 4) long.add(folded);
    else if (unspaced(form)) short.add(unspaced(form));
  }
  /** How many characters of `folded` the places `needle` is written at cover. */
  const covered = (folded: string, needle: string) => placesOf(folded, [needle]).reduce((sum, [from, to]) => sum + to - from, 0);
  const found = (needles: ReadonlySet<string>, fold: (text: string) => string, text: string, exact: readonly Stretch[]) => {
    const folded = fold(text);
    const masked = exact.map((place) => ({ place, folded: fold(text.slice(...place)) }));
    for (const needle of needles) {
      const whole = masked.filter((one) => one.folded.includes(needle));
      if (folded.includes(needle) && covered(folded, needle) > whole.reduce((sum, one) => sum + covered(one.folded, needle), 0)) return true;
      if (whole.length && fold(without(text, whole.map((one) => one.place))).includes(needle)) return true;
      // Another value's mask inside this spelling: left out, while those holding a part of this value stay.
      const part = (one: (typeof masked)[number]) => needle.includes(one.folded) && !one.folded.includes(needle);
      const others = masked.filter((one) => !part(one));
      if (others.length && others.length < masked.length && fold(without(text, others.map((one) => one.place))).includes(needle)) return true;
    }
    return false;
  };
  return (text, exact = []) => (long.size > 0 && found(long, lettersAndDigits, text, exact)) || (short.size > 0 && found(short, unspaced, text, exact));
}

/** `text` with each of `places` (in order, none overlapping) as one NUL. */
function without(text: string, places: readonly Stretch[]): string {
  let out = "";
  let kept = 0;
  for (const [from, to] of places) {
    out += `${text.slice(kept, from)}\0`;
    kept = to;
  }
  return out + text.slice(kept);
}

/** What lets a T-SQL statement build a text no one literal holds: a comment, a hex constant, CHAR() or NCHAR(),
 * CONCAT, or, with a string literal in it, an addition or a pipe. */
const SQL_PIECES = /--|\/\*|\b0x|\bn?char["\]]?\s*\(|\bconcat/iu;
const buildsText = (sql: unknown) => typeof sql !== "string" || SQL_PIECES.test(sql) || (sql.includes("'") && /\+|\|\|/u.test(sql));

/** The SHA-256 digests of texts a scrub found holding no held secret, under the generation of held secrets they were
 * found under: such a text holds none for as long as that generation stays (HeldSecretsState), so it is not scrubbed
 * again until it changes. Digests, so the cache keeps no text a library was shown, and its size is bounded. */
let cleanTexts: { generation: string; digests: Set<string> } | null = null;
const CLEAN_TEXTS_MAX = 250_000;

/** The digests of the texts known clean now: none while what is held cannot be told. */
function knownClean(): Set<string> {
  const generation = heldSecretsGeneration();
  if (generation === null) return new Set();
  if (cleanTexts?.generation !== generation || cleanTexts.digests.size > CLEAN_TEXTS_MAX) cleanTexts = { generation, digests: new Set() };
  return cleanTexts.digests;
}

/** Whether a held secret shows in a comparison's JSON: a string (object keys too) or a finite number's text that
 * scrubHeldSecrets would change, that holds one in another layout (heldInPreparedTexts: its whitespace rewritten, a
 * table's bar escaped) or spells one another way (respelledCheck), or a list of strings read on from one into the next
 * (a file's passages, a PDF's pages: a value the chunker cut in two, heldAcrossPassages), which no one string's scrub
 * sees. A text is checked once while the held secrets stay the same (knownClean); while nothing is held, none is, and
 * the JSON is not read. */
function heldInBody(sent: () => unknown): boolean {
  if (nothingHeld()) return false;
  const clean = knownClean();
  const respelled = respelledCheck();
  const holds = (text: string): boolean => {
    const digest = hash("sha256", text, "base64");
    if (clean.has(digest)) return false;
    if (scrubHeldSecrets(text) !== text || heldInPreparedTexts([text]).size || respelled(text)) return true;
    clean.add(digest);
    return false;
  };
  /** Whether a list's strings, read on from one into the next, spell a held value another way. */
  const spelledAcross = (texts: string[]): boolean => {
    const joined = texts.join("");
    const digest = `list ${hash("sha256", joined, "base64")}`;
    if (clean.has(digest)) return false;
    if (respelled(joined)) return true;
    clean.add(digest);
    return false;
  };
  const walk = (item: unknown): boolean => {
    if (typeof item === "string") return holds(item);
    if (typeof item === "number") return Number.isFinite(item) && holds(String(item));
    if (Array.isArray(item)) {
      if (item.length > 1 && item.every((inner) => typeof inner === "string") && (heldAcrossPassages(item as string[]) || spelledAcross(item as string[]))) return true;
      return item.some(walk);
    }
    if (item && typeof item === "object") return Object.entries(item).some(([key, inner]) => holds(key) || walk(inner));
    return false;
  };
  return walk(sent());
}

/** A structured comparison as it would be sent, not yet checked for held secrets; `held` is the library's own check. */
interface Prepared { library: ShadowLibrary; body: Buffer; size: string; held: HeldCheck | undefined }
/** A comparison queued while the app starts, with the held secrets' generation when it was (heldSecretsGeneration). */
interface Queued extends Prepared { at: number; generation: string | null }

export function createShadow(options: {
  sidecar: Pick<PythonSidecar, "status" | "socketPath" | "signInternal" | "whenReady">;
  libraries: readonly ShadowLibrary[];
  log: (line: string) => void;
  maxInFlight?: number;
  now?: () => number;
}): { hook: ShadowHook; counts(): Record<string, ShadowCounts>; settled(): Promise<void> } {
  const wanted = new Set(options.libraries);
  const maxInFlight = options.maxInFlight ?? MAX_IN_FLIGHT;
  const now = options.now ?? Date.now;
  const counts: Record<string, ShadowCounts> = Object.fromEntries(options.libraries.map((name) => [name, { compared: 0, differed: 0, dropped: 0, failed: 0, skipped: 0 }]));
  const lastLog = new Map<string, number>();
  const pending = new Set<Promise<void>>();
  const inFlight = new Map<ShadowLibrary, number>();
  const queued: Queued[] = [];
  let queuedBytes = 0;
  let waiting = false;
  let flushing: Promise<number> | null = null;
  let logging = false;

  /** Logs `line` unless a line of the same `kind` was logged less than LOG_EVERY_MS ago. */
  const say = (kind: string, line: string) => {
    if (now() - (lastLog.get(kind) ?? -Infinity) < LOG_EVERY_MS) return;
    lastLog.set(kind, now());
    // A log line may itself be redacted, which would show the hook another text: not while saying this one.
    logging = true;
    try {
      options.log(line);
    } catch {
      // A log that fails changes no count.
    } finally {
      logging = false;
    }
  };

  /** A comparison not made: counted, and summed up in the log (counts only), at most once in LOG_EVERY_MS per library
   * and reason. `unchecked`: its held check had no time left, which says nothing about what it holds. */
  const missed = (library: ShadowLibrary, why: "dropped" | "failed" | "skipped", unchecked = false) => {
    const tally = counts[library]!;
    tally[why] += 1;
    const what = `${library} not compared${unchecked ? ", unchecked as the held check's time was spent" : ""}`;
    say(what, `python-app: shadow ${what} (skipped ${tally.skipped}, dropped ${tally.dropped}, failed ${tally.failed} so far)`);
  };

  const compare = (library: ShadowLibrary, body: Buffer, size: string): Promise<void> => new Promise((resolve) => {
    const path = `/internal/shadow/${library}`;
    let finished = false;
    const fail = () => { if (finished) return; finished = true; missed(library, "failed"); resolve(); };
    /** Sends the comparison on the app's own agent; `again`: once more, after a kept-alive connection was reset. */
    const send = (again: boolean) => {
      const rid = randomUUID();
      let principal: string;
      try {
        // This server's own principal (never a forwarded request's): the app's shadow takes no other.
        principal = options.sidecar.signInternal({ rid, iat: now(), method: "POST", path, auth: { kind: "loopback", scopes: ["admin"], trust: "service" } });
      } catch {
        return fail();
      }
      const upstream = httpRequest({
        agent: appAgent, socketPath: options.sidecar.socketPath(), path, method: "POST", timeout: STRUCTURED.has(library) ? STRUCTURED_TIMEOUT_MS : TIMEOUT_MS,
        headers: { host: "python-app", [PRINCIPAL_HEADER]: principal, "x-request-id": rid, "content-type": "application/json", "content-length": body.length },
      });
      let timedOut = false;
      let replied = false;
      upstream.on("timeout", () => { timedOut = true; upstream.destroy(); });
      // Written on a kept-alive connection the app was closing, before any reply: a comparison changes nothing, so it is
      // sent once more (with a principal of its own) rather than counted failed.
      upstream.on("error", (error: NodeJS.ErrnoException) => (!again && !replied && !timedOut && resetOnReuse(upstream, error) ? send(true) : fail()));
      upstream.on("response", (reply) => {
        replied = true;
        answered(reply);
      });
      upstream.end(body);
    };
    const answered = (reply: IncomingMessage) => {
      const chunks: Buffer[] = [];
      reply.on("data", (chunk: Buffer) => chunks.push(chunk));
      reply.on("error", fail);
      reply.on("end", () => {
        if (finished) return;
        if (reply.statusCode === 503) { finished = true; missed(library, "dropped"); return resolve(); } // busy with another comparison
        let answer: { match?: unknown; differs?: unknown; skipped?: unknown };
        try { answer = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof answer; } catch { return fail(); }
        if (reply.statusCode !== 200 || typeof answer.match !== "boolean") return fail();
        finished = true;
        // The app cannot know this one's answer (a zone or a date outside the rules Node wrote it): not compared.
        if (typeof answer.skipped === "string") { missed(library, "skipped"); return resolve(); }
        const tally = counts[library]!;
        tally.compared += 1;
        if (!answer.match) {
          tally.differed += 1;
          const parts = Array.isArray(answer.differs) ? answer.differs.filter((part): part is string => typeof part === "string").join(", ") : "";
          say(library, `python-app: shadow ${library} differed (${parts || "answer"}; input ${size}); ${tally.differed} of ${tally.compared} so far`);
        }
        resolve();
      });
    };
    send(false);
  });

  const send = (library: ShadowLibrary, body: Buffer, size: string): Promise<void> => {
    inFlight.set(library, (inFlight.get(library) ?? 0) + 1);
    const done = compare(library, body, size).finally(() => {
      inFlight.set(library, inFlight.get(library)! - 1);
      pending.delete(done);
    });
    pending.add(done);
    return done;
  };

  /** Whether `text`, to be sent as `scrubbed`, spells a held value another way. */
  const respelledIn = (text: string, scrubbed: string): boolean => {
    if (nothingHeld()) return false;
    const respelled = respelledCheck();
    return respelled(text, heldPlaces(text)) || [...new Set([scrubbed, scrubHeldSecrets(text)])].some((copy) => respelled(copy));
  };

  /** A text library's comparison: the text as scrubHeldSecrets leaves it, with whether that changed it. One still
   * holding a held value in another layout (heldInPreparedTexts: its whitespace rewritten, a table's bar escaped),
   * which no scrub masks, is skipped; it is read before the scrub too, where a held value inside or overlapping it is
   * not yet masked. Another spelling of a value (respelledCheck) is looked for in the text as given, since a mask in the
   * copy that is sent may cut one short, and with the held values masked (alone, and as that copy has them), since one
   * of those may sit inside a spelling. */
  const sendText = (library: ShadowLibrary, input: unknown, output: unknown, held: HeldCheck | undefined): void => {
    const text = typeof input === "string" ? input : "";
    if (text.length > MAX_INPUT) return missed(library, "dropped");
    // Scrubbed as redactSecretsInText, which deidentify runs first, scrubs it before its patterns.
    const scrubbed = scrubHeldBeforeShapes(text);
    if (heldInPreparedTexts([scrubbed], [text]).size || respelledIn(text, scrubbed) || (held && holds(held, scrubbed))) return missed(library, "skipped");
    void send(library, Buffer.from(JSON.stringify({ text: scrubbed, heldChanged: scrubbed !== text, output }), "utf8"), `${text.length} chars`);
  };

  /** A structured comparison serialised as it would be sent; null when it is not sent (counted already). */
  const prepare = (library: ShadowLibrary, input: unknown, output: unknown, held: HeldCheck | undefined): Prepared | null => {
    // UTF-8 takes at least a byte a UTF-16 unit: a structure whose strings alone pass the cap is dropped before it is
    // serialised, which would block the event loop for nothing.
    if (stringUnits({ input, output }, MAX_STRUCTURED_BYTES) > MAX_STRUCTURED_BYTES) { missed(library, "dropped"); return null; }
    const body = Buffer.from(JSON.stringify({ input, output }), "utf8");
    if (body.length > MAX_STRUCTURED_BYTES) { missed(library, "dropped"); return null; }
    return { library, body, size: `${body.length} bytes`, held };
  };

  /** Sends a prepared comparison, unless a held secret could show in it (counted skipped): to the scrub, or to the
   * library's own check, asked last of the input as it is sent; or, for one queued with no check of its own, once a
   * secret is held that was not when it was queued, or what is held cannot be told. A scrub or read that throws counts
   * as one that found a secret. */
  const release = (item: Prepared | Queued): Promise<void> | undefined => {
    let found: ReturnType<HeldCheck>;
    try {
      let parsed: { input?: unknown } | undefined;
      const sent = () => (parsed ??= JSON.parse(item.body.toString("utf8")) as { input?: unknown });
      const stale = "generation" in item && !item.held && (item.generation === null || item.generation !== heldSecretsGeneration());
      const pieces = item.library === "sql" && !nothingHeld() && buildsText((sent().input as { text?: unknown } | undefined)?.text);
      found = stale || pieces || heldInBody(sent) || (item.held !== undefined && holds(item.held, sent().input));
    } catch {
      found = true;
    }
    if (found) {
      missed(item.library, "skipped", found === "budget");
      return undefined;
    }
    return send(item.library, item.body, item.size);
  };

  const starting = () => ["starting", "restarting"].includes(options.sidecar.status());
  const queuedOf = (library: ShadowLibrary) => queued.filter((item) => item.library === library).length;
  const sendable = (library: ShadowLibrary) => options.sidecar.status() === "ready" && (inFlight.get(library) ?? 0) < maxInFlight;
  const queueable = (library: ShadowLibrary, bytes: number) =>
    STRUCTURED.has(library) && starting() && queuedOf(library) < MAX_QUEUED && queuedBytes + bytes <= MAX_QUEUED_BYTES;

  /** Whether one more call of `library` can be sent now, or queued while the app starts; counted dropped when not. */
  const room = (library: ShadowLibrary): boolean => {
    if (sendable(library) || queueable(library, 0)) return true;
    missed(library, "dropped");
    return false;
  };

  const dequeue = (): Queued => {
    const item = queued.shift()!;
    queuedBytes -= item.body.length;
    return item;
  };

  /** Drops what is queued (only what is past QUEUE_MS, when `expiredOnly`), counted; how many it dropped. */
  const dropQueued = (expiredOnly: boolean): number => {
    let dropped = 0;
    for (; queued.length && (!expiredOnly || now() - queued[0]!.at >= QUEUE_MS); dropped += 1) missed(dequeue().library, "dropped");
    return dropped;
  };

  /** Sends what is queued, one at a time, while the app stays ready, as one shown now would be (release); one that has
   * expired, or finds its library's slots all taken, is counted dropped. How many it took off the queue. A second
   * caller waits on the flush already running. */
  const flush = (): Promise<number> => (flushing ??= (async () => {
    let taken = 0;
    for (; queued.length && options.sidecar.status() === "ready"; taken += 1) {
      const item = dequeue();
      if (now() - item.at >= QUEUE_MS || (inFlight.get(item.library) ?? 0) >= maxInFlight) missed(item.library, "dropped");
      else await release(item);
    }
    return taken;
  })().finally(() => { flushing = null; }));

  /** Waits for the app while anything is queued. Every wait takes something off the queue: what it sent, what expired,
   * all of it once the app stops, or else the oldest, counted dropped. */
  const waitForApp = () => {
    if (waiting) return;
    waiting = true;
    void (async () => {
      try {
        while (queued.length) {
          const ready = await options.sidecar.whenReady(Math.max(0, queued[0]!.at + QUEUE_MS - now()) + QUEUE_SLACK_MS);
          const taken = ready ? await flush() : dropQueued(options.sidecar.status() !== "stopped");
          if (!taken && queued.length) missed(dequeue().library, "dropped");
        }
      } catch {
        dropQueued(false);
      } finally {
        waiting = false;
      }
    })();
  };

  const hook: ShadowHook = (library, input, output, held) => {
    if (logging || !wanted.has(library) || !room(library)) return;
    try {
      if (!STRUCTURED.has(library)) return sendText(library, input, output, held);
      const prepared = prepare(library, input, output, held);
      if (!prepared) return;
      if (sendable(library)) {
        void release(prepared);
      } else if (queueable(library, prepared.body.length)) {
        queued.push({ ...prepared, at: now(), generation: heldSecretsGeneration() });
        queuedBytes += prepared.body.length;
        waitForApp();
      } else {
        missed(library, "dropped");
      }
    } catch {
      missed(library, "failed"); // an input JSON cannot hold (a cycle, a BigInt)
    }
  };
  hook.wants = (library) => wanted.has(library);
  hook.room = (library) => !logging && wanted.has(library) && room(library);
  hook.skipped = (library, reason = "held") => { if (!logging && wanted.has(library)) missed(library, skipDrops(reason) ? "dropped" : "skipped", reason === "budget"); };

  return {
    hook,
    counts: () => structuredClone(counts),
    settled: async () => {
      // A library that shows its call on the next turn (automation-admit-shadow.ts) has shown it by then.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (options.sidecar.status() === "ready") await flush();
      dropQueued(false);
      while (pending.size) await Promise.all(Array.from(pending));
    },
  };
}

/** The libraries OMB_PYTHON_SHADOW names, and any it names that have no shadow. */
export function shadowLibraries(requested: readonly string[]): { libraries: ShadowLibrary[]; unknown: string[] } {
  const known = new Set<string>(SHADOW_LIBRARIES);
  return {
    libraries: SHADOW_LIBRARIES.filter((name) => requested.includes(name)),
    unknown: requested.filter((name) => !known.has(name)),
  };
}
