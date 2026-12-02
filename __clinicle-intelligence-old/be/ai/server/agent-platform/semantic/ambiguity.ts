// Deciding, without a model, where a person must be asked. A question is raised only when the answer changes a number:
// what a stored code means, which date places a row in time, whether rows repeat, and whether a metric the model
// suggested is one the business uses. Everything else (free text, a person's name, a measure nobody aggregates yet) is
// left alone. What is already approved for the same structure is never asked again.
import { createHash } from "node:crypto";

import type { ColumnProfile, DiscoveredObject, MetadataProposal, SqlMappedObject, SqlMappingDefinition } from "../../../shared/agent-platform.ts";
import type { AmbiguityType, ClarificationOption, ClarificationRequest, EvidenceRef, SemanticProposal } from "../../../shared/semantic.ts";
import { selfDescribing } from "../analytics/metadata-agent.ts";
import { nameTokens } from "../analytics/profiling.ts";
import { sqlObjectKey } from "../sql-guard.ts";

export interface Finding {
  type: AmbiguityType;
  subject: string;
  question: string;
  why: string;
  options: ClarificationOption[];
  context: ClarificationRequest["context"];
}

const lower = (text: string) => text.toLowerCase();
/** Names of columns that say what kind or state a row is in: their codes decide which rows a metric counts. */
const STATE_WORDS = new Set(`status state type kind code flag reason category class stage phase result outcome mode level tier channel direction priority
  step disposition resolution severity`.split(/\s+/u));
const TEMPORAL = /^(?:date|datetime|datetime2|smalldatetime|datetimeoffset)$/iu;

export interface DetectInput {
  tenantId: string;
  connectorId: string;
  fingerprint: string;
  object: DiscoveredObject;
  profiles: ColumnProfile[];
  /** The model's description of the view, when there is one. Detection does not depend on it. */
  proposal?: { id: string; model: string; value: MetadataProposal } | null;
  /** The published catalog on this connection: what is already approved. */
  catalog: SqlMappingDefinition | null;
  evidence: EvidenceRef[];
  runId: string | null;
  now: number;
}

/** Stored values of a column that already have an approved meaning: a status mapping, or a canonical value with a word for it. */
function knownValues(catalog: SqlMappingDefinition | null, object: string, column: string): Set<string> {
  const known = new Set<string>();
  for (const entry of catalog?.statusMappings ?? []) {
    if (sqlObjectKey(entry.object) === sqlObjectKey(object) && lower(entry.column) === lower(column)) for (const [value, label] of Object.entries(entry.values)) if (label.trim()) known.add(value);
  }
  for (const value of catalog?.values ?? []) {
    if (sqlObjectKey(value.object) === sqlObjectKey(object) && lower(value.column) === lower(column) && value.aliases.some((alias) => lower(alias) !== lower(value.canonical))) known.add(value.canonical);
  }
  return known;
}

