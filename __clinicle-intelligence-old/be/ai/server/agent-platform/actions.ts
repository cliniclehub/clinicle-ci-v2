import { createHash, createHmac, randomUUID } from "node:crypto";

import { ACTION_HELD_FIELDS, type ActionHeldField, type ActionView, type TaskTool } from "../../shared/agent-platform.ts";
import { readCut, scrubHeldSecrets } from "../../shared/redact.ts";
import { heldInPreparedTexts } from "../knowledge-base/held-cuts.ts";
import { heldBehindEscapes } from "./analytics/ollama.ts";
import type { Audit } from "./audit.ts";
import type { PlatformDb } from "./db.ts";
import { PlatformError, principalLabel, type Principal } from "./principal.ts";
import { taskToolInput } from "./schemas.ts";
import { toolSecretOwner } from "./secret-owner.ts";
import { onlySpacesAndQuotes } from "../../shared/vault.ts";
import { userError } from "../user-errors.ts";
import type { SecretKeeper } from "./sql-connectors.ts";

interface ToolRow { id: string; name: string; description: string; kind: TaskTool["kind"]; config_json: string; disabled_at: number | null }
interface ReceiptRow {
  id: string; run_id: string | null; step_id: string | null; bot_id: string; tool_id: string; status: ActionView["status"]; summary: string;
  request_json: string; result_json: string | null; requested_by: string; principal_json: string; decided_by: string | null; attempts: number; created_at: number;
}

export interface ActionRequest {
  title: string;
  detail: string;
  payload?: Record<string, unknown>;
}

const MAX_PAYLOAD = 16_000;

/** Webhooks must be https, except a loopback address used for local testing. */
export function webhookUrlProblem(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return "Use a full https:// URL."; }
  if (url.username || url.password) return "Do not put credentials in the URL; add a signing secret instead.";
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return "Use an https:// URL.";
  return null;
}

/** The part of a webhook call each refusal names, with its verb, in the English the action keeps. */
const REFUSED_PARTS: Record<ActionHeldField, string> = {
  title: "action's title contains", detail: "action's details contain", data: "action's data contains", tool: "task tool's name contains",
  requester: "requester's name contains", id: "action's id contains", request: "action's request contains",
};

/** An action not sent because a part of it holds a saved secret: final, and never naming the value. */
class HeldActionRefusal extends PlatformError {
  readonly heldField: ActionHeldField;
  constructor(heldField: ActionHeldField) {
    super(409, `Not sent: the ${REFUSED_PARTS[heldField]} a saved password or other secret.`);
    this.heldField = heldField;
  }
}

/** Whether a text holds a saved secret: as the scrubbers match it or in another layout (heldInPreparedTexts), as it
 * is or with its JSON escapes read, however many times over (so every string and key of a JSON text is read too). */
function holdsSaved(text: string): boolean {
  const written = (plain: string) => scrubHeldSecrets(plain) !== plain || heldInPreparedTexts([plain]).size > 0;
  return written(text) || heldBehindEscapes(text, written);
}

export type Actions = ReturnType<typeof createActions>;

