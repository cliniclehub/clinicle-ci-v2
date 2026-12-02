// The left column of a person's Permissions page (spec §C-3.3): who they are, their departments and roles (a clinic role comes
// off with ×, one goes on from a menu that says why a role can't be given), and what they can do now.
import { Info, Plus, X } from "lucide-react";

import type { PersonAccess } from "../../../../../be/ai/shared/access";
import { t } from "@/lib/i18n";
import { Select } from "../Select";
import { reasonFor } from "./model";

type Chip = PersonAccess["roles"][number];
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((word) => [...word][0]).join("").toUpperCase();
const ROW = "flex items-center justify-between gap-3 text-[13px] text-ink";

export function PersonCard({ page, roles, addable, editable, counts, banner, onAdd, onRemove, onDepartments, onAccessMap }: {
  page: PersonAccess;
  /** The role chips as they will be once saved. */
  roles: Chip[];
  addable: Array<{ roleId: string; name: string; may: boolean; code?: string }>;
  editable: boolean;
  counts: { bots: number; knowledge: number; data: number; personal: number };
  /** Why the page can't be changed, or that the account is turned off. */
  banner: string;
  onAdd: (roleId: string) => void;
  onRemove: (roleId: string) => void;
  onDepartments: () => void;
  onAccessMap: () => void;
}) {
  const { person } = page;
  const name = person.name || person.email;
  const summary: Array<[string, number]> = [
    [t("access.summary.bots"), counts.bots], [t("access.summary.knowledge"), counts.knowledge], [t("access.summary.data"), counts.data], [t("access.summary.personal"), counts.personal],
  ];
  return (
    <aside className="flex flex-col gap-4">
      <section data-person-card="" className="flex flex-col gap-4 rounded-xl bg-card p-4">
        <div className="flex items-center gap-3">
          <span aria-hidden="true" className="flex size-10 shrink-0 items-center justify-center rounded-full bg-accent/15 text-[13px] font-medium text-accent-text">{initials(name)}</span>
          <div className="min-w-0">
            <bdi dir="auto" className="block truncate text-[14px] font-medium text-ink">{name}</bdi>
            {person.name && <bdi dir="ltr" className="block truncate text-[12px] text-ink-secondary">{person.email}</bdi>}
          </div>
        </div>
        <div className="flex flex-col gap-1.5 border-t border-hairline/20 pt-3">
          <h3 className="text-[12px] font-medium text-ink-secondary">{t("access.card.departments")}</h3>
          <ul className="flex flex-wrap gap-1.5">
            {person.departments.length === 0 && <li className="text-[13px] text-ink-secondary">—</li>}
            {person.departments.map((department) => <li key={department} className="rounded-full bg-control px-2.5 py-0.5 text-[12px] text-ink"><bdi dir="auto">{department}</bdi></li>)}
          </ul>
          <button type="button" onClick={onDepartments} className="cursor-pointer self-start text-[12px] text-accent-text hover:underline">{t("access.card.changeDepartments")}</button>
        </div>
        <div className="flex flex-col gap-1.5 border-t border-hairline/20 pt-3">
          <h3 className="text-[12px] font-medium text-ink-secondary">{t("access.card.roles")}</h3>
          <ul className="flex flex-wrap gap-1.5">
            {roles.map((role) => (
              <li key={role.id} data-person-role={role.id} className="inline-flex items-center gap-1 rounded-full bg-accent/15 py-0.5 ps-2.5 pe-2.5 text-[12px] text-accent-text">
                <bdi dir="auto">{role.name}</bdi>
                {role.from && <span className="sr-only">, {role.from === "account" ? t("access.card.fromAccount") : t("access.card.fromHeads", { departments: person.heads.join(", ") })}</span>}
                {role.kind === "clinic" && editable && (
                  <button type="button" onClick={() => onRemove(role.id)} aria-label={t("access.card.removeRole", { role: role.name })}
                    className="-me-1.5 flex size-5 cursor-pointer items-center justify-center rounded-full hover:bg-ink/[0.08] focus-visible:outline-2 focus-visible:outline-focus"><X size={12} aria-hidden="true" /></button>
                )}
              </li>
            ))}
          </ul>
          {editable && addable.length > 0 && (
            <div className="flex items-center gap-1.5 text-[13px] text-ink-secondary">
              <Plus size={14} aria-hidden="true" />
              <Select aria-label={t("access.card.addRole")} value="" onChange={(event) => { if (event.target.value) onAdd(event.target.value); }}>
                <option value="">{t("access.card.addRole")}</option>
                {addable.map((role) => (
                  <option key={role.roleId} value={role.roleId} disabled={!role.may}>{role.may ? role.name : `${role.name}: ${t(reasonFor(role.code))}`}</option>
                ))}
              </Select>
            </div>
          )}
          <p className="text-[12px] text-ink-secondary">{t("access.card.union", { name })}</p>
        </div>
      </section>
      <section data-person-summary="" className="flex flex-col gap-3 rounded-xl bg-card p-4">
        <h3 className="text-[12px] font-medium text-ink-secondary">{t("access.summary.title", { name })}</h3>
        <dl className="flex flex-col gap-1.5">
          {summary.map(([label, count]) => <div key={label} className={ROW}><dt>{label}</dt><dd className="tabular-nums">{count}</dd></div>)}
        </dl>
        {banner && <p data-person-banner="" className="flex items-start gap-2 rounded-lg bg-ink/[0.05] px-3 py-2 text-[13px] text-ink"><Info size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary" />{banner}</p>}
        {editable && <p className="flex items-start gap-2 rounded-lg bg-ink/[0.05] px-3 py-2 text-[13px] text-ink"><Info size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary" />{t("access.guard.note")}</p>}
        <button type="button" onClick={onAccessMap} className="ui-button self-start">{t("access.summary.accessMap")}</button>
      </section>
    </aside>
  );
}
