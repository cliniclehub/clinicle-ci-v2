import { randomUUID } from "node:crypto";

import type { Classification, RunStatus, StepKind, StepStatus, WorkflowRunView } from "../../shared/agent-platform.ts";
import { readCut, scrubHeldSecrets } from "../../shared/redact.ts";
import type { Actions } from "./actions.ts";
import type { Audit } from "./audit.ts";
import type { Authorizer, Grants } from "./authorization.ts";
import type { PlatformDb } from "./db.ts";
import { PlatformError, principalLabel, type Principal } from "./principal.ts";
import { workflowInput } from "./schemas.ts";

interface RunRow {
  id: string; orchestrator_bot_id: string; requested_by: string; principal_json: string; goal: string; pinned_json: string;
  status: RunStatus; error: string | null; created_at: number; updated_at: number;
}
interface StepRow {
  run_id: string; step_id: string; position: number; agent_bot_id: string; kind: StepKind; input_json: string; depends_json: string;
  status: StepStatus; attempts: number; lease_until: number | null; finding_id: string | null; action_id: string | null; error: string | null;
}
interface FindingRow {
  id: string; run_id: string; step_id: string; producer_bot_id: string; finding_type: string; result_json: string; evidence_json: string;
  classification: Classification; source_spaces_json: string; consumers_json: string; created_at: number; expires_at: number;
}

export interface StepContext {
  principal: Principal;
  runId: string;
  stepId: string;
  agentId: string;
  input: Record<string, unknown>;
  grants: Grants;
}

export interface StepFinding {
  findingType: string;
  result: unknown;
  evidence: unknown[];
  classification: Classification;
  sourceSpaces: string[];
}

export type StepOutcome = StepFinding | { waitingForAction: string };
export type StepExecutor = (context: StepContext) => Promise<StepOutcome>;

export interface FindingView {
  id: string;
  stepId: string;
  producer: string;
  type: string;
  result: unknown;
  evidence: unknown[];
  classification: Classification;
  createdAt: number;
}

const MAX_ATTEMPTS = 3;
const LEASE_MS = 5 * 60_000;
const FINDING_TTL_MS = 7 * 86_400_000;
const PERMANENT = new Set([400, 403, 404, 409, 422]);
const AGENT_DELETED = "The agent was deleted.";
/** What a start that is not shaped as `start` reads it is answered. */
export const START_WORKFLOW_SHAPE = "Send {goal, steps:[{id, agent_id, kind, input, depends_on}]}, for example {\"goal\":\"Compare\",\"steps\":[{\"id\":\"docs\",\"agent_id\":\"<agent>\",\"kind\":\"knowledge_search\",\"input\":{\"query\":\"delivery requirements\"}}]}.";

/** Which capability a step kind needs from its agent's pinned grants. */
export function stepAllowed(kind: StepKind, grants: Grants, input: Record<string, unknown>): string | null {
  if (kind === "knowledge_search") return grants.spaces.length ? null : "has no knowledge space for this person";
  if (kind === "sql_query") return grants.sql ? null : "may not run SQL queries for this person";
  if (kind === "memory_recall") return grants.longTerm.read ? null : "may not read long-term memory";
  if (kind === "task_history") return grants.episodic.read ? null : "may not read task history";
  if (kind === "prepare_action") return typeof input.tool_id === "string" && grants.tools.includes(input.tool_id) ? null : "may not use that task tool";
  return "cannot run that kind of step";
}

export type WorkflowEngine = ReturnType<typeof createWorkflowEngine>;

