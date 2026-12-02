// What one @devs report carries to the address in OMB_BUG_REPORT_URL (a POST): the person's
// message, the bot's summary when it wrote one, and facts the server gathers itself. Never the conversation, never a
// file. Everything passes redactReportText, and every field stays inside the endpoint's limits.
import { withoutCitationMarkers } from "../../../fe/desktop/src/lib/citations.ts";
import { HELD_SECRET_MASK, heldPlaces, inMask, isSecretName, mask, maskHeld, placesOf, redactSecretsInText, scrubHeldSecretsAnd, shapePlaces, type Stretch } from "./redact.ts";
import { clip, oneLine } from "./host/text-clip.ts";

/** The endpoint's limits, and ours inside them. The endpoint takes 10,000 description characters, 40 for appVersion and
 * platform, 262,144 for diagnostics and a 600 KB body. */
export const DEVS_REPORT_LIMITS = {
  description: 10_000, message: 3_000, summary: 2_000, seen: 3_000, steps: 2_000,
  field: 40, diagnostics: 48_000, problems: 20, problemChars: 300, logLines: 80, logLineChars: 400, body: 600 * 1024,
} as const;

/** The fields today's Admin reads for the person's address, and the reply-to one it is gaining; it ignores fields it
 * does not know, so both go. */
export const CONTACT_FIELDS = ["contactEmail", "contact"] as const;

export interface DevsReportPayload {
  installId: string;
  source: "bot";
  description: string;
  appVersion: string;
  platform: string;
  diagnostics: string;
  contactEmail?: string;
  contact?: string;
}

export interface BotSummary { wentWrong: string; seen?: string; steps?: string }

export interface ReportedBot {
  id: string;
  name: string;
  engine: string;
  instanceId: string;
  model: string;
  effort?: string;
  variant?: string;
  health?: string;
  apps?: string;
}

