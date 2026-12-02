// The route samples of the permission equivalence proof (SPEC §D-3.3): concrete requests for every rule of the frozen
// allow-lists, every path guard a static scan of the server source finds, and the auth matrix's endpoints. Template-literal
// and constant paths are missed by the scan; they fall to the default rule, which keeps today's answer.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { CLIENT_ALLOW, PLATFORM_ALLOW, SERVICE_ALLOW } from "./scope.ts";

export interface RouteSample { method: string; path: string; source: string }

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const SERVER = fileURLToPath(new URL("../../", import.meta.url));

/** A construct the expander does not write a path for. */
export class UnexpandedRule extends Error {}

/** Rules the expander cannot write a path for, by regex source, with paths that match them. */
export const HAND_SAMPLES: Readonly<Record<string, readonly string[]>> = {
  // A `$` inside a group: a prefix guard for one thing's routes.
  [String.raw`^\/api\/bots\/([\w-]+)(?:\/|$)`]: ["/api/bots/x0", "/api/bots/x0/"],
  [String.raw`^\/api\/threads\/([\w-]+)(?:\/|$)`]: ["/api/threads/x0", "/api/threads/x0/"],
  [String.raw`^\/api\/groups\/([\w-]+)(?:\/|$)`]: ["/api/groups/x0", "/api/groups/x0/"],
  [String.raw`^\/api\/routines\/([\w-]+)(?:\/|$)`]: ["/api/routines/x0", "/api/routines/x0/"],
  [String.raw`^\/api\/(?:bots|groups)\/[\w-]+\/tasks\/([\w-]+)(?:\/|$)`]: ["/api/bots/x0/tasks/x0", "/api/bots/x0/tasks/x0/", "/api/groups/x0/tasks/x0", "/api/groups/x0/tasks/x0/"],
  [String.raw`^\/api\/sync\/folders\/([\w-]{1,200})(?:\/|$)`]: ["/api/sync/folders/a", "/api/sync/folders/a/"],
  [String.raw`^\/api\/instances\/(company\.[\w.-]+)(?:\/|$)`]: ["/api/instances/company.x0.y", "/api/instances/company.x0.y/"],
};

/** Routes the scan misses (template-literal, constant and split-path guards), written by hand: the Access Map, the agent
 * platform's audit, overview and group managers, a department named with a space, and the workspace backups. */
export const SCAN_MISSES: ReadonlyArray<{ method: string; path: string }> = [
  { method: "GET", path: "/api/agent-platform/access-map" },
  { method: "POST", path: "/api/agent-platform/access-map/apply" },
  { method: "PUT", path: "/api/agent-platform/access-map/layout" },
  { method: "GET", path: "/api/agent-platform/audit" },
  { method: "GET", path: "/api/agent-platform/overview" },
  { method: "GET", path: "/api/agent-platform/group-managers/x0" },
  { method: "PUT", path: "/api/agent-platform/group-managers/x0" },
  { method: "GET", path: "/api/agent-platform/me/managed-groups/x0/members" },
  { method: "PUT", path: "/api/teams/Front%20Desk/people" },
  { method: "PATCH", path: "/api/teams/Front%20Desk/people" },
  { method: "GET", path: "/api/workspace-backup/status" },
  ...["client-state", "export", "upload", "preview"].map((what) => ({ method: "POST", path: `/api/workspace-backup/${what}` })),
  // Guards on a constant (`path === NOTICES`, `ONE.exec(path)`): a trace, a SQL Server connection, the USB phones, the X
  // card, who connects an app, the other places, the banner, support's notices, and the turn calls the scan misses.
  { method: "GET", path: "/api/usage/traces/t0" },
  { method: "PUT", path: "/api/sqlserver-connections/x0" },
  { method: "DELETE", path: "/api/sqlserver-connections/x0" },
  ...["checks", "schema", "disable", "enable"].map((what) => ({ method: "POST", path: `/api/sqlserver-connections/x0/${what}` })),
  { method: "GET", path: "/api/usb-phones" },
  { method: "GET", path: "/api/usb-phones/x0/stream" },
  { method: "GET", path: "/api/desktop-viewer/local/shared" },
  { method: "GET", path: "/api/x/status" },
  { method: "PUT", path: "/api/team/connection-scopes" },
  { method: "GET", path: "/api/places/elsewhere" },
  { method: "PUT", path: "/api/places/elsewhere" },
  { method: "PUT", path: "/api/workspace/banner" },
  { method: "DELETE", path: "/api/workspace/banner" },
  { method: "GET", path: "/api/clinic/support-notices" },
  { method: "POST", path: "/api/clinic/support-notices/seen" },
  ...["knowledge/search", "knowledge/base", "platform/mcp", "data/mcp", "documents/create", "apps/publish", "pages/publish",
    "pages/unpublish", "mcp-servers", "research/x0", "x/x0", "people/message", "notifications", "notifications/read", "email/mcp",
    "engine-limits", "helpers/decide", "helpers/extract", "meetings/join", "waits", "waits/cancel", "devs/report", "box-probe",
    "cloud-computer/reset", "computer/journal", "device/mcp", "lent/mcp/x0", "mcp-http/x0"].map((what) => ({ method: "POST", path: `/api/internal/${what}` })),
];

