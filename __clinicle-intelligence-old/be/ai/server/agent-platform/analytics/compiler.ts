import type { AnalyticsPlan, MetricFilter, SemanticMetric } from "../../../shared/agent-platform.ts";
import { shadowing } from "../../shadow-hook.ts";
import { PlatformError } from "../principal.ts";
import { compileShadowed } from "./analytics-shadow.ts";
import { columnOf, metricOf, objectOf } from "./catalog.ts";
import type { Catalog } from "./resolver.ts";
import { addDays, explicitDays, presetDays, timeWindow, type TimeWindow } from "./time.ts";

export interface CompiledPlan {
  sql: string;
  parameters: Record<string, string | number>;
  shape: "value" | "ratio" | "breakdown" | "series";
  metric: SemanticMetric;
  window: TimeWindow | null;
  labels: string[];
  /** The plan's filters as approved column names and values, for answers worded in the question's language. */
  conditions: Array<{ column: string; values: string[] }>;
  /** A ranking's own limit: the statement reads a few rows more so the answer can keep every row tied with the last. */
  ranked?: { limit: number };
}

/** Rows read past a ranking's limit to find ties (the SQL guard does not allow TOP … WITH TIES). */
export const TIE_MARGIN = 10;

const quote = (name: string) => `[${name.replace(/\]/gu, "]]")}]`;

/** The first day of a row's day, week or month, as a date. Weeks start on Monday, like the presets, whatever the server's
 * DATEFIRST setting: day 0 (1900-01-01) was a Monday. DATEFROMPARTS also runs on servers older than 2022, unlike DATETRUNC. */
export function seriesBucket(series: "day" | "week" | "month", time: string): string {
  if (series === "day") return `CAST(${time} AS DATE)`;
  if (series === "week") return `DATEADD(day, -(DATEDIFF(day, 0, ${time}) % 7), CAST(${time} AS DATE))`;
  return `DATEFROMPARTS(YEAR(${time}), MONTH(${time}), 1)`;
}

/** A transition count as the SELECT that reads it. Three levels: `e` is the object's rows as events (the metric's own
 * filters say which rows are events; equal rows collapse when the rule says so), `s` is each event beside the event before
 * it for the same entity (LAG), and the outer query counts the events that are the transition and fall in the period.
 * The earlier state of a period's first event is read from up to `lookbackDays` before the period, never further. */
