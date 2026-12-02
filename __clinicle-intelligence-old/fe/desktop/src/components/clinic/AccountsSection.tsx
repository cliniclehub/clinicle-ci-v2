// Settings → People → Accounts on a clinic server (spec D§3.5, K2): everyone who signs in with an email and password, and
// what the viewer may do to each (clinic-rules `accountActions`; the server checks every request again).
import { useCallback, useEffect, useState } from "react";
import { Ellipsis, FileCheck, Plus } from "lucide-react";

import type { PeopleListing, WirePerson } from "../../../../../be/ai/shared/clinic";
import { listenLiveFrames } from "@/lib/live-events";
import { formatLocale, t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { accountActions, type AccountAction } from "../../lib/clinic-rules";
import { can, refreshViewer, useViewer } from "../../lib/viewer";
import { openPerson } from "../access/access-nav";
import { BulkBar } from "../access/BulkBar";
import { BulkEditDialog } from "../access/BulkEditDialog";
import { ConfirmDialog } from "../ConfirmDialog";
import { SidebarPopoverMenu } from "../SidebarPopoverMenu";
import { SettingsGroup } from "../SettingsPrimitives";
import { changePerson, listPeople, resetPassword, transferOwner } from "./clinic-api";
import { ClinicModal } from "./ClinicModal";
import { CreateAccountDialog } from "./CreateAccountDialog";
import { StaffListCheckDialog } from "./StaffListCheckDialog";
import { TemporaryPassword } from "./TemporaryPassword";

// One grid for the heading and every row (rows are `contents` from md up), so the columns line up under their headings;
// on a phone each row is a card: the person first, then the rest, and the actions under them. A row is one line: Permissions
// is its one button and the other actions are in its menu.
const GRID = "grid grid-cols-1 md:grid-cols-[minmax(9rem,2fr)_auto_minmax(5rem,1fr)_auto_auto] md:items-center md:gap-x-3";
// With the select column of bulk edit (who may change permissions), one narrow column first.
const GRID_SELECT = "grid grid-cols-1 md:grid-cols-[auto_minmax(9rem,2fr)_auto_minmax(5rem,1fr)_auto_auto] md:items-center md:gap-x-3";
const HEAD = "whitespace-nowrap border-b border-hairline/40 pb-2";
const CELL = "md:border-b md:border-hairline/20 md:py-2";
const ACTION_ORDER: AccountAction[] = ["reset", "makeAdmin", "makeStaff", "disable", "enable", "makeOwner"];
const ACTION_KEY = {
  reset: "clinicPeople.resetPassword", makeAdmin: "people.makeAdmin", makeStaff: "clinicPeople.makeStaff",
  disable: "clinicPeople.disable", enable: "clinicPeople.enable", makeOwner: "clinicPeople.makeOwner",
} as const;

const label = (person: WirePerson) => person.name || person.email;
const roleKey = (person: WirePerson) =>
  person.role === "owner" ? "clinicRole.owner" : person.role === "admin" ? "clinicRole.admin" : person.heads.length > 0 ? "clinicRole.head" : "clinicRole.staff";
const dateOf = (at: number | null) => (at === null ? t("people.never") : new Date(at).toLocaleDateString(formatLocale()));

type Pending = { kind: "reset" | "disable" | "makeOwner"; person: WirePerson };

export function AccountsSection() {
  const viewer = useViewer();
  const [listing, setListing] = useState<PeopleListing | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [checking, setChecking] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [temporary, setTemporary] = useState<{ name: string; password: string } | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [bulk, setBulk] = useState(false);
  const [done, setDone] = useState("");

  const load = useCallback(async () => {
    try {
      setListing(await listPeople());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);
  useEffect(() => {
    void load();
    return listenLiveFrames({
      onFrame: (frame) => { if (frame.kind === "people" || frame.kind === "team.roles") void load(); },
      onMissedFrames: () => void load(),
    });
  }, [load]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const act = (action: AccountAction, person: WirePerson) => {
    if (action === "reset" || action === "disable" || action === "makeOwner") return setPending({ kind: action, person });
    void run(async () => {
      await changePerson(person.id, action === "enable" ? { status: "active" } : { role: action === "makeAdmin" ? "admin" : "staff" });
      await load();
    });
  };
  const confirm = () => {
    const current = pending;
    setPending(null);
    if (!current) return;
    const { kind, person } = current;
    void run(async () => {
      if (kind === "reset") {
        const answer = await resetPassword(person.id);
        setTemporary({ name: label(person), password: answer.temporaryPassword });
      } else if (kind === "disable") {
        await changePerson(person.id, { status: "disabled" });
      } else {
        await transferOwner(person.id);
        await refreshViewer();
      }
      await load();
    });
  };

  const people = listing?.people ?? [];
  // Bulk edit: your own row and the owner's have no box (the server would refuse them anyway).
  const mayEdit = can(viewer, "access.edit"), mayView = can(viewer, "access.view");
  const selectable = mayEdit ? people.filter((person) => person.id !== listing?.you && person.role !== "owner") : [];
  const chosen = selectable.filter((person) => selected.has(person.id));
  const pick = (id: string) => setSelected((held) => { const next = new Set(held); if (!next.delete(id)) next.add(id); return next; });
  const list = new Intl.ListFormat(formatLocale(), { type: "conjunction" });
  const name = pending ? label(pending.person) : "";
  return (
    <SettingsGroup label={t("clinicPeople.title")} block="accounts" description={t("clinicPeople.subtitle")}
      actions={<>
        <button type="button" onClick={() => setCreating(true)} className="ui-button ui-button-primary"><Plus size={13} />{t("clinicPeople.new")}</button>
        {can(viewer, "people.create", "all") && <button type="button" onClick={() => setChecking(true)} className="ui-button"><FileCheck size={13} />{t("clinicPeople.import.open")}</button>}
      </>}>
      {chosen.length > 0 && <BulkBar count={chosen.length} onChange={() => setBulk(true)} onClear={() => setSelected(new Set())} />}
      <div data-accounts="" className={cn(mayEdit ? GRID_SELECT : GRID, "rounded-xl bg-card px-4 py-2")}>
        <div data-accounts-head="" className="hidden text-[12px] font-medium uppercase tracking-wide text-ink-secondary md:contents">
          {mayEdit && <span className={HEAD}><input type="checkbox" data-select-all="" aria-label={t("access.bulk.selectAll")} checked={chosen.length > 0 && chosen.length === selectable.length}
            onChange={() => setSelected(chosen.length === selectable.length ? new Set() : new Set(selectable.map((person) => person.id)))} /></span>}
          <span className={HEAD}>{t("people.colPerson")}</span>
          <span className={HEAD}>{t("people.colRole")}</span>
          <span className={HEAD}>{t("clinicPeople.colDepartments")}</span>
          <span className={cn(HEAD, "text-end")}>{t("clinicPeople.colLastSignIn")}</span>
          <span className={HEAD} />
        </div>
        {people.map((person) => {
          const actions = accountActions(viewer, person);
          const more = ACTION_ORDER.filter((action) => actions.has(action))
            .map((action) => ({ key: action, label: t(ACTION_KEY[action]), disabled: busy, onSelect: () => act(action, person) }));
          return (
            <div key={person.id} data-account={person.id} className="flex flex-col gap-1 border-b border-hairline/20 py-3 text-[13px] md:contents">
              {mayEdit && (selectable.includes(person)
                ? <span className={CELL}><input type="checkbox" data-select={person.id} aria-label={t("access.bulk.select", { name: label(person) })} checked={selected.has(person.id)} onChange={() => pick(person.id)} /></span>
                : <span aria-hidden="true" className={cn("hidden md:block", CELL)} />)}
              <span className={cn("min-w-0", CELL)}>
                <span className="block break-words text-ink"><bdi dir="auto">{label(person)}</bdi>{person.id === listing?.you && <span className="ms-2 text-[12px] text-ink-secondary">{t("clinicPeople.you")}</span>}</span>
                {person.name && <span className="block text-[12px] text-ink-secondary"><bdi dir="ltr" className="inline-block max-w-full break-all text-start">{person.email}</bdi></span>}
              </span>
              <span className={cn("flex flex-wrap items-center gap-1", CELL)}>
                <span data-account-role="" className={cn("whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium", person.role === "staff" ? "bg-control text-ink-secondary" : "bg-accent/15 text-accent")}>{t(roleKey(person))}</span>
                {person.status === "disabled" && <span data-account-tag="disabled" className="rounded-full bg-danger/10 px-2 py-0.5 text-[11px] text-danger">{t("clinicPeople.disabled")}</span>}
                {person.mustChangePassword && <span data-account-tag="temporary" className="rounded-full bg-warning/10 px-2 py-0.5 text-[11px] text-ink-secondary">{t("clinicPeople.temporary")}</span>}
              </span>
              <span data-account-departments="" className={cn("min-w-0 text-ink-secondary", CELL)}>{person.departments.length ? list.format(person.departments) : "—"}</span>
              <span className={cn("whitespace-nowrap tabular-nums text-ink-secondary md:text-end", CELL)}>{dateOf(person.lastSignInAt)}</span>
              <span className={cn("flex items-center gap-1 text-[12px] md:justify-end", CELL)}>
                {mayView && <button type="button" data-account-permissions="" aria-label={t("access.person.openFor", { name: label(person) })} onClick={() => openPerson(person.id)} className="whitespace-nowrap text-ink-secondary hover:text-ink hover:underline">{t("access.person.open")}</button>}
                {more.length > 0 && <span data-account-more="">
                  <SidebarPopoverMenu items={more} ariaLabel={t("clinicPeople.menu", { name: label(person) })} triggerTitle={t("clinicPeople.menu", { name: label(person) })} align="end" triggerClassName="shrink-0"
                    renderTrigger={({ open }) => <span className={cn("ui-icon-button size-7", open && "bg-raised text-ink")}><Ellipsis size={16} aria-hidden="true" /></span>} />
                </span>}
                {/* A row with no menu keeps its slot, so every Permissions lines up. */}
                {more.length === 0 && mayView && <span aria-hidden="true" className="hidden size-7 shrink-0 md:block" />}
              </span>
            </div>
          );
        })}
      </div>
      {error && <p role="alert" className="px-4 text-[12px] leading-4 text-danger">{error}</p>}
      <p role="status" aria-live="polite" className="px-4 text-[12px] leading-4 text-ink-secondary empty:hidden">{done}</p>
      {bulk && <BulkEditDialog people={chosen} onClose={() => setBulk(false)}
        onDone={(changed) => { setBulk(false); setSelected(new Set()); setDone(t(changed === 1 ? "access.bulk.done.one" : "access.bulk.done.other", { count: changed })); void load(); }} />}
      {creating && <CreateAccountDialog onDone={() => { setCreating(false); void load(); }} />}
      {checking && <StaffListCheckDialog onClose={() => setChecking(false)} />}
      {temporary && (
        <ClinicModal label={t("clinicPeople.tempTitle", { name: temporary.name })} onClose={() => setTemporary(null)}>
          <TemporaryPassword name={temporary.name} password={temporary.password} onDone={() => setTemporary(null)} />
        </ClinicModal>
      )}
      <ConfirmDialog open={pending !== null} onCancel={() => setPending(null)} onConfirm={confirm}
        tone={pending?.kind === "reset" ? "neutral" : "danger"}
        title={t(pending?.kind === "disable" ? "clinicPeople.disableTitle" : pending?.kind === "makeOwner" ? "clinicPeople.transferTitle" : "clinicPeople.resetTitle", { name })}
        body={t(pending?.kind === "disable" ? "clinicPeople.disableBody" : pending?.kind === "makeOwner" ? "clinicPeople.transferBody" : "clinicPeople.resetBody", { name })}
        confirmLabel={t(pending?.kind === "disable" ? "clinicPeople.disableConfirm" : pending?.kind === "makeOwner" ? "clinicPeople.transferConfirm" : "clinicPeople.resetConfirm", { name })} />
    </SettingsGroup>
  );
}
