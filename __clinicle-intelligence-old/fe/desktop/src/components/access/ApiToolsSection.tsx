// Settings → Roles → "APIs checked by role" (SPEC-P34 P4 §3.6): the API tools only people whose roles include them may use
// (registered; the system adds a new connection itself on its first day), and the connections that could be. Add asks for a
// name, and for a server whole or one of its tools; Remove asks first. A registered tool then has its own row under Clinic
// data in every role's and person's permissions. A tool whose server or task tool is gone stays listed and stays closed.
// The server decides who may change the list and why it refuses; its words show as they come.
import { useCallback, useEffect, useState } from "react";
import { Plug, Plus, TriangleAlert, X } from "lucide-react";

import type { ApiToolRow } from "../../../../../be/ai/shared/access";
import { listenLiveFrames } from "@/lib/live-events";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { can, useViewer } from "@/lib/viewer";
import { ConfirmDialog } from "../ConfirmDialog";
import { Segmented, SETTINGS_INPUT, SettingsEmptyRow, SettingsGroup, SettingsRows, SettingsTag } from "../SettingsPrimitives";
import { ClinicModal } from "../clinic/ClinicModal";
import { listApiTools, registerApiTool, unregisterApiTool } from "./api";

const KIND: Record<ApiToolRow["kind"], LocaleKey> = { task: "permissions.apiTools.kind.task", "mcp-server": "permissions.apiTools.kind.server", "mcp-tool": "permissions.apiTools.kind.tool" };
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** Add: the name shown in the permission tables; for a server, the whole of it or one tool by its name. Until the admin types
 *  a name, one tool is named "<server>: <tool>", so two tools of one server read apart. */
function AddDialog({ row, onClose, onDone }: { row: ApiToolRow; onClose: () => void; onDone: () => void }) {
  const [typed, setName] = useState<string | null>(null);
  const [scope, setScope] = useState<"server" | "tool">("server");
  const [tool, setTool] = useState("");
  const name = typed ?? (scope === "tool" && tool.trim() ? `${row.name}: ${tool.trim()}` : row.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = name.trim().length > 0 && (scope === "server" || tool.trim().length > 0);
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try { await registerApiTool(scope === "tool" ? `${row.id}:${tool.trim()}` : row.id, name.trim()); onDone(); } catch (cause) { setError(message(cause)); setBusy(false); }
  };
  const title = t("permissions.apiTools.addTitle", { name: row.name });
  return (
    <ClinicModal label={title} onClose={busy ? () => {} : onClose}>
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }} className="flex flex-col gap-3">
        <h2 className="text-[15px] font-semibold text-ink"><bdi dir="auto">{title}</bdi></h2>
        {row.kind === "mcp-server" && <Segmented<"server" | "tool"> value={scope} onChange={setScope} label={row.name}
          options={[{ value: "server", label: t("permissions.apiTools.server") }, { value: "tool", label: t("permissions.apiTools.tool") }]} />}
        {scope === "tool" && (
          <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">{t("permissions.apiTools.toolName")}
            <input data-api-tool-tool="" dir="auto" value={tool} onChange={(event) => setTool(event.target.value)} maxLength={90} required autoFocus className={SETTINGS_INPUT} /></label>
        )}
        <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">{t("permissions.apiTools.name")}
          <input data-api-tool-name="" dir="auto" value={name} onChange={(event) => setName(event.target.value)} maxLength={100} required autoFocus={scope === "server"} className={SETTINGS_INPUT} /></label>
        {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="ui-button">{t("common.cancel")}</button>
          <button type="submit" disabled={!ready || busy} className="ui-button ui-button-primary">{t("common.add")}</button>
        </div>
      </form>
    </ClinicModal>
  );
}