/** The auth matrix's endpoints (auth-matrix.e2e.test.ts ENDPOINTS), paths without their query. */
export const AUTH_MATRIX_ENDPOINTS: ReadonlyArray<{ method: string; path: string }> = [
  { method: "GET", path: "/api/health" },
  { method: "GET", path: "/api/auth/session" },
  { method: "GET", path: "/api/bots" },
  { method: "GET", path: "/api/config" },
  { method: "PUT", path: "/api/config" },
  { method: "GET", path: "/api/auth/sessions" },
  { method: "POST", path: "/api/auth/pairing" },
  { method: "GET", path: "/api/people" },
  { method: "GET", path: "/api/platform/overview" },
  { method: "POST", path: "/api/auth/stream-ticket" },
  { method: "GET", path: "/api/no-such-route" },
];

/** One path per alternative: `[\w-]+` is `x0`, `[\w.-]+` is `x0.y`, `{m,n}` its minimum length, each `(a|b)` alternative
 * and each `(...)?` with and without. Throws UnexpandedRule for anything else (lookarounds, backreferences, anchors
 * inside). */
export function expandRule(rule: RegExp): string[] {
  const source = rule.source;
  let at = 0;
  const fail = (what: string): never => { throw new UnexpandedRule(`${what} at ${at} in /${source}/`); };
  const product = (left: string[], right: string[]) => left.flatMap((a) => right.map((b) => a + b));
  const repeat = (options: string[], times: number) => Array.from({ length: times }).reduce<string[]>((done) => product(done, options), [""]);
  const oneOf = (charClass: string): string => {
    const pattern = new RegExp(`^${charClass}$`, rule.flags);
    return ["a", "x", "0", "-", "_", "."].find((candidate) => pattern.test(candidate)) ?? fail(`no character for ${charClass}`);
  };
  const several = (charClass: string): string => {
    const pattern = new RegExp(`^${charClass}+$`, rule.flags);
    if (charClass.includes(".") && pattern.test("x0.y")) return "x0.y";
    return pattern.test("x0") ? "x0" : oneOf(charClass);
  };

  function alternation(): string[] {
    const options = [...sequence()];
    while (source[at] === "|") {
      at++;
      options.push(...sequence());
    }
    return options;
  }

  function sequence(): string[] {
    let done = [""];
    while (at < source.length && source[at] !== "|" && source[at] !== ")") {
      if (source[at] === "^" && at === 0) { at++; continue; }
      if (source[at] === "$" && at === source.length - 1) { at++; continue; }
      done = product(done, quantified());
    }
    return done;
  }

  /** One atom and its quantifier. A character class (or `.`, `\d`, `\w`) yields one character; a group its alternatives. */
  function quantified(): string[] {
    let charClass: string | null = null;
    let options: string[] = [];
    const char = source[at]!;
    if (char === "(") {
      at++;
      if (source.startsWith("?:", at)) at += 2;
      else if (source[at] === "?") fail("a lookaround or named group");
      options = alternation();
      if (source[at] !== ")") fail("an unclosed group");
      at++;
    } else if (char === "[") {
      const end = classEnd(at);
      charClass = source.slice(at, end + 1);
      at = end + 1;
    } else if (char === "\\") {
      const next = source[at + 1] ?? fail("a trailing backslash");
      if (/[dwsDWS]/.test(next)) charClass = `\\${next}`;
      else if (/[\w]/.test(next)) fail(`\\${next}`);
      else options = [next];
      at += 2;
    } else if (char === ".") {
      charClass = ".";
      at++;
    } else if ("^$*+?{}|".includes(char)) {
      fail(`"${char}"`);
    } else {
      options = [char];
      at++;
    }
    const quantifier = /^(?:[?*+]|\{(\d+)(?:,(\d*))?\})\??/.exec(source.slice(at));
    if (!quantifier) return charClass ? [oneOf(charClass)] : options;
    at += quantifier[0].length;
    const kind = quantifier[0][0];
    if (kind === "?") return ["", ...(charClass ? [oneOf(charClass)] : options)];
    if (kind === "*") return [""];
    if (kind === "+") return charClass ? [several(charClass)] : options;
    const times = Number(quantifier[1]);
    return charClass ? [oneOf(charClass).repeat(times)] : repeat(options, times);
  }

  function classEnd(start: number): number {
    let index = start + 1;
    if (source[index] === "^") index++;
    if (source[index] === "]") index++;
    for (; index < source.length; index++) {
      if (source[index] === "\\") index++;
      else if (source[index] === "]") return index;
    }
    return fail("an unclosed class");
  }

  const paths = alternation();
  if (at !== source.length) fail("an unmatched )");
  return [...new Set(paths)];
}

