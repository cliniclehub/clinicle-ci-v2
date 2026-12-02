import type { SemanticMetric, SqlMappedObject, SqlMappingDefinition, ValidationIssue } from "../../../shared/agent-platform.ts";
import { sqlObjectKey } from "../sql-guard.ts";

const lower = (value: string) => value.toLowerCase();
/** What a rate may divide: one scan of the object computes both parts, so each must be a plain aggregate of its rows. */
const RATIO_PARTS = new Set(["count", "count_distinct", "sum"]);
/** A declared column type a row filter's values must be numbers for (SPEC-P34 P4 §3.2 R3). */
const NUMERIC = /^(?:int|bigint|smallint|tinyint|numeric|decimal)\b/iu;

export function objectOf(definition: SqlMappingDefinition, name: string): SqlMappedObject | undefined {
  return definition.objects.find((object) => sqlObjectKey(object.name) === sqlObjectKey(name));
}

export function columnOf(object: SqlMappedObject, name: string) {
  return object.columns.find((column) => lower(column.name) === lower(name));
}

export function metricOf(definition: SqlMappingDefinition, id: string): SemanticMetric | undefined {
  return definition.metrics?.find((metric) => metric.id === id);
}

/** Business correctness of a catalog version: every metric, value and time column must point at approved structure, and
 * a rate must have an approved denominator of the same grain. Errors block saving. */
export function validateSemantics(definition: SqlMappingDefinition): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const error = (path: string, message: string) => issues.push({ level: "error", path, message });
  for (const [index, object] of definition.objects.entries()) {
    if (object.time) {
      const column = columnOf(object, object.time.column);
      if (!column) error(`objects.${index}.time.column`, `${object.name}: the time column ${object.time.column} is not an approved column.`);
    }
    const filter = object.rowFilter;
    if (filter && (filter.source === "department" || filter.source === "clinic_role") && NUMERIC.test(columnOf(object, filter.column)?.type ?? "") &&
      Object.values(filter.values).flat().some((value) => !/^-?\d+(\.\d+)?$/u.test(value))) {
      error(`objects.${index}.rowFilter.values`, `The row filter's values must be numbers: ${filter.column} is numeric.`);
    }
  }
  const metricIds = new Set<string>();
  for (const [index, metric] of (definition.metrics ?? []).entries()) {
    const path = `metrics.${index}`;
    if (metricIds.has(metric.id)) error(`${path}.id`, `Metric id ${metric.id} is used twice.`);
    metricIds.add(metric.id);
    const object = objectOf(definition, metric.object);
    if (!object) { error(`${path}.object`, `${metric.name}: ${metric.object} is not an object of this mapping set.`); continue; }
    if (metric.aggregation === "ratio") {
      const numerator = metric.numerator ? metricOf(definition, metric.numerator) : undefined;
      const denominator = metric.denominator ? metricOf(definition, metric.denominator) : undefined;
      if (!numerator || !denominator) { error(path, `${metric.name}: a rate needs approved numerator and denominator metrics.`); continue; }
      for (const [role, part] of [["numerator", numerator], ["denominator", denominator]] as const) {
        if (part.aggregation === "ratio") error(`${path}.${role}`, `${metric.name}: the ${role} cannot itself be a rate.`);
        else if (!RATIO_PARTS.has(part.aggregation)) error(`${path}.${role}`, `${metric.name}: the ${role} must be a count, a distinct count or a sum.`);
        if (sqlObjectKey(part.object) !== sqlObjectKey(metric.object)) error(`${path}.${role}`, `${metric.name}: the ${role} must count the same object, so both share one grain.`);
      }
      continue;
    }
    if (metric.aggregation === "transition_count") {
      const rule = metric.transition;
      if (!rule) { error(`${path}.transition`, `${metric.name}: a transition count needs its rule: the entity, the state, and the values before and after.`); continue; }
      for (const [role, name] of [["entity", rule.entity], ["state", rule.state], ["orderBy", rule.orderBy], ...(rule.tieBreakers ?? []).map((column) => ["tieBreakers", column] as const)] as const) {
        const column = columnOf(object, name);
        if (!column) error(`${path}.transition.${role}`, `${metric.name}: ${name} is not an approved column of ${object.name}.`);
        else if (column.role === "text") error(`${path}.transition.${role}`, `${metric.name}: ${name} is free text and cannot define a transition.`);
      }
      // The period of a question and the order of an entity's rows must be the same clock, or "yesterday's transitions"
      // would be ordered by one time and counted by another.
      if (!object.time) error(`${path}.transition.orderBy`, `${metric.name}: ${object.name} has no approved time column to order its rows by.`);
      else if (object.time.column.toLowerCase() !== rule.orderBy.toLowerCase()) error(`${path}.transition.orderBy`, `${metric.name}: rows must be ordered by ${object.name}'s time column ${object.time.column}, not ${rule.orderBy}.`);
      if (rule.entity.toLowerCase() === rule.state.toLowerCase()) error(`${path}.transition`, `${metric.name}: the entity and the state cannot be the same column.`);
    } else if (metric.transition) {
      error(`${path}.transition`, `${metric.name}: only a transition count has a transition rule.`);
    } else if (metric.aggregation !== "count") {
      if (!metric.column) error(`${path}.column`, `${metric.name}: ${metric.aggregation} needs a column.`);
      else if (!columnOf(object, metric.column)) error(`${path}.column`, `${metric.name}: ${metric.column} is not an approved column of ${object.name}.`);
    }
    for (const [filterIndex, filter] of (metric.filters ?? []).entries()) {
      if (!columnOf(object, filter.column)) error(`${path}.filters.${filterIndex}`, `${metric.name}: ${filter.column} is not an approved column of ${object.name}.`);
    }
  }
  const valueIds = new Set<string>();
  for (const [index, value] of (definition.values ?? []).entries()) {
    if (valueIds.has(value.id)) error(`values.${index}.id`, `Value id ${value.id} is used twice.`);
    valueIds.add(value.id);
    const object = objectOf(definition, value.object);
    if (!object || !columnOf(object, value.column)) error(`values.${index}`, `${value.canonical}: ${value.object}.${value.column} is not an approved column.`);
  }
  return issues;
}
