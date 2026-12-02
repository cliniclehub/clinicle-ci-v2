// The `grants` shadow (Slice 5 step c of devops/docs/system_docs/python-backend-migration-analysis.md): the authorizer's
// decisions (evaluate, which grantsFor and simulate answer from, and invokable), configHash, the Access Map's view and
// a discovery's fingerprint, shown to the Python port, which recomputes them and says only whether it agrees. The
// caller always gets the answer Node computed, whatever the shadow does or throws.
//
// A decision or a view is shown with what it read: each source asked, first asks only, in order, with its answer
// projected to the fields the computation reads. The port answers its own reads from that record and reads no store;
// a read it makes that Node did not is a difference.
//
// Security invariants:
// - For the demo workspace and synthetic data only (DECISIONS 13): names, e-mail addresses and SQL object names cross.
// - Only what the computation reads crosses: of the principal, its workspace, kind, id and address; of a publication,
//   the whole configuration only for the bot an unpinned decision is about, and of any other only its type, audience
//   and whether it answers from documents; of a knowledge space its name, archived flag and audience; of a SQL
//   connection whether it is off and has a credential; of a task tool its name and disabled flag; of a mapping set its
//   name, connection, audience and object names; of a group its id and whether the principal is a member.
// - A held secret never leaves Node: python-app/shadow.ts scrubs every string and number sent, and a library's own
//   check (asked last, of the copy sent, and not at all while nothing is held) refuses any input from which the port
//   could build one Node never shows (DECISIONS 26). Its folds and joins are listed where each check is defined. The
//   checks may hold Node's loop for HELD_CHECK_MS in any HELD_CHECK_WINDOW_MS; past that a computation is refused
//   unchecked, counted skipped for its own reason (`budget`).
// - Python orders strings with ICU's own comparison (core/jscollate.py), which hands it only a sign.
// - A source asked again is not recorded again: one computation runs synchronously, so the store and the directory
//   answer it alike. A recording that failed, an answer that came back otherwise the second time (but two objects,
//   which are not compared), or a pinned version JSON cannot carry, is counted skipped and not shown; a computation
//   that threw is counted skipped (`call-failed`) and its error is the caller's, as without the shadow.
import { heldSecretsState, scrubHeldSecrets } from "../../shared/redact.ts";
import { shadowed, shadowRoom, shadowSkipped, type HeldCheck } from "../shadow-hook.ts";
import type { AuthorizationSources } from "./authorization.ts";
import type { Principal } from "./principal.ts";
import { sqlObjectKey } from "./sql-guard.ts";

/** One read: the source, its arguments (an authorizer source's principal left out: always the decision's own) and the
 * answer, projected; no `answer` when the source answered undefined. */
export interface SourceCall { source: string; args: unknown[]; answer?: unknown }

/** Keeps a read's answer, projected, the first time a source is asked it; answers as the source did. */
export type Asked = <T>(source: string, args: unknown[], answer: T, project?: (answer: T) => unknown) => T;

export const HELD_CHECK_MS = 50;
export const HELD_CHECK_WINDOW_MS = 1_000;
const spent = { since: -Infinity, ms: 0 };

function nothingHeld(): boolean {
  try {
    return heldSecretsState()?.holds === false;
  } catch {
    return false;
  }
}

export const heldIn = (text: string): boolean => scrubHeldSecrets(text) !== text;

/** Whether `text` reads as itself inside a JSON text: no quote, backslash, control character or lone surrogate. */
export const verbatimInJson = (text: string): boolean => JSON.stringify(text).length === text.length + 2;

/** A library's held check that answers no, without reading the input, while nothing is held, and "budget", unchecked,
 * once the checks have spent HELD_CHECK_MS of this HELD_CHECK_WINDOW_MS. */
export function whenHeld(check: (sent: Record<string, unknown>) => boolean): HeldCheck {
  return (sent) => {
    if (nothingHeld()) return false;
    const started = performance.now();
    if (started - spent.since >= HELD_CHECK_WINDOW_MS) Object.assign(spent, { since: started, ms: 0 });
    if (spent.ms >= HELD_CHECK_MS) return "budget";
    try {
      return check(sent as Record<string, unknown>);
    } finally {
      spent.ms += performance.now() - started;
    }
  };
}

/** Whether one more computation could be shown now (shadowRoom): asked before anything is recorded. */
export const showing = (): boolean => shadowRoom("grants");

const primitive = (value: unknown) => typeof value !== "object" || value === null;

/** `decide`'s answer over `record`'s reads, shown with `input` and the reads it made. Asked only once `showing` said
 * yes. */
export function shownReads<R, T>(input: Record<string, unknown>, record: (asked: Asked) => R, decide: (reads: R) => T,
  held: HeldCheck): T {
  const calls: SourceCall[] = [];
  const first = new Map<string, unknown>();
  let broken = false;
  const asked: Asked = (source, args, answer, project) => {
    try {
      const key = JSON.stringify([source, args]);
      if (first.has(key)) {
        const before = first.get(key);
        if ((primitive(answer) || primitive(before)) && !Object.is(before, answer)) broken = true;
        return answer;
      }
      first.set(key, answer);
      const projected = project ? project(answer) : answer;
      calls.push(projected === undefined ? { source, args } : { source, args, answer: projected });
    } catch {
      broken = true;
    }
    return answer;
  };
  let answer: T;
  try {
    answer = decide(record(asked));
  } catch (error) {
    shadowSkipped("grants", "call-failed");
    throw error;
  }
  if (broken) {
    shadowSkipped("grants");
    return answer;
  }
  return shadowed("grants", { ...input, calls }, answer, held);
}