export interface DevsReportInput {
  installId: string;
  appVersion: string;
  platform: string;
  /** The operating system's name, release and architecture. */
  os: string;
  runsOn: string;
  node: string;
  uptimeSeconds: number;
  language?: string;
  now: number;
  threadId: string;
  messageId: string;
  groupId?: string;
  where: string;
  /** The person's message, @devs included. */
  message: string;
  /** Their words without the tag. */
  words: string;
  bots: ReportedBot[];
  summary?: { by: string; text: BotSummary };
  /** Why no bot wrote a summary. */
  noSummary?: string;
  problems: string[];
  log: string[];
  contactEmail?: string;
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s"'<>«»]+/gi;
const URL_MASK = "«redacted URL parameters»";
const CREDENTIALS_MASK = "«redacted credentials»@";
const URL_CREDENTIALS = /^(https?:\/\/)[^/@]*@/i;
const AUTHORIZATION = /\b(authorization|proxy-authorization)(["']?\s*[:=]\s*["']?)([A-Za-z][A-Za-z0-9_-]*\s+[A-Za-z0-9._~+/=-]+|[A-Za-z0-9._~+/=-]{8,})/gi;
const COOKIE = /\b((?:set-)?cookie)(["']?\s*[:=]\s*)([^\r\n]+)/gi;

/** A URL keeps its scheme, host and path: credentials before the host, and its query and fragment, are masked. */
function redactUrl(url: string): string {
  const query = url.search(/[?#]/);
  const address = query < 0 ? url : url.slice(0, query);
  return address.replace(URL_CREDENTIALS, `$1${CREDENTIALS_MASK}`) + (query < 0 ? "" : `?${URL_MASK}`);
}

type Masks = Array<[place: Stretch, becomes: string]>;

const shapeMasks = (text: string): Masks => shapePlaces(text).map(([from, to]) => [[from, to], mask(text.slice(from, to))]);

function urlMasks(text: string): Masks {
  const found: Masks = [];
  for (const { 0: url, index } of text.matchAll(URL_IN_TEXT)) {
    if (text.startsWith(URL_MASK, index + url.length)) continue;
    const query = url.search(/[?#]/);
    const credentials = URL_CREDENTIALS.exec(query < 0 ? url : url.slice(0, query));
    if (credentials) found.push([[index + credentials[1]!.length, index + credentials[0].length], CREDENTIALS_MASK]);
    if (query >= 0) found.push([[index + query, index + url.length], `?${URL_MASK}`]);
  }
  return found;
}

function headerMask({ 0: whole, 3: value, index }: RegExpExecArray): Masks {
  const secret = value!.trim();
  const from = index + whole.length - value!.trimStart().length;
  return secret ? [[[from, from + secret.length], mask(secret)]] : [];
}

/** Each header's value as masking finds them: one after the other. */
const headerMasks = (text: string, header: RegExp): Masks => Array.from(text.matchAll(header)).flatMap(headerMask);

/** Security invariant: every authorization header's value that reaches past an earlier header's, one whose name that
 * value takes too: the search starts again inside each match. Only a header whose separator is the match's last : or =,
 * or comes after the match, can reach past it (an earlier one's value stops where this one's does), so the search
 * starts at the name before that separator, which keeps it linear in the text. */
function everyAuthorization(text: string): Masks {
  const found: Masks = [];
  AUTHORIZATION.lastIndex = 0;
  for (let match = AUTHORIZATION.exec(text); match; match = AUTHORIZATION.exec(text)) {
    found.push(...headerMask(match));
    const [whole, name] = match;
    let end = Math.max(whole!.lastIndexOf(":"), whole!.lastIndexOf("="));
    while (end > 0 && /["'\s]/.test(whole![end - 1]!)) end--;
    AUTHORIZATION.lastIndex = match.index + Math.max(name!.length, end - "proxy-authorization".length);
  }
  return found;
}

/** What the masking below by shape, URL, header and cookie hides of `text` as given: each place, with what it becomes.
 * Where two name one place, the later one is what it becomes. */
const patternMasks = (text: string): Masks => [...shapeMasks(text), ...urlMasks(text), ...everyAuthorization(text), ...headerMasks(text, COOKIE)];

/** The same, found as masking one kind after another finds them: addresses and headers with the server's values blanked,
 * then shapes with the held ones blanked too. Security invariant: what a server value, or an earlier mask, ends is
 * found as well as what the text as given shows. */
function patternMasksInTurn(text: string, own: readonly Stretch[], held: readonly Stretch[]): Masks {
  const blank = (from: string, places: readonly Stretch[], with_: string) => maskHeld(from, [], places, (length) => with_.repeat(length));
  const found: Masks = [];
  let seen = blank(text, own, "\u00ab");
  const take = (masks: Masks) => {
    found.push(...masks);
    seen = blank(seen, masks.map(([place]) => place), "\u00ab");
  };
  take(urlMasks(seen));
  take(headerMasks(seen, AUTHORIZATION));
  take(headerMasks(seen, COOKIE));
  seen = blank(seen, held, "\u2022");
  take(shapeMasks(seen));
  return found;
}

/** The values of this server's own secret-named environment variables, wherever they appear. */
export function environmentSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env).flatMap(([name, value]) => (value && value.length >= 8 && isSecretName(name) ? [value] : []))
    .sort((a, b) => b.length - a.length);
}

/** The app's own redaction (key shapes, Bearer tokens, secret-named values, private keys, URL passwords, held secrets),
 * then any authorization or cookie header, URL credentials and parameters, and the server's own secret values. */
export function redactReportText(text: string, secrets: readonly string[] = environmentSecrets()): string {
  // A quote's encoded copy goes first: redaction cannot read inside it, and its readable fallback stays.
  let out = withoutCitationMarkers(text);
  const own = placesOf(out, secrets);
  const held = heldPlaces(out);
  // A header's value that takes another header's name leaves that one's secret to be found by no later step.
  const takesHeader = Array.from(out.matchAll(AUTHORIZATION)).some((match) => /authorization|cookie/i.test(match[3]!));
  // Security invariant: a held or server value masked on its own could cut a key shape, URL, header or cookie short, and
  // a pattern could shorten such a value. Where there is one, all of them are found in the text as given and overlapping
  // places are masked as one: a pattern's own place as the pattern masks it.
  if (own.length || held.length || takesHeader) {
    const patterns = [...patternMasksInTurn(out, own, held), ...patternMasks(out)];
    const exact = new Map(patterns.map(([[from, to], becomes]) => [`${from} ${to}`, becomes]));
    const isOwn = inMask(own);
    const isHeld = inMask(held);
    out = scrubHeldSecretsAnd(out, [...own, ...patterns.map(([place]) => place)], (length, from, to) =>
      exact.get(`${from} ${to}`) ?? (!isOwn(from, to) && isHeld(from, to) ? HELD_SECRET_MASK : `«redacted ${length} chars»`));
  }
  out = out.replace(URL_IN_TEXT, (url: string, at: number, whole: string) => (whole.startsWith(URL_MASK, at + url.length) ? url : redactUrl(url)));
  out = out.replace(AUTHORIZATION, (_m, key: string, sep: string, value: string) => `${key}${sep}${mask(value)}`);
  out = out.replace(COOKIE, (_m, key: string, sep: string, value: string) => `${key}${sep}${mask(value.trim())}`);
  return redactSecretsInText(out);
}

const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
/** An address the endpoint accepts, lower-cased, or nothing: a bad one would refuse the whole report. */
export function contactAddress(value: string | null | undefined): string | undefined {
  const email = value?.trim().toLowerCase() ?? "";
  return email.length <= 254 && EMAIL.test(email) ? email : undefined;
}

const singleLine = (value: string) => oneLine(value.replace(/\p{Cc}+/gu, " "), DEVS_REPORT_LIMITS.field) || "unknown";
const iso = (at: number) => new Date(at).toISOString();
function duration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The start of `text` in at most `max` characters, cut at a line end. */
function firstChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf("\n", max - 2);
  return `${text.slice(0, cut > 0 ? cut : max - 2)}\n…`;
}

function describe(input: DevsReportInput, redact: (text: string) => string): string {
  const field = (text: string | undefined, max: number) => (text ? clip(redact(text), max) : "");
  const words = field(input.words, DEVS_REPORT_LIMITS.message) || "(no words besides @devs)";
  const lines = [words, "", `What they wrote: ${field(input.message, DEVS_REPORT_LIMITS.message)}`, `Where: ${redact(input.where)}`, ""];
  if (input.summary) {
    const { by, text } = input.summary;
    lines.push(`${redact(by)}'s summary: ${field(text.wentWrong, DEVS_REPORT_LIMITS.summary)}`);
    if (text.seen?.trim()) lines.push("", `What ${redact(by)} saw: ${field(text.seen, DEVS_REPORT_LIMITS.seen)}`);
    if (text.steps?.trim()) lines.push("", `Steps to reproduce: ${field(text.steps, DEVS_REPORT_LIMITS.steps)}`);
  } else {
    lines.push(`No summary from a bot: ${input.noSummary ?? "none was written"}.`);
  }
  return clip(lines.join("\n"), DEVS_REPORT_LIMITS.description);
}

function diagnose(input: DevsReportInput, redact: (text: string) => string): string {
  const lines = [
    "Clinicle Intelligence @devs report", `Sent: ${iso(input.now)}`, `App version: ${input.appVersion}`, `Runs on: ${input.runsOn}`,
    `OS: ${input.os}`, `Node: ${input.node}`, `Server uptime: ${duration(input.uptimeSeconds)}`,
    ...(input.language ? [`Language: ${input.language}`] : []), `Install: ${input.installId}`,
    "", "## Conversation", `Conversation: ${input.threadId}`, `Message: ${input.messageId}`, ...(input.groupId ? [`Group chat: ${input.groupId}`] : []),
    `Summary from a bot: ${input.summary ? `yes, by ${input.summary.by} (report_bug)` : `no, ${input.noSummary ?? "none was written"}`}`,
  ];
  for (const bot of input.bots) {
    lines.push(`Bot: ${bot.name} (${bot.id})`, `  Engine: ${bot.engine} (${bot.instanceId}), model ${bot.model || "default"}${bot.effort ? `, effort ${bot.effort}` : ""}${bot.variant ? `, variant ${bot.variant}` : ""}`);
    if (bot.health) lines.push(`  Engine status: ${bot.health}`);
    if (bot.apps) lines.push(`  Connected apps: ${bot.apps}`);
  }
  lines.push("", "## Recent problems in this conversation, newest last");
  const problems = input.problems.slice(-DEVS_REPORT_LIMITS.problems).map((line) => oneLine(redact(line), DEVS_REPORT_LIMITS.problemChars));
  lines.push(...(problems.length ? problems : ["(none)"]));
  lines.push("", "## Server warnings and errors, newest last");
  const log = input.log.slice(-DEVS_REPORT_LIMITS.logLines).map((line) => oneLine(redact(line), DEVS_REPORT_LIMITS.logLineChars));
  lines.push(...(log.length ? log : ["(none since the server started)"]));
  return firstChars(redact(lines.join("\n")), DEVS_REPORT_LIMITS.diagnostics);
}

export function buildDevsReport(input: DevsReportInput, secrets: readonly string[] = environmentSecrets()): DevsReportPayload {
  const redact = (text: string) => redactReportText(text, secrets);
  const contact = contactAddress(input.contactEmail);
  return {
    installId: input.installId,
    source: "bot",
    description: describe(input, redact),
    appVersion: singleLine(input.appVersion),
    platform: singleLine(input.platform),
    diagnostics: diagnose(input, redact),
    ...(contact ? Object.fromEntries(CONTACT_FIELDS.map((name) => [name, contact])) : {}),
  };
}

export function withoutContact(payload: DevsReportPayload): DevsReportPayload {
  const { contactEmail: _email, contact: _contact, ...rest } = payload;
  return rest;
}
