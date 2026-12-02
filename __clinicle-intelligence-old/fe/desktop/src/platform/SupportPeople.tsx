// Support's People tab (SPEC-P34.md P3 §3.9): the clinic's people with their roles and departments. A person opens their
// effective access, read-only, from GET /api/access/people/:id in the shared permission table, which imports no store; every
// box is shown as one nobody may change here (the server refuses support every write as well).
import { useEffect, useMemo, useState } from "react";

import type { AccessCatalog, PersonAccess } from "../../../../be/ai/shared/access";
import { formatLocale, t } from "@/lib/i18n";
import { Legend, PermissionTable } from "../components/access/PermissionTable";
import { call, TABLE_BOX, TD, TH } from "./platform-parts";

/** GET /api/platform/people (routes/platform.ts SupportPerson). */
interface SupportPerson { id: string; name: string; email: string; role: string; status: string; departments: string[]; heads: string[]; clinicRoles: Array<{ id: string; name: string }> }
const NO_DRAFTS = new Map();
const NOTHING = () => {};

function Access({ person, onClose }: { person: SupportPerson; onClose: () => void }) {
  const [shown, setShown] = useState<{ catalog: AccessCatalog; access: PersonAccess } | null>(null);
  const [failed, setFailed] = useState("");
  useEffect(() => {
    void Promise.all([call<AccessCatalog>("/api/access/catalog"), call<PersonAccess>(`/api/access/people/${encodeURIComponent(person.id)}`)])
      .then(([catalog, access]) => setShown({ catalog, access }), (cause: Error) => setFailed(cause.message));
  }, [person.id]);
  const boxes = useMemo(() => shown?.access.boxes.map((box) => ({ ...box, mayChange: false })) ?? [], [shown]);
  const name = person.name || person.email;
  return (
    <section aria-label={t("platform.people.accessFor", { name })} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="min-w-0 flex-1 text-[15px] font-semibold"><bdi dir="auto">{t("platform.people.accessFor", { name })}</bdi></h3>
        <button type="button" onClick={onClose} className="ui-button">{t("common.close")}</button>
      </div>
      <p className="text-[12px] text-ink-secondary">{t("platform.people.readOnly")}</p>
      {failed && <p role="alert" className="text-[13px] text-danger">{failed}</p>}
      {shown && (
        <>
          <Legend mode="person" name={name} />
          <PermissionTable catalog={shown.catalog} boxes={boxes} items={shown.access.items} mode="person" subject={name} drafts={NO_DRAFTS}
            departments={new Intl.ListFormat(formatLocale(), { type: "conjunction" }).format(person.departments) || "—"} rtl={document.documentElement.dir === "rtl"} onChange={NOTHING} />
        </>
      )}
    </section>
  );
}

export function SupportPeople() {
  const [people, setPeople] = useState<SupportPerson[] | null>(null);
  const [opened, setOpened] = useState<SupportPerson | null>(null);
  const [failed, setFailed] = useState("");
  useEffect(() => { void call<{ people: SupportPerson[] }>("/api/platform/people").then((answer) => setPeople(answer.people), (cause: Error) => setFailed(cause.message)); }, []);
  if (failed) return <p role="alert" className="text-[13px] text-danger">{failed}</p>;
  if (!people) return null;
  if (opened) return <Access person={opened} onClose={() => setOpened(null)} />;
  if (people.length === 0) return <p className="text-[13px] text-ink-secondary">{t("platform.empty")}</p>;
  const list = new Intl.ListFormat(formatLocale(), { type: "conjunction" });
  return (
    <div className={TABLE_BOX}>
      <table className="w-full text-[13px]">
        <thead><tr>{(["person", "role", "departments", "roles"] as const).map((key) => <th key={key} scope="col" className={TH}>{t(`platform.people.col.${key}`)}</th>)}<th className={TH} /></tr></thead>
        <tbody>
          {people.map((person) => (
            <tr key={person.id} data-support-person={person.id} className="border-t border-hairline/25">
              <td className={TD}>
                <bdi dir="auto" className="block">{person.name || person.email}</bdi>
                {person.name && <bdi dir="ltr" className="block text-start text-[12px] text-ink-secondary">{person.email}</bdi>}
              </td>
              <td className={TD}>{person.role}</td>
              <td className={TD}><bdi dir="auto">{person.departments.length ? list.format(person.departments) : "—"}</bdi></td>
              <td className={TD}><bdi dir="auto">{person.clinicRoles.length ? list.format(person.clinicRoles.map(({ name }) => name)) : "—"}</bdi></td>
              <td className={`${TD} text-end`}><button type="button" onClick={() => setOpened(person)} className="ui-button">{t("platform.people.access")}</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
