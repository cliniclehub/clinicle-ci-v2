import { useId, useRef } from "react";
import { createPortal } from "react-dom";
import { Info, Loader2, Send, TriangleAlert, X } from "lucide-react";

import type { AccessMapBot, AccessMapChange, AccessMapView, MapTarget } from "../../../../../be/ai/shared/access-map";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { t } from "@/lib/i18n";
import { colorLabel, groupOrchestrators, GroupDot, personName, targetLabel } from "./page-parts";

export interface ReviewGroup {
  key: string;
  title: string;
  team?: { color: AccessMapView["teams"][number]["color"] };
  lines: string[];
}

const keyOf = (target: MapTarget) => target.kind === "everyone" ? "everyone" : target.kind === "team" ? `team:${target.id}` : `person:${target.email}`;

export function reviewGroups(base: AccessMapView, edited: AccessMapView, changes: readonly AccessMapChange[]): ReviewGroup[] {
  const groups = new Map<string, ReviewGroup>();
  const teamOf = (id: string) => edited.teams.find((team) => team.id === id) ?? base.teams.find((team) => team.id === id);
  const botName = (id: string) => (edited.bots.find((bot) => bot.id === id) ?? base.bots.find((bot) => bot.id === id))?.name ?? id;
  const entry = (key: string, title: string, team?: ReviewGroup["team"]) => {
    let group = groups.get(key);
    if (!group) groups.set(key, group = { key, title, ...(team ? { team } : {}), lines: [] });
    return group;
  };
  const forTeam = (id: string) => {
    const team = teamOf(id);
    return entry(`team:${id}`, team?.name ?? t("accessMap.group.unknown"), { color: team?.color ?? null });
  };
  const added = (name: string) => t("accessMap.review.added", { name });
  const removed = (name: string) => t("accessMap.review.removed", { name });

  for (const change of changes) {
    switch (change.kind) {
      case "grant":
      case "revoke": {
        const group = change.target.kind === "team" ? forTeam(change.target.id) : entry(keyOf(change.target), targetLabel(edited, change.target));
        group.lines.push((change.kind === "grant" ? added : removed)(botName(change.botId)));
        break;
      }
      case "createTeam":
        forTeam(change.teamId).lines.unshift(t("accessMap.review.newGroup"));
        break;
      case "updateTeam": {
        const group = forTeam(change.teamId);
        const before = base.teams.find((team) => team.id === change.teamId);
        if (change.name !== undefined) group.lines.push(t("accessMap.review.renamed", { name: before?.name ?? change.name }));
        if (change.color !== undefined) group.lines.push(change.color ? t("accessMap.review.color", { color: colorLabel(change.color) }) : t("accessMap.review.noColor"));
        if (change.description !== undefined) group.lines.push(t("accessMap.review.description"));
        break;
      }
      case "archiveTeam":
        forTeam(change.teamId).lines.push(t("accessMap.review.archived"));
        break;
      case "addMember":
      case "removeMember":
        forTeam(change.teamId).lines.push((change.kind === "addMember" ? added : removed)(personName(edited, change.email)));
        break;
      case "orderOrchestrators":
        entry("order", t("accessMap.review.order")).lines.push(t("accessMap.review.orderLine", { names: change.botIds.map(botName).join(", ") }));
        break;
    }
  }
  return [...groups.values()];
}

export const reviewLine = (group: ReviewGroup) => `${group.title}: ${group.lines.join(", ")}`;

const reaches = (view: AccessMapView, bot: AccessMapBot) => Boolean(bot.access && (bot.access.everyone || bot.access.people.length
  || bot.access.teams.some((id) => view.teams.find((team) => team.id === id)?.members.length)));

export function mapWarnings(base: AccessMapView, edited: AccessMapView, changes: readonly AccessMapChange[]): string[] {
  const touchedTeams = new Set<string>();
  const touchedBots = new Set<string>();
  for (const change of changes) {
    if ("teamId" in change) touchedTeams.add(change.teamId);
    if ("botId" in change) {
      touchedBots.add(change.botId);
      if (change.target.kind === "team") touchedTeams.add(change.target.id);
    }
    if (change.kind === "orderOrchestrators") for (const id of change.botIds) touchedBots.add(id);
  }
  const warnings: string[] = [];
  for (const team of edited.teams) {
    if (!team.members.length || groupOrchestrators(edited, team.id).length) continue;
    const hadOne = base.teams.some(({ id }) => id === team.id) && groupOrchestrators(base, team.id).length > 0;
    if (hadOne || touchedTeams.has(team.id)) warnings.push(t("accessMap.warning.noOrchestrator", { name: team.name }));
  }
  for (const bot of edited.bots) {
    if (!bot.access || bot.botType === "orchestrator" || reaches(edited, bot)) continue;
    const before = base.bots.find(({ id }) => id === bot.id);
    if ((before && reaches(base, before)) || touchedBots.has(bot.id) || bot.access.teams.some((id) => touchedTeams.has(id))) {
      warnings.push(t("accessMap.warning.unreachable", { name: bot.name }));
    }
  }
  return warnings;
}

