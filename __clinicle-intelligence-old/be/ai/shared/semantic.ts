// Wire contract of the governed semantic layer: what the organization has agreed its data means. A business concept is a
// definition in words; a mapping says which column holds it; a metric says how it is calculated. Each is approved on its
// own, versioned and tied to the structure it was approved against. Nothing the model infers, a document says or a person
// types becomes authoritative until an authorized person approves it.
import type { Audience, SemanticMetric } from "./agent-platform.ts";

export const DEFINITION_KINDS = ["concept", "mapping", "metric", "relationship"] as const;
export type DefinitionKind = (typeof DEFINITION_KINDS)[number];

/** `approved` is the only status that may drive a query. `stale`: approved against structure that has since changed.
 * `blocked`: the meaning is agreed but no source establishes it. `superseded`: a newer version was approved. */
export const DEFINITION_STATUSES = ["proposed", "pending_approval", "approved", "rejected", "stale", "blocked", "deprecated", "superseded"] as const;
export type DefinitionStatus = (typeof DEFINITION_STATUSES)[number];

export const AMBIGUITY_TYPES = [
  "unknown_term", "coded_values", "metric_definition", "denominator", "event_definition", "time_basis", "deduplication",
  "missing_source", "conflict", "relationship", "calculation_rule",
] as const;
export type AmbiguityType = (typeof AMBIGUITY_TYPES)[number];

/** A pointer to what a decision rests on: an id and a safe summary, never rows or sampled values of a personal column. */
export interface EvidenceRef {
  kind: "schema_snapshot" | "profile" | "proposal" | "clarification" | "answer" | "approval" | "document" | "model" | "validation" | "query" | "example";
  id: string;
  version?: string | number;
  note?: string;
}

/** What a word means to this organization, apart from where it is stored. */
export interface BusinessConcept {
  /** A stable slug: `completed_lift`. One concept per key in a workspace. */
  key: string;
  name: string;
  description: string;
  synonyms: string[];
  /** `metric`: something counted or measured. `value`: what a stored code means. `term`: a word with no calculation. */
  nature: "metric" | "value" | "dimension" | "entity" | "term";
}

/** Where a concept is stored. `column` is absent when the concept is known to have no source (status `blocked`). */
export interface ColumnMapping {
  conceptKey: string;
  connectorId: string;
  object: string;
  column?: string;
  /** For a stored code: the value and what it means, for example `{ value: "3", label: "Delivered" }`. */
  value?: { stored: string; label: string; aliases: string[] };
  role: "measure" | "dimension" | "time" | "entity_key" | "state" | "code_value";
  /** For the column that places a row in time: how it is stored. */
  time?: { storedAs: "utc" | "local"; timezone: string };
  /** Why no source establishes this concept, when none does. */
  missing?: string;
}

/** How a concept is calculated: the catalog metric itself, with the rules a number depends on spelled out. */
export interface MetricDefinition {
  conceptKey: string;
  connectorId: string;
  /** The typed, validated expression; it compiles to SQL and is never stored as SQL. */
  metric: SemanticMetric;
  /** The column and zone that place a row in time for this metric. */
  time?: { column: string; storedAs: "utc" | "local"; timezone: string };
  currency?: string;
  /** What one row of the source stands for, and whether rows can repeat. */
  grain?: string;
  /** Rules people stated that the expression cannot hold: adjustments, exclusions, refunds. */
  notes?: string;
}

export interface RelationshipDefinition {
  connectorId: string;
  from: { object: string; columns: string[] };
  to: { object: string; columns: string[] };
  cardinality: "one_to_one" | "many_to_one" | "one_to_many" | "many_to_many";
  description: string;
}

export type DefinitionBody = BusinessConcept | ColumnMapping | MetricDefinition | RelationshipDefinition;

export interface SemanticDefinition<Body extends DefinitionBody = DefinitionBody> {
  id: string;
  version: number;
  kind: DefinitionKind;
  conceptKey: string | null;
  connectorId: string | null;
  object: string | null;
  status: DefinitionStatus;
  body: Body;
  /** Each referenced column as it was when this version was approved: `{ "State": "int not null" }`. */
  signature: Record<string, string>;
  evidence: EvidenceRef[];
  staleReason: string | null;
  /** The catalog this definition is published into, and the catalog version that carries it. */
  mappingSetId: string | null;
  publishedVersion: number | null;
  createdBy: string;
  createdAt: number;
  decidedBy: string | null;
  decidedAt: number | null;
}

