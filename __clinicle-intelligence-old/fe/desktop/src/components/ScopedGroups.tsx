import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { UsersRound, X } from "lucide-react";

import {
  groupManagersPath, MANAGED_GROUPS_PATH, managedGroupMembersPath,
  type GroupManagersView, type ManagedGroupRoster, type ManagedGroupsView,
  type SetGroupManagerInput, type SetManagedGroupMemberInput,
} from "../../../../be/ai/shared/group-managers";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { groupManagersShown } from "@/lib/clinic-rules";
import { t } from "@/lib/i18n";
import { useViewer } from "@/lib/viewer";
import { api, ApiError, snapshotArrays } from "@/state/api";
import { Select } from "./Select";

const labels = {
  title: () => t("groupManagers.title"),
  managedGroups: () => t("groupManagers.managedGroups"),
  manager: () => t("groupManagers.manager"),
  assign: () => t("groupManagers.assign"),
  noneAssigned: () => t("groupManagers.noneAssigned"),
  noneManaged: () => t("groupManagers.noneManaged"),
};
const put = <T,>(path: string, input: SetGroupManagerInput | SetManagedGroupMemberInput) =>
  api<T>(path, { method: "PUT", body: JSON.stringify(input) });
const problemOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const control = "ui-button ui-button-md";
const input = "h-9 min-w-0 flex-1 rounded-lg border border-hairline bg-app px-3 text-[13px] text-ink";

/** Not on a clinic server, and not before the viewer is known (lib/clinic-rules.ts `groupManagersShown`): nothing is asked. */
export function GroupManagersEditor(props: { teamId: string; busy: boolean }) {
  return groupManagersShown(useViewer()) ? <GroupManagersPanel {...props} /> : null;
}

function GroupManagersPanel({ teamId, busy }: { teamId: string; busy: boolean }) {
  const path = groupManagersPath(teamId);
  const [view, setView] = useState<GroupManagersView | null>(null);
  const [email, setEmail] = useState("");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api<GroupManagersView>(path, { signal: controller.signal }).then(
      (next) => { if (!controller.signal.aborted) setView(snapshotArrays(next, "managers", "eligibleMembers")); },
    ).catch((error) => { if (!controller.signal.aborted) setProblem(problemOf(error)); });
    return () => controller.abort();
  }, [path, attempt]);

  const change = async (target: string, manager: boolean) => {
    setSaving(true);
    setProblem(null);
    try {
      setView(await put<GroupManagersView>(path, { email: target, manager }));
      setEmail("");
    } catch (error) {
      setProblem(problemOf(error));
      if (error instanceof ApiError && [404, 409].includes(error.status)) retry((count) => count + 1);
    } finally {
      setSaving(false);
    }
  };

  const candidates = view?.eligibleMembers.filter((member) => !view.managers.includes(member)) ?? [];
  return (
    <fieldset disabled={busy || saving} className="flex min-w-0 flex-col gap-2 rounded-lg border border-hairline/60 p-3 text-[13px]" data-group-managers>
      <legend className="px-1 font-medium">{labels.title()}</legend>
      {problem && <p role="alert" className="text-danger">{problem}</p>}
      {!view && (problem
        ? <button type="button" className={`${control} self-start`} onClick={() => { setProblem(null); retry((count) => count + 1); }}>{t("accessMap.retry")}</button>
        : <p role="status" className="text-ink-secondary">{t("botBuilder.editor.loading")}</p>)}
      {view && (view.managers.length ? (
        <ul className="space-y-1">
          {view.managers.map((manager) => (
            <li key={manager} className="flex items-center justify-between gap-2">
              <span className="min-w-0 break-all">{manager}</span>
              <button type="button" className={`${control} text-danger`} aria-label={t("accessMap.remove", { name: manager })}
                onClick={() => void change(manager, false)}>{t("accessMapCanvas.menu.remove")}</button>
            </li>
          ))}
        </ul>
      ) : <p className="text-ink-secondary">{labels.noneAssigned()}</p>)}
      {candidates.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Select aria-label={labels.assign()} className={input} value={candidates.includes(email) ? email : ""} onChange={(event) => setEmail(event.target.value)}>
            <option value="">{t("email.address")}</option>
            {candidates.map((candidate) => <option key={candidate} value={candidate}>{candidate}</option>)}
          </Select>
          <button type="button" className={control} disabled={!candidates.includes(email)} onClick={() => void change(email, true)}>{labels.assign()}</button>
        </div>
      )}
    </fieldset>
  );
}

export function ManagedGroupsButton() {
  return groupManagersShown(useViewer()) ? <ManagedGroupsEntry /> : null;
}

