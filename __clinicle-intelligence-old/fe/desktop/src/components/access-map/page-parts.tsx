import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Check, Copy, Ellipsis, X } from "lucide-react";

import type { AccessMapBot, AccessMapChange, AccessMapView, MapTarget } from "../../../../../be/ai/shared/access-map";
import { GROUP_COLORS, type AccessTeam, type BotType, type GroupColor } from "../../../../../be/ai/shared/agent-platform";
import { cn } from "@/lib/cn";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { placeInitials } from "@/lib/places";
import type { LocaleKey } from "@/locales";
import type { Bot } from "@/state/store";
import { BotAvatar, InitialsAvatar } from "../Avatar";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import type { MapSelection } from "./contract";

export type Stage = (changes: AccessMapChange[]) => void;

const TYPE_LABEL: Record<BotType, LocaleKey> = {
  document: "botBuilder.type.document", analytics: "botBuilder.type.analytics", workflow: "botBuilder.type.workflow",
  hybrid: "botBuilder.type.hybrid", orchestrator: "botBuilder.type.orchestrator", custom: "botBuilder.type.custom",
};

const COLOR_LABEL: Record<GroupColor, LocaleKey> = {
  blue: "accessMap.color.blue", teal: "accessMap.color.teal", green: "accessMap.color.green", cyan: "accessMap.color.cyan",
  purple: "accessMap.color.purple", pink: "accessMap.color.pink", orange: "accessMap.color.orange", coral: "accessMap.color.coral",
  yellow: "accessMap.color.yellow",
};

export const colorLabel = (color: GroupColor) => t(COLOR_LABEL[color]);
export const botTypeLabel = (bot: AccessMapBot) => bot.botType ? t(TYPE_LABEL[bot.botType]) : t("accessMap.bot.unpublished");

export function botStateShort(bot: AccessMapBot): string {
  if (bot.state === "active" && bot.version !== null) return t("accessMap.bot.versionShort", { version: bot.version });
  return botStateLabel(bot);
}

export function botStateLabel(bot: AccessMapBot): string {
  if (bot.state === "disabled") return t("botBuilder.state.disabled");
  if (bot.state === "archived") return t("botBuilder.state.archived");
  return bot.version !== null && bot.botType ? t("botBuilder.state.published", { version: bot.version }) : t("accessMap.bot.unpublished");
}

export const placeable = (bot: AccessMapBot) => bot.botType !== null && bot.access !== null;

export function rankedOrchestrators(view: AccessMapView): AccessMapBot[] {
  const rank = (bot: AccessMapBot) => { const index = view.orchestratorOrder.indexOf(bot.id); return index < 0 ? Number.MAX_SAFE_INTEGER : index; };
  return view.bots.filter((bot) => bot.botType === "orchestrator" && bot.access).sort((a, b) => rank(a) - rank(b));
}

export const groupOrchestrators = (view: AccessMapView, teamId: string) =>
  rankedOrchestrators(view).filter((bot) => bot.access!.everyone || bot.access!.teams.includes(teamId));

export function shownSelection(view: AccessMapView, selection: MapSelection): MapSelection {
  if (!selection || selection.kind === "everyone") return selection;
  const found = selection.kind === "bot" ? view.bots.some(({ id }) => id === selection.botId)
    : selection.kind === "team" ? view.teams.some(({ id }) => id === selection.teamId)
    : view.people.some(({ email }) => email === selection.email);
  return found ? selection : null;
}

type Named = { name: string; email: string };
export const displayName = (person: Named) => person.name.trim() || person.email;
export const emailUnder = (person: Named) => displayName(person).toLowerCase() === person.email.toLowerCase() ? undefined : person.email;

export function personName(view: AccessMapView, email: string): string {
  const person = view.people.find((entry) => entry.email === email);
  return person ? displayName(person) : email;
}

export function targetLabel(view: AccessMapView, target: MapTarget): string {
  if (target.kind === "everyone") return t("accessMap.everyone");
  if (target.kind === "team") return view.teams.find(({ id }) => id === target.id)?.name ?? t("accessMap.group.unknown");
  return personName(view, target.email);
}

