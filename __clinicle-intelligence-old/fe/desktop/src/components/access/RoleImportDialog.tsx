// Roles → Import roles (SPEC-P34 P4 §3.6): a role mapping file, read and parsed here with the shared schema, reviewed as
// roles × areas (Proposed / Approve / Reject) with each area bound to the items the editor sees, checked by the server (a
// dry run: the roles it makes or adds to, each refusal's words), then imported all or nothing at the version the check
// read. A 409 means something moved since the check: the new result replaces the old. Only approved areas with bound items
// add grants, and nothing is removed or renamed; a phi area, or one the clinic holds by id (S34-6, which the server names
// in each answer), waits for the PHI review. "Download this mapping" writes the file back with the decisions made here.
import { useEffect, useRef, useState } from "react";
import { Download, FileUp } from "lucide-react";

import type { AccessItemKind, PersonAccess } from "../../../../../be/ai/shared/access";
import { HELD_AREAS, heldAreaIds, roleMappingSchema, type ImportPlan, type ImportPlanRole, type RoleMapping } from "../../../../../be/ai/shared/role-mapping";
import { activeLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ApiError } from "@/state/api";
import { ClinicModal } from "../clinic/ClinicModal";
import { Select } from "../Select";
import { getMine, importRoles } from "./api";

const LINE = "flex items-baseline justify-between gap-3 border-b border-hairline/20 py-1.5 text-[13px] last:border-b-0";
const NOTE = "text-[13px] text-ink-secondary";
const BADGE = "rounded bg-hairline/30 px-1 text-[11px] font-normal text-ink-secondary";
type Status = RoleMapping["roles"][number]["areas"][number]["status"];
const STATUSES: Array<{ value: Status; key: LocaleKey }> = [
  { value: "proposed", key: "permissions.import.proposed" }, { value: "approved", key: "permissions.import.approve" }, { value: "rejected", key: "permissions.import.reject" },
];
/** The item kinds an area may open (shared/role-mapping.ts). */
const KINDS: Array<RoleMapping["areas"][number]["items"][number]["kind"]> = ["mapping-set", "knowledge-space", "api-tool"];

