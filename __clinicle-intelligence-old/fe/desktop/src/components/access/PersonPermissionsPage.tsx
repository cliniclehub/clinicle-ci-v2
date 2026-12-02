// Settings → People → a person's Permissions (spec §C-3.3, mockup 1): their departments and roles, what they can do now, and the
// permission table with where each box comes from. Changes are drafts until Save, sent as one PATCH with the version they were
// read at (a 409 reloads and keeps the drafts that still apply). What may change, and why not, comes from the server.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, RotateCcw, Search } from "lucide-react";

import type { AccessCatalog, Box, BoxChange, PersonAccess, RoleSummary } from "../../../../../be/ai/shared/access";
import { listenLiveFrames } from "@/lib/live-events";
import { formatLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ApiError } from "@/state/api";
import { useStore } from "@/state/store";
import { ConfirmDialog } from "../ConfirmDialog";
import { Segmented } from "../SettingsPrimitives";
import { useSettingsShell } from "../settings/settings-shell";
import { SettingsSkeletonCard } from "../settings/SettingsStates";
import { useUnsavedDrafts } from "../settings/unsaved-drafts";
import { holdPerson, openPerson, setActivityPrefill } from "./access-nav";
import { getCatalog, getPerson, listRoles, savePerson } from "./api";
import { applyDraft, boxKey, personalChanges, reapplyDrafts, summaryCounts, type Drafts, type RowFilter } from "./model";
import { boxName, Legend, PermissionTable } from "./PermissionTable";
import { PersonCard } from "./PersonCard";

interface RoleDelta { add: string[]; remove: string[] }
const NO_DELTA: RoleDelta = { add: [], remove: [] };
const count = (key: "access.bar.unsaved" | "access.bar.personal" | "access.leave.body", n: number) => t(`${key}.${n === 1 ? "one" : "other"}`, { count: n });
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const day = (at: number) => new Date(at).toISOString().slice(0, 10);