export interface ApprovalRecord {
  id: number;
  definitionId: string;
  version: number;
  kind: DefinitionKind;
  decision: "submitted" | "approved" | "rejected" | "deprecated" | "revalidated";
  actor: string;
  /** The right the actor used: `approver`, `steward` or `admin`. */
  role: string;
  comment: string;
  evidence: EvidenceRef[];
  at: number;
}

/** One typed proposal about a column or a concept, as inference produced it. A proposal is never knowledge. */
export interface SemanticProposal {
  id: string;
  tenantId: string;
  sourceId: string;
  object: string;
  schemaFingerprint: string;
  columnName: string | null;
  proposedConcept: string;
  description: string;
  candidateMeanings: string[];
  evidenceReferences: EvidenceRef[];
  /** How sure the inference is, 0 to 1, or null when no model gave one. It approves nothing. */
  inferenceConfidence: number | null;
  /** Whether the evidence could settle the meaning at all, whatever the confidence. */
  evidenceSufficiency: "sufficient" | "partial" | "insufficient";
  ambiguityType: AmbiguityType | null;
  missingInformation: string[];
  requiresClarification: boolean;
  validationStatus: "valid" | "unresolved" | "invalid" | "conflict";
  /** The approved definition that already answers this proposal, when one does. */
  resolvedBy: string | null;
  modelVersion: string | null;
  runId: string | null;
  createdAt: number;
}

export const CLARIFICATION_STATUSES = ["open", "answered", "pending_approval", "resolved", "conflict", "skipped", "expired", "cancelled"] as const;
export type ClarificationStatus = (typeof CLARIFICATION_STATUSES)[number];

export interface ClarificationOption {
  id: string;
  label: string;
  /** What choosing it does to the numbers. */
  consequence: string;
}

export interface ClarificationRequest {
  id: string;
  /** The word or column the question is about: `lift`, or `dbo.vw_Messages.Status`. */
  subject: string;
  conceptKey: string | null;
  ambiguityType: AmbiguityType;
  question: string;
  /** Why it matters, in one sentence. */
  why: string;
  options: ClarificationOption[];
  /** Safe context: counts, column names, coded values of non-personal columns. Never rows. */
  context: {
    connectorId?: string; object?: string; column?: string; values?: Array<{ value: string; count: number }>;
    candidates?: string[]; askedQuestions?: string[]; evidence?: EvidenceRef[];
  };
  status: ClarificationStatus;
  runId: string | null;
  assignedTo: string | null;
  timesAsked: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  answers: ClarificationAnswer[];
  /** Definitions proposed from the accepted answer. */
  definitionIds: string[];
}

export type AnswerKind = "definition" | "option" | "unknown" | "ask_owner" | "skip";

/** What a person can say in a structured answer. Free text alone is also an answer; the server reads what it can from it. */
export interface AnswerInput {
  kind: AnswerKind;
  text?: string;
  optionId?: string;
  /** Meanings of stored codes: `{ "3": "Delivered" }`. An empty label means not known. */
  values?: Record<string, string>;
  /** A metric stated outright. */
  metric?: Partial<SemanticMetric> & { name?: string };
  object?: string;
  /** The concept in business words. */
  concept?: { name?: string; description?: string; synonyms?: string[] };
  /** No source holds this: say why. */
  missingSource?: string;
  time?: { column: string; storedAs: "utc" | "local"; timezone: string };
  /** The person's own key for this answer; the same key twice is the same answer. */
  idempotencyKey?: string;
}

export interface ClarificationAnswer {
  id: string;
  requestId: string;
  kind: AnswerKind;
  /** The person's words, kept as they were given. */
  text: string;
  input: AnswerInput;
  actor: string;
  actorRole: string;
  /** What the server read from the answer, before anyone approved it. */
  extracted: Array<{ kind: DefinitionKind; summary: string }>;
  validation: { status: "valid" | "incomplete" | "invalid" | "conflict"; issues: string[]; followUp?: string };
  status: "accepted" | "conflicting" | "superseded";
  createdAt: number;
}

export const RUN_OUTCOMES = ["completed", "needs_clarification", "pending_approval", "blocked", "failed"] as const;
/** What a workflow or a question came to. A run that waits for a person is never reported as completed. */
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

