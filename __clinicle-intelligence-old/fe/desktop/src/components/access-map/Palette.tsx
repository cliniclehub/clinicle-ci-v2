import { useId, useState, type DragEvent, type KeyboardEvent } from "react";
import { Plus, Search } from "lucide-react";

import { NEW_TEAM_PREFIX, type AccessMapBot, type AccessMapPerson, type AccessMapView } from "../../../../../be/ai/shared/access-map";
import { GROUP_COLORS, type AccessTeam, type GroupColor } from "../../../../../be/ai/shared/agent-platform";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import type { LocaleKey } from "@/locales";
import { MAP_DRAG_TYPE, type MapDragItem, type MapSelection } from "./contract";
import {
  assignItems, botStateLabel, botStateShort, botTypeLabel, BotFace, ColorPicker, CopyId, displayName, emailUnder, fieldCls, GroupDot, ItemMenu, PersonFace, personItems, placeable, teamItems, type Stage,
} from "./page-parts";

const TABS = ["bots", "people", "groups"] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, LocaleKey> = { bots: "accessMap.palette.bots", people: "accessMap.palette.people", groups: "accessMap.palette.groups" };

export function startDrag(event: DragEvent, item: MapDragItem) {
  event.dataTransfer.setData(MAP_DRAG_TYPE, JSON.stringify(item));
  event.dataTransfer.effectAllowed = "copy";
}

const matches = (query: string, ...values: string[]) => !query || values.some((value) => value.toLowerCase().includes(query));

