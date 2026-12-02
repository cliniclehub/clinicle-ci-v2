// What RoutineManager decides at a restart (the recovery its constructor runs), at start (the startup runs) and on each
// tick, shown to the Python app's port of the scheduler, which says only whether it agrees. Nothing is used from it,
// and nothing here changes a decision.
//
// A decision is shown as segments: the synchronous stretches between a tick's awaits (a stopped run's interrupt, a
// superseded wait's cancel, a run's start, a thread failed by its start). Each segment shows where in the tick it goes
// on from; the routines' scheduling fields and the run states as the decision reads them (the whole of them for the
// first segment, then only what changed since the last one: what happened while the tick awaited); the lowest and
// highest instant the manager read from its clock while it ran (null when it read none); and, in order, every callback
// it made with the answer it got (a bot's state, a paused bot, a hand-off still open, an engine's reset, a results
// chat, a task or a joined conversation) and every effect (a save, a routine or run published, a failure with its
// alert, a deferral or cut told, a check started); then what changed in it and where it paused. Callbacks a timer's
// poke makes while a segment runs are not the decision's, and are not recorded. The recorder never reads the clock.
//
// Security invariant: never sent are a prompt, an output, an error, alert or attention text (an error is a label:
// "offline", "limit:30", ..., or, for a text with no label, "#" and a number the same text keeps throughout the
// decision), a name, a bot, thread or check id (each a small number), a delivery or webhook id. A run's id goes only
// with the runs of a routine with checks, whose backoff's jitter the port computes from it; it is never compared. Held
// secrets are the shadow client's to scrub (python-app/shadow.ts).
//
// A decision the shadow could not take now is not recorded (counted dropped). One JSON cannot carry, one whose
// recorder failed, one begun inside another's segment (the outer one), or one whose loop went on over routines or runs
// the manager no longer holds is counted skipped. Off, a decision does one check.
import { redactSecretsInText } from "../shared/redact.ts";
import { ROUTINE_HANDOFF_WAIT } from "../shared/routines.ts";
import { ROUTINE_RESTARTED, ROUTINE_SKIPPED_WHILE_WAITING, ROUTINE_SUPERSEDED } from "./routine-execution.ts";
import { routineLine, type RoutineLineKey } from "./routine-lines.ts";
import { isNoStartError, noStartOffDetail } from "./routine-outcomes.ts";
import type { RoutineAlert } from "./routine-recovery.ts";
import { localZone, notJsonSafe } from "./routine-shadow.ts";
import type { Routine, RoutineManagerOptions, RoutineRun } from "./routines.ts";
import { shadowed, shadowSkipped } from "./shadow-hook.ts";

type Row = Record<string, unknown>;
type Call = unknown[];
type Point = Record<string, unknown>;
interface Table { rows: Map<number, Row>; order: number[] }
interface Projected { rows: Row[]; order: number[] }

export type TickFn = "tick" | "recover" | "startup";

/** What the recorder reads of the manager, and how it puts its recording options in while a segment runs. */
export interface TickView {
  routines(): readonly Routine[];
  runs(): readonly RoutineRun[];
  checking(): ReadonlySet<string>;
  closing(): boolean;
  unreadable(): boolean;
  /** "none" without a launch id, "same" when the saved one is this launch's, else "other". */
  launch(): "none" | "same" | "other";
  bootedAt: number;
  /** The manager's own options. */
  options: RoutineManagerOptions;
  /** The manager uses `show.options`, and tells `show` its saves, pokes and clock reads, while a segment runs; null:
   * its own options again. */
  listen(show: TickShow | null): void;
}

