// The agent platform's background work while the Python app writes agent-platform.db: what a restart interrupted,
// workflow steps after their run started, index builds after an approval, the semantic layer's queue and
// housekeeping, the memory sweep and the audit prune. It runs only inside a call this server makes on its own timers
// (a tick), so the host socket's rule holds: a question is answered only about a request this server has in flight.
//
// Security invariants:
// - Each tick is this server's own call (`s1.`, internal-call.ts) to `/internal/platform-tick/<kind>`, held in flight
//   under a request id of its own in the `platform-tick` group for as long as it runs, and never after: what the app
//   may ask about it is host.ts's (`/v1/platform-*`, only for the `start` and `work` ticks).
// - One tick of a kind at a time; in "here" mode none is ever sent; after stop() none is sent again until start(), not
//   even the one a tick in flight then asks for, a timed one whose start tick was in flight, or index.ts's own (G).
// - The app's reply is read up to PLATFORM_TICK_REPLY_MAX; anything but a 200 `{ok: true, more?}` is a failure.
import { PYTHON_APP_BAD_REPLY } from "./forward.ts";
import { PLATFORM_TICK_GROUP } from "./groups.ts";
import type { InflightRequests } from "./host.ts";
import { callApp, type InternalCallFailure } from "./internal-call.ts";
import type { PythonSidecar } from "./sidecar.ts";

export const PLATFORM_TICK_PATH = "/internal/platform-tick";
export const PLATFORM_TICKS = ["start", "work", "semantic", "memory-sweep", "audit-prune"] as const;
export type PlatformTick = (typeof PLATFORM_TICKS)[number];
/** The longest tick: a workflow step's query (its connection's timeout, at most 120 s) or a webhook (15 s). */
export const PLATFORM_TICK_TIMEOUT_MS = 150_000;
/** The longest body sent (be/app platform/write_routes.py TICK_BODY_MAX): a few numbers. */
export const PLATFORM_TICK_BODY_MAX = 4 * 1024;
export const PLATFORM_TICK_REPLY_MAX = 64 * 1024;
/** How often the timed ticks run: the work as soon as is reasonable after a request started it, the semantic layer's
 * as its own timer does (semantic/service.ts, 60 s). The memory sweep and the audit prune keep index.ts's timers. */
export const PLATFORM_TICK_EVERY_MS = { work: 1_000, semantic: 60_000 } as const;
/** A tick whose reply says there is more runs again this soon (the semantic layer's own 200 ms). */
export const PLATFORM_TICK_MORE_MS = 200;

export type PlatformTickOutcome = { ran: true; more: boolean } | { ran: false; reason: "here" | "busy" | "not started" | "stopped" } | InternalCallFailure;

export interface PlatformTicks {
  /** Runs `kind` once now: never in "here" mode, not after stop() until start(), not while one of its kind runs, and
   * (but for `start`) not before the running app has started. */
  tick(kind: PlatformTick, fields?: Record<string, unknown>): Promise<PlatformTickOutcome>;
  /** In "app" mode: the `start` tick once for each app that becomes ready, then the timed ticks. */
  start(): void;
  stop(): void;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function createPlatformTicks(options: {
  writer: "here" | "app";
  sidecar: Pick<PythonSidecar, "status" | "socketPath" | "signInternal" | "pid"> | null;
  inflight: InflightRequests;
  /** What the `start` tick carries: index.ts's audit retention, read when it is sent. */
  startFields?: () => Record<string, unknown>;
  timeoutMs?: number;
  everyMs?: { work: number; semantic: number };
  moreMs?: number;
  log?: (line: string) => void;
  now?: () => number;
}): PlatformTicks {
  const { writer, sidecar, inflight } = options;
  const everyMs = options.everyMs ?? PLATFORM_TICK_EVERY_MS;
  const moreMs = options.moreMs ?? PLATFORM_TICK_MORE_MS;
  const running = new Set<PlatformTick>();
  const again = new Map<PlatformTick, NodeJS.Timeout>();
  const timers: NodeJS.Timeout[] = [];
  /** The pid of the app the `start` tick last ran in: each app that becomes ready starts once. */
  let startedPid: number | null = null;
  let stopped = false;

  async function tick(kind: PlatformTick, fields: Record<string, unknown> = {}): Promise<PlatformTickOutcome> {
    if (writer !== "app" || !sidecar) return { ran: false, reason: "here" };
    if (stopped) return { ran: false, reason: "stopped" };
    if (running.has(kind)) return { ran: false, reason: "busy" };
    const pid = sidecar.pid();
    if (kind !== "start" && (pid === null || pid !== startedPid)) return { ran: false, reason: "not started" };
    const body = Buffer.from(JSON.stringify(fields), "utf8");
    if (body.length > PLATFORM_TICK_BODY_MAX) throw new Error(`the ${kind} tick's body is longer than the app reads`);
    running.add(kind);
    try {
      const reply = await callApp(sidecar, inflight, {
        path: `${PLATFORM_TICK_PATH}/${kind}`, body, timeoutMs: options.timeoutMs ?? PLATFORM_TICK_TIMEOUT_MS, replyMax: PLATFORM_TICK_REPLY_MAX,
        entry: { group: PLATFORM_TICK_GROUP },
      }, options.now);
      if ("failed" in reply) return reply;
      const answer = reply.json;
      const more = isObject(answer) ? answer.more : undefined;
      if (reply.status !== 200 || !isObject(answer) || answer.ok !== true || (more !== undefined && typeof more !== "boolean") ||
        Object.keys(answer).some((key) => key !== "ok" && key !== "more")) {
        return { failed: 502, error: PYTHON_APP_BAD_REPLY };
      }
      if (kind === "start") startedPid = pid;
      if (more === true && kind !== "start" && !stopped && !again.has(kind)) {
        const soon = setTimeout(() => { again.delete(kind); void tick(kind); }, moreMs);
        soon.unref();
        again.set(kind, soon);
      }
      return { ran: true, more: more === true };
    } finally {
      running.delete(kind);
    }
  }

  const timed = (kind: "work" | "semantic") => async () => {
    if (!sidecar || stopped || sidecar.status() !== "ready") return;
    if (sidecar.pid() !== startedPid) {
      const started = await tick("start", options.startFields?.() ?? {});
      if (!("ran" in started) || !started.ran) return;
    }
    const outcome = await tick(kind);
    if ("failed" in outcome) options.log?.(`agent platform: the ${kind} tick failed (${outcome.error})`);
  };

  return {
    tick,
    start() {
      if (writer !== "app" || !sidecar || timers.length) return;
      stopped = false;
      for (const kind of ["work", "semantic"] as const) {
        const timer = setInterval(() => { void timed(kind)(); }, everyMs[kind]);
        timer.unref();
        timers.push(timer);
      }
    },
    stop() {
      stopped = true;
      for (const timer of timers.splice(0)) clearInterval(timer);
      for (const timer of again.values()) clearTimeout(timer);
      again.clear();
    },
  };
}