function compileTransition(plan: AnalyticsPlan, catalog: Catalog, metric: SemanticMetric, now: number, maxRows: number): CompiledPlan {
  const object = objectOf(catalog.definition, metric.object)!;
  const rule = metric.transition;
  if (!rule) throw new PlatformError(400, `${metric.name} has no transition rule.`);
  if (!object.time) throw new PlatformError(400, `${metric.name} has no approved time column.`);
  const parameters: Record<string, string | number> = {};
  let next = 0;
  const bind = (value: string | number) => { const name = `p${next++}`; parameters[name] = value; return `@${name}`; };
  const approved = (name: string) => {
    const column = columnOf(object, name);
    if (!column) throw new PlatformError(400, `${name} is not an approved column of ${object.name}.`);
    return column.name;
  };
  const condition = conditionOf((name) => `t.${quote(approved(name))}`, bind);
  const entity = approved(rule.entity);
  const state = approved(rule.state);
  const order = approved(rule.orderBy);
  const ties = (rule.tieBreakers ?? []).map(approved);

  const days = "preset" in plan.time ? presetDays(plan.time.preset, now, object.time.timezone) : explicitDays(plan.time.from, plan.time.to);
  const window = days ? timeWindow(days, object.time) : null;
  const reach = days ? timeWindow({ start: addDays(days.start, -rule.lookbackDays), end: days.end }, object.time) : null;

  // The plan's filters apply to the event that completes the transition, so they are carried through both levels.
  const planned = new Map<string, string[]>();
  for (const filter of plan.filters) {
    if ("valueId" in filter) {
      const value = catalog.definition.values!.find(({ id }) => id === filter.valueId)!;
      planned.set(approved(value.column), [...(planned.get(approved(value.column)) ?? []), value.canonical]);
    } else planned.set(approved(filter.column), [...(planned.get(approved(filter.column)) ?? []), ...filter.values]);
  }
  const group = plan.groupBy ? approved(plan.groupBy) : null;
  const carried = [...new Set([...planned.keys(), ...(group ? [group] : [])])].filter((name) => ![entity, state, order, ...ties].includes(name));
  const carry = new Map(carried.map((name, index) => [name, `c${index}`]));
  const outer = (name: string) => name === entity ? "s.entity" : name === state ? "s.state_now" : name === order ? "s.moved_at" : `s.${carry.get(name) ?? quote(name)}`;

  const events = [`t.${quote(entity)}`, `t.${quote(order)}`, `t.${quote(state)}`, ...ties.map((name) => `t.${quote(name)}`), ...carried.map((name) => `t.${quote(name)}`)];
  const eventWhere = [
    ...(metric.filters ?? []).map(condition),
    ...(reach ? [`t.${quote(order)} >= ${bind(reach.from)}`, `t.${quote(order)} < ${bind(reach.to)}`] : []),
  ];
  const e = `(SELECT${rule.duplicates === "collapse" ? " DISTINCT" : ""} ${events.join(", ")} FROM ${object.name.split(".").map(quote).join(".")} AS t${eventWhere.length ? ` WHERE ${eventWhere.join(" AND ")}` : ""}) AS e`;
  // Rows that share one moment are ordered by the tie-breakers and then by state, so the same data always reads the same.
  const sequence = `PARTITION BY e.${quote(entity)} ORDER BY e.${quote(order)}${ties.map((name) => `, e.${quote(name)}`).join("")}, e.${quote(state)}`;
  const s = `(SELECT e.${quote(entity)} AS entity, e.${quote(order)} AS moved_at, e.${quote(state)} AS state_now, LAG(e.${quote(state)}) OVER (${sequence}) AS state_before`
    + `${rule.withinSeconds ? `, LAG(e.${quote(order)}) OVER (${sequence}) AS moved_before` : ""}${carried.map((name) => `, e.${quote(name)} AS ${carry.get(name)}`).join("")} FROM ${e}) AS s`;

  const inList = (column: string, values: string[]) => values.length > 1 ? `${column} IN (${values.map(bind).join(", ")})` : `${column} = ${bind(values[0]!)}`;
  const arrives = inList("s.state_now", rule.to);
  const before = inList("s.state_before", rule.from);
  const moved = [
    arrives,
    rule.missingPrevious === "count" ? `(${before} OR s.state_before IS NULL)` : before,
    ...(rule.withinSeconds ? [`DATEDIFF(second, s.moved_before, s.moved_at) <= ${bind(rule.withinSeconds)}`] : []),
  ].join(" AND ");
  const scope = window ? [`s.moved_at >= ${bind(window.from)}`, `s.moved_at < ${bind(window.to)}`] : [];
  const labels: string[] = [];
  const conditions: CompiledPlan["conditions"] = [];
  for (const [name, values] of planned) {
    scope.push(inList(outer(name), values));
    labels.push(`${name} ${values.length > 1 ? "is one of" : "is"} ${values.join(", ")}`);
    conditions.push({ column: name, values });
  }
  const measure = `${rule.count === "entities" ? "COUNT_BIG(DISTINCT s.entity)" : "COUNT_BIG(*)"} AS value`;
  const from = `FROM ${s} WHERE ${[moved, ...scope].join(" AND ")}`;
  const direction = plan.order === "asc" ? "ASC" : "DESC";
  const ranked = plan.order && plan.limit ? { limit: plan.limit } : undefined;
  const top = (cap: number) => Math.min(ranked ? ranked.limit + TIE_MARGIN : plan.limit ?? cap, cap, maxRows);
  let sql: string;
  let shape: CompiledPlan["shape"] = "value";
  if (group) {
    sql = `SELECT TOP (${top(50)}) ${outer(group)} AS group_value, ${measure} ${from} GROUP BY ${outer(group)} ORDER BY value ${direction}${ranked ? `, ${outer(group)}` : ""}`;
    shape = "breakdown";
  } else if (plan.series) {
    const bucket = seriesBucket(plan.series, "s.moved_at");
    sql = plan.order
      ? `SELECT TOP (${top(400)}) ${bucket} AS period, ${measure} ${from} GROUP BY ${bucket} ORDER BY value ${direction}, period`
      : `SELECT TOP (${Math.min(400, maxRows)}) ${bucket} AS period, ${measure} ${from} GROUP BY ${bucket} ORDER BY period`;
    shape = "series";
  } else {
    // A total also says how many arrivals in the period had no earlier state in reach, so the answer can say what it
    // could not see instead of presenting a count as complete.
    const counted = rule.count === "entities" ? `COUNT_BIG(DISTINCT CASE WHEN ${moved} THEN s.entity END)` : `COALESCE(SUM(CASE WHEN ${moved} THEN 1 ELSE 0 END), 0)`;
    const unknown = `COALESCE(SUM(CASE WHEN ${inList("s.state_now", rule.to)} AND s.state_before IS NULL THEN 1 ELSE 0 END), 0)`;
    sql = `SELECT ${counted} AS value, ${unknown} AS unknown_before FROM ${s}${scope.length ? ` WHERE ${scope.join(" AND ")}` : ""}`;
  }
  return { sql, parameters, shape, metric, window, labels, conditions, ...(ranked && shape !== "value" ? { ranked } : {}) };
}

