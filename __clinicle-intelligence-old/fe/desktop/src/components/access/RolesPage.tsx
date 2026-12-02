// Settings → Roles (spec §C-3.4, mockup 2): the roles that run the app and the clinic's own, each one's permissions as a
// table of boxes, its people and its history. Changes are drafts until Save, sent with the version they were read at; a
// 409 reloads and keeps the drafts that still apply. What may change, and why not, comes from the server.
import { useCallback, useEffect, useRef, useState } from "react";
import { Copy, FileUp, Info, Plus } from "lucide-react";

import type { AccessCatalog, Box, BoxChange, RoleDetail, RoleSummary } from "../../../../../be/ai/shared/access";
import { listenLiveFrames } from "@/lib/live-events";
import { t } from "@/lib/i18n";
import { can, useViewer } from "@/lib/viewer";
import { ApiError } from "@/state/api";
import { useStore } from "@/state/store";
import { ConfirmDialog } from "../ConfirmDialog";
import { Segmented } from "../SettingsPrimitives";
import { useSettingsShell } from "../settings/settings-shell";
import { SettingsSkeletonCard } from "../settings/SettingsStates";
import { useUnsavedDrafts } from "../settings/unsaved-drafts";
import { selectRole, useSelectedRole } from "./access-nav";
import { ApiToolsSection } from "./ApiToolsSection";
import { createRole, deleteRole, getCatalog, getRole, listRoles, saveRole } from "./api";
import { applyDraft, reapplyDrafts, type Drafts } from "./model";
import { Legend, PermissionTable } from "./PermissionTable";
import { RoleHistory } from "./RoleHistory";
import { RoleImportDialog } from "./RoleImportDialog";
import { RoleList, roleLabel } from "./RoleList";
import { RoleNameDialog } from "./RoleNameDialog";
import { RolePeople } from "./RolePeople";

type Tab = "permissions" | "people" | "history";
type Naming = "new" | "duplicate" | "rename";
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const count = (key: "access.bar.unsaved" | "access.leave.body", n: number) => t(`${key}.${n === 1 ? "one" : "other"}`, { count: n });