export function PersonPermissionsPage({ id }: { id: string }) {
  const { dispatch } = useStore();
  const { place, go } = useSettingsShell();
  const [catalog, setCatalog] = useState<AccessCatalog | null>(null);
  const [roleList, setRoleList] = useState<RoleSummary[]>([]);
  const [page, setPage] = useState<PersonAccess | null>(null);
  const [drafts, setDrafts] = useState<Drafts>(new Map());
  const [delta, setDelta] = useState<RoleDelta>(NO_DELTA);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<RowFilter>("all");
  const [failed, setFailed] = useState<"" | "load" | "gone">("");
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState<"" | "stale" | "changed">("");
  const [busy, setBusy] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [leaving, setLeaving] = useState<null | (() => void)>(null);
  const now = useRef({ drafts, delta, page });
  now.current = { drafts, delta, page };
  useEffect(holdPerson, []);

  const dirty = drafts.size + delta.add.length + delta.remove.length;
  useUnsavedDrafts(dirty);
  /** Drafts that still change what the fresh page shows, after a reload. */
  const keepDelta = (held: RoleDelta, fresh: PersonAccess): RoleDelta => ({
    add: held.add.filter((role) => !fresh.roles.some((one) => one.id === role)), remove: held.remove.filter((role) => fresh.roles.some((one) => one.id === role)),
  });
  /** Reads the person again. With drafts it never replaces them: a newer version only says so (Reload keeps the drafts), the
   * same one changes nothing (a people frame, a reconnect); `keep` reads anyway. */
  const load = useCallback(async (keep = false) => {
    try {
      const fresh = await getPerson(id);
      const held = now.current;
      if (!keep && (held.drafts.size > 0 || held.delta.add.length + held.delta.remove.length > 0)) { if (fresh.version !== held.page?.version) setNotice("changed"); return; }
      setPage(fresh);
      setDrafts(keep ? reapplyDrafts(held.drafts, fresh.boxes, "person") : new Map());
      setDelta(keep ? keepDelta(held.delta, fresh) : NO_DELTA);
      setNotice("");
      setFailed("");
    } catch (cause) {
      setFailed(cause instanceof ApiError && cause.status === 404 ? "gone" : "load");
    }
  }, [id]);
  const start = useCallback(() => {
    setFailed("");
    void getCatalog().then(setCatalog, () => setFailed("load"));
    void listRoles().then((answer) => setRoleList(answer.roles), () => setFailed("load"));
    void load();
  }, [load]);

  useEffect(() => { setPage(null); setDrafts(new Map()); setDelta(NO_DELTA); setResetting(false); setProblem(""); setNotice(""); start(); }, [id, start]);
  useEffect(() => listenLiveFrames({
    onFrame: (frame) => { const kind: string = frame.kind; if (kind === "access" || kind === "people") void load(); },
    onMissedFrames: () => void load(),
  }), [load]);

  const roleNames = useMemo(() => new Map(roleList.map((role) => [role.id, role.name])), [roleList]);
  if (failed === "gone") {
    return <div role="alert" className="flex items-center gap-3 text-[13px] text-ink">{t("access.error.gone")}<button type="button" className="ui-button" onClick={() => openPerson("")}>{t("access.person.back")}</button></div>;
  }
  if (failed && !(page && catalog)) {
    return <div role="alert" className="flex items-center gap-3 text-[13px] text-ink">{t("access.error.load")}<button type="button" className="ui-button" onClick={start}>{t("access.error.retry")}</button></div>;
  }
  if (!page || !catalog) return <><SettingsSkeletonCard place={place.name} /><SettingsSkeletonCard place={place.name} /></>;

  const { person } = page;
  const name = person.name || person.email;
  const editable = page.editable;
  const leave = (then: () => void) => { if (dirty > 0) setLeaving(() => then); else then(); };
  const change = (box: Box, next: BoxChange | null) => setDrafts((held) => applyDraft(held, box, next, "person"));
  const addRole = (role: string) => setDelta((held) => (held.remove.includes(role) ? { ...held, remove: held.remove.filter((one) => one !== role) } : { ...held, add: [...held.add, role] }));
  const removeRole = (role: string) => setDelta((held) => (held.add.includes(role) ? { ...held, add: held.add.filter((one) => one !== role) } : { ...held, remove: [...held.remove, role] }));
  const roles = [...page.roles.filter((role) => !delta.remove.includes(role.id)), ...delta.add.map((role) => ({ id: role, name: roleNames.get(role) ?? role, kind: "clinic" as const }))];
  const addable = page.assignable.filter((one) => !roles.some((role) => role.id === one.roleId)).map((one) => ({ ...one, name: roleNames.get(one.roleId) ?? one.roleId }));
  const personal = personalChanges(page.boxes, drafts);
  const readOnly = page.readOnlyReason === "self" ? t("access.readOnly.self") : page.readOnlyReason === "owner" ? t("access.readOnly.owner") : page.readOnlyReason === "forbidden" ? t("access.readOnly.forbidden") : "";
  const departments = new Intl.ListFormat(formatLocale(), { type: "conjunction" }).format(person.departments);

  const reset = () => {
    setDrafts(new Map(page.boxes.filter((box) => box.state === "personal-add" || box.state === "personal-remove")
      .map((box) => [boxKey(box), { area: box.area, ...(box.item ? { item: box.item } : {}), action: box.action, set: "clear" as const }])));
    setResetting(true);
  };
  const cancel = () => { setDrafts(new Map()); setDelta(NO_DELTA); setResetting(false); setProblem(""); };
  const save = async () => {
    setConfirming(false);
    setBusy(true);
    setProblem("");
    try {
      const roles = { ...(delta.add.length ? { add: delta.add } : {}), ...(delta.remove.length ? { remove: delta.remove } : {}) };
      setPage(await savePerson(id, { version: page.version, ...(delta.add.length + delta.remove.length ? { roles } : {}), ...(drafts.size ? { boxes: [...drafts.values()] } : {}) }));
      cancel();
      setNotice("");
    } catch (cause) {
      const fresh = cause instanceof ApiError && cause.body?.code === "access_stale" ? cause.body.access as PersonAccess | undefined : undefined;
      if (fresh) { setPage(fresh); setDrafts(reapplyDrafts(drafts, fresh.boxes, "person")); setDelta(keepDelta(delta, fresh)); setNotice("stale"); } else setProblem(message(cause));
    } finally { setBusy(false); }
  };

  return (
    <div className="@container/person flex flex-col gap-4" data-person-page={id}>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <button type="button" onClick={() => leave(() => openPerson(""))} className="flex cursor-pointer items-center gap-1 self-start text-[13px] text-ink-secondary hover:text-ink focus-visible:outline-2 focus-visible:outline-focus">
            <ChevronLeft size={14} aria-hidden="true" className="rtl:-scale-x-100" /><span dir="auto">{t("access.person.crumb", { name })}</span>
          </button>
          <h2 className="text-[18px] font-semibold text-ink">{t("access.person.title")}</h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="relative block">
            <Search size={14} aria-hidden="true" className="pointer-events-none absolute inset-s-2.5 top-1/2 -translate-y-1/2 text-ink-secondary" />
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("access.search")} aria-label={t("access.search")}
              className="h-8 w-[220px] rounded-lg bg-ink/[0.05] ps-8 pe-2 text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus-visible:outline-2 focus-visible:outline-focus" />
          </label>
          <Segmented<RowFilter> value={filter} onChange={setFilter} label={t("access.person.title")} options={[
            { value: "all", label: t("access.filter.all") }, { value: "personal", label: t("access.filter.personal") }, { value: "can", label: t("access.filter.can", { name }) }]} />
        </div>
      </header>
      <div className="grid grid-cols-1 gap-5 @[56rem]/person:grid-cols-[280px_minmax(0,1fr)] @[56rem]/person:items-start">
        <PersonCard page={page} roles={roles} addable={addable} editable={editable} counts={summaryCounts(page.boxes, drafts)} onAdd={addRole} onRemove={removeRole}
          banner={readOnly || (person.status === "disabled" ? t("access.readOnly.disabled") : "")}
          onDepartments={() => leave(() => { openPerson(""); go("people", "departments"); })} onAccessMap={() => leave(() => { dispatch({ type: "toggleAppSettings", open: false }); dispatch({ type: "showAccessMap" }); })} />
        <div className="flex min-w-0 flex-col gap-3">
          <Legend mode="person" name={name} />
          <PermissionTable catalog={catalog} boxes={page.boxes} items={page.items} mode="person" subject={name} drafts={drafts} departments={departments || "—"} rtl={document.documentElement.dir === "rtl"}
            query={query} filter={filter} onChange={change} onAudience={() => leave(() => { dispatch({ type: "toggleAppSettings", open: false }); dispatch({ type: "showAccessMap" }); })}
            onActivity={(box) => leave(() => { if (box.personal) setActivityPrefill({ what: "people", from: day(box.personal.at), to: day(box.personal.at) }); go("data", "activity"); })} />
          <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-3 text-[13px]">
            {notice === "stale" && <span className="text-ink-secondary">{t("access.error.stale")}</span>}
            {notice === "changed" && <><span className="text-ink-secondary">{t("access.changedElsewhere")}</span><button type="button" className="ui-button" onClick={() => void load(true)}>{t("access.reload")}</button></>}
          </div>
          {problem && <p role="alert" className="text-[13px] text-danger">{problem}</p>}
          {editable && (personal.length > 0 || dirty > 0) && (
            <div className="sticky bottom-0 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-hairline/50 bg-menu px-4 py-2.5 shadow-lg" data-access-bar="">
              <span aria-live="polite" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink">
                <span data-access-personal="" className="rounded-full bg-warning/15 px-2.5 py-0.5 text-[12px] text-ink">{count("access.bar.personal", personal.length)}</span>
                <span className="min-w-0 text-ink-secondary">{personal.map(({ box, added }) => t(added ? "access.bar.lineAdd" : "access.bar.lineRemove", { action: t(`permissions.action.${box.action}` as LocaleKey), item: boxName(box, catalog, page.items) })).join(", ")}</span>
                {dirty > 0 && <span>{count("access.bar.unsaved", dirty)}</span>}
              </span>
              <span className="flex flex-wrap items-center gap-2">
                <button type="button" disabled={busy || (page.boxes.every((box) => box.state !== "personal-add" && box.state !== "personal-remove"))} onClick={reset} className="ui-button"><RotateCcw size={13} aria-hidden="true" className="rtl:-scale-x-100" />{t("access.bar.reset")}</button>
                <button type="button" disabled={busy || dirty === 0} onClick={cancel} className="ui-button">{t("common.cancel")}</button>
                <button type="button" disabled={busy || dirty === 0} onClick={() => (resetting ? setConfirming(true) : void save())} className="ui-button ui-button-primary">{t("common.save")}</button>
              </span>
            </div>
          )}
        </div>
      </div>
      <ConfirmDialog open={confirming} tone="neutral" onCancel={() => setConfirming(false)} onConfirm={() => void save()} title={t("access.reset.title", { name })} body={t("access.reset.body")} confirmLabel={t("access.reset.confirm")} />
      <ConfirmDialog open={leaving !== null} tone="neutral" onCancel={() => setLeaving(null)} onConfirm={() => { const then = leaving!; setLeaving(null); then(); }}
        title={t("access.leave.title")} body={count("access.leave.body", dirty)} confirmLabel={t("access.leave.confirm")} cancelLabel={t("access.leave.stay")} />
    </div>
  );
}
