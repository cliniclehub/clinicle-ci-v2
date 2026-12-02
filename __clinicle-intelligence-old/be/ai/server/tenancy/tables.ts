// Every table of people.db and agent-platform.db, and how scoped SQL reaches it (roles-and-access SPEC-P6 T §3.3). The
// organisation id is the install's workspace id. A `tenant` table holds `workspace_id`, and every statement on it filters
// or writes `workspace_id = :ws`; a child is reached only through its parent; a `platform` table is the install's own.
// A table missing here is refused (tenancy/scoped.ts rule C4). A new people.db table is born scoped and listed here.
import type { TableClass } from "./scoped.ts";

const SQLITE: Readonly<Record<string, TableClass>> = { sqlite_master: "platform", sqlite_schema: "platform" };

/** people.db: the 13 tables of people-store.ts and permissions/schema.ts, `permission_delegations` (permissions/schema.ts) and
 * `sites` (sites.ts), both born scoped. The 12 of roles/phase6-base and permission_role_aliases (SPEC-LEFTOVERS L8), which a roles/phase34 install can hold without the column, are old: their
 * column is nullable and their unique keys stay file-wide. */
export const PEOPLE_TABLES: Readonly<Record<string, TableClass>> = {
  people: "tenant",
  people_meta: "tenant",
  support_notices: "tenant",
  support_notice_seen: "tenant",
  support_log: "tenant",
  permission_roles: "tenant",
  permission_role_members: "tenant",
  permission_grants: "tenant",
  department_requests: "tenant",
  routine_authors: "tenant",
  permission_role_items: "tenant",
  permission_api_tools: "tenant",
  permission_role_aliases: "tenant",
  permission_delegations: "tenant",
  sites: "tenant",
  ...SQLITE,
};

/** agent-platform.db: agent-platform/db.ts, semantic/schema.ts, group-managers.ts, analytics/value-index.ts, and the two
 * tables Python's semantic/checkpoint.py defines. */
export const PLATFORM_TABLES: Readonly<Record<string, TableClass>> = {
  access_map_layout: "tenant",
  access_map_orchestrators: "tenant",
  access_team_managers: "tenant",
  access_teams: "tenant",
  action_receipts: "tenant",
  alias_suggestions: "tenant",
  analytics_queries: "tenant",
  audit_events: "tenant",
  bot_config_versions: "tenant",
  bot_publications: "tenant",
  catalog_proposals: "tenant",
  catalog_vectors: "tenant",
  clarification_answers: "tenant",
  clarification_requests: "tenant",
  column_profiles: "tenant",
  follow_ups: "tenant",
  graph_checkpoints: "tenant",
  graph_checkpoints_py: "tenant",
  graph_writes: "tenant",
  graph_writes_py: "tenant",
  knowledge_spaces: "tenant",
  memory_records: "tenant",
  platform_settings: "tenant",
  schema_snapshots: "tenant",
  semantic_approvals: "tenant",
  semantic_definitions: "tenant",
  semantic_examples: "tenant",
  semantic_index: "tenant",
  semantic_index_jobs: "tenant",
  semantic_proposals: "tenant",
  semantic_runs: "tenant",
  sql_connectors: "tenant",
  sql_mapping_approvals: "tenant",
  sql_mapping_sets: "tenant",
  task_findings: "tenant",
  task_tools: "tenant",
  workflow_runs: "tenant",
  workflow_steps: { childOf: "workflow_runs" },
  workflow_checkpoints: { childOf: "workflow_runs" },
  platform_meta: "platform",
  ...SQLITE,
};

/** Table-valued functions a FROM or JOIN may name; their rows come from their arguments, not from a table. */
export const TABLE_FUNCTIONS: readonly string[] = ["json_each", "json_tree", "pragma_table_info"];
