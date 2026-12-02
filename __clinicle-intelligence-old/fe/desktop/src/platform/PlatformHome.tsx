// Clinicle support's (the platform admin's) only page: main.tsx renders it for a platform session instead of the app,
// whose chunk this tab never loads. It reaches only the platform routes (request-auth.ts PLATFORM_ALLOW) and never
// imports the app, the store (its bot and thread loaders), or the live stream: it uses plain fetch. It shows counts,
// the owner and admins, and the audit log's metadata; no link or control leads to a conversation, file or Knowledge Base.
// Each action asks for a written reason (sent with it); the clinic's owner and admins are told, with that reason.
import { useCallback, useEffect, useState } from "react";
import {
  Bot, Building2, Clock, Crown, History, Info, KeyRound, LogOut, MessagesSquare, ShieldCheck, Sparkles, TriangleAlert, Users, UserX,
} from "lucide-react";

import { formatNumber, intlLocale, t } from "@/lib/i18n";
import { useViewer } from "@/lib/viewer";
import { actionLabel, changedText, whoLabel } from "@/lib/activity";
import { BUTTON, call, initials, ReasonDialog, StatCard, TemporaryCard } from "./platform-parts";
import { LicensingPage } from "@/components/settings/pages/LicensingPage";
import { SupportBots } from "./SupportBots";
import { SupportEngines } from "./SupportEngines";
import { SupportHealth } from "./SupportHealth";
import { SupportPeople } from "./SupportPeople";
import { SupportTraces } from "./SupportTraces";
import { SupportUpdates } from "./SupportUpdates";

export { REASON_MAX, REASON_MIN } from "./platform-parts";

interface PlatformPerson { id: string; email: string; name?: string | null; status?: string; lastSignInAt?: string | number | null }
export interface PlatformOverview {
  version: string;
  startedAt: number;
  shared: boolean;
  owner: PlatformPerson | null;
  admins: PlatformPerson[];
  counts: { staff: number; disabled: number; departments: number; bots: number; conversations: number };
  usage: { month: string; turns: number };
}
interface AuditEntry { at: string; category: string; action: string; target?: { kind?: string; id?: string; name?: string }; changed?: string[]; actor: string }

const label = (person: PlatformPerson) => person.name?.trim() || person.email;
const when = (value: string | number | null | undefined) => (value ? new Date(value).toLocaleString(intlLocale()) : null);
const SECTION_TITLE = "text-[15px] font-semibold text-ink";

type Asking = { person: PlatformPerson; action: "owner" | "reset" };
const TABS = [["overview", null], ["health", SupportHealth], ["bots", SupportBots], ["engines", SupportEngines], ["people", SupportPeople], ["traces", SupportTraces], ["updates", SupportUpdates]] as const;
type Tab = (typeof TABS)[number][0] | "licensing";

