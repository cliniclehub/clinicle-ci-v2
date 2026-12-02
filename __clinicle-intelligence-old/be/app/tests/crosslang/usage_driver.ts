// Runs the Node server's own usage code (reading the ledger, the months a range spans, trigger keys and labels, the
// operator's prices, grouping and totals, the CSV export, and a reader's narrowed rows with the facts the host socket
// gives for them) over the inputs test_usage_parity.py sends on stdin, and prints what it answered. Run in a throwaway
// HOME and OMB_DATA_DIR; it reads only the data folder the test wrote.
import { readFileSync } from "node:fs";

import type { RoutineRef } from "../../../ai/server/bot-visibility.ts";
import { createPrivateRecords } from "../../../ai/server/host/private-records.ts";
import { billableFor, priceFor, type PriceList, type PricedTurn } from "../../../ai/server/prices.ts";
import { visibilityFacts, type VisibilityAsk } from "../../../ai/server/python-app/host.ts";
import {
  monthsBetween, parseUsageRange, readUsage, summarizeUsage, triggerKey, triggerLabel, usageCsv, type UsageGroupBy, type UsageRow, type UsageTrigger,
} from "../../../ai/server/usage-ledger.ts";

interface Seen { exists: boolean; visible: boolean }
/** A reader's world: what a VisibleSet would answer, and which bots and routines this server has. */
interface World { filtersThreads: boolean; hiddenThreads: string[]; oddHidden: boolean; bots: Record<string, Seen>; routines: Record<string, Seen> }
interface Request {
  dataDir: string;
  reads: Array<[string, string]>;
  months: Array<[number, number]>;
  triggers: unknown[];
  prices: Array<[unknown, PriceList]>;
  singles: Array<[unknown, UsageGroupBy, PriceList | null]>;
  views: Array<{ world: World; ask: VisibilityAsk; range: [string, string]; groupBy: UsageGroupBy; prices: PriceList | null }>;
}

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const range = ([from, to]: [string, string]) => parseUsageRange(from, to)!;
const outcome = (run: () => unknown): string => {
  try {
    return JSON.stringify(run()) ?? "undefined";
  } catch (error) {
    return `throws ${(error as Error).name}: ${(error as Error).message}`;
  }
};
const own = <T>(record: Record<string, T>, key: string): T | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);

function viewOf(world: World) {
  const hidden = new Set(world.hiddenThreads);
  // A routine's sight is the world's; routineVisible then reads it as it reads a real VisibleSet's.
  const visible = {
    filtersThreads: world.filtersThreads,
    everything: false,
    hides: (threadId: unknown) => (typeof threadId === "string" ? hidden.has(threadId) : world.oddHidden),
    bot: (botId: string) => own(world.bots, botId)?.visible ?? false,
    group: () => true,
    routineShown: (routine: RoutineRef) => own(world.routines, String(routine.name))?.visible ?? false,
  };
  const botExists = (botId: string) => own(world.bots, botId)?.exists ?? false;
  const routine = (routineId: string): RoutineRef | undefined => (own(world.routines, routineId)?.exists ? { name: routineId, groupId: "g" } : undefined);
  return { visible, botExists, routine, records: createPrivateRecords({ visibleFor: () => visible as never, botExists, routine }) };
}

const output = {
  reads: request.reads.map((days) => JSON.stringify(readUsage(request.dataDir, range(days)))),
  months: request.months.map(([from, to]) => monthsBetween(new Date(from), new Date(to))),
  triggers: request.triggers.map((trigger) => [outcome(() => triggerKey(trigger as UsageTrigger)), outcome(() => triggerLabel(trigger as UsageTrigger))]),
  prices: request.prices.map(([turn, prices]) => [outcome(() => priceFor(turn as PricedTurn, prices)), outcome(() => billableFor(turn as PricedTurn, prices))]),
  singles: request.singles.map(([row, groupBy, prices]) => [
    outcome(() => summarizeUsage([row as UsageRow], groupBy, prices)),
    outcome(() => usageCsv([row as UsageRow], prices)),
  ]),
  views: request.views.map(({ world, ask, range: days, groupBy, prices }) => {
    const { visible, botExists, routine, records } = viewOf(world);
    const rows = readUsage(request.dataDir, range(days)).map(records.usageRow({} as never));
    return {
      facts: visibilityFacts(visible as never, botExists, ask, routine),
      rows: JSON.stringify(rows),
      summary: outcome(() => summarizeUsage(rows, groupBy, prices)),
      csv: outcome(() => usageCsv(rows, prices)),
    };
  }),
};
process.stdout.write(JSON.stringify(output));