const OFFLINE = "This computer was offline for more than 12 hours after the scheduled time";
const FIXED: ReadonlyArray<readonly [string, string]> = [
  [ROUTINE_RESTARTED, "restarted"], [ROUTINE_SUPERSEDED, "superseded"], [ROUTINE_SKIPPED_WHILE_WAITING, "skipped"], [OFFLINE, "offline"],
  ["The assigned bot no longer exists", "noBot"], ["The assigned room or coordinator no longer exists", "noRoom"],
  ["The routine ended before this scheduled run could start", "ended"], ["Could not create a task for this run", "noTask"],
  ["Could not create a room task for this goal", "noRoomTask"],
];
/** The limits pass's text, with the run's timeoutMinutes as String() prints a number. */
const LIMIT = /^Stopped after reaching the (-?\d+(?:\.\d+)?(?:e[+-]\d+)?)-minute run limit$/;
/** As failRun stores a text. */
const stored = (text: string) => redactSecretsInText(text).slice(0, 500);
/** The option callbacks the decisions may make, named in what is shown so the port knows which exist. */
const OPTION_NAMES = [
  "goalState", "pausedText", "joinConversation", "createGoalTask", "resolveResultsThread", "handedOffWorkLive", "hasPendingDelegations",
  "limitResetAt", "emit", "onRunChanged", "onRunFailed", "onRunDeferred", "onRunCut", "checks", "startGoal", "interruptTurn", "interruptGoal",
] as const;

const set = (row: Row, key: string, value: unknown) => { if (value !== undefined) row[key] = value; };
const promptState = (prompt: unknown) => (prompt == null ? undefined : prompt ? "set" : "empty");

/** Whether JSON prints `now` as it printed `before`: the same keys in the same order, each value the same primitive or
 * an object (a schedule) that prints the same. NaN is never the same, so a row holding one is shown again. */
function sameRow(before: Row | undefined, now: Row): boolean {
  if (!before) return false;
  const keys = Object.keys(now), was = Object.keys(before);
  if (keys.length !== was.length) return false;
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!;
    if (key !== was[index]) return false;
    const old = before[key], value = now[key];
    if (old === value) continue;
    if (typeof old !== "object" || typeof value !== "object" || old === null || value === null || JSON.stringify(old) !== JSON.stringify(value)) return false;
  }
  return true;
}

const tableOf = (projected: Projected): Table => ({ rows: new Map(projected.order.map((key, index) => [key, projected.rows[index]!])), order: projected.order });

function delta(table: Table | null, now: Projected): { rows: Row[]; order?: number[] } {
  if (!table) return { rows: now.rows };
  const rows = now.rows.filter((row, index) => !sameRow(table.rows.get(now.order[index]!), row));
  const same = now.order.length === table.order.length && now.order.every((key, index) => key === table.order[index]);
  return same ? { rows } : { rows, order: now.order };
}

export class TickShow {
  /** The manager's options, each callback the decisions make recording what it was asked and answered. */
  readonly options: RoutineManagerOptions;
  private inputs: Row[] = [];
  private outputs: Row[] = [];
  private calls: Call[] = [];
  private listening = false;
  private quietDepth = 0;
  private broken = false;
  private detached = false;
  private thrown = false;
  private returnedValue: unknown;
  private shownNow: number | undefined;
  /** What the next pause says, set where the tick is about to await. */
  private pending: Point | null = null;
  /** Where the next segment goes on from. */
  private next: Point | null = null;
  private readonly keys = new Map<string, Map<string, number>>();
  private routineTable: Table | null = null;
  private runTable: Table | null = null;
  private limits: readonly RoutineRun[] | null = null;
  private due: readonly Routine[] = [];
  private ids: readonly string[] = [];
  /** The fixed texts' labels, made the first time an error is shown. */
  private fixedLabels: ReadonlyMap<string, string> | null = null;
  /** The lowest and highest instant the manager read from its clock in the segment running now. */
  private reads: [number, number] | null = null;

  private readonly view: TickView;
  private readonly fn: TickFn;

  constructor(view: TickView, fn: TickFn, now?: number) {
    this.view = view;
    this.fn = fn;
    this.options = recordingOptions(view.options, this);
    this.shownNow = now;
    this.guard(() => this.open({ phase: fn === "tick" ? "start" : fn }));
  }

  /** The manager read `at` from its clock. */
  clocked(at: number): void {
    if (!this.listening || this.quietDepth > 0) return;
    const reads = this.reads;
    if (!reads) this.reads = [at, at];
    else if (at < reads[0]) reads[0] = at;
    else if (at > reads[1]) reads[1] = at;
  }

  /** The decision's own read of the clock (the startup runs read it after their first checks). */
  noteNow(now: number): void { this.shownNow ??= now; }