/** `created`: a task tool was made (not edited); the host registers it as an API tool checked by role (SPEC-P34 S34-2). */
export function createActions(deps: { platform: PlatformDb; audit: Audit; secrets: SecretKeeper; fetch?: typeof fetch; now?: () => number; created?: (tool: { id: string; name: string }) => void }) {
  const { platform, audit } = deps;
  const now = deps.now ?? Date.now;
  const send = deps.fetch ?? fetch;
  const ws = platform.workspaceId;

  const toolRow = (id: string) => platform.get<ToolRow>("SELECT * FROM task_tools WHERE workspace_id = ? AND id = ?", ws, id);
  const toolView = (row: ToolRow): TaskTool => {
    const config = JSON.parse(row.config_json) as { url?: string; secretRef?: string };
    return {
      id: row.id, name: row.name, description: row.description, kind: row.kind, ...(config.url ? { url: config.url } : {}),
      hasSigningSecret: Boolean(config.secretRef && deps.secrets.read(config.secretRef, toolSecretOwner({ id: row.id, url: config.url }))), disabled: row.disabled_at !== null,
    };
  };
  const receiptRow = (id: string) => platform.get<ReceiptRow>("SELECT * FROM action_receipts WHERE workspace_id = ? AND id = ?", ws, id);
  /** The part an action was refused for holding a saved secret, if it was: only such a failure's result names one. */
  const refusedFor = (row: ReceiptRow): ActionHeldField | undefined => {
    if (!row.result_json?.includes('"heldField":')) return undefined;
    const kept = (JSON.parse(row.result_json) as { heldField?: unknown } | null)?.heldField;
    return ACTION_HELD_FIELDS.find((field) => field === kept);
  };
  const receiptView = (row: ReceiptRow): ActionView => {
    const heldField = refusedFor(row);
    return {
      id: row.id, runId: row.run_id, stepId: row.step_id, toolId: row.tool_id, toolName: toolRow(row.tool_id)?.name ?? row.tool_id,
      // The title is cut to 200 characters as it is asked for: no held value's first part is shown where (DECISIONS 108).
      status: row.status, summary: readCut(row.summary, 200), requestedBy: row.requested_by, decidedBy: row.decided_by, createdAt: row.created_at,
      ...(heldField ? { heldField } : {}),
    };
  };
  const setStatus = (id: string, status: ActionView["status"], extra: { result?: unknown; decidedBy?: string } = {}) =>
    platform.run(`UPDATE action_receipts SET status = ?, updated_at = ?${extra.result !== undefined ? ", result_json = ?" : ""}${extra.decidedBy ? ", decided_by = ?" : ""} WHERE workspace_id = :ws AND id = ?`,
      status, now(), ...(extra.result !== undefined ? [JSON.stringify(extra.result)] : []), ...(extra.decidedBy ? [extra.decidedBy] : []), id);

  /** What an approval of this receipt is of: its tool, and a digest of the request and requester a webhook sends
   * (`deliver`'s body) and of the tool as it is (the name sent, its kind, and in `config_json` the address and signing
   * secret). Null unless both columns that say who asked agree, `principal_json`, which `decide` goes by, and
   * `requested_by`, which a webhook sends: nothing approves such a row. */
  const approvalTermsOf = (row: ReceiptRow, tool: ToolRow | undefined) => {
    const asker = JSON.parse(row.principal_json) as Principal | null;
    if (!asker || principalLabel(asker) !== row.requested_by) return null;
    const approved = [row.request_json, row.requested_by, tool?.name, tool?.kind, tool?.config_json];
    return { tool: row.tool_id, request: createHash("sha256").update(JSON.stringify(approved)).digest("base64url") };
  };

  async function perform(row: ReceiptRow): Promise<unknown> {
    const tool = toolRow(row.tool_id);
    if (!tool || tool.disabled_at !== null) throw new PlatformError(409, "This task tool was turned off.");
    const request = JSON.parse(row.request_json) as ActionRequest;
    if (tool.kind === "follow_up") {
      platform.run("INSERT OR IGNORE INTO follow_ups (id, workspace_id, title, detail, created_for, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)",
        row.id, ws, request.title, request.detail, row.requested_by, now());
      return { followUpId: row.id };
    }
    return deliver(row, tool, request);
  }

  /** The webhook call `perform` makes for a webhook tool: signed here with the tool's secret, which never leaves. */
  async function deliver(row: ReceiptRow, tool: ToolRow, request: ActionRequest): Promise<{ status: number }> {
    const config = JSON.parse(tool.config_json) as { url: string; secretRef?: string };
    const problem = webhookUrlProblem(config.url);
    if (problem) throw new PlatformError(409, problem);
    const sent = { id: row.id, tool: tool.name, title: request.title, detail: request.detail, payload: request.payload ?? {}, requestedBy: row.requested_by };
    const body = JSON.stringify(sent);
    const headers: Record<string, string> = { "content-type": "application/json", "idempotency-key": row.id };
    const secret = config.secretRef ? deps.secrets.read(config.secretRef, toolSecretOwner({ id: tool.id, url: config.url })) : null;
    if (secret) headers["x-clinicle-signature"] = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    // Security invariant: a saved secret an action holds is never sent. Checked with nothing awaited before the call, on
    // each part of the body as the body writes it (the id is also its idempotency key), then on the whole body, for a
    // value that runs across two parts. The address and the signature are the tool's own configuration, and not checked.
    const parts: Array<[ActionHeldField, unknown]> = [["title", sent.title], ["detail", sent.detail], ["data", sent.payload], ["tool", sent.tool], ["requester", sent.requestedBy], ["id", sent.id]];
    // A title or details `request` cut where a saved value's first part ends them holds that part (DECISIONS 108).
    const cutHeld = (field: ActionHeldField, value: unknown) => (field === "title" && readCut(value, 200) !== value) || (field === "detail" && readCut(value, 4000) !== value);
    const held = parts.find(([field, value]) => holdsSaved(JSON.stringify(value) ?? "") || cutHeld(field, value))?.[0] ?? (holdsSaved(body) ? "request" : undefined);
    if (held) throw new HeldActionRefusal(held);
    const response = await send(config.url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(15_000) });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`The webhook answered ${response.status}.`);
    return { status: response.status };
  }

  return {
    listTools: () => platform.all<ToolRow>("SELECT * FROM task_tools WHERE workspace_id = ? ORDER BY name", ws).map(toolView),
    tool: (id: string) => { const row = toolRow(id); return row ? toolView(row) : null; },
    /** The Vault reference a tool's signing secret is kept under now: never the secret. */
    secretRefOf: (id: string): string | null => { const row = toolRow(id); return row ? (JSON.parse(row.config_json) as { secretRef?: string }).secretRef ?? null : null; },
    /** Whether any task tool holds this Vault reference now. */
    secretHeld: (ref: string): boolean => Boolean(platform.get("SELECT 1 AS held FROM task_tools WHERE workspace_id = ? AND json_extract(config_json, '$.secretRef') = ?", ws, ref)),
    saveTool(input: unknown, actor: Principal, id?: string): TaskTool {
      const parsed = taskToolInput.safeParse(input);
      if (!parsed.success) throw new PlatformError(400, parsed.error.issues[0]?.message ?? "Check the task tool.");
      if (parsed.data.url) { const problem = webhookUrlProblem(parsed.data.url); if (problem) throw new PlatformError(400, problem); }
      if (parsed.data.signingSecret && onlySpacesAndQuotes(parsed.data.signingSecret)) {
        const { error, errorKey } = userError("serverError.vault.onlySpacesAndQuotes");
        throw Object.assign(new PlatformError(400, error), { errorKey });
      }
      const existing = id ? toolRow(id) : undefined;
      if (id && !existing) throw new PlatformError(404, "No such task tool.");
      const toolId = id ?? `tool_${randomUUID().slice(0, 12)}`;
      const previous = existing ? JSON.parse(existing.config_json) as { secretRef?: string } : {};
      const secretRef = parsed.data.signingSecret ? deps.secrets.save(`Task tool: ${parsed.data.name} (${toolId})`, parsed.data.signingSecret) : previous.secretRef;
      const config = JSON.stringify({ ...(parsed.data.url ? { url: parsed.data.url } : {}), ...(secretRef ? { secretRef } : {}) });
      const at = now();
      if (existing) {
        platform.run("UPDATE task_tools SET name = ?, description = ?, kind = ?, config_json = ?, updated_at = ? WHERE workspace_id = :ws AND id = ?", parsed.data.name, parsed.data.description, parsed.data.kind, config, at, toolId);
      } else {
        platform.run("INSERT INTO task_tools (id, workspace_id, name, description, kind, config_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          toolId, ws, parsed.data.name, parsed.data.description, parsed.data.kind, config, principalLabel(actor), at, at);
      }
      audit.record({ actor, action: "tool.save", targetKind: "task_tool", targetId: toolId, outcome: "allowed", detail: { kind: parsed.data.kind } });
      if (!existing) deps.created?.({ id: toolId, name: parsed.data.name });
      return toolView(toolRow(toolId)!);
    },
    setToolDisabled(id: string, disabled: boolean, actor: Principal) {
      const changed = platform.run("UPDATE task_tools SET disabled_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?", disabled ? now() : null, now(), ws, id);
      if (!Number(changed.changes)) throw new PlatformError(404, "No such task tool.");
      audit.record({ actor, action: disabled ? "tool.disable" : "tool.enable", targetKind: "task_tool", targetId: id, outcome: "allowed" });
    },
    /** An action waits for a person; the same run step always maps to the same receipt. */
    request(principal: Principal, botId: string, toolId: string, input: ActionRequest, origin?: { runId: string; stepId: string }): ActionView {
      const tool = toolRow(toolId);
      if (!tool || tool.disabled_at !== null) throw new PlatformError(403, "This task tool is not available.");
      if (principal.kind === "system") throw new PlatformError(403, "An action needs a person to approve it, and this request acts for nobody.");
      const request = { title: String(input.title ?? "").trim().slice(0, 200), detail: String(input.detail ?? "").trim().slice(0, 4000), ...(input.payload ? { payload: input.payload } : {}) };
      if (!request.title) throw new PlatformError(400, "Give the action a title.");
      if (JSON.stringify(request).length > MAX_PAYLOAD) throw new PlatformError(400, "The action is too large.");
      if (origin) {
        const existing = platform.get<ReceiptRow>("SELECT * FROM action_receipts WHERE workspace_id = :ws AND run_id = ? AND step_id = ?", origin.runId, origin.stepId);
        if (existing) return receiptView(existing);
      }
      const id = `act_${randomUUID()}`;
      const at = now();
      platform.run(`INSERT INTO action_receipts (id, workspace_id, run_id, step_id, bot_id, tool_id, status, summary, request_json, requested_by, principal_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'awaiting_approval', ?, ?, ?, ?, ?, ?)`, id, ws, origin?.runId ?? null, origin?.stepId ?? null, botId, toolId,
      request.title, JSON.stringify(request), principalLabel(principal), JSON.stringify(principal), at, at);
      audit.record({ actor: principal, action: "action.request", targetKind: "action", targetId: id, outcome: "allowed", detail: { tool: toolId, bot: botId, run: origin?.runId ?? null } });
      return receiptView(receiptRow(id)!);
    },
    get: (id: string) => { const row = receiptRow(id); return row ? receiptView(row) : null; },
    /** What a person approves of an action as it is now; null when there is none, or nothing may approve it. */
    approvalTerms: (id: string) => { const row = receiptRow(id); return row ? approvalTermsOf(row, toolRow(row.tool_id)) : null; },
    /** An action as a decision on it is checked, all from one read of its row: who decided it, who it says asked, and
     * what an approval of it is of. */
    asDecided: (id: string) => {
      const row = receiptRow(id);
      return row ? {
        decidedBy: row.decided_by, requestedBy: row.requested_by, requesterId: (JSON.parse(row.principal_json) as Principal | null)?.id,
        terms: approvalTermsOf(row, toolRow(row.tool_id)),
      } : null;
    },
    principalOf: (id: string) => { const row = receiptRow(id); return row ? JSON.parse(row.principal_json) as Principal : null; },
    list(filter: { status?: ActionView["status"]; requestedBy?: string } = {}): ActionView[] {
      return platform.all<ReceiptRow>(`SELECT * FROM action_receipts WHERE workspace_id = ?${filter.status ? " AND status = ?" : ""}${filter.requestedBy ? " AND requested_by = ?" : ""} ORDER BY created_at DESC LIMIT 200`,
        ws, ...(filter.status ? [filter.status] : []), ...(filter.requestedBy ? [filter.requestedBy] : [])).map(receiptView);
    },
    /** The person the action was requested for, or an administrator. */
    decide(id: string, decider: Principal, approve: boolean): ActionView {
      const row = receiptRow(id);
      if (!row) throw new PlatformError(404, "No such action.");
      const requester = JSON.parse(row.principal_json) as Principal;
      if (!decider.admin && requester.id !== decider.id) {
        audit.record({ actor: decider, action: "action.decide", targetKind: "action", targetId: id, outcome: "denied" });
        throw new PlatformError(403, "Only the person who asked, or an administrator, can decide this action.");
      }
      if (row.status !== "awaiting_approval") throw new PlatformError(409, "This action was already decided.");
      setStatus(id, approve ? "approved" : "rejected", { decidedBy: principalLabel(decider) });
      audit.record({ actor: decider, action: approve ? "action.approve" : "action.reject", targetKind: "action", targetId: id, outcome: "allowed" });
      return receiptView(receiptRow(id)!);
    },
    /** Exactly once: a done receipt returns its stored result, and a crash mid-call resends under the same idempotency key. */
    async execute(id: string): Promise<{ status: ActionView["status"]; result: unknown }> {
      const row = receiptRow(id);
      if (!row) throw new PlatformError(404, "No such action.");
      if (row.status === "done" || row.status === "failed" || row.status === "rejected") {
        return { status: row.status, result: row.result_json ? JSON.parse(row.result_json) : null };
      }
      if (row.status === "awaiting_approval") throw new PlatformError(409, "This action is waiting for approval.");
      platform.run("UPDATE action_receipts SET status = 'executing', attempts = attempts + 1, updated_at = ? WHERE workspace_id = :ws AND id = ?", now(), id);
      try {
        const result = await perform(row);
        setStatus(id, "done", { result });
        audit.record({ actor: row.requested_by, action: "action.execute", targetKind: "action", targetId: id, outcome: "allowed", detail: { tool: row.tool_id, attempt: row.attempts + 1 } });
        return { status: "done", result };
      } catch (error) {
        const message = error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 300) : "The action failed.";
        // Refused for a held secret: failed at once, so it is never tried again, also once the value is let go.
        const held = error instanceof HeldActionRefusal ? { heldField: error.heldField } : null;
        if (held || row.attempts + 1 >= 3) {
          const result = { error: message, ...held };
          setStatus(id, "failed", { result });
          audit.record({ actor: row.requested_by, action: "action.execute", targetKind: "action", targetId: id, outcome: held ? "denied" : "error", detail: { tool: row.tool_id, ...result } });
          return { status: "failed", result };
        }
        // Only while it is still this attempt's: one ended meanwhile (its bot was deleted) is not approved again.
        platform.run("UPDATE action_receipts SET status = 'approved', updated_at = ? WHERE workspace_id = :ws AND id = ? AND status = 'executing'", now(), id);
        throw error;
      }
    },
    /** The one call `execute` makes outside this store for a webhook action the store's writer marked executing, writing
     * nothing: its status, or the message `execute` keeps for a failed attempt (and, refused for a held secret, the part
     * that held it). */
    async deliverExecuting(id: string, approved?: { tool: string; request: string }): Promise<{ status: number } | { error: string; heldField?: ActionHeldField }> {
      const row = receiptRow(id);
      if (!row) return { error: "No such action." };
      if (row.status !== "executing") return { error: "This action is not being executed." };
      // The rows read here are the ones sent: what the store's writer changed after the approval is never sent (C).
      const tool = toolRow(row.tool_id);
      if (approved) {
        const terms = approvalTermsOf(row, tool);
        if (terms?.tool !== approved.tool || terms.request !== approved.request) return { error: "This action is not the one that was approved." };
      }
      try {
        if (!tool || tool.disabled_at !== null) throw new PlatformError(409, "This task tool was turned off.");
        if (tool.kind !== "webhook") throw new PlatformError(409, "This task tool calls no webhook.");
        // A tool that names a signing secret this server does not hold for it as it is now: never called unsigned.
        const config = JSON.parse(tool.config_json) as { url?: string; secretRef?: string };
        if (config.secretRef && !deps.secrets.read(config.secretRef, toolSecretOwner({ id: tool.id, url: config.url }))) {
          throw new PlatformError(409, "This task tool's signing secret was not kept for it as it is now.");
        }
        return await deliver(row, tool, JSON.parse(row.request_json) as ActionRequest);
      } catch (error) {
        return { error: error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 300) : "The action failed.", ...(error instanceof HeldActionRefusal ? { heldField: error.heldField } : {}) };
      }
    },
    /** Approved or interrupted actions to finish after a restart. */
    pending(): string[] {
      return platform.all<{ id: string }>("SELECT id FROM action_receipts WHERE workspace_id = ? AND status IN ('approved', 'executing')", ws).map(({ id }) => id);
    },
    followUps(principal: Principal) {
      return platform.all<{ id: string; title: string; detail: string; created_for: string; status: string; created_at: number }>(
        `SELECT * FROM follow_ups WHERE workspace_id = ?${principal.admin ? "" : " AND created_for = ?"} ORDER BY created_at DESC LIMIT 200`,
        ws, ...(principal.admin ? [] : [principalLabel(principal)]))
        // Cut as `request` cuts them: no held value's first part is shown where (DECISIONS 108).
        .map((row) => ({ ...row, title: readCut(row.title, 200), detail: readCut(row.detail, 4000) }));
    },
  };
}
