// Settings → People → Departments (docs/agent-app/teams.md): who is in each department, who manages it, and its access
// level. An admin changes all three; a manager sees only the departments they manage and changes only who is in them.
// Every change saves at once; the server checks each one again (routes/team-roles.ts).
import { useState } from "react";
import { X } from "lucide-react";

import { nameFromEmail } from "../../../../be/ai/shared/bot-owner";
import type { DepartmentRequest } from "../../../../be/ai/shared/access";
import type { TeamAccess, TeamPeopleChange, TeamRolesPerson, WireTeamRoles } from "../../../../be/ai/shared/team-roles";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { changeTeamPeople, saveTeamAccess, useTeamRoles } from "@/state/team-roles";
import { can, headsOf, useViewer } from "../lib/viewer";
import { withdrawRequest } from "./access/api";
import { useDepartmentRequests } from "./access/requests";
import { CreateAccountDialog } from "./clinic/CreateAccountDialog";
import { Select } from "./Select";
import { SettingRow, SettingsGroup, SettingsRows, SettingsTag } from "./SettingsPrimitives";

const ACCESS: ReadonlyArray<{ level: TeamAccess; key: LocaleKey }> = [
  { level: "view", key: "departmentPeople.access.view" },
  { level: "chat", key: "departmentPeople.access.chat" },
  { level: "edit", key: "departmentPeople.access.edit" },
];

const departmentName = (department: string) => department || t("teamSettings.general");
const count = (n: number, one: LocaleKey, other: LocaleKey) => (n === 1 ? t(one) : t(other, { count: n }));

/** The section, or nothing for someone who is neither an admin nor a head of department, or where nobody else signs in.
 * `showAccess`: the access level row, a Team Cloud's (a clinic server has no such level). */
export function DepartmentPeopleSection({ showAccess = true }: { showAccess?: boolean }) {
  const roles = useTeamRoles(true);
  const viewer = useViewer();
  // A new account is a clinic server's (`POST /api/people`): by an admin anywhere, by a head in the departments they head.
  const clinic = viewer.kind === "person";
  // A head's additions wait for an admin (G4): the requests this head made, shown under the department's people.
  const { requests, reload } = useDepartmentRequests(clinic && headsOf(viewer).length > 0);
  if (!roles) return null;
  const mayCreate = (department: string) => clinic && department !== "" && (can(viewer, "people.create", "all") || (headsOf(viewer).includes(department) && can(viewer, "people.create", "headed")));
  return (
    <SettingsGroup label={t("departmentPeople.title")} block="departments"
      description={t(roles.admin ? "departmentHeads.introAdmin" : "departmentHeads.introHead")}>
      <div className="flex flex-col gap-3" data-department-people-list>
        {roles.teams.map((team) => <DepartmentPeople key={team.department} team={team} admin={roles.admin} people={roles.people} showAccess={showAccess} mayCreate={mayCreate(team.department)}
          pending={requests.filter((request) => request.department === team.department)} me={viewer.kind === "person" ? viewer.person.id : ""} onRequests={reload} />)}
      </div>
    </SettingsGroup>
  );
}

