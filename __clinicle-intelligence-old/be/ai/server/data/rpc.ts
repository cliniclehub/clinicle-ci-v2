// The turn's capability must still be live before and after anything touches the database.
import { DATA_INSTRUCTIONS } from "./instructions.ts";
import type { DataCard, DataError } from "../../shared/data-surface.ts";
import type { PermissionKey } from "../permissions/catalog.ts";
import { DATA_TOOLS, dataErrorResult, dataToolCallProblem, runDataTool, type DataContext, type DataToolResult } from "./tools.ts";

export const DATA_INTERNAL_MCP_PATH = "/api/internal/data/mcp";

export interface DataRpcDeps extends Omit<DataContext, "connection" | "by"> {
  assertActive(): void;
  onShow?(card: DataCard): void;
  /** A data_export wrote a file (a clinic server audits it, without the file's name). */
  onExport?(exported: { format: string; bytes: number; rows?: number }): void;
  /** The permission of the person the turn acts for (roles-and-access §B-3.8), asked first on every tool call; null lets
   * it run. */
  toolRefusal?(key: PermissionKey): string | null;
  /** A clinic server's department rule (E§2.5), asked on every tool call before anything runs; null lets it run. */
  refusal?(): DataError | null;
  /** A tool call succeeded: `rows` is its result's row count when it has one; `target` is data_describe's. */
  onSuccess?(call: { tool: string; rows?: number; target: boolean }): void;
  /** More for the model, appended to the Data instructions (a clinic server's granted sources). */
  instructions?(): string;
}

export type DataToolsList = { tools: typeof DATA_TOOLS; instructions: string };

export async function dataRpc(
  request: { method?: unknown; params?: unknown } | null | undefined,
  deps: DataRpcDeps,
): Promise<DataToolsList | DataToolResult> {
  if (request?.method === "tools/list") {
    deps.assertActive();
    const extra = deps.instructions?.() ?? "";
    return { tools: DATA_TOOLS, instructions: extra ? `${DATA_INSTRUCTIONS}\n${extra}` : DATA_INSTRUCTIONS };
  }
  if (request?.method !== "tools/call") throw Object.assign(new Error("unsupported data method"), { status: 400 });
  const params = (request.params && typeof request.params === "object" ? request.params : {}) as { name?: unknown; arguments?: unknown };
  const args = params.arguments ?? {};
  const problem = dataToolCallProblem(params.name, args);
  if (problem) return dataErrorResult({ code: "invalid_input", message: problem });
  deps.assertActive();
  // Asked per call: who is behind the conversation, and their departments, change while it runs.
  // data_export also needs clinic-data.export (§B-3.8), which Staff hold by seed.
  const denied = deps.toolRefusal?.("clinic-data.view") ?? (params.name === "data_export" ? deps.toolRefusal?.("clinic-data.export") : null);
  if (denied) return dataErrorResult({ code: "not_granted", message: denied });
  const refused = deps.refusal?.();
  if (refused) return dataErrorResult(refused);
  const { assertActive, toolRefusal: _toolRefusal, refusal: _refusal, onSuccess: _onSuccess, instructions: _instructions, ...context } = deps;
  let shown: DataCard | undefined;
  const result = await runDataTool({ ...context, connection: "bot", by: "bot" }, params.name as string, args as Record<string, unknown>, (card) => { shown = card; });
  assertActive();
  if (!result.isError && shown) {
    const current = deps.sheet.card(shown.id);
    // Cleanup may yield while another edit replaces this result: never receipt that edit as ours.
    if (current?.status === "ready" && current.result === shown.result) deps.onShow?.(shown);
  }
  if (!result.isError && params.name === "data_export" && deps.onExport) {
    const output = result.structuredContent as { bytes?: unknown; rowCount?: unknown } | undefined;
    const format = (args as { format?: unknown }).format;
    deps.onExport({
      format: typeof format === "string" ? format : "",
      bytes: typeof output?.bytes === "number" ? output.bytes : 0,
      ...(typeof output?.rowCount === "number" ? { rows: output.rowCount } : {}),
    });
  }
  if (!result.isError && deps.onSuccess) {
    const rows = (result.structuredContent as { rowCount?: unknown } | undefined)?.rowCount;
    deps.onSuccess({ tool: params.name as string, ...(typeof rows === "number" ? { rows } : {}), target: typeof (args as { target?: unknown }).target === "string" });
  }
  return result;
}
