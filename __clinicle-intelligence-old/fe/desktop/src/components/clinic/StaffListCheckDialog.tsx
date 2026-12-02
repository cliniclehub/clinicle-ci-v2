// People → Check a staff list (SPEC-P34.md P5 §3.9): the clinic's staff list (.xlsx) is read here to base64 and sent to the
// dry run, which answers counts and problems and saves nothing. The owner's row, the role names that make an admin and the
// pilot departments are inputs of each check ("Check again" sends them again). The file lives in this component's state
// only: never stored in the browser, dropped when the dialog closes. Importing waits for username sign-in, so its button
// stays off. Department and role names are the clinic's own words and read in `<bdi>`.
import { useRef, useState, type ReactNode } from "react";
import { FileUp, X } from "lucide-react";

import type { ImportPlan } from "../../../../../be/ai/shared/people-import";
import { cn } from "@/lib/cn";
import { formatLocale, t } from "@/lib/i18n";
import { checkStaffList } from "./clinic-api";
import { ClinicModal } from "./ClinicModal";

const INPUT = "mt-1 w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink focus:border-focus focus:outline-none";
const LINE = "flex items-baseline justify-between gap-3 border-b border-hairline/20 py-2 text-[13px] last:border-b-0";
const NOTE = "text-[12px] text-ink-secondary";
const ROLES_MAX = 20;
const NAME_MAX = 60;

const readBase64 = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(",") + 1));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

/** One report line: its words, and its value at the end. A problem reads in the danger colour. */
function Line({ label, value, problem = false, ...data }: { label: ReactNode; value: ReactNode; problem?: boolean; [attribute: `data-${string}`]: string }) {
  return (
    <li className={cn(LINE, problem && "text-danger")} {...data} {...(problem ? { "data-import-problem": "" } : {})}>
      <span className="min-w-0">{label}</span>
      <span className={cn("text-end tabular-nums", !problem && "text-ink-secondary")}>{value}</span>
    </li>
  );
}
const Section = ({ id, children }: { id: string; children: ReactNode }) => (
  <section data-import-section={id} className="mt-4">
    <h3 className="text-[12px] font-medium text-ink-secondary">{t(`clinicPeople.import.section.${id}` as "clinicPeople.import.section.people")}</h3>
    <ul>{children}</ul>
  </section>
);