export function holdsBot(bot: AccessMapBot, target: MapTarget): boolean {
  if (!bot.access) return false;
  if (target.kind === "everyone") return bot.access.everyone;
  if (target.kind === "team") return bot.access.teams.includes(target.id);
  return bot.access.people.includes(target.email.trim().toLowerCase());
}

export const toggleGrant = (bot: AccessMapBot, target: MapTarget): AccessMapChange =>
  ({ kind: holdsBot(bot, target) ? "revoke" : "grant", botId: bot.id, target });

export const toggleMember = (team: AccessTeam, email: string): AccessMapChange => {
  const lower = email.trim().toLowerCase();
  return { kind: team.members.includes(lower) ? "removeMember" : "addMember", teamId: team.id, email: lower };
};

const tick = (on: boolean) => on ? <Check size={14} aria-hidden className="shrink-0 text-accent" /> : undefined;

function choice(key: string, label: string, on: boolean, change: AccessMapChange, stage: Stage, extra: Partial<SidebarMenuItem> = {}): SidebarMenuItem {
  return { key, label, checked: on, trailing: tick(on), onSelect: () => stage([change]), ...extra };
}

function submenu(key: string, label: string, items: SidebarMenuItem[], empty: string): SidebarMenuItem {
  return items.length
    ? { key, label, submenu: items, separatorBefore: true, onSelect: () => {} }
    : { key, label: empty, disabled: true, separatorBefore: true, onSelect: () => {} };
}

export function assignItems(bot: AccessMapBot, view: AccessMapView, stage: Stage): SidebarMenuItem[] {
  const everyone: MapTarget = { kind: "everyone" };
  return [
    choice("everyone", t("accessMap.everyone"), holdsBot(bot, everyone), toggleGrant(bot, everyone), stage),
    ...view.teams.map((team, index) => {
      const target: MapTarget = { kind: "team", id: team.id };
      return choice(`team:${team.id}`, team.name, holdsBot(bot, target), toggleGrant(bot, target), stage,
        { icon: <GroupDot color={team.color} />, ...(index === 0 ? { heading: t("accessMap.palette.groups"), separatorBefore: true } : {}) });
    }),
    submenu("people", t("accessMap.menu.aPerson"), view.people.map((person) => {
      const target: MapTarget = { kind: "person", email: person.email };
      return choice(person.email, displayName(person), holdsBot(bot, target), toggleGrant(bot, target), stage, { subtitle: emailUnder(person) });
    }), t("accessMap.menu.noPeople")),
  ];
}

export function grantItems(target: MapTarget, view: AccessMapView, stage: Stage): SidebarMenuItem[] {
  return view.bots.filter(placeable).map((bot) => choice(bot.id, bot.name, holdsBot(bot, target), toggleGrant(bot, target), stage, { subtitle: botTypeLabel(bot) }));
}

export function membershipItems(email: string, view: AccessMapView, stage: Stage): SidebarMenuItem[] {
  return view.teams.map((team) => choice(team.id, team.name, team.members.includes(email.toLowerCase()), toggleMember(team, email), stage, { icon: <GroupDot color={team.color} /> }));
}

export function personItems(email: string, view: AccessMapView, stage: Stage): SidebarMenuItem[] {
  const groups = membershipItems(email, view, stage);
  return [
    ...(groups.length ? groups : [{ key: "no-groups", label: t("accessMap.menu.noGroups"), disabled: true, onSelect: () => {} }]),
    submenu("bots", t("accessMap.menu.giveBot"), grantItems({ kind: "person", email }, view, stage), t("accessMap.menu.noBots")),
  ];
}

export function teamMemberItems(team: AccessTeam, view: AccessMapView, stage: Stage): SidebarMenuItem[] {
  return view.people.map((person) => choice(person.email, displayName(person), team.members.includes(person.email), toggleMember(team, person.email), stage,
    { subtitle: emailUnder(person) }));
}

export function teamItems(team: AccessTeam, view: AccessMapView, stage: Stage): SidebarMenuItem[] {
  return [
    { ...submenu("bots", t("accessMap.menu.giveBot"), grantItems({ kind: "team", id: team.id }, view, stage), t("accessMap.menu.noBots")), separatorBefore: false },
    submenu("people", t("accessMap.menu.addPerson"), teamMemberItems(team, view, stage), t("accessMap.menu.noPeople")),
  ];
}