export function ReviewDialog({ base, edited, changes, publishing, rebased, error, onPublish, onClose }: {
  base: AccessMapView;
  edited: AccessMapView;
  changes: AccessMapChange[];
  publishing: boolean;
  rebased: boolean;
  error: string | null;
  onPublish: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const close = () => { if (!publishing) onClose(); };
  useModalDialog(dialogRef, close);
  const groups = reviewGroups(base, edited, changes);
  const warnings = mapWarnings(base, edited, changes);
  const count = changes.length;

  return createPortal(
    <div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-4" onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-review-dialog
        className="ui-modal animate-pop-in flex max-h-[min(640px,calc(100dvh-2rem))] w-full max-w-[560px] flex-col overflow-hidden shadow-2xl outline-none">
        <header className="flex items-start justify-between gap-3 px-5 pb-3 pt-5">
          <div className="min-w-0">
            <h2 id={titleId} className="text-[17px] font-semibold leading-6 text-ink">{t("accessMap.review.title")}</h2>
            <p className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{t(count === 1 ? "accessMap.review.subtitleOne" : "accessMap.review.subtitle", { count })}</p>
          </div>
          <button type="button" onClick={close} disabled={publishing} aria-label={t("common.close")} className="ui-icon-button size-8 shrink-0"><X size={16} aria-hidden /></button>
        </header>
        <div className="ui-modal-divider" />
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
          {rebased && (
            <p role="status" data-review-rebased className="flex items-start gap-2 rounded-lg bg-accent/10 px-3 py-2 text-[12px] leading-4 text-ink">
              <Info size={14} aria-hidden className="mt-px shrink-0 text-accent" />{t("accessMap.review.rebased")}
            </p>
          )}
          {groups.length ? (
            <ul className="flex flex-col gap-2" aria-label={t("accessMap.review.changes")}>
              {groups.map((group) => (
                <li key={group.key} data-review-group={group.key} aria-label={reviewLine(group)} className="glass-card rounded-xl px-3 py-2.5">
                  <div className="flex items-center gap-2 text-[13px] font-semibold leading-5 text-ink">
                    {group.team && <GroupDot color={group.team.color} />}
                    <span className="truncate">{group.title}</span>
                  </div>
                  <p className="mt-0.5 text-[13px] leading-5 text-ink-secondary">{group.lines.join(", ")}</p>
                </li>
              ))}
            </ul>
          ) : <p className="py-4 text-center text-[13px] text-ink-secondary">{t("accessMap.review.nothing")}</p>}
          {warnings.length > 0 && (
            <div className="flex flex-col gap-1.5" data-review-warnings>
              <h3 className="text-[12px] font-semibold leading-4 text-ink">{t("accessMap.review.warnings")}</h3>
              <ul className="flex flex-col gap-1">
                {warnings.map((warning) => (
                  <li key={warning} className="flex items-start gap-2 text-[12px] leading-4 text-warning"><TriangleAlert size={13} aria-hidden className="mt-px shrink-0" />{warning}</li>
                ))}
              </ul>
            </div>
          )}
          {error && <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-[12px] leading-4 text-danger">{error}</p>}
        </div>
        <div className="ui-modal-divider" />
        <footer className="flex items-center justify-between gap-3 px-5 py-3.5">
          <p className="text-[11px] leading-4 text-ink-secondary">{t("accessMap.review.footnote")}</p>
          <div className="flex shrink-0 gap-2">
            <button type="button" onClick={close} disabled={publishing} className="ui-button">{t("common.cancel")}</button>
            <button type="button" data-publish onClick={onPublish} disabled={publishing || !count} className="ui-button ui-button-primary">
              {publishing ? <Loader2 size={14} aria-hidden className="animate-spin" /> : <Send size={14} aria-hidden className="rtl:-scale-x-100" />}
              {t("accessMap.review.publish")}
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