export function detect(input: DetectInput): { proposals: SemanticProposal[]; findings: Finding[] } {
  const { object, profiles, catalog } = input;
  const mapped: SqlMappedObject | undefined = catalog?.objects.find(({ name }) => sqlObjectKey(name) === sqlObjectKey(object.name));
  const described = new Map((input.proposal?.value.columns ?? []).map((column) => [lower(column.name), column]));
  const findings: Finding[] = [];
  const proposals: SemanticProposal[] = [];
  const referenced = new Set((input.proposal?.value.candidateMetrics ?? []).flatMap(({ filterColumn }) => filterColumn ? [lower(filterColumn)] : []));
  const base = (column: string | null, concept: string): Omit<SemanticProposal, "description" | "candidateMeanings" | "evidenceSufficiency" | "ambiguityType" | "missingInformation" | "requiresClarification" | "validationStatus"> => ({
    id: `sp_${createHash("sha256").update([input.tenantId, input.connectorId, sqlObjectKey(object.name), lower(column ?? ""), lower(concept), input.fingerprint].join("|")).digest("hex").slice(0, 24)}`,
    tenantId: input.tenantId, sourceId: input.connectorId, object: object.name, schemaFingerprint: input.fingerprint, columnName: column, proposedConcept: concept,
    evidenceReferences: input.evidence, inferenceConfidence: null, resolvedBy: null, modelVersion: input.proposal?.model ?? null, runId: input.runId, createdAt: input.now,
  });

  for (const column of object.columns) {
    const profile = profiles.find((entry) => lower(entry.column) === lower(column.name));
    const model = described.get(lower(column.name));
    const tokens = nameTokens(column.name);
    const values = profile?.topValues?.filter(({ value }) => value !== "(null)") ?? [];
    const stateLike = tokens.some((token) => STATE_WORDS.has(token));
    const opaque = values.filter(({ value }) => !selfDescribing(value));
    const coded = column.type.toLowerCase() !== "bit" && values.length > 0 && values.length <= 30 && (profile?.coded ? stateLike || referenced.has(lower(column.name)) : opaque.length > 0 && (stateLike || referenced.has(lower(column.name))));
    const known = knownValues(catalog, object.name, column.name);
    const unknown = (profile?.coded ? values : opaque).filter(({ value }) => !known.has(value));
    if (coded && unknown.length) {
      findings.push({
        type: "coded_values", subject: `${object.name}.${column.name}`,
        question: unknown.length === 1 ? `What does ${column.name} = ${unknown[0]!.value} mean in ${object.name}?` : `What do the values of ${column.name} mean in ${object.name}?`,
        why: `${column.name} holds ${unknown.map(({ value }) => value).slice(0, 12).join(", ")}. Any count or rate that depends on it cannot be defined until someone says what each one stands for.`,
        options: [], context: { connectorId: input.connectorId, object: object.name, column: column.name, values: unknown.slice(0, 30), evidence: input.evidence },
      });
      proposals.push({ ...base(column.name, model?.description ? column.name : column.name), description: model?.description ?? "", candidateMeanings: [],
        evidenceSufficiency: "insufficient", ambiguityType: "coded_values", missingInformation: unknown.map(({ value }) => `the meaning of ${column.name} = ${value}`).slice(0, 30),
        requiresClarification: true, validationStatus: "unresolved" });
      continue;
    }
    proposals.push({
      ...base(column.name, column.name), description: model?.description ?? column.description ?? "", candidateMeanings: model?.synonyms ?? [],
      // Structure and a profile say what a column holds, not what the business calls it: sufficient only where a description came with the database.
      evidenceSufficiency: column.description ? "sufficient" : profile && profile.strategy !== "schema_only" ? "partial" : "insufficient",
      ambiguityType: null, missingInformation: [], requiresClarification: false,
      validationStatus: model || column.description ? "valid" : "unresolved", ...(coded && !unknown.length ? { resolvedBy: "catalog" } : {}),
    });
  }

  // Which date is "when it happened", and how it is stored: every period a question names is cut by it.
  const dated = object.columns.filter(({ type }) => TEMPORAL.test(type));
  if (dated.length && !mapped?.time) {
    findings.push({
      type: "time_basis", subject: `${object.name} time`,
      question: dated.length === 1 ? `Is ${dated[0]!.name} the date a row of ${object.name} counts on, and is it stored in UTC or in local time?` : `Which date places a row of ${object.name} in time: ${dated.map(({ name }) => name).join(", ")}?`,
      why: "A question about yesterday or last month counts the rows whose date falls in that period. The wrong column, or the wrong time zone, moves rows from one day to another.",
      options: dated.slice(0, 8).map(({ name }) => ({ id: name, label: name, consequence: `Periods are cut by ${name}.` })),
      context: { connectorId: input.connectorId, object: object.name, candidates: dated.map(({ name }) => name), evidence: input.evidence },
    });
    proposals.push({ ...base(null, `${object.name} time basis`), description: "", candidateMeanings: dated.map(({ name }) => name), evidenceSufficiency: "insufficient", ambiguityType: "time_basis",
      missingInformation: ["the column that places a row in time", "whether it is stored in UTC or local time, and the time zone"], requiresClarification: true, validationStatus: "unresolved" });
  }

  // Rows that repeat their own identifier: COUNT(*) and a count of distinct things then differ.
  const repeated = profiles.filter((profile) => profile.strategy === "identifier" && (profile.duplicates ?? 0) > 0 && profile.sampled > 0);
  const own = repeated.find((profile) => { const last = sqlObjectKey(object.name).split(".").pop()!.replace(/^(?:vw|v|ci)_?/u, ""); return nameTokens(profile.column).some((token) => token.length > 2 && last.includes(token)); })
    ?? (repeated.length === 1 && object.columns[0] && lower(object.columns[0].name) === lower(repeated[0]!.column) ? repeated[0] : undefined);
  if (own && !mapped?.grain) {
    findings.push({
      type: "deduplication", subject: `${object.name}.${own.column}`,
      question: `Does one row of ${object.name} stand for one ${nameTokens(own.column).filter((token) => !["id", "key", "code", "no", "number"].includes(token)).join(" ") || "thing"}, or can the same ${own.column} appear on several rows?`,
      why: `${own.duplicates} of ${own.sampled} sampled rows share their ${own.column} with another row. Counting rows and counting distinct ${own.column} values give different numbers.`,
      options: [
        { id: "row", label: "One row is one of them", consequence: "Counts count rows." },
        { id: "distinct", label: `The same ${own.column} repeats`, consequence: `Counts must count distinct ${own.column} values.` },
      ],
      context: { connectorId: input.connectorId, object: object.name, column: own.column, evidence: input.evidence },
    });
    proposals.push({ ...base(own.column, `${object.name} row`), description: "", candidateMeanings: ["one row per value", "values repeat"], evidenceSufficiency: "insufficient", ambiguityType: "deduplication",
      missingInformation: ["whether one row is one thing"], requiresClarification: true, validationStatus: "unresolved" });
  }

  // A metric the model suggested but the evidence cannot support is a question, at most three per view.
  const approvedMetrics = new Set((catalog?.metrics ?? []).map(({ name }) => lower(name)));
  for (const metric of (input.proposal?.value.candidateMetrics ?? []).filter(({ needsClarification, name }) => needsClarification && !approvedMetrics.has(lower(name))).slice(0, 3)) {
    const shape = `${metric.aggregation}${metric.column ? ` of ${metric.column}` : " of rows"}${metric.filterColumn ? ` where ${metric.filterColumn} is ${metric.filterValues.join(" or ")}` : ""}`;
    findings.push({
      type: "metric_definition", subject: `${object.name}: ${metric.name}`,
      question: `Do you use a metric called "${metric.name}" on ${object.name}, and how is it calculated?`,
      why: `It was suggested as ${shape}, but the evidence does not support that: ${metric.needsClarification}`,
      options: [], context: { connectorId: input.connectorId, object: object.name, evidence: input.evidence },
    });
    proposals.push({ ...base(null, metric.name), description: metric.description, candidateMeanings: [shape], evidenceSufficiency: "insufficient", ambiguityType: "metric_definition",
      missingInformation: [metric.needsClarification!], requiresClarification: true, validationStatus: "unresolved" });
  }
  return { proposals, findings };
}

/** Columns that could join two views: an identifier with the same name and type on both. Candidates only; a relationship
 * is verified by a person, and by its cardinality, before anything joins on it. */
export function relationshipCandidates(objects: readonly DiscoveredObject[]): Array<{ from: string; to: string; column: string }> {
  const byColumn = new Map<string, Array<{ object: string; type: string }>>();
  for (const object of objects) {
    for (const column of object.columns) {
      if (!/(?:id|key|code)$/iu.test(column.name) || column.name.length < 3) continue;
      const list = byColumn.get(lower(column.name)) ?? [];
      list.push({ object: object.name, type: lower(column.type) });
      byColumn.set(lower(column.name), list);
    }
  }
  const found: Array<{ from: string; to: string; column: string }> = [];
  for (const [column, holders] of byColumn) {
    for (let a = 0; a < holders.length; a++) for (let b = a + 1; b < holders.length; b++) {
      if (holders[a]!.type === holders[b]!.type) found.push({ from: holders[a]!.object, to: holders[b]!.object, column });
    }
  }
  return found.slice(0, 200);
}
