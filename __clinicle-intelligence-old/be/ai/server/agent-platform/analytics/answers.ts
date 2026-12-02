import { createHash, randomUUID } from "node:crypto";

import type { AnalyticsAnswer, AnalyticsPlan, AnalyticsQueryRecord } from "../../../shared/agent-platform.ts";
import { HELD_SECRET_MASK, readCut, scrubHeldSecrets } from "../../../shared/redact.ts";
import { heldWords, scrubTyped } from "../held-spellings.ts";
import type { Audit } from "../audit.ts";
import type { Grants } from "../authorization.ts";
import { writesHere, type PlatformDb } from "../db.ts";
import { PlatformError, type Principal } from "../principal.ts";
import { shadowing } from "../../shadow-hook.ts";
import type { SqlConnectors } from "../sql-connectors.ts";
import { sqlObjectKey } from "../sql-guard.ts";
import { planShadowed, showRender } from "./analytics-shadow.ts";
import { columnOf, metricOf, objectOf } from "./catalog.ts";
import { compilePlan, type CompiledPlan } from "./compiler.ts";
import { labelIn, languageOf, messages } from "./language.ts";
import type { AnalyticsSettingsStore, JsonModel } from "./ollama.ts";
import { planWithSimilarity, type Interpretation, type PlanContext, type SimilarPlanOutcome } from "./similarity.ts";
import type { ValueIndex } from "./value-index.ts";
import { normalize, type Catalog } from "./resolver.ts";
import { serverTimeZone } from "./time.ts";

const FOLLOW_UP_MS = 30 * 60_000;
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

export type Analytics = ReturnType<typeof createAnalytics>;

interface HistoryRow {
  id: string; bot_id: string; status: AnalyticsQueryRecord["status"]; planner: string; mapping_set_id: string | null; semantic_version: number | null;
  bot_version: number | null; row_count: number | null; duration_ms: number | null; detail: string; created_at: number;
  model: string | null; prompt_version: string | null; outcome: string | null; run_id: string | null;
}

/** A date a driver returned as an ISO timestamp at midnight reads as the date alone. */
const cellLabel = (value: unknown) => value instanceof Date ? value.toISOString().slice(0, 10)
  : typeof value === "string" && /^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0+)?Z?$/u.test(value) ? value.slice(0, 10)
  // The answer's text reaches a bot's model, so a held value is masked before the cell is cut.
  : (typeof value === "string" ? scrubHeldSecrets(value) : String(value)).slice(0, 100);

/** A row of a breakdown or series as its answer lists it: the label, then the count, or the rate. */
function rowEntry(say: ReturnType<typeof messages>, ratio: boolean, row: unknown[]): string {
  const label = row[0] === null || row[0] === undefined ? say.none : cellLabel(row[0]);
  if (!ratio) return `${label} ${number.format(Number(row[1] ?? 0))}`;
  const [numerator, denominator] = [Number(row[1] ?? 0), Number(row[2] ?? 0)];
  return `${label} ${denominator ? percent.format(numerator / denominator) : say.noRateShort}`;
}

/** Every entry render could list for these rows, as a count or as a rate, in either language: the analytics shadow
 * checks them for a held secret, since render prints only the first ten. */
function rowEntries(rows: unknown[][]): string[] {
  const entries: string[] = [];
  for (const say of [messages("en"), messages("ar")]) {
    for (const ratio of [false, true]) for (const row of rows) entries.push(rowEntry(say, ratio, row));
  }
  return entries;
}