/** The paths for one rule: its expansion, else its HAND_SAMPLES entry. Throws when it has neither. */
export function pathsOf(rule: RegExp): readonly string[] {
  try {
    return expandRule(rule);
  } catch (error) {
    const hand = HAND_SAMPLES[rule.source];
    if (error instanceof UnexpandedRule && hand) return hand;
    throw error;
  }
}

export interface ScannedGuard {
  /** Relative to be/ai/server. */
  file: string;
  line: number;
  methods: readonly string[];
  path: string | RegExp;
}

/** Each non-test server file's path guards: `path === "/api/..."` (or `!==`) literals and `path.match(/^\/api.../)` or
 * `/^\/api.../.exec(path)` regexes, with the `method === "X"` (or `!==`) on the same line, else every method. */
export function scanGuards(): ScannedGuard[] {
  const files = (readdirSync(SERVER, { recursive: true }) as string[])
    .map((file) => file.split("\\").join("/"))
    .filter((file) => /\.m?ts$/.test(file) && !file.endsWith(".d.ts") && !file.includes(".test.") && !file.startsWith("testing/") && !file.includes("node_modules/"))
    .sort();
  const literal = /\bpath\s*[!=]==\s*"(\/api\/[^"]*)"/g;
  const regex = String.raw`\/(\^\\\/api(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])*)\/([a-z]*)`;
  const matched = new RegExp(String.raw`\bpath\.match\(${regex}\)`, "g");
  const executed = new RegExp(String.raw`${regex}\.exec\(path\)`, "g");
  const guards: ScannedGuard[] = [];
  for (const file of files) {
    readFileSync(`${SERVER}${file}`, "utf8").split("\n").forEach((text, index) => {
      const named = [...text.matchAll(/\bmethod\s*[!=]==\s*"([A-Z]+)"/g)].map((match) => match[1]!);
      const methods = named.length ? [...new Set(named)] : METHODS;
      const line = index + 1;
      for (const match of text.matchAll(literal)) guards.push({ file, line, methods, path: match[1]! });
      for (const match of [...text.matchAll(matched), ...text.matchAll(executed)]) guards.push({ file, line, methods, path: new RegExp(match[1]!, match[2]) });
    });
  }
  return guards;
}

/** Methods no rule lists, asked of every path: today they fall to the admin default (requiredScope). */
const UNLISTED_METHODS = ["HEAD", "OPTIONS"] as const;

/** Every sample once (by method and path), the allow-lists first, then the auth matrix, then the scan and its misses,
 * then HEAD and OPTIONS of every path. */
export function routeSamples(): RouteSample[] {
  const samples = new Map<string, RouteSample>();
  const add = (method: string, path: string, source: string) => {
    const key = `${method} ${path}`;
    if (!samples.has(key)) samples.set(key, { method, path, source });
  };
  for (const [source, rules] of [["CLIENT_ALLOW", CLIENT_ALLOW], ["SERVICE_ALLOW", SERVICE_ALLOW], ["PLATFORM_ALLOW", PLATFORM_ALLOW]] as const) {
    for (const rule of rules) for (const path of pathsOf(rule.path)) for (const method of rule.methods) add(method, path, source);
  }
  for (const { method, path } of AUTH_MATRIX_ENDPOINTS) add(method, path, "auth-matrix");
  for (const guard of scanGuards()) {
    const paths = typeof guard.path === "string" ? [guard.path] : pathsOf(guard.path);
    for (const path of paths) for (const method of guard.methods) add(method, path, `server/${guard.file}`);
  }
  for (const { method, path } of SCAN_MISSES) add(method, path, "missed by the scan");
  // The entries this adds are visited too, and add nothing more.
  for (const { path, source } of samples.values()) for (const method of UNLISTED_METHODS) add(method, path, source);
  return [...samples.values()];
}