  /** Records `make()` as the decision's next call, while a segment runs and no poke is. */
  note(make: () => Call): void {
    if (!this.listening || this.quietDepth > 0 || this.broken) return;
    try { this.calls.push(make()); } catch { this.fault(); }
  }

  /** A save the manager made. */
  saved(): void { this.note(() => ["save"]); }

  /** Runs `work` (a timer's poke) without recording the callbacks it makes. */
  quiet<T>(work: () => T): T {
    this.quietDepth += 1;
    try { return work(); } finally { this.quietDepth -= 1; }
  }

  key(kind: "run" | "rid" | "bot" | "text", id: string): number {
    let keys = this.keys.get(kind);
    if (!keys) this.keys.set(kind, keys = new Map());
    let key = keys.get(id);
    if (key === undefined) keys.set(id, key = keys.size);
    return key;
  }

  /** A thread as a small number: 0 for an empty id (falsy), else from 1. */
  thread(id: string | undefined): number | null {
    if (id === undefined) return null;
    if (id === "") return 0;
    let keys = this.keys.get("thread");
    if (!keys) this.keys.set("thread", keys = new Map());
    let key = keys.get(id);
    if (key === undefined) keys.set(id, key = keys.size + 1);
    return key;
  }

  /** How a run's error shows: undefined, "", a fixed text's label, "limit:<minutes>", or "#<n>" for any other text. */
  errorLabel(error: string | undefined): string | undefined {
    if (error === undefined) return undefined;
    if (error === "") return "";
    this.fixedLabels ??= new Map(FIXED.map(([text, label]) => [stored(text), label]));
    const fixed = this.fixedLabels.get(error);
    if (fixed) return fixed;
    const limit = LIMIT.exec(error);
    return limit ? `limit:${limit[1]}` : `#${this.key("text", error)}`;
  }

  /** The limits pass is about to stop `run` (and await it). */
  stopping(run: RoutineRun): void {
    this.guard(() => {
      this.limits ??= this.view.runs();
      this.pending = { why: "stop", next: { phase: "limits", next: this.limits.indexOf(run) + 1 } };
    });
  }

  /** The routines the supersede pass goes through. */
  superseding(due: readonly Routine[]): void { this.due = due; }

  /** The supersede pass is about to cancel `run`, one of `stale`, waiting behind `routine` (and await it). */
  cancelling(routine: Routine, stale: readonly RoutineRun[], run: RoutineRun): void {
    this.guard(() => {
      this.pending = { why: "cancel", next: {
        phase: "supersede", due: this.due.map((one) => this.key("rid", one.id)), routine: this.due.indexOf(routine),
        stale: stale.map((one) => this.key("run", one.id)), next: stale.indexOf(run) + 1 } };
    });
  }

  /** The run ids the dispatch pass goes through. */
  dispatching(ids: readonly string[]): void { this.ids = ids; }

  /** The dispatch pass is about to await `id`'s start (`why`: "turn" or "goal"), or to fail its thread ("fail"). */
  starting(id: string, why: "turn" | "goal" | "fail", extra: Point = {}): void {
    if (!this.listening) return;
    this.guard(() => {
      this.pending = { why, ...extra, next: { phase: "dispatch", ids: this.ids.map((one) => this.key("run", one)), next: this.ids.indexOf(id) + 1 } };
    });
    this.pause();
  }

  /** The segment ends here: the tick awaits (an interrupt of `interrupt`'s kind follows), or leaves the rest to a gap. */
  pause(interrupt?: "turn" | "goal"): void {
    if (!this.listening) return;
    this.guard(() => {
      const pending = this.pending ?? { why: "unknown", next: null };
      this.close({ ...pending, ...(interrupt ? { interrupt } : {}) });
      this.next = (pending.next as Point | null) ?? null;
      this.pending = null;
    });
  }

  /** The tick goes on after its await: a new segment, unless the loop it is in now walks what the manager no longer holds. */
  resume(): void {
    if (this.listening || this.broken || this.detached || !this.next) return;
    this.guard(() => {
      const at = this.next!;
      if (at.phase === "limits" && this.view.runs() !== this.limits) this.detached = true;
      if (at.phase === "supersede") {
        const held = new Set(this.view.routines());
        if (this.due.slice((at.routine as number) + 1).some((routine) => !held.has(routine))) this.detached = true;
      }
      if (!this.detached) this.open(at);
    });
  }

