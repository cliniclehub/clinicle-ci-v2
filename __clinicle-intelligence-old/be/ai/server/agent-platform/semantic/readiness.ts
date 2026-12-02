// The gate between a question and SQL. A metric may be compiled only when its business definition is approved and in
// force, the catalog carries that very version, every column it reads still exists as it was approved, and its rule is
// complete. Anything else is a reason, in words, why the question cannot be answered yet. No confidence score, retrieved
// passage or model reply opens this gate.
import type { SemanticMetric } from "../../../shared/agent-platform.ts";
import type { MetricDefinition } from "../../../shared/semantic.ts";
import { columnOf, metricOf, objectOf } from "../analytics/catalog.ts";
import { columnSignature, type Discovery } from "../analytics/discovery.ts";
import type { Catalog } from "../analytics/resolver.ts";
import type { SqlConnectors } from "../sql-connectors.ts";
import { sqlObjectKey } from "../sql-guard.ts";
import type { SemanticRegistry } from "./registry.ts";

export type Readiness =
  | { ready: true; definitionId: string | null; definitionVersion: number | null }
  | { ready: false; outcome: "blocked" | "pending_approval"; reason: string; definitionId: string | null };

export type ReadinessGate = ReturnType<typeof createReadinessGate>;

export function createReadinessGate(deps: { sql: SqlConnectors; discovery: Discovery; registry: SemanticRegistry }) {
  const { sql, discovery, registry } = deps;

  function columnsOf(metric: SemanticMetric): string[] {
    const rule = metric.transition;
    return [...new Set([
      ...(metric.column ? [metric.column] : []), ...(metric.filters ?? []).map(({ column }) => column),
      ...(rule ? [rule.entity, rule.state, rule.orderBy, ...(rule.tieBreakers ?? [])] : []),
    ])];
  }

  function one(catalog: Catalog, metric: SemanticMetric, connectorId: string | null, timed: boolean): Readiness {
    const governed = metric.governed;
    let definitionVersion: number | null = null;
    if (governed) {
      const approved = registry.approved(governed.definitionId);
      const latest = registry.get(governed.definitionId);
      if (!approved) {
        // The version that was in force says why it no longer is, whatever was proposed or rejected after it.
        const lapsed = registry.versions(governed.definitionId).find((version) => version.status === "stale" || version.status === "deprecated");
        const status = lapsed?.status ?? latest?.status ?? "missing";
        if (status === "pending_approval" || status === "proposed") return { ready: false, outcome: "pending_approval", definitionId: governed.definitionId, reason: `${metric.name} is waiting for a data owner's approval.` };
        return { ready: false, outcome: "blocked", definitionId: governed.definitionId, reason: status === "stale"
          ? `${metric.name} was approved against data that has since changed (${lapsed?.staleReason ?? "its columns changed"}). A data owner must confirm it again before it can be used.`
          : `${metric.name} is ${status === "missing" ? "no longer defined" : status}, so it cannot be used.` };
      }
      if (approved.version !== governed.version) {
        return { ready: false, outcome: "blocked", definitionId: governed.definitionId, reason: `The catalog still carries version ${governed.version} of ${metric.name}; version ${approved.version} is the approved one. Publish the catalog again.` };
      }
      const body = approved.body as MetricDefinition;
      if (sqlObjectKey(body.metric.object) !== sqlObjectKey(metric.object)) return { ready: false, outcome: "blocked", definitionId: governed.definitionId, reason: `${metric.name} in the catalog reads another view than the approved definition does.` };
      definitionVersion = approved.version;
    }
    const object = objectOf(catalog.definition, metric.object);
    if (!object) return { ready: false, outcome: "blocked", definitionId: governed?.definitionId ?? null, reason: `${metric.object} is not an approved view of ${catalog.name}.` };
    if (metric.aggregation === "transition_count" && !metric.transition) return { ready: false, outcome: "blocked", definitionId: governed?.definitionId ?? null, reason: `${metric.name} has no transition rule, so there is nothing to calculate.` };
    if (metric.aggregation !== "count" && metric.aggregation !== "ratio" && metric.aggregation !== "transition_count" && !metric.column) {
      return { ready: false, outcome: "blocked", definitionId: governed?.definitionId ?? null, reason: `${metric.name} does not say which column it ${metric.aggregation === "count_distinct" ? "counts" : "adds up"}.` };
    }
    // The structure as the connection last reported it: a column that is gone or retyped cannot be read as approved.
    const snapshot = connectorId ? discovery.latest(connectorId) : null;
    if (snapshot) {
      const live = snapshot.objects.find(({ name }) => sqlObjectKey(name) === sqlObjectKey(metric.object));
      if (!live) return { ready: false, outcome: "blocked", definitionId: governed?.definitionId ?? null, reason: `${metric.object} can no longer be read on this connection, so ${metric.name} cannot be calculated. Read the schema again and review the catalog.` };
      const signature = governed ? registry.approved(governed.definitionId)?.signature ?? {} : {};
      for (const name of [...columnsOf(metric), ...(timed && object.time ? [object.time.column] : [])]) {
        const column = live.columns.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
        if (!column) return { ready: false, outcome: "blocked", definitionId: governed?.definitionId ?? null, reason: `${metric.object}.${name} no longer exists, so ${metric.name} cannot be calculated. A data owner must review it.` };
        const was = Object.entries(signature).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
        const recorded = columnOf(object, name)?.type;
        if (was && was !== columnSignature(column)) return { ready: false, outcome: "blocked", definitionId: governed?.definitionId ?? null, reason: `${metric.object}.${name} was ${was} when ${metric.name} was approved and is now ${columnSignature(column)}. A data owner must confirm the definition again.` };
        if (!was && recorded && recorded.toLowerCase() !== column.type.toLowerCase()) return { ready: false, outcome: "blocked", definitionId: governed?.definitionId ?? null, reason: `${metric.object}.${name} was ${recorded} when the catalog was approved and is now ${column.type}. Review the catalog before using ${metric.name}.` };
      }
    }
    return { ready: true, definitionId: governed?.definitionId ?? null, definitionVersion };
  }

  return {
    /** Whether `metricId` of this catalog may be compiled now. `timed`: the question names a period or a trend. */
    check(catalog: Catalog, metricId: string, timed = false): Readiness {
      const metric = metricOf(catalog.definition, metricId);
      if (!metric) return { ready: false, outcome: "blocked", definitionId: null, reason: `${metricId} is not an approved metric of ${catalog.name}.` };
      const connectorId = sql.approvedMappingSet(catalog.mappingSetId)?.connectorId ?? null;
      const own = one(catalog, metric, connectorId, timed);
      if (!own.ready || metric.aggregation !== "ratio") return own;
      // A rate is ready only when what it divides is.
      for (const part of [metric.numerator, metric.denominator]) {
        const partMetric = part ? metricOf(catalog.definition, part) : undefined;
        if (!partMetric) return { ready: false, outcome: "blocked", definitionId: own.definitionId, reason: `${metric.name} needs an approved numerator and denominator.` };
        const checked = one(catalog, partMetric, connectorId, timed);
        if (!checked.ready) return checked;
      }
      return own;
    },
  };
}
