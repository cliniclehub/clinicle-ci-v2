// Settings → Account → Hand over approvals (SPEC-P6 D §3.11): what this account gave to a colleague and what a colleague gave
// them, with End now and Hand back, and a small form to hand one over. Hidden when there is nothing to hand over or show.
// Times are read and sent in the browser's zone (an ISO time with Z); the server decides what may be handed over and for how long.
import { useEffect, useState } from "react";

import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { SettingsField, SETTINGS_INPUT, SettingsFormFoot, SettingsGroup, SettingsRows } from "../SettingsPrimitives";
import { handOver, listPeople } from "./api";
import { Select } from "../Select";
import { DelegationRow } from "./DelegationRow";
import { useDelegations, useEndHandOver } from "./delegations";

/** A time as a `datetime-local` field reads it: the browser's zone, to the minute. */
const local = (at: number) => new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
const what = (key: string) => t(`access.delegations.what.${key}` as LocaleKey);

function HandOverForm({ keys, maxDays, onDone, onCancel }: { keys: string[]; maxDays: number; onDone: () => void; onCancel: () => void }) {
  const [opened] = useState(() => local(Date.now()));
  const [key, setKey] = useState(keys[0]!);
  const [to, setTo] = useState("");
  const [from, setFrom] = useState(opened);
  const [until, setUntil] = useState("");
  const [emails, setEmails] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { void listPeople().then((listing) => setEmails(listing.people.map((one) => one.email)), () => undefined); }, []);
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      await handOver({ key, to: to.trim(), ...(from && from !== opened ? { startsAt: new Date(from).toISOString() } : {}), endsAt: new Date(until).toISOString() });
      onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };
  return (
    <form className="flex flex-col gap-3 border-t border-hairline/20 px-4 py-3" onSubmit={(event) => { event.preventDefault(); if (to.trim() && until) void submit(); }}>
      {keys.length === 1 ? <p className="text-[13px] text-ink">{what(key)}</p>
        : <Select value={key} aria-label={t("access.delegations.title")} onChange={(event) => setKey(event.target.value)}>{keys.map((one) => <option key={one} value={one}>{what(one)}</option>)}</Select>}
      <SettingsField label={t("access.delegations.to")}>
        <input type="email" dir="ltr" list="delegation-people" value={to} onChange={(event) => setTo(event.target.value)} className={SETTINGS_INPUT} />
        <datalist id="delegation-people">{emails.map((email) => <option key={email} value={email} />)}</datalist>
      </SettingsField>
      <div className="flex flex-wrap gap-3">
        <SettingsField label={t("access.delegations.starts")}><input type="datetime-local" value={from} onChange={(event) => setFrom(event.target.value)} className={SETTINGS_INPUT} /></SettingsField>
        <SettingsField label={t("access.delegations.ends")} hint={t("access.delegations.zone", { zone: Intl.DateTimeFormat().resolvedOptions().timeZone })}>
          <input type="datetime-local" required max={local(new Date(from || opened).getTime() + maxDays * 86_400_000)} value={until} onChange={(event) => setUntil(event.target.value)} className={SETTINGS_INPUT} />
        </SettingsField>
      </div>
      {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="ui-button">{t("access.delegations.cancel")}</button>
        <button type="submit" disabled={busy || !to.trim() || !until} className="ui-button ui-button-primary">{t("access.delegations.save")}</button>
      </div>
    </form>
  );
}

export function DelegationsGroup() {
  const { page, reload } = useDelegations();
  const { busy, error, end } = useEndHandOver(reload);
  const [open, setOpen] = useState(false);
  if (!page || (page.keys.length === 0 && page.given.length === 0 && page.received.length === 0)) return null;
  return (
    <SettingsGroup label={t("access.delegations.title")} block="delegations" description={t("access.delegations.subtitle")}
      actions={page.keys.length > 0 && !open ? <button type="button" onClick={() => setOpen(true)} className="ui-button">{t("access.delegations.new")}</button> : undefined}>
      <SettingsRows>
        {(page.received.length > 0 || page.given.length > 0) && <ul>
          {page.received.map((row) => <DelegationRow key={row.id} row={row} line={t("access.delegations.received", { name: row.from.name })} action={t("access.delegations.handBack")} busy={busy === row.id} onEnd={() => void end(row.id)} />)}
          {page.given.map((row) => <DelegationRow key={row.id} row={row} line={row.to.name} action={t("access.delegations.end")} busy={busy === row.id} onEnd={() => void end(row.id)} />)}
        </ul>}
        {open && <HandOverForm keys={page.keys} maxDays={page.maxDays} onDone={() => { setOpen(false); void reload(); }} onCancel={() => setOpen(false)} />}
        {error && <SettingsFormFoot status={<span role="alert" className="text-danger">{error}</span>}>{null}</SettingsFormFoot>}
      </SettingsRows>
    </SettingsGroup>
  );
}
