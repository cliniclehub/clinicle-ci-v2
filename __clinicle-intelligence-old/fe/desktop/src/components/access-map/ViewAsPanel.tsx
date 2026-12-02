import type { ReactNode } from "react";
import { Eye, Loader2, Network, TriangleAlert, X } from "lucide-react";

import type { PersonRoster, RosterBot, RosterWarning } from "../../../../../be/ai/shared/access-map";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { BotFace, sectionTitleCls } from "./page-parts";

const WARNING: Record<RosterWarning, LocaleKey> = {
  knowledgeOff: "accessMap.viewAs.warning.knowledgeOff",
  noSpaces: "accessMap.viewAs.warning.noSpaces",
  noDocuments: "accessMap.viewAs.warning.noDocuments",
};

const documents = (count: number) => t(count === 1 ? "accessMap.viewAs.documentsOne" : "accessMap.viewAs.documents", { count });

export function ViewAsPanel({ name, roster, loading, error, withPending, onOpenPermissions, onClose }: {
  name: string;
  roster: PersonRoster | null;
  loading: boolean;
  error: string | null;
  withPending: boolean;
  /** Opens this person's Permissions page (spec §C-3.1); only for a viewer who may see permissions. */
  onOpenPermissions?: () => void;
  onClose: () => void;
}) {
  return (
    <section data-view-as aria-label={t("accessMap.viewAs.title", { name })} aria-busy={loading} className="glass-card flex flex-col gap-3 rounded-xl p-3">
      <header className="flex items-start gap-2">
        <Eye size={16} aria-hidden className="mt-0.5 shrink-0 text-accent" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[13px] font-semibold leading-5 text-ink">{t("accessMap.viewAs.title", { name })}</h2>
          {withPending && <p className="text-[11px] leading-4 text-ink-secondary">{t("accessMap.viewAs.withPending")}</p>}
        </div>
        {onOpenPermissions && <button type="button" onClick={onOpenPermissions} className="ui-button shrink-0">{t("access.person.open")}</button>}
        {loading && <Loader2 size={14} aria-label={t("accessMap.loading")} className="mt-1 shrink-0 animate-spin text-ink-secondary" />}
        <button type="button" onClick={onClose} aria-label={t("accessMap.viewAs.stop")} title={t("accessMap.viewAs.stop")} className="ui-icon-button size-7 shrink-0"><X size={14} aria-hidden /></button>
      </header>
      {error && <p role="alert" className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-[12px] leading-4 text-danger">{error}</p>}
      {roster && (
        <>
          <p className="text-[12px] leading-4 text-ink-secondary">
            {roster.groups.length ? t("accessMap.viewAs.groups", { groups: roster.groups.map(({ name: group }) => group).join(", ") }) : t("accessMap.viewAs.noGroups")}
          </p>
          <Block title={t("accessMap.viewAs.orchestrator")}>
            {roster.orchestrator ? (
              <p className="flex items-center gap-2 text-[13px] font-medium leading-5 text-ink"><Network size={14} aria-hidden className="shrink-0 text-accent" />{roster.orchestrator.name}</p>
            ) : <Warning text={t("accessMap.viewAs.noOrchestrator", { name })} />}
            {roster.outranked.length > 0 && (
              <p className="text-[11px] leading-4 text-ink-secondary">{t("accessMap.viewAs.outranked", { names: roster.outranked.map(({ name: other }) => other).join(", ") })}</p>
            )}
          </Block>
          <Block title={t("accessMap.viewAs.routes", { count: roster.bots.length })}>
            {roster.bots.length ? (
              <ul className="flex flex-col gap-1">{roster.bots.map((bot) => <RosterRow key={bot.botId} bot={bot} whyOutOfReach={null} />)}</ul>
            ) : <p className="text-[12px] leading-4 text-ink-secondary">{t("accessMap.viewAs.noBots", { name })}</p>}
          </Block>
          {roster.unreachable.length > 0 && (
            <Block title={t("accessMap.viewAs.unreachable", { count: roster.unreachable.length })}>
              <ul className="flex flex-col gap-1">
                {roster.unreachable.map((bot) => (
                  <RosterRow key={bot.botId} bot={bot} whyOutOfReach={roster.orchestrator ? t("accessMap.viewAs.notRouted", { name: roster.orchestrator.name }) : t("accessMap.viewAs.noOrchestratorShort")} />
                ))}
              </ul>
            </Block>
          )}
        </>
      )}
    </section>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className={sectionTitleCls}>{title}</h3>
      {children}
    </div>
  );
}

function Warning({ text }: { text: string }) {
  return <p className="flex items-start gap-1.5 text-[12px] leading-4 text-warning"><TriangleAlert size={13} aria-hidden className="mt-px shrink-0" />{text}</p>;
}

function RosterRow({ bot, whyOutOfReach }: { bot: RosterBot; whyOutOfReach: string | null }) {
  return (
    <li data-roster-bot={bot.botId} className="flex items-start gap-2 rounded-lg px-1 py-1">
      <BotFace bot={{ id: bot.botId, name: bot.name }} size={24} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <span className="truncate text-[13px] leading-5 text-ink">{bot.name}</span>
          <span className="shrink-0 text-[11px] tabular-nums text-ink-secondary">{documents(bot.documents)}</span>
        </div>
        {bot.warnings.map((warning) => <Warning key={warning} text={t(WARNING[warning])} />)}
        {!bot.warnings.length && whyOutOfReach && <Warning text={whyOutOfReach} />}
      </div>
    </li>
  );
}
