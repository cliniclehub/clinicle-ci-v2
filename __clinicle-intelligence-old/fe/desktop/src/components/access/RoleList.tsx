// The roles list of Settings → Roles (spec §C-3.4, M9): search, "Running the app" then "Clinic roles", a people count on each.
import { Lock, Search } from "lucide-react";

import type { RoleSummary } from "../../../../../be/ai/shared/access";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";

const APP_ROLE_IDS: readonly string[] = ["owner", "admin", "head", "staff"];
/** The app roles and the support role by their localized names; a clinic role keeps the name the clinic typed. */
export const roleLabel = (role: Pick<RoleSummary, "id" | "name">): string =>
  role.id === "platform" ? t("access.role.platform") : APP_ROLE_IDS.includes(role.id) ? t(`clinicRole.${role.id}` as LocaleKey) : role.name;

function Group({ label, roles, selected, onSelect }: { label: string; roles: RoleSummary[]; selected: string; onSelect: (id: string) => void }) {
  return (
    <section aria-label={label} className="flex flex-col gap-0.5">
      <h3 className="px-2 pb-1 pt-3 text-[12px] font-medium text-ink-secondary">{label}</h3>
      {roles.map((role) => (
        <button key={role.id} type="button" data-role={role.id} aria-current={role.id === selected ? "true" : undefined} onClick={() => onSelect(role.id)}
          className={cn("flex min-h-8 cursor-pointer items-center justify-between gap-2 rounded-lg px-2 text-start text-[13px] text-ink hover:bg-ink/[0.05] focus-visible:outline-2 focus-visible:outline-focus", role.id === selected && "bg-accent/15 font-medium")}>
          <span className="flex min-w-0 items-center gap-1.5"><bdi dir="auto" className="truncate">{roleLabel(role)}</bdi>{role.fixed && <Lock size={12} aria-hidden="true" className="shrink-0 text-ink-secondary" />}</span>
          <span className="shrink-0 tabular-nums text-ink-secondary" aria-label={t(role.people === 1 ? "access.roles.people.one" : "access.roles.people.other", { count: role.people })}>{role.people}</span>
        </button>
      ))}
    </section>
  );
}

export function RoleList({ roles, selected, query, onQuery, onSelect, onNew, canCreate }: {
  roles: RoleSummary[]; selected: string; query: string; onQuery: (query: string) => void; onSelect: (id: string) => void; onNew: () => void; canCreate: boolean;
}) {
  const needle = query.trim().toLowerCase();
  const shown = roles.filter((role) => roleLabel(role).toLowerCase().includes(needle));
  const clinic = shown.filter((role) => role.kind === "clinic");
  return (
    <nav aria-label={t("settings.page.roles")} className="rounded-xl bg-card p-2">
      <label className="relative block">
        <Search size={14} aria-hidden="true" className="pointer-events-none absolute inset-s-2.5 top-1/2 -translate-y-1/2 text-ink-secondary" />
        <input type="search" value={query} onChange={(event) => onQuery(event.target.value)} placeholder={t("access.roles.find")} aria-label={t("access.roles.find")}
          className="h-8 w-full rounded-lg bg-ink/[0.05] ps-8 pe-2 text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus-visible:outline-2 focus-visible:outline-focus" />
      </label>
      <div className="max-h-[60vh] overflow-y-auto">
        <Group label={t("access.roles.app")} roles={shown.filter((role) => role.kind === "app")} selected={selected} onSelect={onSelect} />
        {(clinic.length > 0 || needle === "") && <Group label={t("access.roles.clinic")} roles={clinic} selected={selected} onSelect={onSelect} />}
        {roles.every((role) => role.kind === "app") && (
          <div className="flex flex-col items-start gap-2 px-2 pb-2 text-[13px] text-ink-secondary">
            <p>{t("access.roles.empty.clinic")}</p>
            {canCreate && <button type="button" onClick={onNew} className="ui-button">{t("access.roles.new")}</button>}
          </div>
        )}
      </div>
    </nav>
  );
}