export function StaffListCheckDialog({ onClose }: { onClose: () => void }) {
  const picker = useRef<HTMLInputElement>(null);
  // Only the latest check's answer counts: a slower one that left earlier is dropped.
  const latest = useRef(0);
  const [file, setFile] = useState<{ name: string; base64: string } | null>(null);
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [pilot, setPilot] = useState<string[]>([]);
  const [adminRoles, setAdminRoles] = useState<string[]>([]);
  const [roleDraft, setRoleDraft] = useState("");
  const [ownerRow, setOwnerRow] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const rowNumber = /^\d+$/u.test(ownerRow.trim()) ? Number(ownerRow.trim()) : undefined;

  const check = async (base64: string, choices: { pilot: string[] }) => {
    const mine = ++latest.current;
    setBusy(true);
    setError("");
    try {
      const answer = await checkStaffList({ file: base64, pilotDepartments: choices.pilot, adminRoles, ...(rowNumber !== undefined ? { ownerRow: rowNumber } : {}) });
      if (mine === latest.current) setPlan(answer.plan);
    } catch (cause) {
      if (mine !== latest.current) return;
      // The ticks were boxes of the plan that is dropped here: sending them again could be refused again.
      setPlan(null);
      setPilot([]);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mine === latest.current) setBusy(false);
    }
  };
  const choose = async (picked: File | undefined) => {
    if (!picked) return;
    setPlan(null);
    setPilot([]);
    try {
      const base64 = await readBase64(picked);
      setFile({ name: picked.name, base64 });
      await check(base64, { pilot: [] });
    } catch {
      setFile(null);
      setError(t("serverError.import.unreadable"));
    }
  };
  const addRole = () => {
    const name = roleDraft.trim().slice(0, NAME_MAX);
    if (name && adminRoles.length < ROLES_MAX && !adminRoles.some((held) => held.toLowerCase() === name.toLowerCase())) setAdminRoles([...adminRoles, name]);
    setRoleDraft("");
  };
  const togglePilot = (department: string) => setPilot((now) => (now.includes(department) ? now.filter((entry) => entry !== department) : [...now, department]));
  const rowsOf = (rows: number[]) => t(rows.length === 1 ? "clinicPeople.import.row" : "clinicPeople.import.rows", { rows: new Intl.ListFormat(formatLocale(), { type: "unit", style: "short" }).format(rows.map(String)) });

  const { people, roles, top, accounts } = plan ?? {} as Partial<ImportPlan>;
  return (
    <ClinicModal label={t("clinicPeople.import.title")} width="wide" onClose={onClose}>
      <h2 className="text-[15px] font-semibold">{t("clinicPeople.import.title")}</h2>
      <p className={`mt-1 ${NOTE}`}>{t("clinicPeople.import.intro")}</p>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy} onClick={() => picker.current?.click()} className="ui-button"><FileUp size={13} aria-hidden="true" />{t("clinicPeople.import.choose")}</button>
        <input ref={picker} type="file" accept=".xlsx" className="hidden" onChange={(event) => { void choose(event.target.files?.[0]); event.target.value = ""; }} />
        {file && <bdi dir="auto" className="min-w-0 truncate text-[13px] text-ink">{file.name}</bdi>}
        <button type="button" disabled={busy || !file} onClick={() => void check(file!.base64, { pilot })} className="ui-button ms-auto">{t(busy ? "clinicPeople.import.checking" : "clinicPeople.import.check")}</button>
      </div>

      <div className="mt-3">
        <label className="block text-[12px] text-ink-secondary" htmlFor="staff-list-admin-role">{t("clinicPeople.import.adminRoles")}</label>
        <div className="mt-1 flex gap-2">
          <input id="staff-list-admin-role" data-import-field="admin-role" value={roleDraft} maxLength={NAME_MAX} autoComplete="off" disabled={adminRoles.length >= ROLES_MAX}
            onChange={(event) => setRoleDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addRole(); } }}
            className="w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink focus:border-focus focus:outline-none" />
          <button type="button" data-import-add-role="" disabled={roleDraft.trim() === ""} onClick={addRole} className="ui-button">{t("clinicPeople.import.addRole")}</button>
        </div>
        {adminRoles.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-1">
            {adminRoles.map((name) => (
              <li key={name} className="flex items-center gap-1 rounded-full bg-control py-0.5 ps-2 pe-1 text-[12px] text-ink">
                <bdi dir="auto">{name}</bdi>
                <button type="button" data-import-remove-role={name} aria-label={t("clinicPeople.import.removeRole", { name })} onClick={() => setAdminRoles(adminRoles.filter((held) => held !== name))}
                  className="ui-icon-button size-5"><X size={12} aria-hidden="true" /></button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <label className="mt-3 block text-[12px] text-ink-secondary">{t("clinicPeople.import.ownerRow")}
        <input data-import-field="owner-row" type="number" inputMode="numeric" min={1} max={100000} value={ownerRow} onChange={(event) => setOwnerRow(event.target.value)} className={cn(INPUT, "block max-w-[160px] tabular-nums")} />
      </label>
      <p className={`mt-1 ${NOTE}`}>{t("clinicPeople.import.ownerHint")}</p>

      {error && <p role="alert" className="mt-3 text-[13px] text-danger">{error}</p>}
      {plan && people && roles && top && accounts && (
        <div aria-live="polite">
          {plan.blocking > 0 && <p data-import-blocking="" className="mt-4 text-[13px] font-medium text-danger">{t("clinicPeople.import.blocking", { count: plan.blocking })}</p>}
          <Section id="people">
            <Line label={t("clinicPeople.import.kept")} value={people.kept} />
            {people.repeatedRows.length > 0 && <Line label={t("clinicPeople.import.repeated")} value={rowsOf(people.repeatedRows)} />}
            {people.inactiveInSource > 0 && <Line label={t("clinicPeople.import.inactive")} value={people.inactiveInSource} />}
            {people.sameName.map(({ rows }) => <Line key={rows.join()} problem label={t("clinicPeople.import.sameName")} value={rowsOf(rows)} />)}
            {people.missingName.length > 0 && <Line problem label={t("clinicPeople.import.missingName")} value={rowsOf(people.missingName)} />}
            {people.nameTooLong.length > 0 && <Line problem label={t("clinicPeople.import.nameTooLong")} value={rowsOf(people.nameTooLong)} />}
            {people.noDepartment > 0 && <Line label={t("clinicPeople.import.noDepartment")} value={people.noDepartment} />}
          </Section>
          <Section id="departments">
            {plan.departments.map((department) => {
              const problem = department.match === "invalid" || department.full === true;
              return (
                <Line key={department.sheetName} problem={problem}
                  label={<label className="flex items-center gap-2">
                    {/* An invalid name (over 60 characters) is never a pilot: the check refuses it. */}
                    {department.match === "invalid" ? <span aria-hidden="true" className="inline-block size-[13px]" />
                      : <input type="checkbox" data-import-pilot={department.sheetName} checked={pilot.includes(department.sheetName)} disabled={busy} onChange={() => togglePilot(department.sheetName)} />}
                    <bdi dir="auto">{department.sheetName}</bdi>
                  </label>}
                  value={`${department.people} · ${t(`clinicPeople.import.dept.${department.match}` as "clinicPeople.import.dept.create")}${department.full ? ` · ${t("clinicPeople.import.dept.full")}` : ""}`} />
              );
            })}
          </Section>
          <p className={`mt-1 ${NOTE}`}><span className="block text-ink">{t("clinicPeople.import.pilot")}</span>{t("clinicPeople.import.pilotHint")}</p>
          <Section id="roles">
            {roles.known.map((role) => (
              <Line key={role.name} label={<><bdi dir="auto">{role.name}</bdi>{role.roleId === null && <span className={`ms-2 ${NOTE}`}>{t("clinicPeople.import.adminOnly")}</span>}</>} value={role.people} />
            ))}
            {roles.aliases?.map((alias) => (
              <Line key={`alias:${alias.name}`} data-import-alias={alias.name} problem={alias.broken === true} value={alias.people}
                label={<><bdi dir="auto">{alias.name}</bdi><span className={`ms-2 ${NOTE}`}>{t(alias.broken ? "clinicPeople.import.aliasBroken" : "clinicPeople.import.alias")}</span></>} />
            ))}
            {roles.repeatedInCell > 0 && <Line label={t("clinicPeople.import.repeatedInCell")} value={roles.repeatedInCell} />}
            {roles.noRole > 0 && <Line label={t("clinicPeople.import.noRole")} value={roles.noRole} />}
          </Section>
          {([["unsplit", roles.unsplit], ["ambiguous", roles.ambiguous]] as const).filter(([, groups]) => groups.length > 0).map(([kind, groups]) => (
            <div key={kind} data-import-roles-note={kind}>
              <p className={`mt-1 ${NOTE}`}>{t(`clinicPeople.import.${kind}`)}</p>
              <ul>{groups.map((group) => <Line key={group.text} label={<bdi dir="auto">{group.text}</bdi>} value={rowsOf(group.rows)} />)}</ul>
            </div>
          ))}
          <Section id="top">
            {top.owner ? <Line label={t("clinicPeople.import.ownerRowLine")} value={<>{rowsOf([top.owner.row])}{top.owner.department && <> · <bdi dir="auto">{top.owner.department}</bdi></>}</>} />
              : top.ownerRowInvalid ? <Line problem label={t("clinicPeople.import.ownerRowLine")} value={t("clinicPeople.import.ownerRowInvalid")} />
              : <Line label={t("clinicPeople.import.ownerRowLine")} value={t("clinicPeople.import.ownerNone")} />}
            <Line label={t("clinicPeople.import.admins")} value={top.admins.rows.length > 0 ? rowsOf(top.admins.rows) : 0} />
          </Section>
          <Section id="accounts">
            <Line label={t("clinicPeople.import.wouldCreate")} value={accounts.wouldCreate} />
            <Line label={t("clinicPeople.import.active")} value={accounts.active} />
            <Line label={t("clinicPeople.import.held")} value={accounts.held} />
            <Line label={t("clinicPeople.import.existing")} value={accounts.existing} />
          </Section>
          <p className={`mt-1 ${NOTE}`}>{t("clinicPeople.import.unmatched")}</p>
          {plan.truncated && <p className={`mt-1 ${NOTE}`}>{t("clinicPeople.import.truncated")}</p>}
        </div>
      )}

      <div className="mt-5 flex items-center justify-end gap-2">
        <p id="staff-list-waits" className={`me-auto ${NOTE}`}>{t("clinicPeople.import.waits")}</p>
        <button type="button" onClick={onClose} className="ui-button">{t("common.cancel")}</button>
        <button type="button" disabled aria-describedby="staff-list-waits" className="ui-button ui-button-primary">{t("clinicPeople.import.apply")}</button>
      </div>
    </ClinicModal>
  );
}