function ManagedGroupsEntry() {
  const [rosters, setRosters] = useState<ManagedGroupRoster[] | null>(null);
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback((showErrors = false) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    api<ManagedGroupsView>(MANAGED_GROUPS_PATH, { signal: controller.signal }).then(
      (answer) => {
        if (controller.signal.aborted) return;
        setRosters(snapshotArrays(answer, "rosters").rosters);
        setProblem(null);
      },
    ).catch((error) => {
      if (controller.signal.aborted) return;
      if (showErrors) setProblem(problemOf(error));
      setRosters([]);
    });
  }, []);
  useEffect(() => {
    const focus = () => refresh(open);
    focus();
    window.addEventListener("focus", focus);
    return () => {
      request.current?.abort();
      window.removeEventListener("focus", focus);
    };
  }, [open, refresh]);

  if (!open && !rosters?.length) return null;
  return (
    <>
      <button type="button" className={control} aria-haspopup="dialog" onClick={() => { setProblem(null); setRosters(null); setOpen(true); }} data-managed-groups>
        <UsersRound size={16} aria-hidden />{labels.managedGroups()}
      </button>
      {open && <ManagedGroupsDialog rosters={rosters} problem={problem} onClose={() => setOpen(false)}
        onChanged={(next) => {
          request.current?.abort();
          setRosters((current) => current?.map((roster) => roster.id === next.id ? next : roster) ?? null);
        }} onUnavailable={(id) => {
          request.current?.abort();
          setRosters((current) => current?.filter((roster) => roster.id !== id) ?? null);
        }} />}
    </>
  );
}

function ManagedGroupsDialog({ rosters, problem, onClose, onChanged, onUnavailable }: {
  rosters: ManagedGroupRoster[] | null;
  problem: string | null;
  onClose: () => void;
  onChanged: (next: ManagedGroupRoster) => void;
  onUnavailable: (id: string) => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const title = useId();
  const [refusal, setRefusal] = useState<string | null>(null);
  useModalDialog(dialog, onClose);
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={title} tabIndex={-1}
        className="flex max-h-full w-full max-w-lg flex-col gap-3 overflow-y-auto rounded-2xl border border-hairline bg-panel p-4 text-ink shadow-xl">
        <header className="flex items-center justify-between gap-2">
          <h2 id={title} className="text-[16px] font-semibold">{labels.managedGroups()}</h2>
          <button type="button" className={control} aria-label={t("common.close")} onClick={onClose}><X size={16} aria-hidden /></button>
        </header>
        {(problem || refusal) && <p role="alert" className="text-[13px] text-danger">{problem || refusal}</p>}
        {!rosters && <p role="status" className="text-[13px] text-ink-secondary">{t("botBuilder.editor.loading")}</p>}
        {rosters?.length === 0 && !problem && <p className="text-[13px] text-ink-secondary">{labels.noneManaged()}</p>}
        {rosters?.map((roster) => (
          <ManagedGroupCard key={roster.id} roster={roster} onChanged={onChanged} onUnavailable={(error) => {
            setRefusal(error);
            onUnavailable(roster.id);
          }} />
        ))}
      </div>
    </div>,
    document.body,
  );
}

function ManagedGroupCard({ roster, onChanged, onUnavailable }: {
  roster: ManagedGroupRoster;
  onChanged: (next: ManagedGroupRoster) => void;
  onUnavailable: (error: string) => void;
}) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const change = async (target: string, member: boolean) => {
    setBusy(true);
    setProblem(null);
    try {
      const next = await put<ManagedGroupRoster>(managedGroupMembersPath(roster.id), { email: target, member });
      if (!active.current) return;
      onChanged(next);
      if (member) setEmail("");
    } catch (error) {
      if (!active.current) return;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) onUnavailable(problemOf(error));
      else setProblem(problemOf(error));
    } finally {
      if (active.current) setBusy(false);
    }
  };

  return (
    <section className="flex flex-col gap-2 rounded-xl border border-hairline/60 p-3 text-[13px]">
      <h3 className="font-semibold">{roster.name}</h3>
      <ul className="space-y-1">
        {roster.members.map((member) => (
          <li key={member} className="flex min-h-8 items-center justify-between gap-2">
            <span className="min-w-0 break-all">{member}</span>
            {roster.managers.includes(member)
              ? <span className="shrink-0 text-[12px] text-ink-secondary">{labels.manager()}</span>
              : <button type="button" className={`${control} text-danger`} disabled={busy} aria-label={t("accessMap.remove", { name: member })}
                onClick={() => void change(member, false)}>{t("accessMapCanvas.menu.remove")}</button>}
          </li>
        ))}
      </ul>
      <form className="flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); void change(email, true); }}>
        <input className={input} type="email" aria-label={t("email.address")} placeholder={t("email.address")} required maxLength={254}
          disabled={busy} value={email} onChange={(event) => setEmail(event.target.value)} />
        <button type="submit" className={control} disabled={busy || !email.trim()}>{t("accessMap.menu.addPersonShort")}</button>
      </form>
      {problem && <p role="alert" className="text-danger">{problem}</p>}
    </section>
  );
}
