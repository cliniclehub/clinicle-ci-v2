// New account (spec D§3.5, K21): name and email, a role from `creatableRoles`, departments from `creatableDepartments`
// (a head chooses among those they head, at least one). The answer's temporary password replaces the form and is held only
// in this component's state until Done.
import { useState } from "react";

import { t } from "@/lib/i18n";
import { useTeamRoles } from "@/state/team-roles";
import { creatableDepartments, creatableRoles } from "../../lib/clinic-rules";
import { useViewer } from "../../lib/viewer";
import { Select } from "../Select";
import { createPerson } from "./clinic-api";
import { ClinicModal } from "./ClinicModal";
import { TemporaryPassword } from "./TemporaryPassword";

const INPUT = "mt-1 w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink focus:border-focus focus:outline-none";

export function CreateAccountDialog({ departments, lockDepartments = false, onDone }: {
  /** Offer only these departments (a department's own "New account"). */
  departments?: string[];
  /** Put the new account in exactly `departments`, with no choice and the Staff role. */
  lockDepartments?: boolean;
  onDone: () => void;
}) {
  const viewer = useViewer();
  const roles = useTeamRoles(true);
  const everyDepartment = (roles?.teams ?? []).map((team) => team.department).filter(Boolean);
  const offered = creatableDepartments(viewer, everyDepartment);
  const choices = departments ? offered.choices.filter((department) => departments.includes(department)) : offered.choices;
  const required = offered.required || lockDepartments;
  const kinds = creatableRoles(viewer);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"staff" | "admin">("staff");
  const [chosen, setChosen] = useState<string[]>(lockDepartments ? choices : []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [made, setMade] = useState<{ name: string; password: string } | null>(null);
  const picked = lockDepartments ? choices : chosen;
  const missing = required && picked.length === 0;
  const ready = name.trim() !== "" && email.trim() !== "" && !missing && kinds.length > 0;

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      const answer = await createPerson({
        email: email.trim().toLowerCase(), name: name.trim(), role: lockDepartments || !kinds.includes(role) ? "staff" : role, departments: picked,
      });
      setMade({ name: answer.person.name || answer.person.email, password: answer.temporaryPassword });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const toggle = (department: string) => setChosen((now) => (now.includes(department) ? now.filter((entry) => entry !== department) : [...now, department]));

  return (
    <ClinicModal label={t("clinicPeople.createTitle")} onClose={busy ? () => {} : onDone}>
      {made ? <TemporaryPassword name={made.name} password={made.password} onDone={onDone} /> : (
        <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <h2 className="text-[15px] font-semibold">{t("clinicPeople.createTitle")}</h2>
          <label className="mt-4 block text-[12px] text-ink-secondary">{t("clinicPeople.name")}
            <input value={name} maxLength={100} required autoComplete="off" disabled={busy} onChange={(event) => setName(event.target.value)} className={INPUT} />
          </label>
          <label className="mt-3 block text-[12px] text-ink-secondary">{t("clinicPeople.email")}
            <input value={email} type="email" required autoComplete="off" spellCheck={false} disabled={busy} onChange={(event) => setEmail(event.target.value)} className={INPUT} />
          </label>
          {!lockDepartments && kinds.length > 1 && (
            <label className="mt-3 block text-[12px] text-ink-secondary">{t("clinicPeople.role")}
              <Select value={role} disabled={busy} onChange={(event) => setRole(event.target.value as "staff" | "admin")} className="mt-1 w-full">
                {kinds.map((kind) => <option key={kind} value={kind}>{t(kind === "admin" ? "clinicRole.admin" : "clinicRole.staff")}</option>)}
              </Select>
            </label>
          )}
          {!lockDepartments && choices.length > 0 && (
            <fieldset className="mt-3" data-account-departments="">
              <legend className="text-[12px] text-ink-secondary">{t("clinicPeople.departments")}</legend>
              {offered.required && <p className="mt-0.5 text-[12px] text-ink-secondary">{t("clinicPeople.headHint")}</p>}
              <div className="mt-1 flex flex-col gap-1">
                {choices.map((department) => (
                  <label key={department} className="flex items-center gap-2 text-[13px] text-ink">
                    <input type="checkbox" checked={chosen.includes(department)} disabled={busy} onChange={() => toggle(department)} />
                    <bdi>{department}</bdi>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {missing && <p className="mt-2 text-[12px] text-ink-secondary">{t("clinicPeople.needDepartment")}</p>}
          {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" disabled={busy} onClick={onDone} className="rounded-lg px-3 py-2 text-[13px] text-ink-secondary hover:bg-raised disabled:opacity-40">{t("common.cancel")}</button>
            <button type="submit" disabled={!ready || busy} className="rounded-lg bg-accent px-3 py-2 text-[13px] font-medium text-white disabled:opacity-40">
              {t(busy ? "clinicPeople.creating" : "clinicPeople.create")}
            </button>
          </div>
        </form>
      )}
    </ClinicModal>
  );
}