export function RolesPage() {
  const viewer = useViewer();
  const { dispatch } = useStore();
  const { place } = useSettingsShell();
  const selected = useSelectedRole();
  const [catalog, setCatalog] = useState<AccessCatalog | null>(null);
  const [roles, setRoles] = useState<RoleSummary[] | null>(null);
  const [detail, setDetail] = useState<RoleDetail | null>(null);
  const [drafts, setDrafts] = useState<Drafts>(new Map());
  const [tab, setTab] = useState<Tab>("permissions");
  const [query, setQuery] = useState("");
  const [failed, setFailed] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState<"" | "stale" | "changed">("");
  const [busy, setBusy] = useState(false);
  const [naming, setNaming] = useState<Naming | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [importing, setImporting] = useState(false);
  /** What waits on "Leave without saving?": another role, New role or Duplicate. */
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const now = useRef({ drafts, detail, selected });
  now.current = { drafts, detail, selected };
  useUnsavedDrafts(drafts.size);

  const loadRoles = useCallback(async () => {
    try { setRoles((await listRoles()).roles); setFailed(false); } catch { setFailed(true); }
  }, []);
  /** Reads the role again. With drafts it never replaces them: a newer version only says so (Reload keeps the drafts), the
   * same one changes nothing (a people frame, a reconnect); `keep` reads anyway. */
  const loadDetail = useCallback(async (id: string, keep = false) => {
    try {
      const fresh = await getRole(id);
      if (now.current.selected !== id) return;
      const held = now.current.drafts;
      if (!keep && held.size > 0) { if (fresh.version !== now.current.detail?.version) setNotice("changed"); return; }
      setDetail(fresh);
      setDrafts(keep ? reapplyDrafts(held, fresh.boxes, "role") : new Map());
      setNotice("");
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) selectRole("");
      else setFailed(true);
    }
  }, []);
  const load = useCallback(() => { void loadRoles(); if (now.current.selected) void loadDetail(now.current.selected); }, [loadRoles, loadDetail]);

  useEffect(() => { getCatalog().then(setCatalog, () => setFailed(true)); void loadRoles(); }, [loadRoles]);
  useEffect(() => { if (!selected && roles?.[0]) selectRole(roles.find((role) => role.kind === "clinic")?.id ?? roles[0].id); }, [selected, roles]);
  useEffect(() => { setDetail(null); setDrafts(new Map()); setNotice(""); setProblem(""); if (selected) void loadDetail(selected); }, [selected, loadDetail]);
  useEffect(() => listenLiveFrames({
    onFrame: (frame) => { const kind: string = frame.kind; if (kind === "access" || kind === "people") load(); },
    onMissedFrames: load,
  }), [load]);

  if (failed && !(roles && catalog)) {
    return <div role="alert" className="flex items-center gap-3 text-[13px] text-ink">{t("access.error.load")}<button type="button" className="ui-button" onClick={() => { setFailed(false); void getCatalog().then(setCatalog); void loadRoles(); load(); }}>{t("access.error.retry")}</button></div>;
  }
  if (!roles || !catalog) return <><SettingsSkeletonCard place={place.name} /><SettingsSkeletonCard place={place.name} /></>;

  const role = detail?.role;
  const canCreate = can(viewer, "access.create"), canDelete = can(viewer, "access.delete");
  const editable = detail?.editable === true;
  // The support role has no people to show: its accounts are not the clinic's (the server answers 404).
  const shownTab = role?.id === "platform" && tab === "people" ? "permissions" : tab;
  const guard = (then: () => void) => { if (drafts.size > 0) setLeaving(() => then); else then(); };
  const choose = (id: string) => { if (id !== selected) guard(() => selectRole(id)); };
  const change = (box: Box, next: BoxChange | null) => setDrafts((held) => applyDraft(held, box, next, "role"));
  const readOnly = detail?.readOnlyReason === "owner" ? t("access.roles.ownerFixed") : detail?.readOnlyReason === "holds" ? t("access.roles.holds") : detail?.readOnlyReason === "forbidden" ? t("access.readOnly.forbidden") : detail?.readOnlyReason === "support" ? t("access.roles.supportFixed") : "";

  const save = async () => {
    if (!detail || busy) return;
    setBusy(true);
    setProblem("");
    try {
      setDetail(await saveRole(detail.role.id, { version: detail.version, boxes: [...drafts.values()] }));
      setDrafts(new Map());
      setNotice("");
      void loadRoles();
    } catch (cause) {
      const fresh = cause instanceof ApiError && cause.body?.code === "access_stale" ? cause.body.access as RoleDetail | undefined : undefined;
      if (fresh) { setDetail(fresh); setDrafts(reapplyDrafts(drafts, fresh.boxes, "role")); setNotice("stale"); } else setProblem(message(cause));
    } finally { setBusy(false); }
  };
  const submitName = async (name: string, description: string) => {
    if (naming === "rename") {
      setDetail(await saveRole(detail!.role.id, { version: detail!.version, name, description }));
      void loadRoles();
    } else {
      const made = await createRole({ name, ...(description ? { description } : {}), ...(naming === "duplicate" ? { copyOf: detail!.role.id } : {}) });
      void loadRoles();
      setTab("permissions");
      selectRole(made.role.id);
    }
    setNaming(null);
  };
  const remove = async () => {
    setDeleting(false);
    try { await deleteRole(detail!.role.id); selectRole(""); void loadRoles(); } catch (cause) { setProblem(message(cause)); }
  };

  return (
    <div className="@container/roles flex flex-col gap-4" data-roles-page="">
      <div className="flex flex-wrap justify-end gap-2">
        {canCreate && role && role.id !== "platform" && <button type="button" onClick={() => guard(() => setNaming("duplicate"))} className="ui-button"><Copy size={13} aria-hidden="true" />{t("access.roles.duplicate")}</button>}
        {canCreate && can(viewer, "access.edit") && <button type="button" onClick={() => guard(() => setImporting(true))} className="ui-button"><FileUp size={13} aria-hidden="true" />{t("permissions.import.title")}</button>}
        {canCreate && <button type="button" onClick={() => guard(() => setNaming("new"))} className="ui-button ui-button-primary"><Plus size={13} aria-hidden="true" />{t("access.roles.new")}</button>}
      </div>
      <div className="grid grid-cols-1 gap-5 @[56rem]/roles:grid-cols-[280px_minmax(0,1fr)] @[56rem]/roles:items-start">
        <RoleList roles={roles} selected={selected} query={query} onQuery={setQuery} onSelect={choose} onNew={() => guard(() => setNaming("new"))} canCreate={canCreate} />
        {role && detail && (
          <div className="flex min-w-0 flex-col gap-4" data-role-detail={role.id}>
            <section className="flex flex-col gap-3 rounded-xl bg-card p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="text-[15px] font-semibold text-ink"><bdi dir="auto">{roleLabel(role)}</bdi></h3>
                  {role.description && <p className="text-[13px] text-ink-secondary"><bdi dir="auto">{role.description}</bdi></p>}
                  <p className="text-[12px] text-ink-secondary">
                    {t(role.people === 1 ? "access.roles.people.one" : "access.roles.people.other", { count: role.people })}
                    {role.personalChanges > 0 && <> · {t("access.roles.personalCount", { count: role.personalChanges })}</>}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {role.kind === "clinic" && editable && <button type="button" onClick={() => setNaming("rename")} className="ui-button">{t("access.roles.rename")}</button>}
                  {role.kind === "clinic" && canDelete && <button type="button" onClick={() => setDeleting(true)} className="ui-button text-danger">{t("access.roles.delete")}</button>}
                  <Segmented<Tab> value={shownTab} onChange={setTab} label={roleLabel(role)} options={[
                    { value: "permissions", label: t("access.roles.tab.permissions") }, ...(role.id === "platform" ? [] : [{ value: "people" as const, label: t("access.roles.tab.people") }]),
                    { value: "history", label: t("access.roles.tab.history") }]} />
                </div>
              </div>
              <p className="flex items-start gap-2 rounded-lg bg-ink/[0.05] px-3 py-2 text-[13px] text-ink" data-role-banner="">
                <Info size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary" />
                {readOnly || t("access.roles.banner", { count: role.people })}
              </p>
            </section>
            {shownTab === "permissions" && (
              <>
                <Legend mode="role" name={roleLabel(role)} />
                <PermissionTable catalog={catalog} boxes={detail.boxes} items={detail.items} mode="role" subject={roleLabel(role)} drafts={drafts} rtl={document.documentElement.dir === "rtl"}
                  gives={(key) => can(viewer, key, "all")} onChange={change} onAudience={() => guard(() => { dispatch({ type: "toggleAppSettings", open: false }); dispatch({ type: "showAccessMap" }); })} />
                <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-3 text-[13px]">
                  {notice === "stale" && <span className="text-ink-secondary">{t("access.error.stale")}</span>}
                  {notice === "changed" && <><span className="text-ink-secondary">{t("access.changedElsewhere")}</span><button type="button" className="ui-button" onClick={() => void loadDetail(role.id, true)}>{t("access.reload")}</button></>}
                </div>
                {problem && <p role="alert" className="text-[13px] text-danger">{problem}</p>}
                {drafts.size > 0 && (
                  <div className="sticky bottom-0 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-hairline/50 bg-menu px-4 py-2.5 shadow-lg" data-access-bar="">
                    <span aria-live="polite" className="text-[13px] text-ink">{count("access.bar.unsaved", drafts.size)}</span>
                    <span className="flex gap-2">
                      <button type="button" disabled={busy} onClick={() => { setDrafts(new Map()); setProblem(""); }} className="ui-button">{t("common.cancel")}</button>
                      <button type="button" disabled={busy} onClick={() => void save()} className="ui-button ui-button-primary">{t("common.save")}</button>
                    </span>
                  </div>
                )}
              </>
            )}
            {shownTab === "people" && <RolePeople role={role} version={detail.version} canEdit={editable} reloadKey={detail.version} onChanged={load} />}
            {shownTab === "history" && <RoleHistory roleId={role.id} reloadKey={detail.version} />}
          </div>
        )}
      </div>
      {can(viewer, "access.view") && <ApiToolsSection />}
      {naming && role && <RoleNameDialog title={t(naming === "new" ? "access.roles.new" : naming === "duplicate" ? "access.roles.duplicate" : "access.roles.rename")}
        name={naming === "duplicate" ? t("access.roles.copyName", { role: roleLabel(role) }) : naming === "rename" ? role.name : ""} description={naming === "rename" ? role.description : ""}
        onSubmit={submitName} onClose={() => setNaming(null)} />}
      {importing && <RoleImportDialog onClose={() => setImporting(false)} onDone={() => { setImporting(false); load(); }} />}
      <ConfirmDialog open={deleting} tone="danger" onCancel={() => setDeleting(false)} onConfirm={() => void remove()} title={t("access.roles.deleteTitle", { role: role?.name ?? "" })}
        body={t(role?.people === 1 ? "access.roles.deleteBody.one" : "access.roles.deleteBody.other", { count: role?.people ?? 0 })} confirmLabel={t("access.roles.delete")} />
      <ConfirmDialog open={leaving !== null} tone="neutral" onCancel={() => setLeaving(null)} onConfirm={() => { const then = leaving!; setLeaving(null); setDrafts(new Map()); then(); }}
        title={t("access.leave.title")} body={count("access.leave.body", drafts.size)} confirmLabel={t("access.leave.confirm")} cancelLabel={t("access.leave.stay")} />
    </div>
  );
}