  threw(): void { this.thrown = true; }

  /** Another decision began while this one's segment ran: what this one records now is not its own. */
  interrupted(): void { this.fault(); }

  /** How a run's alert shows: nothing when none was given, null, "off" for the one a routine turned off by its
   * computer not starting gives, else "other". */
  alertLabel(run: RoutineRun, alert: RoutineAlert | null | undefined): Array<string | null> {
    if (alert === undefined) return [];
    if (alert === null) return [null];
    return [alert.detail === noStartOffDetail(run.error ?? "") ? "off" : "other"];
  }

  returned(value: unknown): void { this.returnedValue = value; }

  /** The decision is over: its last segment closes, the whole is shown, and the recorder lets go of what it recorded
   * (the manager's work after an await, a routine's checks, may still hold its options). */
  end(): void {
    try {
      this.show();
    } finally {
      this.inputs = [];
      this.outputs = [];
      this.calls = [];
      this.routineTable = this.runTable = null;
      this.limits = null;
      this.due = [];
      this.ids = [];
    }
  }

  private show(): void {
    try {
      if (this.listening) this.close(null);
    } catch {
      this.fault();
    }
    this.listening = false;
    this.view.listen(null);
    if (this.broken) return shadowSkipped("tick");
    try {
      const options = OPTION_NAMES.filter((name) => this.view.options[name] !== undefined);
      const input = {
        fn: this.fn, ...(this.shownNow === undefined ? {} : { now: this.shownNow }), bootedAt: this.view.bootedAt, options,
        ...(this.fn === "startup" ? { startup: { skip: Boolean(this.view.options.skipStartupRuns), given: this.view.options.launchId !== undefined } } : {}),
        segments: this.inputs,
      };
      const output = {
        segments: this.outputs, ...(this.thrown ? { threw: true } : {}), ...(this.detached ? { detached: true } : {}),
        ...(this.returnedValue === undefined ? {} : { returned: this.returnedValue }),
      };
      if (notJsonSafe(input) || notJsonSafe(output)) return shadowSkipped("tick");
      shadowed("tick", input, output);
    } catch {
      // The decision stands whatever the shadow does.
    }
  }

  private guard(work: () => void): void {
    if (this.broken) return;
    try { work(); } catch { this.fault(); }
  }

  /** The recorder failed: the manager gets its own options back, and the tick is counted skipped. */
  private fault(): void {
    this.broken = true;
    this.listening = false;
    try { this.view.listen(null); } catch { /* nothing more to undo */ }
  }

  private open(at: Point): void {
    const routines = this.projectRoutines(), runs = this.projectRuns();
    const ids = new Set(this.view.runs().map((run) => run.id));
    const checking = [...this.view.checking()];
    this.inputs.push({
      at, clock: null, zone: localZone() ?? null, offsetMs: 0,
      closing: this.view.closing(), unreadable: this.view.unreadable(), launch: this.view.launch(),
      checking: { routines: checking.filter((id) => !ids.has(id)).map((id) => this.key("rid", id)), runs: checking.filter((id) => ids.has(id)).map((id) => this.key("run", id)) },
      nextRun: this.keys.get("run")?.size ?? 0,
      routines: delta(this.routineTable, routines), runs: delta(this.runTable, runs),
    });
    this.routineTable = tableOf(routines);
    this.runTable = tableOf(runs);
    this.calls = [];
    this.reads = null;
    this.listening = true;
    this.view.listen(this);
  }

  private close(pause: Point | null): void {
    const input = this.inputs.at(-1)!;
    this.listening = false;
    this.view.listen(null);
    const zoneAt = this.shownNow ?? this.reads?.[0];
    input.clock = this.reads;
    if (zoneAt !== undefined) input.offsetMs = -new Date(zoneAt).getTimezoneOffset() * 60_000;
    const routines = this.projectRoutines(), runs = this.projectRuns();
    this.outputs.push({ calls: this.calls, routines: delta(this.routineTable, routines), runs: delta(this.runTable, runs), launch: this.view.launch(), pause });
    this.routineTable = tableOf(routines);
    this.runTable = tableOf(runs);
  }

