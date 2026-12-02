// What this server alone records while the Python app writes agent-platform.db, in files only this server writes, so
// that what it does for the app rests on what it saw itself and not on rows the app wrote (DECISIONS 31: SQL Server
// passwords and signing secrets stay here):
// - each Vault entry it kept for the platform, and the connection or tool it was kept for (secret-owner.ts): an entry is
//   read only for that row, as it is now; and for a SQL connection the name Settings → Databases knew it by then, under
//   which alone an edit there moves the entry;
// - each workflow run it saw start: who it runs for, its orchestrator and the configuration versions pinned then; a
//   tick's step runs under these, never under the store's;
// - each action it saw someone allowed to decide it approve, with the tool and a digest of the request and the tool as
//   approved: a webhook is called only for that action as it was approved (DECISIONS 52);
// - each webhook call: how many times it was tried and the answer of one delivered (it is never called again). These
//   are appended to a log of their own and never let go (DECISIONS 51).
//
// Unused while this server writes the store. Missing together, the two files are a new record. A file that cannot be
// read, or one of the two without the other, is a lost record: nothing is answered from it, nothing is written over it,
// and every question that needs it is refused until an operator puts it back or moves both aside (DECISIONS 51). One
// case is new again: a record holding nothing at all, with no log, is a first start that stopped between the two.
// Backups carry neither file, as they carry no Vault (workspace-backup.ts).
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import type { Principal } from "../agent-platform/principal.ts";
import type { SecretOwner } from "../agent-platform/secret-owner.ts";

export const PLATFORM_LEDGER_FILE = "agent-platform-node.json";
/** The webhook calls' log beside it: one JSON line per try and per answer, appended, never rewritten. An action refused
 * for a held secret (DECISIONS 109) is logged as tried DELIVERY_ATTEMPTS_MAX times, though its webhook was not called. */
export const PLATFORM_DELIVERIES_FILE = "agent-platform-node.deliveries";
/** Runs and approvals each kept at most: the oldest goes first (a run or approval that old is refused to a tick). */
export const PLATFORM_LEDGER_MAX = 10_000;
/** Runs with no agent pinned (ones that did not start: no step runs under them) kept at most, counted apart. */
export const PLATFORM_UNPINNED_RUNS_MAX = 100;
/** A webhook's attempts, as actions.ts `execute` makes them before it fails the action. */
export const DELIVERY_ATTEMPTS_MAX = 3;

export interface WitnessedRun { principal: Principal; orchestrator: string; pinned: Record<string, number>; at: number }
export interface Delivery { attempts: number; status?: number }
/** What an approval was of (actions.ts `approvalTerms`): the action's tool, and a digest of its request, its requester
 * and the tool as it was. */
export interface ApprovalTerms { tool: string; request: string }
export interface Approval extends ApprovalTerms { by: string; at: number }

/** Thrown by a write to a lost record: nothing is written over the file that could not be read. */
export class PlatformLedgerLost extends Error {
  constructor(reason: string) {
    super(`this server's agent platform record is lost (${reason}): nothing is kept, approved or delivered until an operator restores it`);
    this.name = "PlatformLedgerLost";
  }
}

export interface PlatformLedger {
  /** Why the record could not be read (every question that needs it is then refused), or null. */
  readonly lost: string | null;
  /** `name`: the Settings → Databases name of a SQL connection, as of now; left out, the one recorded stays. */
  bind(ref: string, owner: SecretOwner, name?: string): void;
  boundTo(ref: string): SecretOwner | null;
  nameOf(ref: string): string | null;
  unbind(ref: string): void;
  witnessRun(run: string, record: Omit<WitnessedRun, "at">): void;
  run(run: string): WitnessedRun | null;
  /** A run that did not start: no step of a run under this id runs. */
  forgetRun(run: string): void;
  /** Records the approval; false (nothing recorded) when the action was recorded approved on other terms. */
  approve(action: string, approval: ApprovalTerms & { by: string }): boolean;
  approval(action: string): Approval | null;
  delivery(action: string): Delivery;
  attempted(action: string): void;
  delivered(action: string, status: number): void;
}

