// SPEC-P6 T test 2b (S6-4): every SQL string literal that a non-test module under be/ai/server hands to `.get(`, `.all(`,
// `.run(` or `.prepare(`, or that starts a statement anywhere (a constant, another function's argument), and that names a
// classified table passes the scoped-query checker at test time, so a statement the checker would refuse at run time
// (housekeeping, retries) fails here instead of as a production 500.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { checkScoped } from "./scoped.ts";
import { PEOPLE_TABLES, PLATFORM_TABLES } from "./tables.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NAMES = [...new Set([...Object.keys(PEOPLE_TABLES), ...Object.keys(PLATFORM_TABLES)])].filter((name) => !name.startsWith("sqlite_"));
const NAMES_RE = new RegExp(`\\b(${NAMES.join("|")})\\b`);
/** Modules that act on a whole file by design, with the reason (SPEC-P6 T §3.3 item 4 and T-0 item 8). */
const WHOLE_FILE: Readonly<Record<string, string>> = {
  "tenancy/people-org.ts": "adoption: the one writer that labels rows with the raw handle, before any store exists",
  "workspace-backup.ts": "acts on a staged copy that holds one workspace",
  "people-import/cli.ts": "reads a people.db no new server has opened, which has no workspace id and holds one clinic",
  "testing/permissions-legacy/people-base.ts": "the phase-34 base kept for the Phase 0 equivalence proof",
  "host/agent-platform-world.testkit.ts": "a test helper: its statements go through unscoped(), the raw handle",
  "testing/people-p6-base.ts": "the roles/phase6-base statements, frozen for the migration and rollback tests",
  "testing/people-p34-aliases.ts": "the roles/phase34 statements on its role aliases, frozen for the migration and rollback tests",
  "workspace-backup-team-private.ts": "acts on a staged copy that holds one workspace",
};

/** Each template with `${}` that names a table (its file and its first 100 characters, `${…}` shown as `${}`), read whole
 * for its `workspace_id` filter when it was added or changed, and the unit test that calls it at run time through the
 * checker (PlatformDb.get/all/run, ScopedDb), which throws on a refusal. A new or changed one fails here until it is read
 * and listed with its test. */