export function ApiToolsSection() {
  const viewer = useViewer();
  const mayEdit = can(viewer, "data-sources.edit") && can(viewer, "access.edit");
  const [tools, setTools] = useState<ApiToolRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [problem, setProblem] = useState("");
  const [adding, setAdding] = useState<ApiToolRow | null>(null);
  const [removing, setRemoving] = useState<ApiToolRow | null>(null);
  const load = useCallback(async () => {
    try { setTools((await listApiTools()).tools); setFailed(false); } catch { setFailed(true); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => listenLiveFrames({ onFrame: (frame) => { const kind: string = frame.kind; if (kind === "access") void load(); }, onMissedFrames: () => void load() }), [load]);

  if (failed && !tools) {
    return <div role="alert" className="flex items-center gap-3 text-[13px] text-ink">{t("access.error.load")}<button type="button" className="ui-button" onClick={() => void load()}>{t("access.error.retry")}</button></div>;
  }
  if (!tools) return null;
  const registered = tools.filter((row) => row.registered), candidates = tools.filter((row) => !row.registered);
  const remove = async () => {
    const row = removing!;
    setRemoving(null);
    setProblem("");
    try { await unregisterApiTool(row.id); await load(); } catch (cause) { setProblem(message(cause)); }
  };
  const line = (row: ApiToolRow) => (
    <li key={row.id} data-api-tool={row.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-hairline/20 px-4 py-3 text-[13px] last:border-b-0">
      <span className="min-w-0">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Plug size={13} aria-hidden="true" className="shrink-0 text-ink-secondary" />
          <bdi dir="auto" className="break-words font-medium text-ink">{row.name}</bdi>
          <SettingsTag>{t(KIND[row.kind])}</SettingsTag>
          {row.auto && <SettingsTag>{t("permissions.apiTools.auto")}</SettingsTag>}
        </span>
        <span dir="ltr" className="block break-all text-start font-mono text-[12px] text-ink-secondary">{row.id}</span>
        {row.registered && !row.present && <span className="flex items-center gap-1.5 text-[12px] text-warning"><TriangleAlert size={12} aria-hidden="true" />{t("permissions.apiTools.missing")}</span>}
      </span>
      {mayEdit && (row.registered
        ? <button type="button" className="ui-button" aria-label={t("permissions.apiTools.removeNamed", { name: row.name })} onClick={() => setRemoving(row)}><X size={13} aria-hidden="true" />{t("permissions.apiTools.remove")}</button>
        : <button type="button" className="ui-button" aria-label={t("permissions.apiTools.addNamed", { name: row.name })} onClick={() => setAdding(row)}><Plus size={13} aria-hidden="true" />{t("common.add")}</button>)}
    </li>
  );
  return (
    <SettingsGroup label={t("permissions.apiTools.title")} block="api-tools" description={t("permissions.apiTools.hint")} footnote={t("permissions.apiTools.where")}>
      <SettingsRows>
        {registered.length === 0 ? <SettingsEmptyRow>{t("permissions.apiTools.empty")}</SettingsEmptyRow> : <ul aria-label={t("permissions.apiTools.title")}>{registered.map(line)}</ul>}
        {candidates.length > 0 && (
          <div className="border-t border-hairline/20">
            <h4 className="px-4 pt-3 text-[12px] font-medium text-ink-secondary">{t("permissions.apiTools.candidates")}</h4>
            <ul aria-label={t("permissions.apiTools.candidates")}>{candidates.map(line)}</ul>
          </div>
        )}
      </SettingsRows>
      {problem && <p role="alert" className="px-4 text-[12px] leading-4 text-danger">{problem}</p>}
      {adding && <AddDialog row={adding} onClose={() => setAdding(null)} onDone={() => { setAdding(null); void load(); }} />}
      <ConfirmDialog open={removing !== null} tone="danger" onCancel={() => setRemoving(null)} onConfirm={() => void remove()}
        title={t("permissions.apiTools.removeTitle", { name: removing?.name ?? "" })} body={t("permissions.apiTools.removeBody")} confirmLabel={t("permissions.apiTools.remove")} />
    </SettingsGroup>
  );
}