export function GroupDot({ color, size = 10 }: { color: GroupColor | null; size?: number }) {
  return <span aria-hidden className="inline-block shrink-0 rounded-full" style={{ width: size, height: size, background: color ? `var(--identity-${color})` : "var(--color-ink-tertiary)" }} />;
}

export function ColorPicker({ value, onChange }: { value: GroupColor | null; onChange: (color: GroupColor) => void }) {
  return (
    <div role="radiogroup" aria-label={t("accessMap.group.color")} className="flex flex-wrap gap-1.5">
      {GROUP_COLORS.map((color) => (
        <button key={color} type="button" role="radio" aria-checked={value === color} aria-label={colorLabel(color)} title={colorLabel(color)} onClick={() => onChange(color)}
          className={cn("size-6 rounded-full outline-none transition-shadow duration-150 focus-visible:ring-2 focus-visible:ring-focus", value === color && "ring-2 ring-ink ring-offset-2 ring-offset-panel")}
          style={{ background: `var(--identity-${color})` }} />
      ))}
    </div>
  );
}

export const LocalBots = createContext<ReadonlyMap<string, Bot>>(new Map());

export function BotFace({ bot, size = 28 }: { bot: Pick<AccessMapBot, "id" | "name">; size?: number }) {
  const local = useContext(LocalBots).get(bot.id);
  return local ? <BotAvatar bot={local} size={size} /> : <InitialsAvatar initials={placeInitials(bot.name)} size={size} />;
}

export function PersonFace({ name, email, size = 28 }: { name: string; email: string; size?: number }) {
  return <InitialsAvatar initials={placeInitials(name || email)} size={size} />;
}

const COPIED_MS = 1_400;

export function CopyId({ id, className }: { id: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button type="button" draggable={false} onClick={(event) => { event.stopPropagation(); void copyText(id).then((result) => setCopied(result === "copied")); }}
      aria-label={t("accessMap.bot.copyId", { id })} title={copied ? t("accessMap.bot.copied") : t("accessMap.bot.copyIdHint")}
      className={cn("inline-flex min-w-0 max-w-full items-center gap-1 rounded-md px-1 font-mono text-[11px] leading-4 text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-focus", className)}>
      <span className="truncate">{id}</span>
      {copied ? <Check size={12} aria-hidden className="shrink-0 text-success" /> : <Copy size={12} aria-hidden className="shrink-0" />}
    </button>
  );
}

export const fieldCls = "h-8 w-full rounded-lg border border-hairline/60 bg-inset px-2.5 text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus:border-focus";
export const sectionTitleCls = "text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-secondary";

export function ItemMenu({ label, items }: { label: string; items: SidebarMenuItem[] }) {
  return (
    <SidebarPopoverMenu items={items} ariaLabel={label} triggerTitle={label} align="end" triggerClassName="shrink-0"
      renderTrigger={({ open }) => <span className={cn("ui-icon-button size-7", open && "bg-raised text-ink")}><Ellipsis size={16} aria-hidden /></span>} />
  );
}

export function MenuButton({ label, items, icon }: { label: string; items: SidebarMenuItem[]; icon?: ReactNode }) {
  if (!items.length) return <button type="button" disabled className="ui-button ui-button-sm">{icon}{label}</button>;
  return (
    <SidebarPopoverMenu items={items} ariaLabel={label} align="end" triggerClassName="shrink-0"
      renderTrigger={({ open }) => <span className={cn("ui-button ui-button-sm", open && "bg-raised")}>{icon}{label}</span>} />
  );
}

export function Holder({ face, label, detail, removeLabel, onRemove }: { face: ReactNode; label: string; detail?: string; removeLabel: string; onRemove: () => void }) {
  return (
    <li className="flex items-center gap-2 rounded-lg px-1.5 py-1">
      {face}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] leading-5 text-ink">{label}</span>
        {detail && <span className="block truncate text-[11px] leading-4 text-ink-secondary">{detail}</span>}
      </span>
      <button type="button" aria-label={removeLabel} title={removeLabel} onClick={onRemove} className="ui-icon-button size-7"><X size={14} aria-hidden /></button>
    </li>
  );
}