interface LedgerFile {
  version: 1;
  secrets: Array<[string, SecretOwner]>;
  /** Absent in a record written before names were kept. */
  names?: Array<[string, string]>;
  runs: Array<[string, WitnessedRun]>;
  approvals: Array<[string, Approval]>;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const pairs = (value: unknown): Array<[string, unknown]> | null =>
  Array.isArray(value) && value.every((pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && isObject(pair[1]))
    ? value as Array<[string, unknown]> : null;
const isApproval = (value: unknown): value is Approval =>
  isObject(value) && typeof value.by === "string" && typeof value.tool === "string" && typeof value.request === "string" && typeof value.at === "number";

type Loaded = { lost: string } | { lost: null; record: Omit<LedgerFile, "version">; deliveries: Map<string, Delivery> };

function loadRecord(file: string): Omit<LedgerFile, "version"> | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return `${PLATFORM_LEDGER_FILE} cannot be read`;
  }
  if (!isObject(parsed) || parsed.version !== 1) return `${PLATFORM_LEDGER_FILE} is not a version 1 record`;
  const secrets = pairs(parsed.secrets);
  const runs = pairs(parsed.runs);
  const approvals = pairs(parsed.approvals);
  if (!secrets || !runs || !approvals || !approvals.every(([, approval]) => isApproval(approval))) return `${PLATFORM_LEDGER_FILE} is not a version 1 record`;
  const names = parsed.names ?? [];
  if (!Array.isArray(names) || !names.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every((part) => typeof part === "string"))) {
    return `${PLATFORM_LEDGER_FILE} is not a version 1 record`;
  }
  return { secrets: secrets as LedgerFile["secrets"], names: names as Array<[string, string]>, runs: runs as LedgerFile["runs"], approvals: approvals as LedgerFile["approvals"] };
}

/** The log folded: each action's tries and, once delivered, its answer. Every line whole, or the log is lost. */
function loadDeliveries(file: string): Map<string, Delivery> | string {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return `${PLATFORM_DELIVERIES_FILE} cannot be read`;
  }
  const deliveries = new Map<string, Delivery>();
  const lines = text.split("\n");
  // Each line ends in a newline, so the last piece is empty: anything else is a line whose write stopped short.
  if (lines.pop() !== "") return `${PLATFORM_DELIVERIES_FILE} ends in a partial line`;
  for (const line of lines) {
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { return `${PLATFORM_DELIVERIES_FILE} holds a line that is not JSON`; }
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || !(entry.length === 1 || (entry.length === 2 && Number.isInteger(entry[1])))) {
      return `${PLATFORM_DELIVERIES_FILE} holds a line that is not a try or an answer`;
    }
    const seen = deliveries.get(entry[0]) ?? { attempts: 0 };
    deliveries.set(entry[0], entry.length === 1 ? { ...seen, attempts: seen.attempts + 1 } : { ...seen, status: entry[1] as number });
  }
  return deliveries;
}

function load(file: string, log: string): Loaded | "new" {
  const hasRecord = existsSync(file);
  const hasLog = existsSync(log);
  if (!hasRecord && !hasLog) return "new";
  if (!hasRecord) return { lost: `${PLATFORM_LEDGER_FILE} is missing beside ${PLATFORM_DELIVERIES_FILE}` };
  if (!hasLog) {
    // The record is written first: one that holds nothing never approved a call, so there was no log to lose.
    const only = loadRecord(file);
    if (typeof only !== "string" && !only.secrets.length && !only.runs.length && !only.approvals.length) return "new";
    return { lost: `${PLATFORM_DELIVERIES_FILE} is missing beside ${PLATFORM_LEDGER_FILE}` };
  }
  const record = loadRecord(file);
  if (typeof record === "string") return { lost: record };
  const deliveries = loadDeliveries(log);
  if (typeof deliveries === "string") return { lost: deliveries };
  return { lost: null, record, deliveries };
}

