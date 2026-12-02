// Tables of the governed semantic layer, in agent-platform.db beside the catalog they govern. Every row carries the
// workspace it belongs to and every statement here and in this directory filters by it: one workspace's meanings,
// questions, checkpoints and examples are never read for another. All of it is additive: an older server ignores it.
export const SEMANTIC_SCHEMA = `
CREATE TABLE IF NOT EXISTS semantic_definitions (
  id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('concept', 'mapping', 'metric', 'relationship')),
  identity_key TEXT NOT NULL,
  concept_key TEXT,
  connector_id TEXT,
  object_name TEXT,
  status TEXT NOT NULL CHECK (status IN ('proposed', 'pending_approval', 'approved', 'rejected', 'stale', 'blocked', 'deprecated', 'superseded')),
  body_json TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  signature_json TEXT NOT NULL DEFAULT '{}',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  stale_reason TEXT,
  mapping_set_id TEXT,
  published_version INTEGER,
  source_ref TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  decided_by TEXT,
  decided_at INTEGER,
  PRIMARY KEY (id, version)
);
CREATE INDEX IF NOT EXISTS semantic_definitions_kind ON semantic_definitions(workspace_id, kind, status);
CREATE INDEX IF NOT EXISTS semantic_definitions_concept ON semantic_definitions(workspace_id, concept_key);
CREATE INDEX IF NOT EXISTS semantic_definitions_source ON semantic_definitions(workspace_id, connector_id, object_name);
CREATE UNIQUE INDEX IF NOT EXISTS semantic_definitions_identity ON semantic_definitions(workspace_id, kind, identity_key, version);
CREATE UNIQUE INDEX IF NOT EXISTS semantic_definitions_one_approved ON semantic_definitions(workspace_id, id) WHERE status = 'approved';

CREATE TABLE IF NOT EXISTS semantic_approvals (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  definition_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('submitted', 'approved', 'rejected', 'deprecated', 'revalidated')),
  actor TEXT NOT NULL,
  role TEXT NOT NULL,
  comment TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  at INTEGER NOT NULL,
  FOREIGN KEY (definition_id, version) REFERENCES semantic_definitions(id, version)
);
CREATE INDEX IF NOT EXISTS semantic_approvals_definition ON semantic_approvals(workspace_id, definition_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS semantic_approvals_once ON semantic_approvals(workspace_id, definition_id, version, decision) WHERE decision IN ('approved', 'rejected');

CREATE TABLE IF NOT EXISTS semantic_proposals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  proposal_key TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  object_name TEXT NOT NULL,
  column_name TEXT,
  requires_clarification INTEGER NOT NULL DEFAULT 0,
  validation_status TEXT NOT NULL CHECK (validation_status IN ('valid', 'unresolved', 'invalid', 'conflict')),
  payload_json TEXT NOT NULL,
  run_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS semantic_proposals_key ON semantic_proposals(workspace_id, proposal_key);
CREATE INDEX IF NOT EXISTS semantic_proposals_source ON semantic_proposals(workspace_id, connector_id, object_name);

CREATE TABLE IF NOT EXISTS clarification_requests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  subject TEXT NOT NULL,
  concept_key TEXT,
  ambiguity_type TEXT NOT NULL,
  question TEXT NOT NULL,
  why TEXT NOT NULL DEFAULT '',
  options_json TEXT NOT NULL DEFAULT '[]',
  context_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'pending_approval', 'resolved', 'conflict', 'skipped', 'expired', 'cancelled')),
  run_id TEXT,
  assigned_to TEXT,
  times_asked INTEGER NOT NULL DEFAULT 1,
  definition_ids_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS clarification_requests_status ON clarification_requests(workspace_id, status, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS clarification_requests_active ON clarification_requests(workspace_id, dedupe_key)
  WHERE status IN ('open', 'answered', 'pending_approval', 'conflict');

CREATE TABLE IF NOT EXISTS clarification_answers (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  request_id TEXT NOT NULL REFERENCES clarification_requests(id),
  kind TEXT NOT NULL,
  answer_text TEXT NOT NULL,
  input_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  extracted_json TEXT NOT NULL DEFAULT '[]',
  validation_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('accepted', 'conflicting', 'superseded')),
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS clarification_answers_once ON clarification_answers(workspace_id, request_id, idempotency_key);
CREATE INDEX IF NOT EXISTS clarification_answers_request ON clarification_answers(workspace_id, request_id, created_at);

CREATE TABLE IF NOT EXISTS semantic_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('onboarding', 'analytics')),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'needs_clarification', 'pending_approval', 'blocked', 'failed', 'cancelled', 'expired')),
  requested_by TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  connector_id TEXT,
  objects_json TEXT NOT NULL DEFAULT '[]',
  mapping_set_id TEXT,
  step TEXT NOT NULL DEFAULT '',
  summary_json TEXT NOT NULL DEFAULT '{}',
  error_json TEXT,
  metrics_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS semantic_runs_status ON semantic_runs(workspace_id, kind, status, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS semantic_runs_idempotency ON semantic_runs(workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS graph_checkpoints (
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  checkpoint_ns TEXT NOT NULL DEFAULT '',
  checkpoint_id TEXT NOT NULL,
  parent_checkpoint_id TEXT,
  checkpoint_type TEXT NOT NULL,
  checkpoint BLOB NOT NULL,
  metadata_type TEXT NOT NULL,
  metadata BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, thread_id, checkpoint_ns, checkpoint_id)
);

CREATE TABLE IF NOT EXISTS graph_writes (
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  checkpoint_ns TEXT NOT NULL DEFAULT '',
  checkpoint_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  channel TEXT NOT NULL,
  value_type TEXT NOT NULL,
  value BLOB NOT NULL,
  task_path TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (workspace_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
);

CREATE TABLE IF NOT EXISTS semantic_examples (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  pattern TEXT NOT NULL,
  pattern_key TEXT NOT NULL,
  question TEXT NOT NULL,
  metric_definition_id TEXT,
  mapping_set_id TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  clarification_id TEXT,
  query_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('candidate', 'verified', 'rejected', 'stale')),
  correct INTEGER NOT NULL DEFAULT 0,
  incorrect INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS semantic_examples_pattern ON semantic_examples(workspace_id, pattern_key, mapping_set_id, metric_id);

CREATE TABLE IF NOT EXISTS semantic_index (
  doc_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref_json TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  phrases_json TEXT NOT NULL DEFAULT '[]',
  tokens TEXT NOT NULL,
  embedding BLOB,
  embedding_model TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, doc_id)
);
CREATE INDEX IF NOT EXISTS semantic_index_kind ON semantic_index(workspace_id, active, kind);

CREATE TABLE IF NOT EXISTS semantic_index_jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
  content_hash TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'processing', 'completed', 'retryable', 'failed', 'superseded')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  claimed_at INTEGER,
  claim TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS semantic_index_jobs_due ON semantic_index_jobs(workspace_id, state, next_at);
CREATE INDEX IF NOT EXISTS semantic_index_jobs_doc ON semantic_index_jobs(workspace_id, doc_id, state);
`;

/** Columns added to tables that existed before the semantic layer. */
export const SEMANTIC_COLUMNS: Record<string, Record<string, string>> = {
  analytics_queries: { model: "TEXT", prompt_version: "TEXT", outcome: "TEXT", run_id: "TEXT", clarification_id: "TEXT", definition_id: "TEXT", definition_version: "INTEGER" },
  // The vector index: the hash of the text a vector is made from, and what Milvus holds for the entry.
  semantic_index: { content_hash: "TEXT", vector_hash: "TEXT", vector_model: "TEXT", vector_synced_at: "INTEGER" },
};