function DepartmentPeople({ team, admin, people, showAccess, mayCreate, pending, me, onRequests }: {
  team: WireTeamRoles; admin: boolean; people: TeamRolesPerson[]; showAccess: boolean; mayCreate: boolean;
  pending: DepartmentRequest[]; me: string; onRequests: () => Promise<void>;
}) {
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const name = departmentName(team.department);
  const nameOf = (email: string) => people.find((person) => person.email === email)?.name || nameFromEmail(email);
  const save = async (update: { access: TeamAccess } | TeamPeopleChange) => {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      // One address per change: people come and go by PATCH, so two people editing at once can't undo each other (K23).
      if ("access" in update) await saveTeamAccess(team.department, update.access);
      else {
        const answer = await changeTeamPeople(team.department, update);
        if ("request" in answer) {
          setNotice(t("access.requests.sent", { person: answer.request.person.name || nameOf(answer.request.person.email), department: name }));
          await onRequests();
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  const withdraw = async (request: DepartmentRequest) => {
    setError("");
    try { await withdrawRequest(request.id); await onRequests(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const byName = (emails: readonly string[]) => [...emails].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  const notManagers = people.filter((person) => !team.managers.includes(person.email));
  const notMembers = people.filter((person) => !team.members.includes(person.email));

  return (
    <div className="flex flex-col gap-1.5" data-department-people={team.department}>
      <SettingsRows selectWidth={200}>
        <SettingRow title={name} subtitle={`${count(team.members.length, "departmentPeople.peopleCount.one", "departmentPeople.peopleCount.other")} · ${count(team.managers.length, "departmentHeads.headCount.one", "departmentHeads.headCount.other")}`}>{null}</SettingRow>
        <SettingRow title={t("departmentHeads.heads")} subtitle={
          <Chips kind="managers" empty={t("departmentHeads.noHeads")} entries={byName(team.managers).map((email) => ({
            email, name: nameOf(email),
            remove: admin ? { label: t("departmentHeads.removeHead", { name: nameOf(email), department: name }), run: () => save({ remove: { managers: [email] } }) } : undefined,
          }))} />
        }>
          {admin && <AddPerson label={t("departmentHeads.addHeadTo", { department: name })} prompt={t("departmentHeads.addHead")} disabled={saving}
            people={notManagers} nameOf={nameOf} onPick={(email) => save({ add: { managers: [email] } })} kind="manager" />}
        </SettingRow>
        <SettingRow title={t("departmentPeople.people")} subtitle={<>
          <Chips kind="people" empty={t("departmentPeople.nobody")} entries={byName(team.members).map((email) => {
            const manager = team.managers.includes(email);
            // A manager stays in the department while they manage it: they leave it by no longer being a manager.
            return { email, name: nameOf(email), manager,
              remove: manager ? undefined : { label: t("departmentPeople.remove", { name: nameOf(email), department: name }), run: () => save({ remove: { members: [email] } }) } };
          })} />
          {pending.length > 0 && (
            <span className="mt-1 flex flex-wrap gap-1.5">
              {pending.map((request) => (
                <span key={request.id} data-department-request={request.id} className="inline-flex max-w-full items-center gap-1 rounded-full border border-dashed border-hairline py-0.5 pe-1 ps-2.5 text-[12px] leading-5 text-ink">
                  <bdi dir="auto" className="truncate">{request.person.name || request.person.email}</bdi>
                  <SettingsTag>{t("access.requests.pending")}</SettingsTag>
                  {request.requestedBy.id === me && <button type="button" onClick={() => void withdraw(request)} className="rounded-full px-1.5 text-ink-secondary hover:bg-ink/[0.08] hover:text-ink">{t("access.requests.withdraw")}</button>}
                </span>
              ))}
            </span>
          )}
        </>}>
          <span className="flex flex-wrap items-center gap-2">
            <AddPerson label={t("departmentPeople.addPersonTo", { department: name })} prompt={t("departmentPeople.addPerson")} disabled={saving}
              people={notMembers} nameOf={nameOf} onPick={(email) => save({ add: { members: [email] } })} kind="member" />
            {mayCreate && <button type="button" data-department-new-account={team.department} className="ui-button ui-button-sm" disabled={saving}
              aria-label={t("departmentHeads.newAccountIn", { department: name })} onClick={() => setCreating(true)}>{t("departmentHeads.newAccount")}</button>}
          </span>
        </SettingRow>
        {showAccess && <SettingRow title={t("departmentPeople.access")} subtitle={t("departmentPeople.accessHint")}>
          {admin ? (
            <Select aria-label={t("departmentPeople.accessFor", { department: name })} value={team.access} disabled={saving} data-department-access={team.department}
              onChange={(event) => void save({ access: event.target.value as TeamAccess })}>
              {ACCESS.map(({ level, key }) => <option key={level} value={level}>{t(key)}</option>)}
            </Select>
          ) : <span className="text-[13px] text-ink-secondary" data-department-access={team.department}>{t(ACCESS.find(({ level }) => level === team.access)!.key)}</span>}
        </SettingRow>}
      </SettingsRows>
      {creating && <CreateAccountDialog departments={[team.department]} lockDepartments onDone={() => setCreating(false)} />}
      {notice && <p role="status" className="px-4 text-[12px] leading-4 text-ink-secondary">{notice}</p>}
      {error && <p role="alert" className="px-4 text-[12px] leading-4 text-danger">{error}</p>}
    </div>
  );
}

function Chips({ kind, entries, empty }: {
  kind: "managers" | "people";
  entries: Array<{ email: string; name: string; manager?: boolean; remove?: { label: string; run: () => Promise<void> } }>;
  empty: string;
}) {
  if (!entries.length) return <span data-department-chips={kind}>{empty}</span>;
  return (
    <span data-department-chips={kind} className="mt-1 flex flex-wrap gap-1.5">
      {entries.map(({ email, name, manager, remove }) => (
        <span key={email} title={email} data-department-person={email}
          className="inline-flex max-w-full items-center gap-1 rounded-full bg-ink/[0.06] py-0.5 pe-1 ps-2.5 text-[12px] leading-5 text-ink">
          <span className="truncate">{name}</span>
          {manager && <SettingsTag>{t("departmentHeads.head")}</SettingsTag>}
          {remove ? (
            <button type="button" aria-label={remove.label} data-department-remove={email} onClick={() => void remove.run()}
              className="flex size-5 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.08] hover:text-ink">
              <X size={12} aria-hidden="true" />
            </button>
          ) : <span className="w-1.5" aria-hidden="true" />}
        </span>
      ))}
    </span>
  );
}

function AddPerson({ label, prompt, people, nameOf, onPick, disabled, kind }: {
  label: string; prompt: string; people: TeamRolesPerson[]; nameOf: (email: string) => string; onPick: (email: string) => void; disabled: boolean;
  kind: "manager" | "member";
}) {
  return (
    <Select aria-label={label} value="" disabled={disabled || people.length === 0} data-department-add={kind}
      onChange={(event) => { if (event.target.value) onPick(event.target.value); }}>
      <option value="">{people.length ? prompt : t("departmentPeople.everyoneIn")}</option>
      {[...people].sort((a, b) => nameOf(a.email).localeCompare(nameOf(b.email))).map((person) => (
        <option key={person.email} value={person.email}>{person.name ? `${person.name} (${person.email})` : person.email}</option>
      ))}
    </Select>
  );
}
