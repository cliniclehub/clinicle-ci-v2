// Runs the Node server's own trace code over the inputs test_traces_parity.py sends on stdin: traceToolLook, the ledger
// reader with its cache across appends (ledger.ts), daysBetween, askedTitle, and the trace service's list and detail
// (service.ts and build.ts) over a world standing in for what the server keeps in memory. Run in a throwaway HOME and
// OMB_DATA_DIR; it reads and writes only the folders the test made.
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";

import { traceToolLook } from "../../../ai/shared/usage-trace.ts";
import { ledgerRows } from "../../../ai/server/usage-trace/ledger.ts";
import { daysBetween } from "../../../ai/server/usage-trace/spans.ts";
import { askedTitle, createTraceService } from "../../../ai/server/usage-trace/service.ts";
import type { LiveTurnView } from "../../../ai/server/usage-trace/recorder.ts";
import type { LiveBot } from "../../../ai/server/usage-trace/build.ts";
import { parseUsageRange } from "../../../ai/server/usage-ledger.ts";

type Step =
  | { write: string; base64: string }
  | { append: string; base64: string }
  | { remove: string }
  | { folder: string }
  | { read: [number, number] };
interface World {
  now: number;
  hiddenThreads: string[];
  oddShown: boolean;
  live: LiveTurnView[];
  bots: Record<string, LiveBot | null>;
  messages: Record<string, unknown[]>;
}
type TraceRequest = { kind: "list"; from: string; to: string; offset: number; limit: number } | { kind: "detail"; id: string; around: number | null };
interface Request {
  looks: unknown[];
  ledgerDir: string;
  steps: Step[];
  days: Array<[number, number]>;
  titles: Array<{ messages: unknown[]; root: { turnId?: unknown; startedAt: number } }>;
  servicesDir: string;
  worlds: Array<{ world: World; requests: TraceRequest[] }>;
  uris: string[];
}

const UNDEFINED_MARK = "__undefined__";
const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const outcome = async (run: () => unknown): Promise<string> => {
  try {
    return JSON.stringify(await run()) ?? "undefined";
  } catch (error) {
    return `throws ${(error as Error).name}: ${(error as Error).message}`;
  }
};
const own = <T>(record: Record<string, T>, key: string): T | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);

const looks = await Promise.all(request.looks.map((name) => outcome(() => traceToolLook((name === UNDEFINED_MARK ? undefined : name) as string))));

const ledger: string[] = [];
for (const step of request.steps) {
  if ("write" in step) writeFileSync(`${request.ledgerDir}/${step.write}`, Buffer.from(step.base64, "base64"));
  else if ("append" in step) appendFileSync(`${request.ledgerDir}/${step.append}`, Buffer.from(step.base64, "base64"));
  else if ("remove" in step) rmSync(`${request.ledgerDir}/${step.remove}`, { recursive: true, force: true });
  else if ("folder" in step) mkdirSync(`${request.ledgerDir}/${step.folder}`, { recursive: true });
  else ledger.push(await outcome(() => ledgerRows(request.ledgerDir, step.read[0], step.read[1])));
}

const days = request.days.map(([from, to]) => daysBetween(from, to));
const uris = await Promise.all(request.uris.map(async (text) => [await outcome(() => encodeURIComponent(text)), await outcome(() => decodeURIComponent(text))]));
const titles = request.titles.map(({ messages, root }) => askedTitle(messages as never, root as never));

const services: string[][] = [];
for (const { world, requests } of request.worlds) {
  const hidden = new Set(world.hiddenThreads);
  const canSee = (threadId: unknown) => (typeof threadId === "string" ? !hidden.has(threadId) : world.oddShown);
  const traces = createTraceService({
    dataDir: request.servicesDir,
    recorder: { liveTurns: () => world.live },
    liveBot: (threadId) => own(world.bots, threadId) ?? null,
    messages: (threadId) => (own(world.messages, String(threadId)) ?? []) as never,
    now: () => world.now,
  });
  const answers: string[] = [];
  for (const asked of requests) {
    if (asked.kind === "list") {
      const range = parseUsageRange(asked.from, asked.to)!;
      answers.push(await outcome(() => traces.list(range, { offset: asked.offset, limit: asked.limit }, canSee as never)));
    } else {
      answers.push(await outcome(() => traces.detail(asked.id, asked.around, canSee as never)));
    }
  }
  services.push(answers);
}

process.stdout.write(JSON.stringify({ looks, ledger, days, titles, services, uris }));