/** One row condition as T-SQL. Equalities bind text (SQL Server converts it to the column's type); comparisons bind
 * numbers, so `amount > 9` is not compared as text. */
function conditionOf(column: (name: string) => string, bind: (value: string | number) => string) {
  return (filter: MetricFilter): string => {
    const target = column(filter.column);
    switch (filter.op) {
      case "is_null": return `${target} IS NULL`;
      case "not_null": return `${target} IS NOT NULL`;
      case "gt": case "gte": case "lt": case "lte":
        return `${target} ${{ gt: ">", gte: ">=", lt: "<", lte: "<=" }[filter.op]} ${bind(Number(filter.values[0]))}`;
      default:
        return filter.op === "in" || filter.values.length > 1
          ? `${target} ${filter.op === "neq" ? "NOT IN" : "IN"} (${filter.values.map(bind).join(", ")})`
          : `${target} ${filter.op === "neq" ? "<>" : "="} ${bind(filter.values[0]!)}`;
    }
  };
}

/** A validated plan to one parameterized SELECT over one approved object. Identifiers come from the catalog, never from the
 * plan's text; every value is a bound parameter. The SQL guard checks the result again before it runs. */
export function compilePlan(plan: AnalyticsPlan, catalog: Catalog, now: number, maxRows = 200): CompiledPlan {
  // While the Python port is compared in shadow (analytics-shadow.ts), the compiled plan is shown to it; it is the same.
  if (shadowing("analytics")) return compileShadowed(compileOne, plan, catalog, now, maxRows);
  return compileOne(plan, catalog, now, maxRows);
}