export function createWorkflowEngine(deps: {
  platform: PlatformDb;
  audit: Audit;
  authorizer: Authorizer;
  actions: Actions;
  executors: Record<StepKind, StepExecutor>;
  spaceReadable: (spaceId: string, principal: Principal) => boolean;
  changed?: (runId: string) => void;
  now?: () => number;
  /** Tests replace the scheduler to drive runs deterministically. */
  defer?: (fn: () => void) => void;
}) {
  const { platform, audit } = deps;
  const now = deps.now ?? Date.now;
  const defer = deps.defer ?? ((fn: () => void) => { setImmediate(fn); });
  const ws = platform.workspaceId;
  const pumping = new Set<string>();
  const settled = new Map<string, Array<() => void>>();
  let stopped = false;

  const runRow = (id: string) => platform.get<RunRow>("SELECT * FROM workflow_runs WHERE workspace_id = ? AND id = ?", ws, id);
  /** A child row is reached only through its run, which must be this workspace's (SPEC-P6 S6-4). */
  const OWN_RUN = "SELECT id FROM workflow_runs WHERE workspace_id = ? AND id = ?";
  /** An INSERT of a child row that found no run of this workspace inserted nothing: it fails as the foreign key did. */
  const inserted = (result: { changes: number | bigint }) => {
    if (!Number(result.changes)) throw new Error("FOREIGN KEY constraint failed");
  };
  const stepRows = (runId: string) => platform.all<StepRow>(
    "SELECT s.* FROM workflow_steps s JOIN workflow_runs r ON r.id = s.run_id WHERE r.workspace_id = ? AND s.run_id = ? ORDER BY s.position", ws, runId);
  const checkpoint = (runId: string, stepId: string | null, state: string, detail = "") =>
    inserted(platform.run("INSERT INTO workflow_checkpoints (run_id, step_id, state, detail, at) SELECT id, ?, ?, ?, ? FROM workflow_runs WHERE workspace_id = ? AND id = ?",
      stepId, state, scrubHeldSecrets(detail).slice(0, 300), now(), ws, runId));
  const release = (runId: string) => {
    for (const resolve of settled.get(runId) ?? []) resolve();
    settled.delete(runId);
  };
  const setRun = (runId: string, status: RunStatus, error: string | null = null) => {
    platform.run("UPDATE workflow_runs SET status = ?, error = ?, updated_at = ? WHERE workspace_id = ? AND id = ?", status, error, now(), ws, runId);
    checkpoint(runId, null, `run.${status}`, error ?? "");
    deps.changed?.(runId);
    if (status === "completed" || status === "failed" || status === "cancelled") release(runId);
  };
  const setStep = (runId: string, stepId: string, fields: Partial<Pick<StepRow, "status" | "lease_until" | "finding_id" | "action_id" | "error">>) => {
    const entries = Object.entries(fields);
    platform.run(`UPDATE workflow_steps SET ${entries.map(([key]) => `${key} = ?`).join(", ")}, updated_at = ? WHERE run_id IN (${OWN_RUN}) AND step_id = ?`,
      ...entries.map(([, value]) => value as string | number | null), now(), ws, runId, stepId);
  };

  /** Whether a step was ended while its work was awaited: its run went with a deleted bot, or its own agent did. */
  const gone = ({ run_id, step_id }: StepRow) => {
    const row = platform.get<{ error: string | null }>(
      "SELECT s.error FROM workflow_steps s JOIN workflow_runs r ON r.id = s.run_id WHERE r.workspace_id = ? AND s.run_id = ? AND s.step_id = ?", ws, run_id, step_id);
    return !row || row.error === AGENT_DELETED;
  };

  function view(run: RunRow): WorkflowRunView {
    return {
      id: run.id, orchestratorId: run.orchestrator_bot_id, requestedBy: run.requested_by, goal: run.goal, status: run.status,
      pinned: JSON.parse(run.pinned_json) as Record<string, number>, createdAt: run.created_at, updatedAt: run.updated_at, error: run.error,
      steps: stepRows(run.id).map((step) => ({
        id: step.step_id, agentId: step.agent_bot_id, kind: step.kind, dependsOn: JSON.parse(step.depends_json) as string[], status: step.status,
        attempts: step.attempts, error: step.error, findingId: step.finding_id, actionId: step.action_id,
      })),
    };
  }

  function storeFinding(run: RunRow, step: StepRow, finding: StepFinding): string {
    const id = `fnd_${randomUUID()}`;
    const consumers = new Set([run.orchestrator_bot_id, ...stepRows(run.id)
      .filter(({ depends_json }) => (JSON.parse(depends_json) as string[]).includes(step.step_id)).map(({ agent_bot_id }) => agent_bot_id)]);
    platform.run(`INSERT INTO task_findings (id, workspace_id, run_id, step_id, producer_bot_id, finding_type, result_json, evidence_json, classification,
      source_spaces_json, consumers_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, ws, run.id, step.step_id, step.agent_bot_id, finding.findingType, JSON.stringify(finding.result), JSON.stringify(finding.evidence),
    finding.classification, JSON.stringify(finding.sourceSpaces), JSON.stringify([...consumers]), now(), now() + FINDING_TTL_MS);
    return id;
  }

  /** The step runs under its agent's pinned configuration and the requester's current grants, never more. */
  function stepGrants(run: RunRow, step: StepRow): Grants {
    const principal = JSON.parse(run.principal_json) as Principal;
    const pinned = JSON.parse(run.pinned_json) as Record<string, number>;
    const orchestrator = deps.authorizer.grantsFor(principal, run.orchestrator_bot_id, pinned[run.orchestrator_bot_id]);
    if (!orchestrator?.delegates.includes(step.agent_bot_id)) throw new PlatformError(403, "The orchestrator may no longer delegate to this agent for this person.");
    const grants = deps.authorizer.grantsFor(principal, step.agent_bot_id, pinned[step.agent_bot_id]);
    if (!grants) throw new PlatformError(403, "This person may no longer use this agent.");
    const problem = stepAllowed(step.kind, grants, JSON.parse(step.input_json) as Record<string, unknown>);
    if (problem) throw new PlatformError(403, `The agent ${problem}.`);
    return grants;
  }

  async function executeStep(run: RunRow, step: StepRow) {
    const leased = platform.run(`UPDATE workflow_steps SET status = 'running', attempts = attempts + 1, lease_until = ?, updated_at = ? WHERE run_id IN (${OWN_RUN}) AND step_id = ? AND status = 'pending'`,
      now() + LEASE_MS, now(), ws, run.id, step.step_id);
    if (!Number(leased.changes)) return;
    checkpoint(run.id, step.step_id, "step.running", `attempt ${step.attempts + 1}`);
    const principal = JSON.parse(run.principal_json) as Principal;
    try {
      const grants = stepGrants(run, step);
      const outcome = await deps.executors[step.kind]({
        principal, runId: run.id, stepId: step.step_id, agentId: step.agent_bot_id, input: JSON.parse(step.input_json) as Record<string, unknown>, grants,
      });
      if (stopped || gone(step)) return;
      if ("waitingForAction" in outcome) {
        setStep(run.id, step.step_id, { status: "waiting_approval", action_id: outcome.waitingForAction, lease_until: null });
        checkpoint(run.id, step.step_id, "step.waiting_approval", outcome.waitingForAction);
        return;
      }
      const findingId = storeFinding(run, step, outcome);
      setStep(run.id, step.step_id, { status: "completed", finding_id: findingId, lease_until: null, error: null });
      checkpoint(run.id, step.step_id, "step.completed", findingId);
      audit.record({ actor: principal, action: "workflow.step", targetKind: "workflow_run", targetId: run.id, outcome: "allowed", detail: { step: step.step_id, agent: step.agent_bot_id, kind: step.kind } });
    } catch (error) {
      if (stopped || gone(step)) return;
      const message = error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 300) : "The step failed.";
      const permanent = error instanceof PlatformError && PERMANENT.has(error.status);
      const attempts = step.attempts + 1;
      if (!permanent && attempts < MAX_ATTEMPTS) {
        setStep(run.id, step.step_id, { status: "pending", lease_until: null, error: message });
        checkpoint(run.id, step.step_id, "step.retry", message);
        return;
      }
      setStep(run.id, step.step_id, { status: "failed", lease_until: null, error: message });
      checkpoint(run.id, step.step_id, "step.failed", message);
      audit.record({ actor: principal, action: "workflow.step", targetKind: "workflow_run", targetId: run.id, outcome: permanent ? "denied" : "error", detail: { step: step.step_id, agent: step.agent_bot_id, kind: step.kind, error: message } });
    } finally {
      deps.changed?.(run.id);
    }
  }

  async function pump(runId: string): Promise<void> {
    if (pumping.has(runId) || stopped) return;
    pumping.add(runId);
    try {
      for (;;) {
        const run = runRow(runId);
        if (!run || run.status !== "running") return;
        const steps = stepRows(runId);
        const status = new Map(steps.map(({ step_id, status: value }) => [step_id, value]));
        for (const step of steps) {
          const blocked = (JSON.parse(step.depends_json) as string[]).some((id) => status.get(id) === "failed" || status.get(id) === "skipped");
          if (step.status === "pending" && blocked) {
            setStep(runId, step.step_id, { status: "skipped", error: "A step it depends on did not complete." });
            checkpoint(runId, step.step_id, "step.skipped");
            status.set(step.step_id, "skipped");
          }
        }
        const ready = steps.filter((step) => status.get(step.step_id) === "pending" &&
          (JSON.parse(step.depends_json) as string[]).every((id) => status.get(id) === "completed"));
        if (!ready.length) {
          const values = [...status.values()];
          if (values.includes("running")) return;
          if (values.includes("waiting_approval")) { setRun(runId, "waiting_approval"); return; }
          if (values.includes("pending")) return;
          const failed = steps.filter(({ step_id }) => status.get(step_id) === "failed");
          setRun(runId, failed.length ? "failed" : "completed", failed.length ? `${failed.length} step(s) failed: ${failed.map(({ step_id }) => step_id).join(", ")}` : null);
          audit.record({ actor: run.requested_by, action: "workflow.finish", targetKind: "workflow_run", targetId: runId, outcome: failed.length ? "error" : "allowed", detail: { steps: steps.length, failed: failed.length } });
          return;
        }
        await Promise.all(ready.slice(0, 3).map((step) => executeStep(run, step)));
        if (stopped) return;
      }
    } finally {
      pumping.delete(runId);
    }
  }

  const schedule = (runId: string) => defer(() => { void pump(runId); });

  async function finishAction(step: StepRow, run: RunRow) {
    const action = deps.actions.get(step.action_id!);
    if (!action) return;
    let outcome: { status: string; result: unknown };
    if (action.status === "rejected") outcome = { status: "rejected", result: null };
    else if (action.status === "awaiting_approval") return;
    else {
      try {
        outcome = await deps.actions.execute(action.id);
      } catch (error) {
        if (gone(step)) return;
        checkpoint(run.id, step.step_id, "action.retry", error instanceof Error ? error.message : "");
        defer(() => { void finishAction(step, run); });
        return;
      }
    }
    if (stopped || gone(step)) return;
    const findingId = storeFinding(run, step, {
      findingType: "action_result", result: { action: action.id, status: outcome.status, result: outcome.result }, evidence: [{ kind: "action", id: action.id }],
      classification: "internal", sourceSpaces: [],
    });
    setStep(run.id, step.step_id, { status: outcome.status === "failed" ? "failed" : "completed", finding_id: findingId, error: outcome.status === "failed" ? "The action failed." : null });
    checkpoint(run.id, step.step_id, `action.${outcome.status}`, action.id);
    platform.run("UPDATE workflow_runs SET status = 'running', updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'waiting_approval'", now(), ws, run.id);
    schedule(run.id);
  }

  return {
    /** A SQL step the store's writer has leased (it is running), read now and writing nothing: who it runs for, its
     * agent, its stored input and the grants `executeStep` would compute for it, or why it may not run. `witnessed`:
     * who the run is for, its orchestrator and its pins as this server saw it start, read instead of the store's. */
    runningSqlStep(runId: string, stepId: string, witnessed?: { principal: Principal; orchestrator: string; pinned: Record<string, number> }):
      { principal: Principal; agentId: string; input: Record<string, unknown>; grants: Grants } | { refused: string } {
      const stored = runRow(runId);
      const run = stored && witnessed
        ? { ...stored, principal_json: JSON.stringify(witnessed.principal), orchestrator_bot_id: witnessed.orchestrator, pinned_json: JSON.stringify(witnessed.pinned) }
        : stored;
      const step = run ? stepRows(run.id).find(({ step_id }) => step_id === stepId) : undefined;
      if (!run || !step || run.status !== "running" || step.status !== "running" || step.kind !== "sql_query") return { refused: "No such running SQL step." };
      try {
        return { principal: JSON.parse(run.principal_json) as Principal, agentId: step.agent_bot_id, input: JSON.parse(step.input_json) as Record<string, unknown>, grants: stepGrants(run, step) };
      } catch (error) {
        return { refused: error instanceof Error ? error.message : "This step may not run." };
      }
    },
    view: (runId: string) => { const run = runRow(runId); return run ? view(run) : null; },
    principalOf: (runId: string) => { const run = runRow(runId); return run ? JSON.parse(run.principal_json) as Principal : null; },
    list(filter: { requestedBy?: string; limit?: number } = {}): WorkflowRunView[] {
      return platform.all<RunRow>(`SELECT * FROM workflow_runs WHERE workspace_id = ?${filter.requestedBy ? " AND requested_by = ?" : ""} ORDER BY created_at DESC LIMIT ?`,
        ws, ...(filter.requestedBy ? [filter.requestedBy] : []), Math.min(filter.limit ?? 50, 200)).map(view);
    },
    checkpoints(runId: string) {
      return platform.all<{ seq: number; step_id: string | null; state: string; detail: string; at: number }>("SELECT seq, step_id, state, detail, at FROM workflow_checkpoints WHERE run_id IN (SELECT id FROM workflow_runs WHERE workspace_id = ? AND id = ?) ORDER BY seq", ws, runId);
    },
    start(principal: Principal, orchestratorId: string, input: unknown): WorkflowRunView {
      const parsed = workflowInput.safeParse(input);
      if (!parsed.success) throw new PlatformError(400, START_WORKFLOW_SHAPE);
      const refuse = (reason: string): never => {
        audit.record({ actor: principal, action: "workflow.start", targetKind: "bot", targetId: orchestratorId, outcome: "denied", detail: { reason } });
        throw new PlatformError(403, reason);
      };
      const orchestrator = deps.authorizer.grantsFor(principal, orchestratorId);
      if (!orchestrator) refuse("This person may not use this orchestrator.");
      if (!orchestrator!.delegates.length) refuse("This orchestrator may not delegate for this person.");
      const steps = parsed.data.steps;
      const ids = new Set(steps.map(({ id }) => id));
      if (ids.size !== steps.length) throw new PlatformError(400, "Give every step its own id.");
      const pinned: Record<string, number> = { [orchestratorId]: orchestrator!.version };
      for (const step of steps) {
        if (!orchestrator!.delegates.includes(step.agent_id)) refuse(`The orchestrator may not delegate to ${step.agent_id} for this person.`);
        const grants = deps.authorizer.grantsFor(principal, step.agent_id);
        if (!grants) refuse(`This person may not use ${step.agent_id}.`);
        const problem = stepAllowed(step.kind, grants!, step.input);
        if (problem) refuse(`${step.agent_id} ${problem}.`);
        pinned[step.agent_id] = grants!.version;
        for (const dependency of step.depends_on) if (!ids.has(dependency)) throw new PlatformError(400, `Step ${step.id} depends on an unknown step ${dependency}.`);
      }
      const visiting = new Set<string>();
      const done = new Set<string>();
      const byId = new Map(steps.map((step) => [step.id, step]));
      const visit = (id: string): void => {
        if (done.has(id)) return;
        if (visiting.has(id)) throw new PlatformError(400, "The steps depend on each other in a cycle.");
        visiting.add(id);
        for (const dependency of byId.get(id)!.depends_on) visit(dependency);
        visiting.delete(id);
        done.add(id);
      };
      for (const step of steps) visit(step.id);
      const runId = `run_${randomUUID()}`;
      const at = now();
      platform.transaction(() => {
        platform.run(`INSERT INTO workflow_runs (id, workspace_id, orchestrator_bot_id, requested_by, principal_json, goal, pinned_json, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`, runId, ws, orchestratorId, principalLabel(principal), JSON.stringify(principal), parsed.data.goal, JSON.stringify(pinned), at, at);
        steps.forEach((step, position) => inserted(platform.run(`INSERT INTO workflow_steps (run_id, step_id, position, agent_bot_id, kind, input_json, depends_json, status, updated_at)
          SELECT id, ?, ?, ?, ?, ?, ?, 'pending', ? FROM workflow_runs WHERE workspace_id = ? AND id = ?`,
        step.id, position, step.agent_id, step.kind, JSON.stringify(step.input), JSON.stringify(step.depends_on), at, ws, runId)));
        checkpoint(runId, null, "run.started", `${steps.length} steps`);
      });
      audit.record({ actor: principal, action: "workflow.start", targetKind: "workflow_run", targetId: runId, outcome: "allowed", detail: { orchestrator: orchestratorId, steps: steps.length, pinned } });
      schedule(runId);
      return view(runRow(runId)!);
    },
    /** Resolves when the run completes, fails or is cancelled. */
    settled(runId: string): Promise<void> {
      const run = runRow(runId);
      if (!run || ["completed", "failed", "cancelled"].includes(run.status)) return Promise.resolve();
      return new Promise((resolve) => { settled.set(runId, [...(settled.get(runId) ?? []), resolve]); });
    },
    /** Findings this consumer may read for the run's requester, each still within the requester's grants. */
    findings(principal: Principal, consumerBotId: string, runId: string): FindingView[] {
      const run = runRow(runId);
      if (!run || (JSON.parse(run.principal_json) as Principal).id !== principal.id) {
        audit.record({ actor: principal, action: "findings.read", targetKind: "workflow_run", targetId: runId, outcome: "denied" });
        throw new PlatformError(404, "No such run for this person.");
      }
      const rows = platform.all<FindingRow>("SELECT * FROM task_findings WHERE workspace_id = ? AND run_id = ? AND expires_at > ? ORDER BY created_at, rowid", ws, runId, now());
      const visible = rows.filter((row) => (JSON.parse(row.consumers_json) as string[]).includes(consumerBotId) &&
        (JSON.parse(row.source_spaces_json) as string[]).every((space) => deps.spaceReadable(space, principal)));
      audit.record({ actor: principal, action: "findings.read", targetKind: "workflow_run", targetId: runId, outcome: "allowed", detail: { consumer: consumerBotId, findings: visible.length, withheld: rows.length - visible.length } });
      return visible.map((row) => ({
        // findings_publish cuts a type to 60 characters: no held value's first part is shown there (DECISIONS 108).
        id: row.id, stepId: row.step_id, producer: row.producer_bot_id, type: readCut(row.finding_type, 60), result: JSON.parse(row.result_json) as unknown,
        evidence: JSON.parse(row.evidence_json) as unknown[], classification: row.classification, createdAt: row.created_at,
      }));
    },
    /** A bot of the run publishes a finding for the run's other participants. */
    publishFinding(principal: Principal, producerBotId: string, runId: string, finding: StepFinding): string {
      const run = runRow(runId);
      const pinned = run ? JSON.parse(run.pinned_json) as Record<string, number> : {};
      if (!run || (JSON.parse(run.principal_json) as Principal).id !== principal.id || pinned[producerBotId] === undefined) {
        audit.record({ actor: principal, action: "findings.publish", targetKind: "workflow_run", targetId: runId, outcome: "denied", detail: { producer: producerBotId } });
        throw new PlatformError(403, "Only an agent taking part in this person's run can publish to it.");
      }
      const id = `fnd_${randomUUID()}`;
      platform.run(`INSERT INTO task_findings (id, workspace_id, run_id, step_id, producer_bot_id, finding_type, result_json, evidence_json, classification,
        source_spaces_json, consumers_json, created_at, expires_at) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, ws, runId, producerBotId, finding.findingType, JSON.stringify(finding.result), JSON.stringify(finding.evidence), finding.classification,
      JSON.stringify(finding.sourceSpaces), JSON.stringify(Object.keys(pinned)), now(), now() + FINDING_TTL_MS);
      audit.record({ actor: principal, action: "findings.publish", targetKind: "workflow_run", targetId: runId, outcome: "allowed", detail: { producer: producerBotId, classification: finding.classification } });
      return id;
    },
    cancel(principal: Principal, runId: string) {
      const run = runRow(runId);
      if (!run) throw new PlatformError(404, "No such run.");
      if (!principal.admin && (JSON.parse(run.principal_json) as Principal).id !== principal.id) throw new PlatformError(403, "Only the person who started the run, or an administrator, can stop it.");
      if (["completed", "failed", "cancelled"].includes(run.status)) return;
      platform.run(`UPDATE workflow_steps SET status = 'skipped', updated_at = ? WHERE run_id IN (${OWN_RUN}) AND status IN ('pending', 'waiting_approval')`, now(), ws, runId);
      setRun(runId, "cancelled");
      audit.record({ actor: principal, action: "workflow.cancel", targetKind: "workflow_run", targetId: runId, outcome: "allowed" });
    },
    /** A deleted bot: the runs it orchestrated go, and the findings it made anywhere. Its steps in other runs fail, and
     * no action of its, or of a run that went, is sent from now on; the receipts stay. */
    forgetBot(botId: string) {
      const own = "SELECT id FROM workflow_runs WHERE workspace_id = ? AND orchestrator_bot_id = ?";
      platform.run(`UPDATE action_receipts SET status = 'failed', result_json = ?, updated_at = ?
        WHERE workspace_id = ? AND status IN ('awaiting_approval', 'approved', 'executing') AND (bot_id = ? OR run_id IN (${own}))`,
      JSON.stringify({ error: AGENT_DELETED }), now(), ws, botId, ws, botId);
      platform.run("DELETE FROM task_findings WHERE workspace_id = ? AND producer_bot_id = ?", ws, botId);
      for (const { id } of platform.all<{ id: string }>(own, ws, botId)) {
        platform.run("DELETE FROM task_findings WHERE workspace_id = ? AND run_id = ?", ws, id);
        for (const table of ["workflow_checkpoints", "workflow_steps"]) platform.run(`DELETE FROM ${table} WHERE run_id IN (${OWN_RUN})`, ws, id);
        platform.run("DELETE FROM workflow_runs WHERE workspace_id = ? AND id = ?", ws, id);
        release(id);
        deps.changed?.(id);
      }
      for (const step of platform.all<StepRow>(`SELECT s.* FROM workflow_steps s JOIN workflow_runs r ON r.id = s.run_id
        WHERE r.workspace_id = ? AND r.status IN ('running', 'waiting_approval') AND s.agent_bot_id = ? AND s.status IN ('pending', 'running', 'waiting_approval')`, ws, botId)) {
        setStep(step.run_id, step.step_id, { status: "failed", lease_until: null, error: AGENT_DELETED });
        checkpoint(step.run_id, step.step_id, "step.failed", AGENT_DELETED);
        platform.run("UPDATE workflow_runs SET status = 'running', updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'waiting_approval'", now(), ws, step.run_id);
        schedule(step.run_id);
      }
    },
    /** After a person decided an action a step waits on. */
    actionDecided(actionId: string) {
      const step = platform.get<StepRow>(
        "SELECT s.* FROM workflow_steps s JOIN workflow_runs r ON r.id = s.run_id WHERE r.workspace_id = ? AND s.action_id = ? AND s.status = 'waiting_approval'", ws, actionId);
      const run = step && runRow(step.run_id);
      if (!step || !run) return;
      defer(() => { void finishAction(step, run); });
    },
    /** After a restart: leases die with the process, so running steps run again; approved actions finish exactly once. */
    resume(): number {
      const runs = platform.all<RunRow>("SELECT * FROM workflow_runs WHERE workspace_id = ? AND status IN ('running', 'waiting_approval')", ws);
      for (const run of runs) {
        const reset = platform.run(`UPDATE workflow_steps SET status = 'pending', lease_until = NULL, updated_at = ? WHERE run_id IN (${OWN_RUN}) AND status = 'running'`, now(), ws, run.id);
        if (Number(reset.changes)) checkpoint(run.id, null, "run.resumed", `${Number(reset.changes)} step(s) restarted`);
        for (const step of stepRows(run.id).filter(({ status, action_id }) => status === "waiting_approval" && action_id)) {
          const action = deps.actions.get(step.action_id!);
          if (action && action.status !== "awaiting_approval") defer(() => { void finishAction(step, run); });
        }
        if (run.status === "running") schedule(run.id);
      }
      return runs.length;
    },
    stop() { stopped = true; },
  };
}
