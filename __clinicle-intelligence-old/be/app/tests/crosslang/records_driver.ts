// Runs the Node server's own records code (redaction, query parsing, dates, the decision and admin activity logs, the
// reader's view of them, both CSV exports) over the inputs test_records_parity.py sends on stdin, and prints what it
// answered. Run in a throwaway HOME and OMB_DATA_DIR; it reads only the data folder the test wrote.
import { readFileSync } from "node:fs";

import { activityCsv, activityEntries, readAdminActivityRange, type ActivityWhat, type AdminActionRow } from "../../../ai/server/admin-activity.ts";
import { decisionsCsv, readDecisionRange, readDecisions, type DecisionRow } from "../../../ai/server/decision-log.ts";
import { createPrivateRecords } from "../../../ai/server/host/private-records.ts";
import { redactSecrets, redactSecretsInText } from "../../../ai/server/redact.ts";
import { addHeldSecretScrubber } from "../../../ai/shared/redact.ts";
import { csvCell, parseUsageRange } from "../../../ai/server/usage-ledger.ts";

interface Facts { filtersThreads: boolean; hiddenThreads: string[]; bots: Record<string, { exists: boolean; visible: boolean }> }
interface Request {
  held: string[];
  redact: unknown[];
  texts: string[];
  dates: string[];
  queries: string[];
  ranges: Array<[string | null, string | null, number]>;
  cells: Array<string | number | null>;
  dataDir: string;
  limits: number[];
  dayRanges: Array<[string, string]>;
  views: Array<{ facts: Facts; what: string; who: string }>;
}

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
// Held secrets: the values a server holds (a saved website password) and scrubs from every text first.
addHeldSecretScrubber((text) => request.held.reduce((out, secret) => out.split(secret).join("••••••"), text));

const iso = (range: { from: Date; to: Date } | null) => (range ? [range.from.toISOString(), range.to.toISOString()] : null);
const day = (value: string) => parseUsageRange(value, value)!;

function viewOf(facts: Facts) {
  const hidden = new Set(facts.hiddenThreads);
  const visible = {
    filtersThreads: facts.filtersThreads,
    hides: (threadId: string) => hidden.has(threadId),
    bot: (botId: string) => facts.bots[botId]?.visible ?? false,
  };
  return createPrivateRecords({
    visibleFor: () => visible as never,
    botExists: (botId) => facts.bots[botId]?.exists ?? false,
    routine: () => undefined,
  });
}

const output = {
  redact: request.redact.map((value) => JSON.stringify(redactSecrets(value)) ?? "undefined"),
  texts: request.texts.map((text) => redactSecretsInText(text)),
  dates: request.dates.map((text) => {
    const value = Date.parse(text);
    return Number.isNaN(value) ? null : value;
  }),
  queries: request.queries.map((query) => [...new URLSearchParams(query)]),
  ranges: request.ranges.map(([from, to, now]) => iso(parseUsageRange(from, to, new Date(now)))),
  cells: request.cells.map((value) => csvCell(value)),
  limits: request.limits.map((limit) => JSON.stringify(readDecisions(request.dataDir, limit))),
  dayRanges: request.dayRanges.map(([from, to]) => {
    const range = { from: day(from).from, to: day(to).to };
    return [JSON.stringify(readDecisionRange(request.dataDir, range)), JSON.stringify(readAdminActivityRange(request.dataDir, range))];
  }),
  views: request.views.map(({ facts, what, who }) => {
    const records = viewOf(facts);
    const range = { from: day("2000-01-01").from, to: day("2000-12-31").to };
    const wide = { from: new Date(Date.UTC(1999, 0, 1)), to: new Date(Date.UTC(2030, 0, 1)) };
    const decisions = readDecisionRange(request.dataDir, wide).map(records.decisionRow({} as never));
    const actions = readAdminActivityRange(request.dataDir, wide).filter(records.adminActionShown({} as never));
    let entries: unknown;
    let csv: string;
    try {
      const list = activityEntries(decisions, actions, { what: what as ActivityWhat, who });
      entries = list;
      csv = activityCsv(list);
    } catch (error) {
      entries = `throws ${(error as Error).name}`;
      csv = "";
    }
    void range;
    return {
      decisions: JSON.stringify(readDecisions(request.dataDir, 10_000).map(records.decisionRow({} as never)) as DecisionRow[]),
      entries: JSON.stringify(entries),
      activityCsv: csv,
      decisionsCsv: decisionsCsv(decisions as DecisionRow[]),
      shown: JSON.stringify((actions as AdminActionRow[]).length),
    };
  }),
};
process.stdout.write(JSON.stringify(output));
