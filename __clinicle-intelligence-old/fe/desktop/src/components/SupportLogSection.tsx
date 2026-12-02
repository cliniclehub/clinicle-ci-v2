// Settings -> Data -> Support log (docs/features/roles-and-access/SPEC-P34.md P3 §3.9): the owner's read of everything
// Clinicle support did on this server (GET /api/support-log), grouped by sign-in, and how long the log is kept.
import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "@/state/store";
import { cn } from "@/lib/cn";
import { intlLocale, t } from "@/lib/i18n";
import { can, useViewer } from "@/lib/viewer";
import type { LocaleKey } from "@/locales";
import { Select } from "./Select";
import { SETTINGS_INLINE_INPUT, SettingRow, SettingsEmptyRow, SettingsFormFoot, SettingsGroup, SettingsLook, SettingsRows } from "./SettingsPrimitives";

/** The server's bounds (clinic-config.ts supportLogRetentionDays), mirrored to refuse a value before the round trip. */
const MIN_DAYS = 30;
const MAX_DAYS = 3650;
const PAGE = 200;

interface Entry {
  seq: number;
  at: number;
  sessionRef: string | null;
  kind: "sign-in" | "sign-in-refused" | "request" | "account";
  action: string;
  status: number | null;
  reason: string | null;
  target: { kind: string; id: string; name: string } | null;
  account: { id: string; email: string; name: string };
}
interface Answer { entries: Entry[]; more: boolean; retentionDays: number; accounts: Array<{ id: string; email: string; name: string; present: boolean }> }

const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const parseDays = (value: string) => { const days = Number(value); return value.trim() !== "" && Number.isInteger(days) && days >= MIN_DAYS && days <= MAX_DAYS ? days : null; };
const timeOf = (at: number) => new Date(at).toLocaleTimeString(intlLocale(), { hour: "2-digit", minute: "2-digit" });
const whenOf = (at: number) => new Date(at).toLocaleString(intlLocale());

const whatOf = (entry: Entry) => entry.kind === "sign-in" || entry.kind === "sign-in-refused" ? t(`supportLog.kind.${entry.kind}` as LocaleKey)
  : entry.kind === "account" ? t(`supportLog.account.${entry.action}` as LocaleKey) : t(`supportLog.action.${entry.action}` as LocaleKey);
const resultOf = (entry: Entry) => entry.kind === "sign-in-refused" ? t("supportLog.result.refused")
  : entry.kind !== "request" ? ""
  : entry.status === null ? t("supportLog.result.unknown") : entry.status === 403 ? t("supportLog.result.refused") : entry.status >= 400 ? t("supportLog.result.failed") : t("supportLog.result.done");

/** Entries are newest first: a session's rows stay together, in the order its first row appears. */
function groupBySession(entries: Entry[]) {
  const groups: Array<{ ref: string | null; entries: Entry[] }> = [];
  for (const entry of entries) {
    const group = entry.sessionRef === null ? undefined : groups.find((one) => one.ref === entry.sessionRef);
    if (group) group.entries.push(entry);
    else groups.push({ ref: entry.sessionRef, entries: [entry] });
  }
  return groups;
}

const inputClass = cn(SETTINGS_INLINE_INPUT, "w-[140px] text-start");