const DYNAMIC: Readonly<Record<string, string>> = {
  "agent-platform/actions.ts: UPDATE action_receipts SET status = ?, updated_at = ?${}${} WHERE workspace_id = :ws AND id = ?": "agent-platform/held-actions.test.ts",
  "agent-platform/actions.ts: SELECT * FROM action_receipts WHERE workspace_id = ?${}${} ORDER BY created_at DESC LIMIT 200": "agent-platform/held-actions.test.ts",
  "agent-platform/actions.ts: SELECT * FROM follow_ups WHERE workspace_id = ?${} ORDER BY created_at DESC LIMIT 200": "agent-platform/forget-bot.test.ts",
  "agent-platform/analytics/answers.ts: SELECT id, bot_id, status, planner, mapping_set_id, semantic_version, bot_version, row_count, durati": "agent-platform/analytics/analytics.test.ts",
  "agent-platform/analytics/metadata-agent.ts: SELECT * FROM catalog_proposals WHERE workspace_id = ?${} ORDER BY created_at DESC LIMIT 200": "agent-platform/analytics/analytics.stability.test.ts",
  "agent-platform/analytics/value-index.ts: SELECT text_hash, embedding FROM catalog_vectors WHERE workspace_id = ? AND model = ? AND text_hash ": "agent-platform/analytics/value-index.test.ts",
  "agent-platform/analytics/value-index.ts: SELECT text_hash, embedding FROM catalog_vectors WHERE workspace_id = ? AND model = ? AND synced = 0": "agent-platform/analytics/value-index.test.ts",
  "agent-platform/analytics/value-index.ts: SELECT COUNT(*) AS n FROM catalog_vectors WHERE workspace_id = ? AND model = ? AND synced = 1 AND te": "agent-platform/analytics/value-index.test.ts",
  "agent-platform/analytics/value-index.ts: SELECT model, text_hash FROM catalog_vectors WHERE workspace_id = ? AND text_hash IN (${})": "agent-platform/held-stored-data.test.ts",
  "agent-platform/audit.ts: SELECT * FROM audit_events WHERE ${} ORDER BY id DESC LIMIT ${}": "agent-platform/audit.test.ts",
  "agent-platform/knowledge-spaces.ts: SELECT * FROM knowledge_spaces WHERE workspace_id = ?${} ORDER BY name": "python-app/platform-read.test.ts",
  "agent-platform/memory-gateway.ts: SELECT * FROM memory_records WHERE workspace_id = ? AND memory_type = ? AND status = 'active' AND ow": "agent-platform/platform.test.ts",
  "agent-platform/semantic/checkpointer.ts: SELECT * FROM graph_checkpoints WHERE ${} ORDER BY checkpoint_id DESC": "agent-platform/db-scoped.test.ts",
  "agent-platform/semantic/checkpointer.ts: INSERT INTO graph_writes (workspace_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx, chann": "agent-platform/semantic/semantic.contracts.test.ts",
  "agent-platform/semantic/clarifications.ts: UPDATE clarification_requests SET status = ?, updated_at = ?${}${}${} WHERE workspace_id = ? AND id ": "agent-platform/semantic/semantic.contracts.test.ts",
  "agent-platform/semantic/clarifications.ts: SELECT * FROM clarification_requests WHERE workspace_id = ?${}${} ORDER BY updated_at DESC, rowid DE": "agent-platform/semantic/semantic.contracts.test.ts",
  "agent-platform/semantic/clarifications.ts: SELECT * FROM clarification_requests WHERE workspace_id = ? AND dedupe_key = ? AND status IN (${})": "agent-platform/semantic/semantic.contracts.test.ts",
  "agent-platform/semantic/onboarding-graph.ts: SELECT payload_json FROM semantic_proposals WHERE workspace_id = ?${}${} ORDER BY created_at DESC LI": "agent-platform/semantic/semantic.onboarding.test.ts",
  "agent-platform/semantic/registry.ts: SELECT d.* FROM semantic_definitions d WHERE ${} ORDER BY d.created_at DESC, d.id LIMIT 1000": "agent-platform/semantic/semantic.contracts.test.ts",
  "agent-platform/semantic/retrieval.ts: SELECT * FROM semantic_index_jobs WHERE workspace_id = ? AND doc_id = ? AND state IN ${}": "agent-platform/semantic/semantic.index-sync.test.ts",
  "agent-platform/semantic/retrieval.ts: SELECT doc_id FROM semantic_index i WHERE workspace_id = ? AND ( (active = 1 AND kind != 'clarificat": "agent-platform/semantic/semantic.index-sync.test.ts",
  "agent-platform/semantic/retrieval.ts: SELECT COUNT(*) AS n FROM semantic_index_jobs WHERE workspace_id = ? AND state IN ${}": "agent-platform/semantic/semantic.index-sync.test.ts",
  "agent-platform/semantic/retrieval.ts: SELECT * FROM semantic_index_jobs WHERE workspace_id = ? AND state IN ('pending', 'retryable')${} OR": "agent-platform/semantic/semantic.index-sync.test.ts",
  "agent-platform/semantic/retrieval.ts: SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN vector_hash IS NOT NULL AND vector_hash = content_hash$": "agent-platform/semantic/semantic.index-sync.test.ts",
  "agent-platform/semantic/retrieval.ts: UPDATE semantic_index_jobs SET state = 'superseded', updated_at = ? WHERE workspace_id = ? AND state": "agent-platform/semantic/semantic.index-sync.test.ts",
  "agent-platform/semantic/retrieval.ts: SELECT * FROM semantic_index WHERE workspace_id = ? AND active = 1${} LIMIT 5000": "agent-platform/semantic/semantic.index-sync.test.ts",
  "agent-platform/semantic/retrieval.ts: SELECT * FROM semantic_examples WHERE workspace_id = ?${} ORDER BY updated_at DESC LIMIT ?": "agent-platform/semantic/semantic.index-sync.test.ts",
  "agent-platform/semantic/retrieval.ts: UPDATE semantic_examples SET ${}, status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?": "agent-platform/semantic/semantic.analytics.test.ts",
  "agent-platform/semantic/runs.ts: SELECT * FROM semantic_runs WHERE workspace_id = ?${}${} ORDER BY created_at DESC, rowid DESC LIMIT ": "agent-platform/semantic/semantic.contracts.test.ts",
  "agent-platform/semantic/service.ts: DELETE FROM semantic_runs WHERE workspace_id = ? AND id IN (${})": "agent-platform/forget-bot.test.ts",
  "agent-platform/sql-connectors.ts: SELECT snapshot_id, object_name, column_name, profile_json FROM column_profiles WHERE workspace_id =": "agent-platform/clinic-tiers.test.ts",
  "agent-platform/teams.ts: SELECT ${} FROM access_teams WHERE workspace_id = ? AND archived_at IS NULL ORDER BY name": "agent-platform/teams.test.ts",
  "agent-platform/teams.ts: SELECT ${} FROM access_teams WHERE workspace_id = ? AND id = ? AND archived_at IS NULL": "agent-platform/teams.test.ts",
  "agent-platform/workflows.ts: UPDATE workflow_steps SET ${}, updated_at = ? WHERE run_id IN (${}) AND step_id = ?": "agent-platform/platform.test.ts",
  "agent-platform/workflows.ts: UPDATE workflow_steps SET status = 'running', attempts = attempts + 1, lease_until = ?, updated_at =": "agent-platform/platform.test.ts",
  "agent-platform/workflows.ts: SELECT * FROM workflow_runs WHERE workspace_id = ?${} ORDER BY created_at DESC LIMIT ?": "agent-platform/clinic-hooks.test.ts",
  "agent-platform/workflows.ts: UPDATE workflow_steps SET status = 'skipped', updated_at = ? WHERE run_id IN (${}) AND status IN ('p": "agent-platform/db-scoped.test.ts",
  "agent-platform/workflows.ts: UPDATE action_receipts SET status = 'failed', result_json = ?, updated_at = ? WHERE workspace_id = ?": "agent-platform/forget-bot.test.ts",
  "agent-platform/workflows.ts: UPDATE workflow_steps SET status = 'pending', lease_until = NULL, updated_at = ? WHERE run_id IN (${": "agent-platform/platform.test.ts",
  "support-log.ts: SELECT * FROM support_log WHERE at >= ? AND at <= ?${}${} AND workspace_id = :ws ORDER BY seq DESC L": "support-log.test.ts",
};
const PEOPLE_RE = new RegExp(`\\b(${Object.keys(PEOPLE_TABLES).filter((name) => !(name in PLATFORM_TABLES)).join("|")})\\b`);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