export function RoleImportDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const picker = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; mapping: RoleMapping } | null>(null);
  const [result, setResult] = useState<{ plan: ImportPlan; version: string } | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The clinic's held area ids come with each server answer; until one does, the default (S34-6).
  const [heldIds, setHeldIds] = useState<readonly string[]>(HELD_AREAS);
  const [items, setItems] = useState<PersonAccess["items"]>({});
  useEffect(() => { void getMine().then((mine) => setItems(mine.items ?? {}), () => setItems({})); }, []);

  const choose = async (picked: File | undefined) => {
    if (!picked) return;
    setFile(null);
    setResult(null);
    setStale(false);
    setError("");
    let mapping: RoleMapping | null = null;
    try { const parsed = roleMappingSchema.safeParse(JSON.parse(await picked.text())); if (parsed.success) mapping = parsed.data; } catch { /* not JSON */ }
    if (mapping) setFile({ name: picked.name, mapping }); else setError(t("serverError.access.badMapping"));
  };
  /** A decision or a binding made here: the last check no longer reads this file. */
  const edit = (change: (mapping: RoleMapping) => RoleMapping) => {
    setFile((current) => current && { ...current, mapping: change(current.mapping) });
    setResult(null);
    setStale(false);
  };
  const decide = (roleIndex: number, areaId: string, status: Status | "") => edit((mapping) => ({
    ...mapping, roles: mapping.roles.map((role, index) => {
      if (index !== roleIndex) return role;
      const listed = role.areas.some(({ id }) => id === areaId);
      const areas = status === "" ? role.areas.filter(({ id }) => id !== areaId)
        : listed ? role.areas.map((one) => (one.id === areaId ? { ...one, status } : one)) : [...role.areas, { id: areaId, status, because: [] }];
      return { ...role, areas };
    }),
  }));
  const bind = (areaId: string, refs: string[]) => edit((mapping) => ({
    ...mapping, areas: mapping.areas.map((area) => area.id !== areaId ? area : {
      ...area, items: refs.map((ref) => { const at = ref.indexOf(":"); return { kind: ref.slice(0, at) as AccessItemKind & (typeof KINDS)[number], id: ref.slice(at + 1) }; }),
    }),
  }));
  const download = () => {
    if (!file) return;
    const url = URL.createObjectURL(new Blob([`${JSON.stringify(file.mapping, null, 2)}\n`], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await work(); } catch (cause) {
      const body = cause instanceof ApiError ? cause.body : undefined;
      if (Array.isArray(body?.held)) setHeldIds(body.held as string[]);
      if (body?.plan) setResult({ plan: body.plan as ImportPlan, version: String(body.version) });
      if (body?.code === "access_stale") setStale(true); else setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setBusy(false); }
  };
  const answered = (answer: { held?: string[] }) => { if (answer.held) setHeldIds(answer.held); };
  const check = () => run(async () => { const answer = await importRoles({ mapping: file!.mapping, dryRun: true }); answered(answer); setResult(answer); setStale(false); });
  const apply = () => run(async () => {
    const answer = await importRoles({ mapping: file!.mapping, version: result!.version });
    answered(answer);
    if (answer.applied) onDone(); else { setResult(answer); setStale(false); }
  });

  const arabic = activeLocale() === "ar";
  const held = new Set(file ? heldAreaIds(file.mapping, heldIds) : []);
  const choices = KINDS.flatMap((kind) => (items[kind] ?? []).map((item) => ({ value: `${kind}:${item.id}`, name: item.name })));
  const totals = result?.plan.totals;
  const aliases = result?.plan.aliases;
  const ready = totals !== undefined && totals.refused === 0 && (totals.create + totals.update > 0 || aliases?.replace === true);
  const outcome = (role: ImportPlanRole) => role.action === "refused" ? t((role.errorKey ?? "serverError.access.badChange") as LocaleKey, role.errorParams)
    : role.action === "same" ? t("permissions.import.same") : t(role.action === "create" ? "permissions.import.create" : "permissions.import.update", { count: role.add.length });

  return (
    <ClinicModal label={t("permissions.import.title")} width="wide" onClose={busy ? () => {} : onClose}>
      <h2 className="text-[15px] font-semibold text-ink">{t("permissions.import.title")}</h2>
      <p className={`mt-1 ${NOTE}`}>{t("permissions.import.hint")}</p>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy} onClick={() => picker.current?.click()} className="ui-button"><FileUp size={13} aria-hidden="true" />{t("permissions.import.choose")}</button>
        <input ref={picker} type="file" accept=".json,application/json" className="hidden" onChange={(event) => { void choose(event.target.files?.[0]); event.target.value = ""; }} />
        {file && <bdi dir="auto" className="min-w-0 truncate text-[13px] text-ink">{file.name}</bdi>}
        <button type="button" disabled={busy || !file} onClick={() => void check()} className="ui-button ms-auto">{t("permissions.import.check")}</button>
      </div>
      {file && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th scope="col" className="py-1.5 pe-2 text-start text-[12px] font-medium text-ink-secondary">{t("permissions.import.role")}</th>
                {file.mapping.areas.map((area) => (
                  <th key={area.id} scope="col" data-import-area={area.id} className={`px-1 py-1.5 text-start align-bottom text-[12px] font-medium ${held.has(area.id) ? "text-ink-tertiary" : "text-ink"}`}>
                    <bdi dir="auto">{arabic ? area.name.ar : area.name.en}</bdi>
                    {area.personal && <span className={`ms-1 ${BADGE}`}>{t("permissions.import.personal")}</span>}
                    {held.has(area.id) && <span className="block text-[11px] font-normal">{t("permissions.import.phi")}</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {file.mapping.roles.map((role, index) => (
                <tr key={role.name} className="border-t border-hairline/20">
                  <th scope="row" className="py-1 pe-2 text-start font-normal"><bdi dir="auto" className="text-ink">{role.name}</bdi></th>
                  {file.mapping.areas.map((area) => {
                    const areaName = arabic ? area.name.ar : area.name.en;
                    return (
                      <td key={area.id} className="px-1 py-1">
                        <Select size="sm" data-import-cell={`${role.name}|${area.id}`} aria-label={`${role.name}, ${areaName}`} disabled={busy || held.has(area.id)}
                          value={role.areas.find(({ id }) => id === area.id)?.status ?? ""} onChange={(event) => decide(index, area.id, event.target.value as Status | "")}
                          className="w-full min-w-[96px]">
                          <option value="">{t("permissions.import.notListed")}</option>
                          {STATUSES.map(({ value, key }) => <option key={value} value={value}>{t(key)}</option>)}
                        </Select>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {file && file.mapping.areas.some((area) => !held.has(area.id)) && (
        <div className="mt-3">
          <p className="text-[12px] font-medium text-ink-secondary">{t("permissions.import.areaItems")}</p>
          {file.mapping.areas.filter((area) => !held.has(area.id)).map((area) => {
            const bound = area.items.map(({ kind, id }) => `${kind}:${id}`);
            // An item the file binds that the editor does not see stays listed by its id, so a download keeps it.
            const options = [...choices, ...bound.filter((ref) => !choices.some(({ value }) => value === ref)).map((ref) => ({ value: ref, name: ref }))];
            const areaName = arabic ? area.name.ar : area.name.en;
            return (
              <div key={area.id} className={`${LINE} items-start`}>
                <bdi dir="auto" className="text-ink">{areaName}</bdi>
                <fieldset data-import-items={area.id} aria-label={`${t("permissions.import.areaItems")}: ${areaName}`} disabled={busy}
                  className="flex w-[60%] flex-col gap-1 rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-[12px] text-ink">
                  {options.map(({ value, name }) => {
                    const id = `import-item-${area.id}-${value}`.replace(/[^\w-]/g, "_");
                    return (
                      <div key={value} className="flex items-center gap-2">
                        <input id={id} type="checkbox" value={value} checked={bound.includes(value)}
                          onChange={(event) => bind(area.id, event.target.checked ? [...bound, value] : bound.filter((one) => one !== value))} />
                        <label htmlFor={id}><bdi dir="auto">{name}</bdi></label>
                      </div>
                    );
                  })}
                </fieldset>
              </div>
            );
          })}
        </div>
      )}
      {file?.mapping.unmatched?.length ? (
        <div className="mt-3">
          <p className="text-[12px] font-medium text-ink-secondary">{t("permissions.import.unmatched")}</p>
          <ul>{file.mapping.unmatched.map((one) => <li key={one.name} className={LINE}><bdi dir="auto" className="text-ink">{one.name}</bdi><bdi dir="auto" className="text-end text-ink-secondary">{one.note}</bdi></li>)}</ul>
        </div>
      ) : null}
      {error && <p role="alert" className="mt-3 text-[13px] text-danger">{error}</p>}
      {result && totals && (
        <div className="mt-4 flex flex-col gap-2" aria-live="polite">
          {stale && <p className={NOTE}>{t("permissions.import.stale")}</p>}
          <p className="text-[13px] font-medium text-ink">{t("permissions.import.totals", { create: totals.create, update: totals.update, grants: totals.grants })}</p>
          <ul className="max-h-[240px] overflow-y-auto">
            {result.plan.roles.map((role) => (
              <li key={role.name} data-import-role={role.name} className={LINE}>
                <bdi dir="auto" className="min-w-0 truncate text-ink">{role.name}</bdi>
                <span className={role.action === "refused" ? "text-end text-danger" : "text-end text-ink-secondary"}>{outcome(role)}</span>
              </li>
            ))}
          </ul>
          {aliases && (
            <p data-import-aliases="" className={LINE}>
              <span className="text-ink">{t("permissions.import.aliases", { count: aliases.count })}</span>
              <span className="text-end text-ink-secondary">{t(aliases.replace ? "permissions.import.aliasesReplace" : "permissions.import.same")}</span>
            </p>
          )}
          {result.plan.unknownAreas.length > 0 && <p className={NOTE}>{t("permissions.import.unknownAreas", { areas: result.plan.unknownAreas.join(", ") })}</p>}
          {totals.refused > 0 ? <p className={NOTE}>{t("permissions.import.blocked")}</p> : !ready && <p className={NOTE}>{t("permissions.import.nothing")}</p>}
        </div>
      )}
      <div className="mt-5 flex justify-end gap-2">
        {file && <button type="button" onClick={download} disabled={busy} className="ui-button me-auto"><Download size={13} aria-hidden="true" />{t("permissions.import.download")}</button>}
        <button type="button" onClick={onClose} disabled={busy} className="ui-button">{t("common.cancel")}</button>
        {result && <button type="button" disabled={busy || !ready} onClick={() => void apply()} className="ui-button ui-button-primary">{t("permissions.import.apply")}</button>}
      </div>
    </ClinicModal>
  );
}