  private projectRoutines(): Projected {
    const rows = this.view.routines().map((routine) => this.routineRow(routine));
    return { rows, order: rows.map((row) => row.key as number) };
  }

  private projectRuns(): Projected {
    const checked = new Set(this.view.routines().filter((routine) => Array.isArray(routine.checks)).map((routine) => routine.id));
    const rows = this.view.runs().map((run) => this.runRow(run, checked));
    return { rows, order: rows.map((row) => row.key as number) };
  }

  /** A routine's scheduling fields: never its name, prompt (only whether it has one) or anything else. */
  private routineRow(routine: Routine): Row {
    const row: Row = {
      key: this.key("rid", routine.id), bot: this.key("bot", routine.botId), enabled: routine.enabled, target: routine.target,
      nextRunAt: routine.nextRunAt ?? null, schedule: routine.schedule, updatedAt: routine.updatedAt,
    };
    if (Array.isArray(routine.checks)) row.checks = routine.checks.length;
    set(row, "wakeAt", routine.wakeAt);
    set(row, "overlap", routine.overlap);
    set(row, "runOnStartup", routine.runOnStartup);
    set(row, "skippedRuns", routine.skippedRuns);
    set(row, "lastSkippedAt", routine.lastSkippedAt);
    set(row, "prompt", promptState(routine.prompt));
    set(row, "runOn", routine.runOn);
    if (routine.timeoutMinutes != null) row.timeoutMinutes = routine.timeoutMinutes;
    if (routine.groupId) row.group = true;
    if (routine.resultsThreadId !== undefined) row.resultsThread = this.thread(routine.resultsThreadId);
    return row;
  }

  /** A run's state as the decisions read it. A field read with `??` or `== null` is left out when nullish. */
  private runRow(run: RoutineRun, checked: ReadonlySet<string>): Row {
    const row: Row = {
      key: this.key("run", run.id), rid: this.key("rid", run.routineId), bot: this.key("bot", run.botId), status: run.status,
      target: run.target, scheduledFor: run.scheduledFor, manual: run.manual, createdAt: run.createdAt,
    };
    if (run.triggerSource != null) row.triggerSource = run.triggerSource;
    if (run.retryAt != null) row.retryAt = run.retryAt;
    set(row, "retried", run.retried);
    if (run.deferredAt != null) row.deferredAt = run.deferredAt;
    if (run.deferredNoticeAt != null) row.deferredNoticeAt = run.deferredNoticeAt;
    set(row, "waitingSince", run.waitingSince);
    if (run.waitedMs != null) row.waitedMs = run.waitedMs;
    if (run.asked) row.askedSince = run.asked.since;
    if (run.startedAt != null) row.startedAt = run.startedAt;
    if (run.finishedAt != null) row.finishedAt = run.finishedAt;
    if (run.timeoutMinutes != null) row.timeoutMinutes = run.timeoutMinutes;
    if (run.threadId) row.thread = true;
    if (run.checkKey !== undefined) row.checkKey = Boolean(run.checkKey);
    if (run.sameConversation) row.sameConversation = true;
    set(row, "goalStatus", run.goalStatus);
    set(row, "prompt", promptState(run.prompt));
    if (run.runOn != null) row.runOn = run.runOn;
    if (run.groupId) row.group = true;
    set(row, "error", this.errorLabel(run.error));
    if (run.error && isNoStartError(run.error)) row.noStart = true;
    set(row, "attention", this.attentionLabel(run));
    set(row, "attentionCode", run.attentionCode);
    if (run.attentionParams !== undefined) row.attentionParams = true;
    set(row, "errorCode", run.errorCode);
    if (run.errorParams !== undefined) row.errorParams = true;
    if (checked.has(run.routineId)) row.id = run.id;
    return row;
  }

  private attentionLabel(run: RoutineRun): string | undefined {
    const attention = run.attention;
    if (attention === undefined) return undefined;
    if (attention === ROUTINE_HANDOFF_WAIT) return "handoff";
    if (attention === "") return "";
    if (run.attentionCode !== undefined && run.attentionParams === undefined && attention === routineLine(run.attentionCode as RoutineLineKey)) return "line";
    return "other";
  }
}

/** The manager's options with the decisions' callbacks recording their calls in `show` (only while it listens). Each
 * is called as the manager calls it, on the original options when the manager called it on these. */