function compileOne(plan: AnalyticsPlan, catalog: Catalog, now: number, maxRows: number): CompiledPlan {
  const definition = catalog.definition;
  const metric = metricOf(definition, plan.metric);
  if (!metric) throw new PlatformError(400, `${plan.metric} is not an approved metric.`);
  if (metric.aggregation === "transition_count") return compileTransition(plan, catalog, metric, now, maxRows);
  const object = objectOf(definition, metric.object)!;
  const parameters: Record<string, string | number> = {};
  let next = 0;
  const bind = (value: string | number) => { const name = `p${next++}`; parameters[name] = value; return `@${name}`; };
  const column = (name: string) => {
    const approved = columnOf(object, name);
    if (!approved) throw new PlatformError(400, `${name} is not an approved column of ${object.name}.`);
    return `t.${quote(approved.name)}`;
  };
  const condition = conditionOf(column, bind);

  const where: string[] = [];
  const labels: string[] = [];
  const conditions: CompiledPlan["conditions"] = [];
  const planned = new Map<string, string[]>();
  for (const filter of plan.filters) {
    if ("valueId" in filter) {
      const value = definition.values!.find(({ id }) => id === filter.valueId)!;
      planned.set(value.column, [...(planned.get(value.column) ?? []), value.canonical]);
    } else planned.set(filter.column, [...(planned.get(filter.column) ?? []), ...filter.values]);
  }
  for (const [name, values] of planned) {
    where.push(condition({ column: name, op: values.length > 1 ? "in" : "eq", values }));
    labels.push(`${columnOf(object, name)!.name} ${values.length > 1 ? "is one of" : "is"} ${values.join(", ")}`);
    conditions.push({ column: columnOf(object, name)!.name, values });
  }

  let window: TimeWindow | null = null;
  const days = "preset" in plan.time ? presetDays(plan.time.preset, now, object.time?.timezone ?? "UTC") : explicitDays(plan.time.from, plan.time.to);
  if (days) {
    if (!object.time) throw new PlatformError(400, `${metric.name} has no approved time column.`);
    window = timeWindow(days, object.time);
    const time = column(object.time.column);
    where.push(`${time} >= ${bind(window.from)}`, `${time} < ${bind(window.to)}`);
  }

  // One part of a rate, computed in the same scan as the other: its own filters become the CASE, so a row outside them
  // adds nothing. A sum of nothing is NULL, which the answer reads as no data rather than zero.
  const partOf = (part: SemanticMetric) => {
    const when = part.filters?.length ? part.filters.map(condition).join(" AND ") : null;
    if (part.aggregation === "count") return when ? `SUM(CASE WHEN ${when} THEN 1 ELSE 0 END)` : "COUNT_BIG(*)";
    const target = column(part.column!);
    if (part.aggregation === "count_distinct") return `COUNT_BIG(DISTINCT ${when ? `CASE WHEN ${when} THEN ${target} END` : target})`;
    return `SUM(${when ? `CASE WHEN ${when} THEN ${target} END` : target})`;
  };
  let measures: string;
  let shape: CompiledPlan["shape"];
  // What a ranking orders by: the value, or for a rate the rate itself (a column alias cannot sit inside an expression).
  let rankBy = "value";
  if (metric.aggregation === "ratio") {
    const numerator = metricOf(definition, metric.numerator!)!;
    const denominator = metricOf(definition, metric.denominator!)!;
    measures = `${partOf(numerator)} AS numerator, ${partOf(denominator)} AS denominator`;
    rankBy = plan.order ? `CAST(${partOf(numerator)} AS FLOAT) / NULLIF(${partOf(denominator)}, 0)` : "denominator";
    shape = "ratio";
  } else {
    for (const filter of metric.filters ?? []) where.push(condition(filter));
    const raw = metric.column ? column(metric.column) : "";
    const target = metric.nullHandling === "zero" && raw ? `COALESCE(${raw}, 0)` : raw;
    measures = `${metric.aggregation === "count" ? "COUNT_BIG(*)"
      : metric.aggregation === "count_distinct" ? `COUNT_BIG(DISTINCT ${raw})`
      : metric.aggregation === "avg" ? `AVG(CAST(${target} AS FLOAT))`
      : `${metric.aggregation.toUpperCase()}(${target})`} AS value`;
    shape = "value";
  }

  const from = `FROM ${object.name.split(".").map(quote).join(".")} AS t${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
  let sql: string;
  const direction = plan.order === "asc" ? "ASC" : "DESC";
  // A ranking reads its limit plus a margin, ordered by the measure and then by the group so equal rows come back in a
  // fixed order; the answer keeps every row tied with the last one it ranks.
  const ranked = plan.order && plan.limit ? { limit: plan.limit } : undefined;
  const rankedTop = (cap: number) => Math.min(ranked ? ranked.limit + TIE_MARGIN : plan.limit ?? cap, cap, maxRows);
  if (plan.groupBy) {
    const group = column(plan.groupBy);
    sql = `SELECT TOP (${rankedTop(50)}) ${group} AS group_value, ${measures} ${from} GROUP BY ${group} ORDER BY ${rankBy} ${direction}${ranked ? `, ${group}` : ""}`;
    shape = "breakdown";
  } else if (plan.series) {
    if (!object.time) throw new PlatformError(400, `${metric.name} has no approved time column.`);
    const bucket = seriesBucket(plan.series, column(object.time.column));
    sql = plan.order
      ? `SELECT TOP (${rankedTop(400)}) ${bucket} AS period, ${measures} ${from} GROUP BY ${bucket} ORDER BY ${rankBy} ${direction}, period`
      : `SELECT TOP (${Math.min(400, maxRows)}) ${bucket} AS period, ${measures} ${from} GROUP BY ${bucket} ORDER BY period`;
    shape = "series";
  } else {
    sql = `SELECT ${measures} ${from}`;
  }
  return { sql, parameters, shape, metric, window, labels, conditions, ...(ranked && shape !== "value" && shape !== "ratio" ? { ranked } : {}) };
}