export function PlatformHome() {
  const viewer = useViewer();
  const [signingOut, setSigningOut] = useState(false);
  const [tab, setTab] = useState<Tab>("overview");
  const [overview, setOverview] = useState<PlatformOverview | null>(null);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [failed, setFailed] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Make owner and Reset password each ask why first: a reset signs the person out everywhere at once.
  const [asking, setAsking] = useState<Asking | null>(null);
  const [issued, setIssued] = useState<{ name: string; password: string; expiresAt: number } | null>(null);
  const email = viewer.kind === "platform" ? viewer.email : "";
  const [licensing, setLicensing] = useState(false);
  useEffect(() => {
    call<{ read: boolean }>("/api/licensing/access").then((access) => setLicensing(access.read === true), () => setLicensing(false));
  }, []);
  const tabs = licensing ? [...TABS, ["licensing", LicensingPage] as const] : TABS;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [summary, audit] = await Promise.all([
        call<PlatformOverview>("/api/platform/overview"),
        call<{ entries: AuditEntry[] }>("/api/platform/audit"),
      ]);
      setOverview(summary);
      setEntries(audit.entries);
      setFailed(null);
    } catch (cause) {
      setFailed(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // The dialog shows a refusal (the call throws it); on success it closes and the page reads again.
  const confirm = async ({ person, action }: Asking, reason: string) => {
    if (action === "owner") {
      await call("/api/platform/owner", { method: "POST", body: { personId: person.id, reason } });
    } else {
      const answer = await call<{ temporaryPassword: string; expiresAt: number }>(
        `/api/platform/people/${encodeURIComponent(person.id)}/password-reset`, { method: "POST", body: { reason } });
      setIssued({ name: label(person), password: answer.temporaryPassword, expiresAt: answer.expiresAt });
    }
    setAsking(null);
    await load();
  };
  const signOut = () => {
    setSigningOut(true);
    void fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => {}).finally(() => location.reload());
  };

  const counts = overview ? [
    ["platformHome.count.staff", overview.counts.staff, <Users size={16} />],
    ["platformHome.count.disabled", overview.counts.disabled, <UserX size={16} />],
    ["platformHome.count.departments", overview.counts.departments, <Building2 size={16} />],
    ["platformHome.count.bots", overview.counts.bots, <Bot size={16} />],
    ["platformHome.count.conversations", overview.counts.conversations, <MessagesSquare size={16} />],
    ["platformHome.count.turns", overview.usage.turns, <Sparkles size={16} />],
  ] as const : [];
  const people: Array<{ person: PlatformPerson; owner: boolean }> = overview
    ? [...(overview.owner ? [{ person: overview.owner, owner: true }] : []), ...overview.admins.map((person) => ({ person, owner: false }))]
    : [];

  return (
    <main data-platform-home className="h-full overflow-y-auto bg-app text-ink">
      <header className="sticky top-0 z-20 border-b border-hairline/40 bg-panel/90 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-[1080px] items-center gap-3 px-4 sm:px-6">
          <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent/15 text-accent-text"><ShieldCheck size={18} /></span>
          <h1 className="min-w-0 truncate text-[16px] font-semibold">{t("platformHome.title")}</h1>
          <div className="ms-auto flex min-w-0 items-center gap-3">
            {email && <bdi dir="ltr" className="hidden min-w-0 truncate text-start text-[13px] text-ink-secondary sm:block">{email}</bdi>}
            <button type="button" disabled={signingOut} onClick={signOut} className={BUTTON}>
              <LogOut size={14} aria-hidden className="rtl:-scale-x-100" />{t("settings.account.signOutShort")}
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto flex max-w-[1080px] flex-col gap-8 px-4 py-6 sm:px-6 sm:py-8">
        <div className="flex gap-3 rounded-xl border border-hairline/40 bg-card px-4 py-3">
          <Info size={16} aria-hidden className="mt-0.5 shrink-0 text-accent-text" />
          <div className="min-w-0 text-[13px] leading-5 text-ink-secondary">
            <p>{t("platformHome.intro")}</p>
            <p className="mt-1">{t("platformHome.introTold")}</p>
            {email && <bdi dir="ltr" className="mt-1 block truncate text-start text-ink-tertiary sm:hidden">{email}</bdi>}
          </div>
        </div>

        <div role="tablist" aria-label={t("platform.tab.label")} className="-mb-2 flex gap-1 overflow-x-auto border-b border-hairline/40"
          onKeyDown={(event) => {
            const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
            if (!step) return;
            const next = tabs[(tabs.findIndex(([id]) => id === tab) + (document.documentElement.dir === "rtl" ? -step : step) + tabs.length) % tabs.length]![0];
            setTab(next);
            document.getElementById(`platform-tab-${next}`)?.focus();
          }}>
          {tabs.map(([id]) => (
            <button key={id} type="button" role="tab" id={`platform-tab-${id}`} aria-selected={tab === id} aria-controls="platform-tabpanel" tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)}
              className={`-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-[13px] transition-colors ${tab === id ? "border-accent font-medium text-ink" : "border-transparent text-ink-secondary hover:text-ink"}`}>
              {t(`platform.tab.${id}`)}
            </button>
          ))}
        </div>

        <div role="tabpanel" id="platform-tabpanel" aria-labelledby={`platform-tab-${tab}`} className="flex flex-col gap-8">
        {tab === "overview" && failed && (
          <div role="alert" data-platform-error className="flex flex-wrap items-center gap-3 rounded-xl border border-danger/25 bg-danger/10 px-4 py-3 text-[13px]">
            <TriangleAlert size={16} aria-hidden className="shrink-0 text-danger" />
            <p className="min-w-0 flex-1 text-ink">{t("platformHome.failed", { message: failed })}</p>
            <button type="button" disabled={loading} onClick={() => void load()} className={BUTTON}>{t("common.tryAgain")}</button>
          </div>
        )}

        {tab === "overview" && !overview && loading && (
          <div aria-busy="true" aria-label={t("platformHome.loading")} className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {Array.from({ length: 6 }, (_, index) => <div key={index} className="h-[104px] animate-pulse rounded-xl border border-hairline/30 bg-card" />)}
          </div>
        )}

        {tab === "overview" && overview && (
          <>
            <section data-platform-summary aria-labelledby="platform-overview">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h2 id="platform-overview" className={SECTION_TITLE}>{t("platformHome.overview")}</h2>
                <p className="text-[12px] text-ink-secondary">
                  <span className="ui-chip bg-control text-ink-secondary"><bdi dir="ltr">{t("platformHome.version", { version: overview.version })}</bdi></span>
                  <span className="ms-2">{t("platformHome.startedAt", { when: when(overview.startedAt) ?? "" })}</span>
                </p>
              </div>
              <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                {counts.map(([key, value, icon]) => (
                  <StatCard key={key} icon={icon} label={t(key)} value={formatNumber(value)}
                    {...(key === "platformHome.count.disabled" && value > 0 ? { tone: "warning" as const } : {})} />
                ))}
              </dl>
            </section>

            <section data-platform-people aria-labelledby="platform-people" className="flex flex-col gap-3">
              <h2 id="platform-people" className={SECTION_TITLE}>{t("platformHome.people")}</h2>
              {issued && (
                <TemporaryCard name={issued.name} password={issued.password} expires={when(issued.expiresAt) ?? ""} onDone={() => setIssued(null)} />
              )}
              {!overview.owner && (
                <p className="flex gap-2 rounded-xl border border-warning/25 bg-warning/10 px-4 py-3 text-[13px] leading-5 text-ink">
                  <TriangleAlert size={16} aria-hidden className="mt-0.5 shrink-0 text-warning" />{t("platformHome.noOwner")}
                </p>
              )}
              {people.length > 0 && (
                <ul className="divide-y divide-hairline/30 overflow-hidden rounded-xl border border-hairline/40 bg-card">
                  {people.map(({ person, owner }) => {
                    const off = person.status === "disabled";
                    const seen = when(person.lastSignInAt);
                    return (
                      <li key={person.id} data-platform-person={person.id} className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3.5">
                        <div className="flex min-w-0 flex-1 basis-64 items-center gap-3">
                          <span aria-hidden dir="auto" className={`flex size-10 shrink-0 items-center justify-center rounded-full text-[13px] font-semibold ${owner ? "bg-accent text-accent-ink" : "bg-control text-ink-secondary"} ${off ? "opacity-50" : ""}`}>
                            {initials(label(person))}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                              <bdi dir="auto" className="min-w-0 truncate text-[14px] font-medium text-ink">{label(person)}</bdi>
                              {owner
                                ? <span data-platform-role="owner" className="ui-chip bg-accent/15 text-accent-text"><Crown size={12} aria-hidden />{t("platformHome.role.owner")}</span>
                                : <span data-platform-role="admin" className="ui-chip bg-control text-ink-secondary">{t("platformHome.role.admin")}</span>}
                              {off && <span data-platform-disabled="" className="ui-chip bg-danger/10 text-danger">{t("platformHome.disabled")}</span>}
                            </div>
                            <bdi dir="ltr" className="block truncate text-start text-[12px] text-ink-secondary">{person.email}</bdi>
                            <div className="mt-0.5 flex items-center gap-1 text-[12px] text-ink-tertiary">
                              <Clock size={12} aria-hidden className="shrink-0" />
                              {seen ? t("platformHome.lastSignIn", { when: seen }) : t("platformHome.neverSignedIn")}
                            </div>
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-2 max-sm:w-full max-sm:ps-[52px]">
                          {!owner && person.status === "active" && (
                            <button type="button" disabled={asking !== null} onClick={() => setAsking({ person, action: "owner" })} className={BUTTON}>
                              <Crown size={14} aria-hidden />{t("platformHome.makeOwner")}
                            </button>
                          )}
                          <button type="button" disabled={asking !== null} onClick={() => setAsking({ person, action: "reset" })} className={BUTTON}>
                            <KeyRound size={14} aria-hidden />{t("platformHome.resetPassword")}
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section data-platform-audit aria-labelledby="platform-audit" className="flex flex-col gap-3">
              <h2 id="platform-audit" className={SECTION_TITLE}>{t("platformHome.audit")}</h2>
              {entries.length === 0 ? (
                <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-hairline/60 px-4 py-10 text-center">
                  <History size={20} aria-hidden className="text-ink-tertiary" />
                  <p className="text-[13px] text-ink-secondary">{t("platformHome.auditEmpty")}</p>
                </div>
              ) : (
                // The log scrolls inside its own box, never the page; on a phone each row is a short stack instead.
                <div data-platform-audit-scroll className="max-h-[520px] max-w-full overflow-x-auto overflow-y-auto rounded-xl border border-hairline/40 bg-card">
                  <table className="w-full text-[13px] max-sm:block sm:min-w-[640px]">
                    <thead className="max-sm:hidden">
                      <tr className="text-[12px] text-ink-secondary">
                        {(["platformHome.audit.when", "platformHome.audit.who", "platformHome.audit.what", "platformHome.audit.target"] as const).map((key) => (
                          <th key={key} scope="col" className="sticky top-0 z-[1] border-b border-hairline/40 bg-card px-4 py-2.5 text-start font-medium">{t(key)}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="max-sm:block">
                      {entries.map((entry, index) => (
                        <tr key={`${entry.at}-${index}`} className="border-t border-hairline/25 align-top first:border-t-0 hover:bg-raised/40 max-sm:flex max-sm:flex-col max-sm:gap-0.5 max-sm:px-4 max-sm:py-3">
                          <td className="whitespace-nowrap px-4 py-2.5 tabular-nums text-ink-secondary max-sm:p-0 max-sm:text-[12px]">{when(entry.at)}</td>
                          <td className="px-4 py-2.5 max-sm:p-0 max-sm:font-medium"><bdi>{whoLabel(entry.actor)}</bdi></td>
                          <td className="px-4 py-2.5 max-sm:p-0">
                            {actionLabel(entry.category, entry.action)}
                            {entry.changed?.length ? <span className="block text-[12px] text-ink-secondary">{changedText(entry.changed)}</span> : null}
                          </td>
                          <td className="px-4 py-2.5 text-ink-secondary max-sm:p-0 max-sm:text-[12px]"><bdi dir="auto" className="break-all">{entry.target?.name ?? ""}</bdi></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
        {tabs.map(([id, Page]) => Page && tab === id && <Page key={id} />)}
        </div>
      </div>

      {asking && (asking.action === "owner" ? (
        <ReasonDialog marker="data-platform-confirm" icon={<Crown size={20} />}
          title={t("platformHome.makeOwnerTitle", { name: label(asking.person) })}
          effects={[t("platformHome.ownerEffect"), t("platformHome.toldEffect")]}
          confirmLabel={t("platformHome.makeOwnerYes")}
          onConfirm={(reason) => confirm(asking, reason)} onClose={() => setAsking(null)} />
      ) : (
        <ReasonDialog marker="data-platform-confirm-reset" icon={<KeyRound size={20} />}
          title={t("clinicPeople.resetTitle", { name: label(asking.person) })}
          effects={[t("platformHome.resetEffect"), t("platformHome.toldEffect")]}
          confirmLabel={t("clinicPeople.resetConfirm")}
          onConfirm={(reason) => confirm(asking, reason)} onClose={() => setAsking(null)} />
      ))}
    </main>
  );
}