export function Palette({ view, selection, onSelect, onStage, onOpenBuilder }: {
  view: AccessMapView;
  selection: MapSelection;
  onSelect: (selection: MapSelection) => void;
  onStage: Stage;
  onOpenBuilder: () => void;
}) {
  const [tab, setTab] = useState<Tab>("bots");
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const id = useId();
  const q = query.trim().toLowerCase();
  const bots = view.bots.filter((bot) => matches(q, bot.name, bot.id, bot.description));
  const people = view.people.filter((person) => matches(q, person.name, person.email));
  const teams = view.teams.filter((team) => matches(q, team.name, team.description));
  const counts: Record<Tab, number> = { bots: bots.length, people: people.length, groups: teams.length };

  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length]!;
    setTab(next);
    event.currentTarget.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
  };

  return (
    <aside aria-label={t("accessMap.palette.label")} data-access-map-palette className="flex w-[288px] shrink-0 flex-col border-e border-hairline/40 bg-panel">
      <div role="tablist" aria-label={t("accessMap.palette.label")} onKeyDown={onTabKey} className="flex gap-1 px-3 pb-2 pt-3">
        {TABS.map((value) => (
          <button key={value} type="button" role="tab" data-tab={value} id={`${id}-${value}`} aria-selected={tab === value} aria-controls={`${id}-panel`}
            tabIndex={tab === value ? 0 : -1} onClick={() => setTab(value)}
            className={cn("ui-pill flex-1 justify-center gap-1.5", tab === value && "border-accent/40 bg-accent/10 text-ink")}>
            {t(TAB_LABEL[value])}
            <span className="text-[11px] tabular-nums text-ink-secondary">{counts[value]}</span>
          </button>
        ))}
      </div>
      <label className="relative mx-3 mb-2 block">
        <Search size={14} aria-hidden className="pointer-events-none absolute inset-s-2.5 top-1/2 -translate-y-1/2 text-ink-secondary" />
        <input value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => event.key === "Escape" && query && (event.preventDefault(), setQuery(""))}
          placeholder={t("accessMap.palette.search")} aria-label={t("accessMap.palette.search")} className={cn(fieldCls, "ps-8")} />
      </label>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`} className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {tab === "bots" && (
          <ul className="flex flex-col gap-1">
            {bots.map((bot) => <BotCard key={bot.id} bot={bot} view={view} selected={selection?.kind === "bot" && selection.botId === bot.id} onSelect={onSelect} onStage={onStage} onOpenBuilder={onOpenBuilder} />)}
            {!bots.length && <Empty text={q ? t("accessMap.palette.noMatch") : t("accessMap.palette.noBots")} />}
          </ul>
        )}
        {tab === "people" && (
          <ul className="flex flex-col gap-1.5">
            {people.map((person) => <PersonCard key={person.email} person={person} view={view} selected={selection?.kind === "person" && selection.email === person.email} onSelect={onSelect} onStage={onStage} />)}
            {!people.length && <Empty text={q ? t("accessMap.palette.noMatch") : t("accessMap.palette.noPeople")} />}
          </ul>
        )}
        {tab === "groups" && (
          <>
            {creating
              ? <NewGroupForm used={view.teams.map(({ color }) => color)} onCancel={() => setCreating(false)} onCreate={(change) => { onStage([change]); setCreating(false); onSelect({ kind: "team", teamId: change.teamId }); }} />
              : <button type="button" onClick={() => setCreating(true)} className="ui-button ui-button-md mb-2 w-full"><Plus size={14} aria-hidden />{t("accessMap.group.new")}</button>}
            <ul className="flex flex-col gap-1.5">
              {teams.map((team) => <GroupCard key={team.id} team={team} view={view} selected={selection?.kind === "team" && selection.teamId === team.id} onSelect={onSelect} onStage={onStage} />)}
              {!teams.length && <Empty text={q ? t("accessMap.palette.noMatch") : t("accessMap.palette.noGroups")} />}
            </ul>
          </>
        )}
      </div>
    </aside>
  );
}

function Empty({ text }: { text: string }) {
  return <li className="px-1 py-6 text-center text-[12px] text-ink-secondary">{text}</li>;
}

const cardCls = (selected: boolean) => cn("flex items-start gap-2.5 rounded-xl border p-2.5 transition-colors duration-150",
  selected ? "border-accent/50 bg-accent/10" : "border-hairline/40 bg-card hover:bg-raised/60");

function BotCard({ bot, view, selected, onSelect, onStage, onOpenBuilder }: {
  bot: AccessMapBot; view: AccessMapView; selected: boolean; onSelect: (selection: MapSelection) => void; onStage: Stage; onOpenBuilder: () => void;
}) {
  const ready = placeable(bot);
  return (
    <li data-palette-bot={bot.id} draggable={ready} onDragStart={ready ? (event) => startDrag(event, { kind: "bot", botId: bot.id }) : undefined}
      className={cn(cardCls(selected), "flex-col items-stretch gap-1 py-2", ready && "cursor-grab active:cursor-grabbing")}>
      <div className="flex items-center gap-2.5">
        <div className={cn("flex min-w-0 flex-1 items-center gap-2.5", !ready && "opacity-60")}>
          <BotFace bot={bot} />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <button type="button" onClick={() => onSelect({ kind: "bot", botId: bot.id })} className="min-w-0 flex-1 truncate text-start text-[13px] font-medium leading-5 text-ink">{bot.name}</button>
              {ready && (
                <span title={botStateLabel(bot)} className={cn("shrink-0 rounded-full px-1.5 text-[11px] font-medium leading-4", bot.state === "active" ? "bg-success/15 text-success" : "bg-warning/15 text-warning")}>
                  <span aria-hidden>{botStateShort(bot)}</span><span className="sr-only">{botStateLabel(bot)}</span>
                </span>
              )}
            </div>
            <div data-bot-meta className="flex min-w-0 items-center gap-1 text-[11px] leading-4 text-ink-secondary">
              <CopyId id={bot.id} className="-ms-1 max-w-[60%] shrink-0" />
              <span aria-hidden>·</span>
              <span title={botTypeLabel(bot)} className="min-w-0 truncate">{botTypeLabel(bot)}</span>
            </div>
          </div>
        </div>
        {ready && <ItemMenu label={t("accessMap.menu.assignTo", { name: bot.name })} items={assignItems(bot, view, onStage)} />}
      </div>
      {!ready && (
        <p data-publish-first className="text-[12px] leading-4 text-ink-secondary">
          {t("accessMap.bot.publishFirst")}{" "}
          <button type="button" onClick={onOpenBuilder} className="font-medium text-accent-text hover:underline focus-visible:outline-2 focus-visible:outline-focus">{t("accessMap.bot.openBuilder")}</button>
        </p>
      )}
    </li>
  );
}

function PersonCard({ person, view, selected, onSelect, onStage }: {
  person: AccessMapPerson; view: AccessMapView; selected: boolean; onSelect: (selection: MapSelection) => void; onStage: Stage;
}) {
  const groups = view.teams.filter((team) => team.members.includes(person.email)).length;
  return (
    <li data-palette-person={person.email} draggable onDragStart={(event) => startDrag(event, { kind: "person", email: person.email })}
      className={cn(cardCls(selected), "cursor-grab items-center active:cursor-grabbing")}>
      <PersonFace name={person.name} email={person.email} />
      <button type="button" onClick={() => onSelect({ kind: "person", email: person.email })} className="min-w-0 flex-1 text-start">
        <span className="block truncate text-[13px] font-medium leading-5 text-ink">{displayName(person)}</span>
        <span className="block truncate text-[12px] leading-4 text-ink-secondary">
          {[emailUnder(person), groups ? t(groups === 1 ? "accessMap.person.groupsOne" : "accessMap.person.groups", { count: groups }) : ""].filter(Boolean).join(" · ")}
        </span>
      </button>
      <ItemMenu label={t("accessMap.menu.addToGroup", { name: displayName(person) })} items={personItems(person.email, view, onStage)} />
    </li>
  );
}

function GroupCard({ team, view, selected, onSelect, onStage }: {
  team: AccessTeam; view: AccessMapView; selected: boolean; onSelect: (selection: MapSelection) => void; onStage: Stage;
}) {
  const bots = view.bots.filter((bot) => bot.access?.teams.includes(team.id)).length;
  return (
    <li data-palette-group={team.id} className={cn(cardCls(selected), "items-center")}>
      <GroupDot color={team.color} size={12} />
      <button type="button" onClick={() => onSelect({ kind: "team", teamId: team.id })} className="min-w-0 flex-1 text-start">
        <span className="block truncate text-[13px] font-medium leading-5 text-ink">{team.name}</span>
        <span className="block truncate text-[12px] leading-4 text-ink-secondary">
          {t("accessMap.group.summary", { members: team.members.length, bots })}
        </span>
      </button>
      <ItemMenu label={t("accessMap.menu.groupOptions", { name: team.name })} items={teamItems(team, view, onStage)} />
    </li>
  );
}

export function NewGroupForm({ used, onCancel, onCreate }: {
  used: (GroupColor | null)[];
  onCancel: () => void;
  onCreate: (change: { kind: "createTeam"; teamId: string; name: string; color: GroupColor | null; description: string }) => void;
}) {
  const [name, setName] = useState("");
  const [color, setColor] = useState<GroupColor>(() => GROUP_COLORS.find((value) => !used.includes(value)) ?? GROUP_COLORS[0]);
  const [description, setDescription] = useState("");
  const create = () => {
    if (!name.trim()) return;
    onCreate({ kind: "createTeam", teamId: `${NEW_TEAM_PREFIX}${randomUuid()}`, name: name.trim(), color, description: description.trim() });
  };
  return (
    <form data-new-group onSubmit={(event) => { event.preventDefault(); create(); }} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); onCancel(); } }}
      className="glass-card mb-2 flex flex-col gap-2.5 rounded-xl p-3">
      <label className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-ink">{t("accessMap.group.name")}</span>
        <input autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder={t("accessMap.group.namePlaceholder")} className={fieldCls} />
      </label>
      <div className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-ink">{t("accessMap.group.color")}</span>
        <ColorPicker value={color} onChange={setColor} />
      </div>
      <label className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-ink">{t("accessMap.group.description")}</span>
        <input value={description} onChange={(event) => setDescription(event.target.value)} placeholder={t("accessMap.group.descriptionPlaceholder")} className={fieldCls} />
      </label>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="ui-button ui-button-md">{t("common.cancel")}</button>
        <button type="submit" disabled={!name.trim()} className="ui-button ui-button-md ui-button-primary">{t("accessMap.group.create")}</button>
      </div>
    </form>
  );
}