export function SupportLogSection() {
  const allowed = can(useViewer(), "owner-support-log.view");
  const [filters, setFilters] = useState(() => ({ from: day(Date.now() - 29 * 86_400_000), to: day(Date.now()), account: "" }));
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [days, setDays] = useState("");
  const [saved, setSaved] = useState<number | null>(null);
  const [saveError, setSaveError] = useState("");
  const query = `from=${filters.from}&to=${filters.to}${filters.account ? `&account=${filters.account}` : ""}&limit=${PAGE}`;

  // Only the latest request's answer counts: a Load more still out when the filters change adds nothing.
  const latest = useRef(0);
  const load = useCallback(async (before?: number) => {
    const asked = ++latest.current;
    setLoading(true);
    setError("");
    try {
      const body = await api(`/api/support-log?${query}${before ? `&before=${before}` : ""}`) as Answer;
      if (asked !== latest.current) return;
      setAnswer(body);
      setEntries((held) => before ? [...held, ...body.entries] : body.entries);
      setSaved((now) => now ?? body.retentionDays);
      setDays((now) => now || String(body.retentionDays));
    } catch (cause) {
      if (asked === latest.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (asked === latest.current) setLoading(false);
    }
  }, [query]);
  useEffect(() => {
    if (!allowed) return;
    const timer = window.setTimeout(() => void load(), 250);
    return () => window.clearTimeout(timer);
  }, [allowed, load]);

  if (!allowed) return null;
  const parsed = parseDays(days);
  const save = async () => {
    if (parsed === null) return;
    setSaveError("");
    try {
      await api("/api/config", { method: "PATCH", body: JSON.stringify({ clinic: { supportLogRetentionDays: parsed } }) });
      setSaved(parsed);
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const set = (patch: Partial<typeof filters>) => setFilters((held) => ({ ...held, ...patch }));

  return (
    <SettingsGroup label={t("supportLog.title")} block="support-log" description={t("supportLog.intro")}>
      <SettingsRows>
        <SettingRow title={t("supportLog.retention.label")} subtitle={t("supportLog.retention.range")}>
          <input type="number" min={MIN_DAYS} max={MAX_DAYS} step={1} value={days} onChange={(event) => setDays(event.target.value)} aria-label={t("supportLog.retention.label")}
            aria-invalid={parsed === null || undefined} className={SETTINGS_INLINE_INPUT} />
          <button type="button" disabled={parsed === null || parsed === saved} onClick={() => void save()} className="ui-button">{t("supportLog.retention.save")}</button>
        </SettingRow>
        {saveError && <SettingsFormFoot status={<span role="alert" className="text-danger">{saveError}</span>}>{null}</SettingsFormFoot>}
        <SettingRow title={t("supportLog.filter.account")}>
          {/* Outside the settings look, whose select is 240 px at most and clips the longer words (Arabic). */}
          <SettingsLook.Provider value={false}>
            <Select variant="ghost" value={filters.account} className="w-[320px] max-w-full" onChange={(event) => set({ account: event.target.value })} aria-label={t("supportLog.filter.account")}>
              <option value="">{t("supportLog.filter.allAccounts")}</option>
              {(answer?.accounts ?? []).map((one) => <option key={one.id} value={one.id}>{one.present ? one.name || one.email : t("supportLog.filter.removed", { name: one.name || one.email })}</option>)}
            </Select>
          </SettingsLook.Provider>
        </SettingRow>
        <SettingRow title={t("activity.dates")}>
          <input type="date" value={filters.from} max={filters.to || undefined} onChange={(event) => set({ from: event.target.value })} aria-label={t("activity.from")} className={inputClass} />
          <input type="date" value={filters.to} min={filters.from || undefined} onChange={(event) => set({ to: event.target.value })} aria-label={t("activity.to")} className={inputClass} />
        </SettingRow>
        <SettingsFormFoot status={error ? <span role="alert" className="text-danger">{t("supportLog.error", { message: error })}</span> : undefined}>
          <button type="button" onClick={() => void load()} disabled={loading} className="settings-quiet cursor-pointer">{loading ? t("common.checking") : t("activity.refresh")}</button>
        </SettingsFormFoot>
      </SettingsRows>
      <SettingsRows>
        {!error && entries.length === 0 && !loading && <SettingsEmptyRow>{t("supportLog.empty")}</SettingsEmptyRow>}
        {groupBySession(entries).map((group) => (
          <section key={group.ref ?? `n${group.entries[0]!.seq}`} data-support-session={group.ref ?? ""} className="px-4 py-2">
            {group.ref !== null && <h4 className="pb-1 text-[13px] font-medium text-ink">{t("supportLog.session", { time: timeOf(group.entries[group.entries.length - 1]!.at) })}</h4>}
            <div className="overflow-x-auto">
              <table aria-label={t("supportLog.title")} className="w-full text-start text-[13px]">
                <thead>
                  <tr className="text-[12px] text-ink-secondary">
                    {(["when", "who", "what", "on", "result", "reason"] as const).map((col) => <th key={col} scope="col" className="py-1 pe-3 text-start font-normal">{t(`supportLog.col.${col}` as LocaleKey)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {group.entries.map((entry) => (
                    <tr key={entry.seq} className="border-t border-hairline/20 align-top">
                      <td className="whitespace-nowrap py-1.5 pe-3 tabular-nums text-ink-secondary"><time dateTime={new Date(entry.at).toISOString()}>{whenOf(entry.at)}</time></td>
                      <td className="py-1.5 pe-3 text-ink"><bdi dir="auto">{entry.account.name || entry.account.email}</bdi></td>
                      <td className="py-1.5 pe-3 text-ink">{whatOf(entry)}</td>
                      <td className="py-1.5 pe-3 text-ink">{entry.target && <bdi dir="auto">{entry.target.name}</bdi>}</td>
                      <td className="py-1.5 pe-3 text-ink">{resultOf(entry)}</td>
                      <td className="min-w-0 break-words py-1.5 text-ink"><bdi dir="auto">{entry.reason}</bdi></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ))}
        {answer?.more && <SettingsFormFoot><button type="button" disabled={loading} onClick={() => void load(entries[entries.length - 1]!.seq)} className="ui-button">{t("supportLog.loadMore")}</button></SettingsFormFoot>}
      </SettingsRows>
    </SettingsGroup>
  );
}