export function createAnalytics(deps: {
  platform: PlatformDb; audit: Audit; sql: SqlConnectors; settings: AnalyticsSettingsStore; model: () => JsonModel | null; now?: () => number;
  /** The catalog search index: words the catalog has no alias for are looked up among the granted catalogs' own entries. */
  index?: Pick<ValueIndex, "search" | "suggest"> | null;
}) {
  const { platform, audit, sql } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;
  // Which model and planner prompt wrote a plan is recorded with it (V1 exported the prompt version but never stored it).
  const present = new Set(platform.all<{ name: string }>("PRAGMA table_info(analytics_queries)").map(({ name }) => name));
  if (writesHere(platform)) for (const column of ["model", "prompt_version"]) if (!present.has(column)) platform.run(`ALTER TABLE analytics_queries ADD COLUMN ${column} TEXT`);

  /** The published catalogs this bot may query for this person, cut to the views the bot may query. */
  function catalogsFor(grants: Grants): Catalog[] {
    if (!grants.sql) return [];
    const allowed = new Set(grants.sql.allowedObjects.map(sqlObjectKey));
    return grants.sql.mappingSetIds.flatMap((id) => {
      const set = sql.approvedMappingSet(id);
      if (!set) return [];
      const objects = set.definition.objects.filter(({ name }) => allowed.has(sqlObjectKey(name)));
      const keep = new Set(objects.map(({ name }) => sqlObjectKey(name)));
      const metrics = (set.definition.metrics ?? []).filter(({ object }) => keep.has(sqlObjectKey(object)));
      return metrics.length ? [{ mappingSetId: set.id, version: set.version, name: set.name, definition: {
        ...set.definition, objects, metrics, values: (set.definition.values ?? []).filter(({ object }) => keep.has(sqlObjectKey(object))),
      } }] : [];
    });
  }

  function previousPlan(botId: string, conversationKey: string, principal: Principal): AnalyticsPlan | null {
    const row = platform.get<{ plan_json: string }>(`SELECT plan_json FROM analytics_queries WHERE workspace_id = ? AND bot_id = ? AND conversation_key = ? AND principal_id = ?
      AND status = 'answered' AND created_at > ? ORDER BY created_at DESC, rowid DESC LIMIT 1`, ws, botId, conversationKey, principal.id, now() - FOLLOW_UP_MS);
    return row ? JSON.parse(row.plan_json) as AnalyticsPlan : null;
  }

  function record(entry: {
    botId: string; conversationKey: string; principal: Principal; question: string; status: string; planner: string; plan?: AnalyticsPlan;
    catalog?: Catalog; botVersion?: number; sqlHash?: string; rows?: number; durationMs?: number; detail?: string; model?: string; promptVersion?: string;
    /** What the question came to in the trusted pipeline, the run it belongs to and the definition it was answered from. */
    outcome?: string; runId?: string; clarificationId?: string; definitionId?: string | null; definitionVersion?: number | null;
  }) {
    const id = `aq_${randomUUID()}`;
    platform.run(`INSERT INTO analytics_queries (id, workspace_id, bot_id, conversation_key, principal_id, question_hash, status, planner, plan_json, mapping_set_id,
      semantic_version, bot_version, sql_hash, row_count, duration_ms, detail, created_at, model, prompt_version, outcome, run_id, clarification_id, definition_id, definition_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, ws, entry.botId, entry.conversationKey, entry.principal.id, createHash("sha256").update(entry.question).digest("hex").slice(0, 16), entry.status,
    entry.planner, entry.plan ? JSON.stringify(entry.plan) : null, entry.catalog?.mappingSetId ?? null, entry.catalog?.version ?? null, entry.botVersion ?? null,
    entry.sqlHash ?? null, entry.rows ?? null, entry.durationMs ?? null, scrubHeldSecrets(entry.detail ?? "").slice(0, 300), now(), entry.model ?? null, entry.promptVersion ?? null,
    entry.outcome ?? null, entry.runId ?? null, entry.clarificationId ?? null, entry.definitionId ?? null, entry.definitionVersion ?? null);
    return id;
  }

  /** The words an answer says it did not use, as they may be said now. They were read from the question before: one
   * held since is no longer a word of the question as masked now (a value split at its capitals is several), or writes
   * the value lower-cased. Nothing held: the same words. */
  function unusedNow(question: string, unused: readonly string[]): string[] {
    const masked = scrubHeldSecrets(question);
    const said = masked === question ? null : new Set(normalize(masked).split(" "));
    const spelled = heldWords();
    return unused.map((word) => spelled(word) || (said && !said.has(word)) ? HELD_SECRET_MASK : word);
  }

  /** The answer's words and numbers from a result. Nothing is recorded and no model is involved: the text is built from
   * the catalog's own labels and the rows. */
  function render(given: {
    question: string; plan: AnalyticsPlan; catalog: Catalog; compiled: CompiledPlan; result: { columns: string[]; rows: unknown[][]; truncated: boolean; sql: string }; ignored?: string[];
    /** Words the catalog search index matched to an approved value: the answer always says what it read each as. */
    interpreted?: Interpretation[];
  }): AnalyticsAnswer {
    const input = given.ignored ? { ...given, ignored: unusedNow(given.question, given.ignored) } : given;
    const { question, plan, catalog, compiled, result } = input;
    const metric = compiled.metric;
    const language = languageOf(question);
    const say = messages(language);
    const object = objectOf(catalog.definition, metric.object);
    const columnLabel = (name: string) => { const column = object && columnOf(object, name); return labelIn(language, column?.name ?? name, column?.synonyms); };
    const metricLabel = (id: string | undefined) => { const found = id ? metricOf(catalog.definition, id) : undefined; return found ? labelIn(language, found.name, found.synonyms) : id ?? ""; };
    const name = labelIn(language, metric.name, metric.synonyms);
    const window = compiled.window?.label;
    const scope = [
      ...(compiled.conditions.length ? [say.where(compiled.conditions.map(({ column, values }) => say.is(columnLabel(column), values)))] : []),
      ...(window ? [window.from === window.to ? say.on(window.from, window.timezone) : say.range(window.from, window.to, window.timezone)] : []),
    ];
    const nameOf = (column: string) => column === "group_value" ? plan.groupBy ?? column : column === "period" ? `${plan.series ?? "period"}`
      : column === "value" ? metric.name : column === "numerator" ? metricOf(catalog.definition, metric.numerator!)?.name ?? column
      : column === "denominator" ? metricOf(catalog.definition, metric.denominator!)?.name ?? column : column;
    // A ranking keeps its limit and every row tied with the last one ("lowest no-show rate": two clinics at 0%).
    const rankOf = (row: unknown[]) => result.columns.includes("numerator") ? (Number(row[2] ?? 0) ? Number(row[1] ?? 0) / Number(row[2]) : null) : Number(row[1] ?? 0);
    const rows = compiled.ranked && result.rows.length > compiled.ranked.limit
      ? result.rows.filter((row, index) => index < compiled.ranked!.limit || rankOf(row) === rankOf(result.rows[compiled.ranked!.limit - 1]!))
      : result.rows;
    const answer: AnalyticsAnswer = { status: "answered", outcome: "completed", text: "", plan, columns: result.columns.map(nameOf), rows };
    if (compiled.shape === "ratio") {
      const numerator = Number(result.rows[0]?.[0] ?? 0);
      const denominator = Number(result.rows[0]?.[1] ?? 0);
      Object.assign(answer, { numerator, denominator, value: denominator ? numerator / denominator : null });
      answer.text = denominator
        ? say.rate(name, percent.format(numerator / denominator), number.format(numerator), metricLabel(metric.numerator), number.format(denominator), metricLabel(metric.denominator))
        : say.noRate(name, metricLabel(metric.denominator));
    } else if (compiled.shape === "value") {
      const raw = result.rows[0]?.[0];
      answer.value = raw === null || raw === undefined ? null : Number(raw);
      answer.text = `${name}: ${answer.value === null ? say.noData : number.format(answer.value)}`;
      // A transition count also says how many arrivals it could not place: their earlier state lies before what was read.
      const unseen = Number(result.rows[0]?.[result.columns.indexOf("unknown_before")] ?? 0);
      if (metric.transition && result.columns.includes("unknown_before")) {
        answer.columns = [metric.name];
        answer.rows = [[answer.value]];
        if (unseen > 0) answer.caveats = [say.unseenBefore(unseen, metric.transition.lookbackDays, metric.transition.missingPrevious === "count", Boolean(compiled.window))];
      }
    } else {
      const ratio = result.columns.includes("numerator");
      const entries = rows.map((row) => rowEntry(say, ratio, row));
      const shown = entries.slice(0, 10).join(say.separator) + (entries.length > 10 ? say.more(entries.length - 10) : "");
      const by = compiled.shape === "series" ? say.period(plan.series!) : columnLabel(plan.groupBy!);
      answer.text = `${say.by(name, by)}${plan.order ? say.ranked(plan.order) : ""}: ${shown || say.noData}${result.truncated && !compiled.ranked ? say.cut : ""}`;
    }
    if (scope.length) answer.text += `${say.separator}${scope.join(say.separator)}`;
    answer.text += ".";
    if (answer.caveats?.length) answer.text += ` ${answer.caveats.join(" ")}`;
    if (input.interpreted?.length) {
      answer.interpreted = input.interpreted;
      for (const { said, as, column } of input.interpreted) answer.text += say.readAs(said, as, columnLabel(column));
    }
    if (input.ignored?.length) {
      answer.ignored = input.ignored;
      answer.text += say.ignored(input.ignored);
    }
    answer.sql = result.sql;
    if (shadowing("analytics")) showRender(input, answer, rowEntries);
    return answer;
  }

  /** The plan for a question: the planner, then the catalog search index for any word the planner could not explain
   * (similarity.ts). Every path that plans a question goes through here, so none of them loses the index. While the
   * Python port is compared in shadow, the planning is watched and shown to it (analytics-shadow.ts); it is the same. */
  const planFor = (context: PlanContext): Promise<SimilarPlanOutcome> => shadowing("analytics")
    ? planShadowed(context, deps.index ?? null) : planWithSimilarity({ ...context, index: deps.index ?? null });

  return {
    catalogsFor, previousPlan, record, render, plan: planFor,
    settings: () => deps.settings.get(),
    model: () => deps.settings.get().model ? deps.model() : null,
    /** A question answered only from the person's granted, published catalogs and live SQL Server rows. This is the
     * straight path, without the semantic layer's memory and gates; the platform asks through the analytics graph. */
    async ask(input: { principal: Principal; botId: string; grants: Grants; question: string; conversationKey: string }): Promise<AnalyticsAnswer> {
      const { principal, botId, grants, conversationKey } = input;
      // Masked before it is cut: every word, prompt and phrase made from it then holds no part of a held value.
      const question = scrubTyped(input.question).trim().slice(0, 1000);
      if (!question) throw new PlatformError(400, "Ask a question.");
      const settings = deps.settings.get();
      const catalogs = catalogsFor(grants);
      const started = now();
      const outcome: SimilarPlanOutcome = await planFor({
        question, catalogs, previous: previousPlan(botId, conversationKey, principal), now: started, mode: settings.planner,
        model: settings.model ? deps.model() : null, timezone: settings.timezone ?? serverTimeZone(),
      }).catch((error: unknown) => ({ status: "unsupported" as const, reason: error instanceof Error ? error.message : "The planner failed." }));
      if (outcome.status !== "planned") {
        record({ botId, conversationKey, principal, question, status: outcome.status, planner: settings.planner, detail: outcome.status === "clarify" ? outcome.question : outcome.reason });
        audit.record({ actor: principal, action: "analytics.ask", targetKind: "bot", targetId: botId, outcome: "denied", detail: { status: outcome.status } });
        return outcome.status === "clarify"
          ? { status: "clarify", text: outcome.question, clarify: { question: outcome.question, options: outcome.options } }
          : { status: "unsupported", text: outcome.reason };
      }
      const { plan, planner } = outcome;
      const authored = { ...(outcome.model ? { model: outcome.model } : {}), ...(outcome.promptVersion ? { promptVersion: outcome.promptVersion } : {}) };
      const catalog = catalogs.find(({ mappingSetId }) => mappingSetId === plan.mappingSetId)!;
      const compiled = compilePlan(plan, catalog, started, grants.sql!.maxRows);
      let result: Awaited<ReturnType<SqlConnectors["run"]>>;
      try {
        result = await sql.run(principal, botId, grants.sql!, { compiled: { sql: compiled.sql, parameters: compiled.parameters } });
      } catch (error) {
        const reason = error instanceof Error ? error.message : "The query failed.";
        record({ botId, conversationKey, principal, question, status: error instanceof PlatformError && error.status < 500 ? "refused" : "failed", planner, plan, catalog, botVersion: grants.version, detail: reason, ...authored });
        return { status: "refused", text: reason, plan };
      }
      const durationMs = now() - started;
      const answer = render({ question, plan, catalog, compiled, result, ...(outcome.ignored ? { ignored: outcome.ignored } : {}), ...(outcome.interpreted ? { interpreted: outcome.interpreted } : {}) });
      const rows = answer.rows?.length ?? 0;
      const queryId = record({ botId, conversationKey, principal, question, status: "answered", planner, plan, catalog, botVersion: grants.version,
        sqlHash: createHash("sha256").update(result.sql).digest("hex").slice(0, 16), rows, durationMs, ...authored });
      answer.provenance = {
        queryId, mappingSetId: catalog.mappingSetId, semanticVersion: catalog.version, botVersion: grants.version, planner,
        timeRange: compiled.window ? { ...compiled.window.label } : null, executedAt: result.executedAt, rows, durationMs,
        ...(outcome.model ? { model: outcome.model, promptVersion: outcome.promptVersion ?? null } : {}),
      };
      audit.record({ actor: principal, action: "analytics.ask", targetKind: "bot", targetId: botId, outcome: "allowed", detail: {
        query: queryId, mappingSet: catalog.mappingSetId, version: catalog.version, planner, metric: plan.metric, rows, ...authored,
      } });
      return answer;
    },
    history(botId?: string): AnalyticsQueryRecord[] {
      return platform.all<HistoryRow>(`SELECT id, bot_id, status, planner, mapping_set_id, semantic_version, bot_version, row_count, duration_ms, detail, created_at,
        model, prompt_version, outcome, run_id FROM analytics_queries WHERE workspace_id = ?${botId ? " AND bot_id = ?" : ""} ORDER BY created_at DESC LIMIT 200`, ws, ...(botId ? [botId] : []))
        .map((row) => ({
          id: row.id, botId: row.bot_id, status: row.status, ...(row.outcome ? { outcome: row.outcome } : {}), ...(row.run_id ? { runId: row.run_id } : {}), planner: row.planner, mappingSetId: row.mapping_set_id, semanticVersion: row.semantic_version,
          botVersion: row.bot_version, rows: row.row_count, durationMs: row.duration_ms, detail: readCut(row.detail, 300), createdAt: row.created_at,
          model: row.model, promptVersion: row.prompt_version,
        }));
    },
  };
}