function recordingOptions(options: RoutineManagerOptions, show: TickShow): RoutineManagerOptions {
  const wrapped = Object.create(options) as RoutineManagerOptions;
  const define = (name: string, value: unknown) => { Object.defineProperty(wrapped, name, { value, writable: true, enumerable: true, configurable: true }); };
  const self = (receiver: unknown) => (receiver === wrapped ? options : receiver);
  const bot = (id: string) => show.key("bot", id);
  const run = (value: RoutineRun | undefined) => (value ? show.key("run", value.id) : null);
  const answering = <A extends unknown[], R>(name: keyof RoutineManagerOptions, call: (args: A, answer: R) => Call) => {
    const fn = options[name] as ((...args: A) => R) | undefined;
    if (typeof fn !== "function") return;
    define(name, function (this: unknown, ...args: A): R {
      const answer = fn.apply(self(this), args);
      show.note(() => call(args, answer));
      return answer;
    });
  };
  const telling = <A extends unknown[]>(name: keyof RoutineManagerOptions, call: (args: A) => Call) => {
    const fn = options[name] as ((...args: A) => unknown) | undefined;
    if (typeof fn !== "function") return;
    define(name, function (this: unknown, ...args: A): unknown {
      show.note(() => call(args));
      return fn.apply(self(this), args);
    });
  };
  answering<[string], string>("botState", ([id], state) => ["target", bot(id), state]);
  answering<[string | undefined, string], string>("goalState", ([, id], state) => ["goal", bot(id), state]);
  answering<[string], string | null>("pausedText", ([id], text) =>
    ["paused", bot(id), text ? { error: show.errorLabel(stored(text)), noStart: isNoStartError(stored(text)) } : null]);
  answering<[RoutineRun], string | null>("joinConversation", ([one], joined) => ["join", run(one), Boolean(joined)]);
  answering<[string, string, RoutineRun?], { threadId: string } | null>("createTask", ([id, , one], task) => ["task", bot(id), run(one), task ? Boolean(task.threadId) : null]);
  answering<[string, string], { threadId: string } | null>("createGoalTask", (_args, task) => ["goalTask", task ? Boolean(task.threadId) : null]);
  answering<[Routine, boolean], { threadId: string; main?: true } | undefined>("resolveResultsThread", ([routine], destination) =>
    ["resolve", show.key("rid", routine.id), destination ? { thread: show.thread(destination.threadId), main: Boolean(destination.main) } : null]);
  answering<[string], boolean>("handedOffWorkLive", (_args, live) => ["handedOff", Boolean(live)]);
  answering<[string], boolean>("hasPendingDelegations", (_args, pending) => ["pending", pending === true]);
  answering<[string], number | null>("limitResetAt", ([engine], at) => ["limitReset", engine, typeof at === "number" && Number.isFinite(at) ? at : null]);
  telling<[Record<string, unknown>]>("emit", ([payload]) => payload.kind === "routine" ? ["routine", show.key("rid", (payload.routine as Routine).id)]
    : payload.kind === "routine.run" ? ["run", show.key("run", (payload.run as RoutineRun).id)] : ["emit", String(payload.kind)]);
  telling<[RoutineRun]>("onRunChanged", ([one]) => ["changed", run(one)]);
  telling<[RoutineRun, (RoutineAlert | null)?]>("onRunFailed", ([one, alert]) => ["failed", run(one), ...show.alertLabel(one, alert)]);
  telling<[RoutineRun, RoutineAlert?]>("onRunDeferred", ([one, alert]) => ["deferred", run(one), ...show.alertLabel(one, alert)]);
  telling<[RoutineRun]>("onRunCut", ([one]) => ["cut", run(one)]);
  const checks = options.checks;
  if (checks) {
    define("checks", {
      check: (routine, context) => { show.note(() => ["check", show.key("rid", routine.id), context.manual, context.hold ?? null]); return checks.check(routine, context); },
      release: (key) => { show.note(() => ["release"]); return checks.release(key); },
      settled: (one) => { show.note(() => ["settled", run(one)]); return checks.settled(one); },
    } satisfies NonNullable<RoutineManagerOptions["checks"]>);
  }
  return wrapped;
}
