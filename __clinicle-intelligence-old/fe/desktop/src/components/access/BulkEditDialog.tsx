// Bulk edit (spec §C-3.6): one change for the people selected on the Accounts list. The server works out what each person's
// result would be (a dry run), the dialog shows it line by line, and Apply sends the same change with the ids that change; the
// server applies all of it or none. A 409 means something moved since the preview: the new preview replaces the old.
import { useEffect, useState } from "react";

import type { AccessCatalog, AccessItem, BulkChange, BulkResult, PersonAccess, RoleSummary } from "../../../../../be/ai/shared/access";
import type { WirePerson } from "../../../../../be/ai/shared/clinic";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ApiError } from "@/state/api";
import { ClinicModal } from "../clinic/ClinicModal";
import { Select } from "../Select";
import { bulkEdit, getCatalog, getMine, listRoles } from "./api";

type Kind = "addRole" | "removeRole" | "give" | "remove" | "clear";
const KINDS: Kind[] = ["addRole", "removeRole", "give", "remove", "clear"];
const SET = { give: "add", remove: "remove", clear: "clear" } as const;
const LINE = "flex items-baseline justify-between gap-3 border-b border-hairline/20 py-1.5 text-[13px] last:border-b-0";

export function BulkEditDialog({ people, onClose, onDone }: { people: WirePerson[]; onClose: () => void; onDone: (changed: number) => void }) {
  const [catalog, setCatalog] = useState<AccessCatalog | null>(null);
  const [roles, setRoles] = useState<RoleSummary[]>([]);
  const [items, setItems] = useState<PersonAccess["items"]>({});
  const [kind, setKind] = useState<Kind>("addRole");
  const [roleId, setRoleId] = useState("");
  const [area, setArea] = useState("");
  const [action, setAction] = useState("");
  const [item, setItem] = useState("");
  const [results, setResults] = useState<BulkResult[] | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    void Promise.all([getCatalog(), listRoles(), getMine()]).then(([loaded, listed, mine]) => {
      const clinic = listed.roles.filter((role) => role.kind === "clinic");
      const first = loaded.areas.find((one) => !one.ownerOnly);
      setCatalog(loaded);
      setRoles(clinic);
      setItems(mine.items);
      setRoleId(clinic[0]?.id ?? "");
      setArea(first?.id ?? "");
      setAction(first?.actions[0] ?? "");
    }, (cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  const areas = catalog?.areas.filter((one) => !one.ownerOnly) ?? [];
  const current = areas.find((one) => one.id === area);
  const kinds = current?.items?.[action as keyof typeof current.items] ?? [];
  const itemList: Array<AccessItem & { ref: string }> = kinds.flatMap((one) => (items[one] ?? []).map((entry) => ({ ...entry, ref: `${one}:${entry.id}` })));
  const label = (key: string) => t(`permissions.action.${key}` as LocaleKey);
  const areaName = current ? t(current.labelKey as LocaleKey) : "";
  const what = kind === "addRole" || kind === "removeRole" ? t("access.bulk.roleWhat", { role: roles.find((role) => role.id === roleId)?.name ?? "" })
    : t("access.bar.lineAdd", { action: label(action), item: itemList.find((entry) => entry.ref === item)?.name ?? areaName });
  const change: BulkChange | null = kind === "addRole" || kind === "removeRole" ? (roleId ? { kind, roleId } : null)
    : current && action ? { kind: "box", area: current.id, action: action as never, set: SET[kind], ...(item ? { item } : kind === "give" && current.scopes[0] ? { scope: current.scopes[0] } : {}) } : null;
  const edit = <T,>(set: (value: T) => void) => (value: T) => { set(value); setResults(null); setStale(false); setError(""); };

  const ids = people.map((one) => one.id);
  const changing = results?.filter((one) => one.outcome === "changes").map((one) => one.personId) ?? [];
  const refused = results?.filter((one) => one.outcome === "refused").length ?? 0;
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await work(); } catch (cause) {
      const fresh = cause instanceof ApiError && cause.body?.code === "access_stale" ? cause.body.results as BulkResult[] | undefined : undefined;
      if (fresh) { setResults(fresh); setStale(true); } else setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setBusy(false); }
  };
  const preview = () => run(async () => { setResults((await bulkEdit({ people: ids, change: change!, dryRun: true })).results); setStale(false); });
  const apply = () => run(async () => {
    const answer = await bulkEdit({ people: ids, change: change!, expect: changing });
    if (answer.applied) onDone(changing.length); else setResults(answer.results);
  });
  const line = (result: BulkResult) => result.outcome === "same" ? t("access.bulk.same")
    : result.outcome === "refused" ? t((result.errorKey ?? "access.bulk.refused") as LocaleKey, result.errorParams as Record<string, string> | undefined)
    : t(kind === "clear" ? "access.bulk.willReset" : kind === "addRole" || kind === "give" ? "access.bulk.willGet" : "access.bulk.willLose", { what });

  return (
    <ClinicModal label={t("access.bulk.title")} width="wide" onClose={onClose}>
      <h2 className="text-[15px] font-semibold text-ink">{t("access.bulk.title")}</h2>
      <fieldset className="mt-3 flex flex-col gap-1.5 text-[13px] text-ink">
        <legend className="sr-only">{t("access.bulk.title")}</legend>
        {KINDS.map((one) => (
          <label key={one} className="flex cursor-pointer items-center gap-2">
            <input type="radio" name="bulk-kind" data-bulk-kind={one} checked={kind === one} onChange={() => edit(setKind)(one)} className="accent-[var(--accent)]" />{t(`access.bulk.kind.${one}` as LocaleKey)}
          </label>
        ))}
      </fieldset>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {kind === "addRole" || kind === "removeRole" ? (
          <Select aria-label={t("access.bulk.role")} value={roleId} onChange={(event) => edit(setRoleId)(event.target.value)}>
            {roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
          </Select>
        ) : (
          <>
            <Select aria-label={t("access.bulk.area")} value={area} onChange={(event) => { const next = areas.find((one) => one.id === event.target.value); edit(setArea)(event.target.value); setAction(next?.actions[0] ?? ""); setItem(""); }}>
              {areas.map((one) => <option key={one.id} value={one.id}>{t(one.labelKey as LocaleKey)}</option>)}
            </Select>
            <Select aria-label={t("access.bulk.action")} value={action} onChange={(event) => { edit(setAction)(event.target.value); setItem(""); }}>
              {current?.actions.map((one) => <option key={one} value={one}>{label(one)}</option>)}
            </Select>
            {itemList.length > 0 && (
              <Select aria-label={t("access.bulk.item")} value={item} onChange={(event) => edit(setItem)(event.target.value)}>
                <option value="">{t("access.bulk.allItems")}</option>
                {itemList.map((entry) => <option key={entry.ref} value={entry.ref}>{entry.name}</option>)}
              </Select>
            )}
          </>
        )}
        <button type="button" disabled={busy || !change} onClick={() => void preview()} className="ui-button">{t("access.bulk.preview")}</button>
      </div>
      {error && <p role="alert" className="mt-3 text-[13px] text-danger">{error}</p>}
      {results && (
        <div className="mt-4 flex flex-col gap-2" aria-live="polite">
          {stale && <p className="text-[13px] text-ink-secondary">{t("access.bulk.stale")}</p>}
          <p className="text-[13px] font-medium text-ink">{t("access.bulk.summary", { changes: changing.length, same: results.filter((one) => one.outcome === "same").length, refused })}</p>
          <ul className="max-h-[240px] overflow-y-auto">
            {results.map((result) => {
              const person = people.find((one) => one.id === result.personId);
              return <li key={result.personId} data-bulk-line={result.personId} className={LINE}><bdi dir="auto" className="min-w-0 truncate text-ink">{person?.name || person?.email}</bdi><span className="text-end text-ink-secondary">{line(result)}</span></li>;
            })}
          </ul>
          {changing.length === 0 && refused === 0 && <p className="text-[13px] text-ink-secondary">{t("access.bulk.nothing")}</p>}
          {refused > 0 && <p className="text-[13px] text-ink-secondary">{t("access.bulk.blocked")}</p>}
        </div>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" onClick={onClose} className="ui-button">{t("common.cancel")}</button>
        {results && <button type="button" disabled={busy || changing.length === 0 || refused > 0} onClick={() => void apply()} className="ui-button ui-button-primary">{t(changing.length === 1 ? "access.bulk.apply.one" : "access.bulk.apply.other", { count: changing.length })}</button>}
      </div>
    </ClinicModal>
  );
}
