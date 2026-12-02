// A role's People tab (spec §C-3.4): who holds it, with × on a clinic role. The app roles come from an account or from
// heading a department, so they are read-only here, with the line that says where to change it.
import { useCallback, useEffect, useState } from "react";
import { X } from "lucide-react";

import type { RolePerson, RoleSummary } from "../../../../../be/ai/shared/access";
import { t } from "@/lib/i18n";
import { removeRoleFrom, rolePeople } from "./api";

export function RolePeople({ role, version, canEdit, reloadKey, onChanged }: {
  role: RoleSummary; version: string; canEdit: boolean; reloadKey: string; onChanged: () => void;
}) {
  const [people, setPeople] = useState<RolePerson[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try { setPeople((await rolePeople(role.id)).people); setError(""); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }, [role.id]);
  useEffect(() => { void load(); }, [load, reloadKey]);
  const remove = async (person: RolePerson) => {
    try { await removeRoleFrom(person.id, role.id, version); await load(); onChanged(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const note = role.id === "head" ? t("access.roles.fromHeads") : role.kind === "app" ? t("access.roles.fromAccount") : "";
  return (
    <div className="flex flex-col gap-2">
      {note && <p className="text-[13px] text-ink-secondary">{note}</p>}
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      {people?.length === 0 && <p className="text-[13px] text-ink-secondary">{t("access.roles.empty.people")}</p>}
      <ul>
        {people?.map((person) => (
          <li key={person.id} data-role-person={person.id} className="flex items-center justify-between gap-3 border-b border-hairline/20 py-2 text-[13px]">
            <span className="min-w-0">
              <bdi dir="auto" className="block break-words text-ink">{person.name || person.email}</bdi>
              <span className="block text-[12px] text-ink-secondary"><bdi dir="auto">{person.departments.join(", ") || "—"}</bdi></span>
            </span>
            <span className="flex shrink-0 items-center gap-3 text-[12px] text-ink-secondary">
              {person.personalChanges > 0 && <span>{t(person.personalChanges === 1 ? "access.bar.personal.one" : "access.bar.personal.other", { count: person.personalChanges })}</span>}
              {role.kind === "clinic" && canEdit && (
                <button type="button" onClick={() => void remove(person)} aria-label={t("access.roles.removePerson", { name: person.name || person.email })}
                  className="flex size-6 cursor-pointer items-center justify-center rounded-md hover:bg-ink/[0.06] focus-visible:outline-2 focus-visible:outline-focus"><X size={14} aria-hidden="true" /></button>
              )}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