/** What the port reads of the principal a decision is for. */
export const principalShown = ({ workspaceId, kind, id, email }: Principal) => ({ workspaceId, kind, id, email });

type Projected<T> = T | null;
interface ConfigRead { botType: unknown; access: unknown; capabilities: { rag: { enabled: unknown } } }
/** What a decision reads of another bot's configuration: whether it may be a delegate, and who may use it. */
const configBrief = (config: ConfigRead) => ({ botType: config.botType, access: config.access, capabilities: { rag: { enabled: config.capabilities.rag.enabled } } });
/** Of each group, what teamsOf reads for `email`: whether it is a member, as the group's own list says. */
const groupsOf = (email: string | null) => (list: ReadonlyArray<{ id: string; members: string[] }>) =>
  list.map(({ id, members }) => ({ id, members: email && members.includes(email) ? [email] : [] }));
const space = (found: Projected<{ name: string; archived: boolean; audience: unknown }>) => found && { name: found.name, archived: found.archived, audience: found.audience };
const mappingSet = (set: Projected<{ name: string; connectorId: string; audience: unknown; definition: { objects: Array<{ name: string }> } }>) => set && {
  name: set.name, connectorId: set.connectorId, audience: set.audience, definition: { objects: set.definition.objects.map(({ name }) => ({ name })) },
};
const connector = (found: Projected<{ disabled: boolean; hasCredential: boolean }>) => found && { disabled: found.disabled, hasCredential: found.hasCredential };
const tool = (found: Projected<{ name: string; disabled: boolean }>) => found && { name: found.name, disabled: found.disabled };

/** `sources`, each read kept by `asked`, for a decision about `principal`. A publication of `whole` (the bot an unpinned
 * decision is about) keeps its configuration, any other only configBrief; a group keeps of its members only the
 * principal. `usable`, `ownOnly`, `denied` and `granted` are there only when `sources` has them. */
export function recordedSources(sources: AuthorizationSources, asked: Asked, principal: Principal, whole?: string): AuthorizationSources {
  const teams = groupsOf(principal.email);
  const publication = (botId: string) => (answer: Projected<{ version: number; config: ConfigRead }>) =>
    answer && { version: answer.version, config: botId === whole ? answer.config : configBrief(answer.config) };
  return {
    workspaceId: sources.workspaceId,
    published: (botId) => asked("published", [botId], sources.published(botId), publication(botId)),
    configuredBots: () => asked("configuredBots", [], sources.configuredBots(), (ids) => [...ids]),
    pinned: (botId, version) => asked("pinned", [botId, version], sources.pinned(botId, version)),
    botName: (botId) => asked("botName", [botId], sources.botName(botId)),
    teams: () => asked("teams", [], sources.teams(), teams),
    space: (id) => asked("space", [id], sources.space(id), space),
    approvedMappingSet: (id) => asked("approvedMappingSet", [id], sources.approvedMappingSet(id), mappingSet),
    connector: (id) => asked("connector", [id], sources.connector(id), connector),
    tool: (id) => asked("tool", [id], sources.tool(id), tool),
    ...(sources.usable != null ? { usable: (principal, botId) => asked("usable", [botId], sources.usable!(principal, botId)) } : {}),
    ...(sources.ownOnly != null ? { ownOnly: () => asked("ownOnly", [], sources.ownOnly!()) } : {}),
    ...(sources.denied != null ? { denied: (principal, kind, id) => asked("denied", [kind, id], sources.denied!(principal, kind, id)) } : {}),
    ...(sources.granted != null ? { granted: (principal, kind, id) => asked("granted", [kind, id], sources.granted!(principal, kind, id)) } : {}),
  };
}

type Config = { capabilities: { sqlExecution?: { allowedObjects: string[] }; longTermMemory?: { scopes: string[] } } };

/** A decision's folds and joins: each approved and allowed object's key (sqlObjectKey), and each memory scope list the
 * port may word as a detail: the configuration's, and the same without `team` (a person in no team, or a shared clinic).
 * A configBrief has neither. */
export const decisionHeld = whenHeld((input) => {
  const config = (value: Config | null | undefined) => {
    if (!value) return false;
    const scopes = value.capabilities.longTermMemory?.scopes ?? [];
    return (value.capabilities.sqlExecution?.allowedObjects ?? []).some((name) => heldIn(sqlObjectKey(name))) ||
      heldIn(scopes.join(", ")) || heldIn(scopes.filter((scope) => scope !== "team").join(", "));
  };
  for (const { source, answer } of (input.calls ?? []) as SourceCall[]) {
    if (source === "approvedMappingSet" && answer && (answer as { definition: { objects: Array<{ name: string }> } }).definition.objects.some(({ name }) => heldIn(sqlObjectKey(name)))) return true;
    if (source === "published" && config((answer as { config: Config } | null)?.config)) return true;
    if (source === "pinned" && config(answer as Config | null)) return true;
  }
  return false;
});