export interface SemanticRun {
  id: string;
  kind: "onboarding" | "analytics";
  status: RunOutcome | "running" | "cancelled" | "expired";
  requestedBy: string;
  connectorId: string | null;
  objects: string[];
  mappingSetId: string | null;
  /** The node the run last finished, for a person following it. */
  step: string;
  summary: {
    reused?: number; proposed?: number; clarifications?: string[]; pendingApprovals?: string[]; blocked?: Array<{ subject: string; reason: string }>;
    published?: string[]; warnings?: string[];
  };
  error: { category: string; message: string; node?: string; attempts?: number } | null;
  /** Milliseconds each node took, and what the model cost. */
  metrics: { nodes: Record<string, number>; modelCalls: number; promptTokens: number; outputTokens: number };
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
}

/** Who may do what to shared meaning. An analyst asks; a steward explains; an approver decides; an administrator sets
 * these lists. With no approvers listed, administrators approve. */
export interface SemanticRoles {
  stewards: Audience;
  approvers: Audience;
  /** When on, the person who gave an answer may not approve what was proposed from it. */
  fourEyes: boolean;
}

export interface SemanticExample {
  id: string;
  /** The question as asked, with its period and filter values replaced by placeholders. */
  pattern: string;
  question: string;
  metricDefinitionId: string | null;
  mappingSetId: string;
  metricId: string;
  /** The validated plan's shape: which filters and breakdown the question needed. Never SQL. */
  plan: { filters: string[]; groupBy: string | null; series: string | null; time: string };
  clarificationId: string | null;
  queryId: string | null;
  /** `verified`: an authorized person confirmed the answer was right. Only verified examples resolve questions. */
  status: "candidate" | "verified" | "rejected" | "stale";
  feedback: { correct: number; incorrect: number };
  createdBy: string;
  createdAt: number;
}

export interface KnowledgeHit {
  kind: "concept" | "metric" | "value" | "example" | "clarification" | "document";
  /** The registry record the hit points at. A hit that points at nothing current is dropped. */
  ref: { definitionId?: string; version?: number; exampleId?: string; clarificationId?: string; mappingSetId?: string; metricId?: string };
  title: string;
  text: string;
  score: number;
  how: "exact" | "keyword" | "vector";
  /** Whether the record is approved and applicable now. Only such a hit may shape a query. */
  authoritative: boolean;
}

/** The typed plan a question was answered from, in words a reviewer can check without reading SQL. */
export interface QueryPlanView {
  metricId: string;
  metricName: string;
  definitionId: string | null;
  definitionVersion: number | null;
  catalog: { mappingSetId: string; version: number };
  source: string;
  columns: string[];
  aggregation: string;
  filters: string[];
  time: { from: string; to: string; timezone: string; column: string; storedAs: string } | null;
  groupBy: string | null;
  series: string | null;
  distinct: string | null;
  shape: string;
  unit: string | null;
  limits: { maxRows: number; timeoutMs: number };
}

/** Where a change to the vector index stands. A job that fails is retried with a growing wait, then reported as failed. */
export type IndexJobState = "pending" | "processing" | "completed" | "retryable" | "failed" | "superseded";

export interface IndexStatus {
  /** The vector database, or null when the index matches words only. */
  store: string | null;
  /** `off`: no embedding model is chosen. `unavailable`: the vector database or the model did not answer just now. */
  vectors: "on" | "off" | "unavailable";
  model: string | null;
  collection: string | null;
  /** Entries that should have a vector, and how many have the vector of their current text. */
  entries: number;
  synced: number;
  pending: number;
  processing: number;
  retryable: number;
  failed: number;
  problem: string | null;
  lastSyncedAt: number | null;
}

export interface IndexSyncResult { completed: number; superseded: number; retryable: number; failed: number; waiting: number; vectors: "on" | "off" }

export interface SemanticOverview {
  /** Present for people who explain or approve definitions. */
  index?: IndexStatus;
  roles: SemanticRoles;
  can: { answer: boolean; approve: boolean; manage: boolean };
  definitions: SemanticDefinition[];
  clarifications: ClarificationRequest[];
  runs: SemanticRun[];
  examples: SemanticExample[];
  counts: { approved: number; proposed: number; pendingApproval: number; openClarifications: number; blocked: number; stale: number };
}