const CALL = /\.(?:get|all|run|prepare)(?:<[^()]*?>)?\(\s*(?=["'`])/g;
/** A literal that starts a statement wherever it stands: an argument, a constant, a return value (SQL held in a variable). */
const STATEMENT = /(?:[(=,:?]|\breturn)\s*(?=["'`]\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH|REPLACE)\b)/g;

/** The `"…"`, `'…'` or `…` literal at `at`, with its end; `${…}` parts are kept as `${}` and mark it dynamic. */
function read(text: string, at: number): { value: string; end: number; dynamic: boolean } | undefined {
  const quote = text[at];
  let value = "";
  let dynamic = false;
  for (let i = at + 1; i < text.length; i++) {
    const char = text[i];
    if (char === "\\") value += text[++i] === "n" ? "\n" : text[i];
    else if (char === quote) return { value, end: i + 1, dynamic };
    else if (quote === "`" && char === "$" && text[i + 1] === "{") {
      dynamic = true;
      value += "${}";
      for (let depth = 0, j = i + 1; j < text.length; j++) {
        if (text[j] === "{") depth++;
        else if (text[j] === "}" && --depth === 0) {
          i = j;
          break;
        }
      }
    } else value += char;
  }
  return undefined;
}

function scan() {
  const found: Array<{ where: string; sql: string }> = [];
  const dynamic: string[] = [];
  for (const file of sources(ROOT)) {
    const text = readFileSync(file, "utf8");
    const starts = new Set([...text.matchAll(CALL), ...text.matchAll(STATEMENT)].map((match) => match.index + match[0].length));
    for (const start of starts) {
      const where = `${relative(ROOT, file)}:${text.slice(0, start).split("\n").length}`;
      let sql = "";
      let at = start;
      let whole = true;
      for (;;) {
        const part = read(text, at);
        if (!part) break;
        sql += part.value;
        whole &&= !part.dynamic;
        const next = /^\s*\+\s*(?=["'`])/.exec(text.slice(part.end));
        if (!next) break;
        at = part.end + next[0].length;
      }
      if (!NAMES_RE.test(sql) || Object.hasOwn(WHOLE_FILE, where.replace(/:\d+$/, ""))) continue;
      if (whole) found.push({ where, sql });
      // DDL passes the checker (C2) whatever its `${}` holds.
      else if (!/^\s*(?:CREATE|ALTER|DROP)\b/.test(sql)) dynamic.push(`${where.replace(/:\d+$/, "")}: ${sql.replace(/\s+/g, " ").trim().slice(0, 100)}`);
    }
  }
  return { found, dynamic };
}

describe("every SQL literal that names a classified table passes the checker (test 2b)", () => {
  const { found, dynamic } = scan();

  it("finds the statements it is meant to check", () => {
    expect(found.length).toBeGreaterThan(100);
  });

  it("passes each one", () => {
    const refused = found.flatMap(({ where, sql }) => {
      try {
        if (PEOPLE_RE.test(sql)) checkScoped(sql, PEOPLE_TABLES, "named");
        else checkScoped(sql, PLATFORM_TABLES, "named-or-positional");
        return [];
      } catch (error) {
        return [`${where}: ${(error as Error).message}`];
      }
    });
    expect(refused).toEqual([]);
  });

  it("lists the templates with `${}` that name a table, each with the test that runs it, so a new one is read before it ships", () => {
    expect(new Set(dynamic).size).toBe(dynamic.length);
    expect([...dynamic].sort()).toEqual(Object.keys(DYNAMIC).sort());
    expect(Object.values(DYNAMIC).filter((test) => !existsSync(join(ROOT, test)))).toEqual([]);
  });
});