/** One line at the log's end, on disk before this returns. */
function append(log: string, line: string) {
  const fd = openSync(log, "a", 0o600);
  try {
    writeSync(fd, `${line}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function createPlatformLedger(file: string, options: { now?: () => number; max?: number } = {}): PlatformLedger {
  const now = options.now ?? Date.now;
  const max = options.max ?? PLATFORM_LEDGER_MAX;
  const log = `${file.replace(/\.json$/u, "")}.deliveries`;
  const loaded = load(file, log);
  if (loaded !== "new" && loaded.lost !== null) {
    const reason = loaded.lost;
    const refuse = (): never => { throw new PlatformLedgerLost(reason); };
    return {
      lost: reason,
      bind: refuse, unbind: refuse, witnessRun: refuse, forgetRun: refuse, approve: refuse, attempted: refuse, delivered: refuse,
      boundTo: () => null, nameOf: () => null, run: () => null, approval: () => null,
      // Nothing is known of it, so it is treated as tried as often as it may be.
      delivery: () => ({ attempts: DELIVERY_ATTEMPTS_MAX }),
    };
  }
  const record: Omit<LedgerFile, "version"> = loaded === "new" ? { secrets: [], runs: [], approvals: [] } : loaded.record;
  const secrets = new Map(record.secrets);
  const names = new Map(record.names);
  const runs = new Map(record.runs);
  const approvals = new Map(record.approvals);
  const deliveries = loaded === "new" ? new Map<string, Delivery>() : loaded.deliveries;
  const save = () => {
    const data: LedgerFile = { version: 1, secrets: [...secrets], names: [...names], runs: [...runs], approvals: [...approvals] };
    writeFileAtomic(file, JSON.stringify(data), { mode: 0o600 });
  };
  if (loaded === "new") {
    // Both made now, so that later one without the other is a lost record, never a new one.
    save();
    closeSync(openSync(log, "a", 0o600));
    // Both names on disk too. Windows exposes no directory fsync.
    if (process.platform !== "win32") {
      const folder = openSync(dirname(file), "r");
      try { fsyncSync(folder); } finally { closeSync(folder); }
    }
  }
  /** Set (moved to the newest), the oldest of its kind let go past that kind's cap. */
  const put = <T>(map: Map<string, T>, key: string, value: T, kind: (other: T) => boolean = () => true, cap = max) => {
    map.delete(key);
    map.set(key, value);
    for (const old of [...map].filter(([, other]) => kind(other)).slice(0, -cap)) map.delete(old[0]);
    save();
  };
  const unpinned = (run: Omit<WitnessedRun, "at">) => Object.keys(run.pinned).length === 0;
  return {
    lost: null,
    bind: (ref, owner, name) => { secrets.set(ref, owner); if (name !== undefined) names.set(ref, name); save(); },
    boundTo: (ref) => secrets.get(ref) ?? null,
    nameOf: (ref) => names.get(ref) ?? null,
    unbind: (ref) => { names.delete(ref); if (secrets.delete(ref)) save(); },
    witnessRun: (run, witnessed) => put(runs, run, { ...witnessed, at: now() }, (other) => unpinned(other) === unpinned(witnessed),
      unpinned(witnessed) ? Math.min(max, PLATFORM_UNPINNED_RUNS_MAX) : max),
    run: (run) => runs.get(run) ?? null,
    forgetRun: (run) => { if (runs.delete(run)) save(); },
    approve: (action, { by, tool, request }) => {
      const known = approvals.get(action);
      if (known) return known.tool === tool && known.request === request;
      put(approvals, action, { by, tool, request, at: now() });
      return true;
    },
    approval: (action) => { const known = approvals.get(action); return known ? { ...known } : null; },
    delivery: (action) => ({ ...(deliveries.get(action) ?? { attempts: 0 }) }),
    attempted: (action) => {
      append(log, JSON.stringify([action]));
      const seen = deliveries.get(action) ?? { attempts: 0 };
      deliveries.set(action, { ...seen, attempts: seen.attempts + 1 });
    },
    delivered: (action, status) => {
      // Known here first: should the line not be written, this process still never calls it again (a restart may).
      deliveries.set(action, { attempts: deliveries.get(action)?.attempts ?? 0, status });
      append(log, JSON.stringify([action, status]));
    },
  };
}
