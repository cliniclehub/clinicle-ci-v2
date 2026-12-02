import { useEffect, useId, useState } from "react";
import { UserPlus, X } from "lucide-react";

import { formatLocale, t } from "@/lib/i18n";
import { useStore } from "@/state/store";
import { ConfirmDialog } from "../ConfirmDialog";
import { Select } from "../Select";
import {
  clinicPeopleOf, closeConversationDialog, putClinicPeople, type ClinicPeople, type ConversationDialog,
} from "./conversation-share";

const namesOf = (people: ReadonlyArray<{ email: string; name: string }>): string => {
  const names = people.map((person) => person.name || person.email);
  try { return new Intl.ListFormat(formatLocale(), { style: "long", type: "conjunction" }).format(names); } catch { return names.join(", "); }
};
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/**
 * Sharing a conversation on a clinic server (K24): colleagues only, never the team. The starter sees who has it, removes
 * one colleague at a time and adds one; each change sends the current list plus or minus that address. Anyone else it was
 * shared with sees who has it and can change nothing. The server's own refusals (a colleague without an account here,
 * one who can't use the bot, restricted data in the conversation) are shown as it words them.
 */
export function ClinicShare({ dialog, botName }: { dialog: ConversationDialog & { kind: "person" }; botName: string }) {
  const [data, setData] = useState<ClinicPeople | null>(null);
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const fieldId = useId();
  // A conversation that held a locked department's clinic data (E-K4) may go only to people in that department. The server
  // decides (409 data_share_department, shown below in its words); this only says so before the person tries.
  const { state } = useStore();
  const locked = state.bots.find((bot) => bot.id === dialog.botId)?.tasks?.find((task) => task.threadId === dialog.threadId)?.lockedData ?? [];
  const lockedIn = [...new Set(locked.map((entry) => entry.department))];
  const lockedNote = lockedIn.length > 0 && <span role="note" data-conversation-share-locked="" className="mt-3 block text-ink-secondary">{t("conversationShare.lockedData", { departments: namesOf(lockedIn.map((department) => ({ email: department, name: department }))) })}</span>;
  const target = { botId: dialog.botId, threadId: dialog.threadId };

  const read = (live: () => boolean = () => true) => clinicPeopleOf(target).then((raw) => {
    if (!live()) return;
    // A reader the server no longer resolves (a disabled or removed account) comes back without an address. The server
    // refuses a PUT naming an address without an active account, so it is left out of the chips and of every list sent.
    const answer = { ...raw, people: raw.people.filter((reader) => reader.email !== "") };
    setData(answer);
    const open = answer.eligible.filter((person) => !answer.people.some((reader) => reader.email === person.email));
    setEmail((current) => (open.some((person) => person.email === current) ? current : open[0]?.email ?? ""));
  }, (cause: unknown) => {
    if (!live()) return;
    setError(messageOf(cause));
    setData({ starter: { email: "", name: "" }, people: [], eligible: [], mine: false });
  });
  useEffect(() => {
    let live = true;
    void read(() => live);
    return () => { live = false; };
  }, [dialog.botId, dialog.threadId]);

  const change = (emails: string[], after: () => void | Promise<void>) => {
    if (pending) return;
    setPending(true);
    setError("");
    void putClinicPeople(target, emails).then(async () => { await after(); setPending(false); }, (cause: unknown) => { setError(messageOf(cause)); setPending(false); });
  };
  const failed = error && <span role="alert" className="mt-3 block text-danger">{error}</span>;

  if (data === null) {
    return <ConfirmDialog open tone="neutral" icon={<UserPlus size={18} />} title={t("conversationShare.personTitle")}
      body={<span data-conversation-share="person">{t("common.checking")}</span>} confirmLabel={t("conversationShare.withPerson")} confirmDisabled
      onCancel={closeConversationDialog} onConfirm={closeConversationDialog} />;
  }

  if (!data.mine) {
    return (
      <ConfirmDialog open tone="neutral" icon={<UserPlus size={18} />} title={t("conversationShare.readersTitle")}
        body={<span data-conversation-share="readers">
          {data.starter.email && <span className="block">{t("conversationShare.sharedBy", { name: data.starter.name || data.starter.email })}</span>}
          {data.people.length > 0 && <span className="mt-2 block">{t("conversationShare.alreadyWith", { names: namesOf(data.people) })}</span>}
          {failed}
        </span>}
        confirmLabel={t("common.close")} onCancel={closeConversationDialog} onConfirm={closeConversationDialog} />
    );
  }

  const open = data.eligible.filter((person) => !data.people.some((reader) => reader.email === person.email));
  const person = open.find((candidate) => candidate.email === email) ?? null;
  const emails = data.people.map((reader) => reader.email);
  return (
    <ConfirmDialog open tone="neutral" icon={<UserPlus size={18} />} title={t("conversationShare.personTitle")}
      body={<span data-conversation-share="person">
        {data.people.length > 0 && <>
          <span className="block">{t("conversationShare.alreadyWith", { names: namesOf(data.people) })}</span>
          <span className="mt-2 flex flex-wrap gap-1" data-conversation-share-readers="">
            {data.people.map((reader) => (
              <button key={reader.email} type="button" disabled={pending} data-remove-reader={reader.email}
                aria-label={t("conversationShare.removeName", { name: reader.name || reader.email })}
                className="inline-flex items-center gap-1 rounded-full border border-hairline px-2 py-0.5 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink"
                onClick={() => change(emails.filter((each) => each !== reader.email), () => read())}>
                {reader.name || reader.email}<X size={12} aria-hidden="true" />
              </button>
            ))}
          </span>
        </>}
        {open.length === 0 ? <span className="mt-3 block">{data.people.length === 0 ? t("conversationShare.nobodyClinic", { bot: botName }) : ""}</span> : <>
          <label htmlFor={fieldId} className="mt-3 block text-[12px] font-medium text-ink">{t("conversationShare.personField")}</label>
          <Select id={fieldId} className="mt-1 w-full" value={email} disabled={pending} onChange={(event) => setEmail(event.target.value)}>
            {open.map((candidate) => <option key={candidate.email} value={candidate.email}>{candidate.name || candidate.email}</option>)}
          </Select>
          {person && <span className="mt-3 block">{t("conversationShare.personBody", { name: person.name || person.email, bot: botName })}</span>}
        </>}
        {lockedNote}
        {failed}
      </span>}
      confirmLabel={person ? t("conversationShare.personConfirm", { name: person.name || person.email }) : t("conversationShare.withPerson")}
      cancelLabel={person ? t("common.cancel") : t("common.done")} confirmDisabled={!person} pending={pending} onCancel={closeConversationDialog}
      onConfirm={() => { if (person) change([...emails, person.email], closeConversationDialog); }} />
  );
}
