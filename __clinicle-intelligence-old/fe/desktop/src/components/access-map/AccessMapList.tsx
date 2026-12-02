import { useState, type ReactNode } from "react";
import { Plus, UsersRound } from "lucide-react";

import type { AccessMapBot, AccessMapView, MapTarget } from "../../../../../be/ai/shared/access-map";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { MapSelection } from "./contract";
import {
  assignItems, BotFace, botTypeLabel, displayName, emailUnder, grantItems, GroupDot, holdsBot, ItemMenu, MenuButton, PersonFace, personItems, personName, placeable, teamItems, type Stage,
} from "./page-parts";
import { NewGroupForm } from "./Palette";

export function AccessMapList({ view, base, onSelect, onStage, onOpenBuilder }: {
  view: AccessMapView;
  base: AccessMapView;
  onSelect: (selection: MapSelection) => void;
  onStage: Stage;
  onOpenBuilder: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const placedNow = (bot: AccessMapBot, target: MapTarget) => {
    const published = base.bots.find(({ id }) => id === bot.id);
    return !published || !holdsBot(published, target);
  };
  const everyone = view.bots.filter((bot) => bot.access?.everyone);
  const direct = view.people.filter((person) => view.bots.some((bot) => bot.access?.people.includes(person.email)));
  const unplaced = view.bots.filter((bot) => !placeable(bot) || (!bot.access!.everyone && !bot.access!.teams.length && !bot.access!.people.length));

  const botRow = (bot: AccessMapBot, target?: MapTarget) => (
    <Row key={bot.id} face={<BotFace bot={bot} size={32} />} label={bot.name} detail={botTypeLabel(bot)} dashed={target ? placedNow(bot, target) : false} onOpen={() => onSelect({ kind: "bot", botId: bot.id })}
      menu={placeable(bot) ? <ItemMenu label={t("accessMap.menu.assignTo", { name: bot.name })} items={assignItems(bot, view, onStage)} /> : null} />
  );

  return (
    <div data-access-map-list className="min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-3">
      {creating
        ? <NewGroupForm used={view.teams.map(({ color }) => color)} onCancel={() => setCreating(false)} onCreate={(change) => { onStage([change]); setCreating(false); }} />
        : <button type="button" onClick={() => setCreating(true)} className="ui-button mb-3 w-full"><Plus size={15} aria-hidden />{t("accessMap.group.new")}</button>}

      <Section id="everyone" title={t("accessMap.everyone")} face={<UsersRound size={16} aria-hidden className="text-ink-secondary" />} onOpen={() => onSelect({ kind: "everyone" })}
        menu={<MenuButton label={t("accessMap.menu.giveBotShort")} icon={<Plus size={13} aria-hidden />} items={grantItems({ kind: "everyone" }, view, onStage)} />}>
        {everyone.length ? everyone.map((bot) => botRow(bot, { kind: "everyone" })) : <Empty text={t("accessMap.group.noBots")} />}
      </Section>

      {view.teams.map((team) => {
        const bots = view.bots.filter((bot) => bot.access?.teams.includes(team.id));
        return (
          <Section key={team.id} id={`team:${team.id}`} title={team.name} subtitle={t("accessMap.group.summary", { members: team.members.length, bots: bots.length })}
            face={<GroupDot color={team.color} size={12} />} dashed={!base.teams.some(({ id }) => id === team.id)} onOpen={() => onSelect({ kind: "team", teamId: team.id })}
            menu={<ItemMenu label={t("accessMap.menu.groupOptions", { name: team.name })} items={teamItems(team, view, onStage)} />}>
            {bots.map((bot) => botRow(bot, { kind: "team", id: team.id }))}
            {team.members.map((email) => (
              <Row key={email} face={<PersonFace name={personName(view, email)} email={email} size={32} />} label={personName(view, email)} detail={emailUnder({ name: personName(view, email), email })}
                dashed={!base.teams.find(({ id }) => id === team.id)?.members.includes(email)} onOpen={() => onSelect({ kind: "person", email })}
                menu={<ItemMenu label={t("accessMap.menu.addToGroup", { name: personName(view, email) })} items={personItems(email, view, onStage)} />} />
            ))}
            {!bots.length && !team.members.length && <Empty text={t("accessMap.list.emptyGroup")} />}
          </Section>
        );
      })}

      {direct.length > 0 && (
        <Section id="people" title={t("accessMap.list.direct")}>
          {direct.map((person) => (
            <Row key={person.email} face={<PersonFace name={person.name} email={person.email} size={32} />} label={displayName(person)}
              detail={view.bots.filter((bot) => bot.access?.people.includes(person.email)).map(({ name }) => name).join(", ")} onOpen={() => onSelect({ kind: "person", email: person.email })}
              menu={<ItemMenu label={t("accessMap.menu.addToGroup", { name: displayName(person) })} items={personItems(person.email, view, onStage)} />} />
          ))}
        </Section>
      )}

      {unplaced.length > 0 && (
        <Section id="unplaced" title={t("accessMap.list.unplaced")}>
          {unplaced.map((bot) => placeable(bot) ? botRow(bot) : (
            <Row key={bot.id} face={<BotFace bot={bot} size={32} />} label={bot.name} detail={t("accessMap.bot.publishFirst")} dimmed onOpen={() => onSelect({ kind: "bot", botId: bot.id })}
              menu={<button type="button" onClick={onOpenBuilder} className="ui-button ui-button-sm shrink-0">{t("accessMap.bot.openBuilder")}</button>} />
          ))}
        </Section>
      )}
    </div>
  );
}

function Section({ id, title, subtitle, face, menu, dashed = false, onOpen, children }: {
  id: string; title: string; subtitle?: string; face?: ReactNode; menu?: ReactNode; dashed?: boolean; onOpen?: () => void; children: ReactNode;
}) {
  const heading = (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      {face}
      <span className="min-w-0">
        <span className="block truncate text-[15px] font-semibold leading-5 text-ink">{title}</span>
        {subtitle && <span className="block truncate text-[12px] leading-4 text-ink-secondary">{subtitle}</span>}
      </span>
    </span>
  );
  return (
    <section data-list-section={id} aria-label={title} className={cn("glass-card mb-3 rounded-2xl p-3", dashed && "border-dashed")}>
      <header className="mb-1.5 flex min-h-9 items-center gap-2">
        {onOpen ? <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 text-start">{heading}</button> : heading}
        {menu}
      </header>
      <ul className="flex flex-col">{children}</ul>
    </section>
  );
}

function Row({ face, label, detail, menu, dashed = false, dimmed = false, onOpen }: {
  face: ReactNode; label: string; detail?: string; menu: ReactNode; dashed?: boolean; dimmed?: boolean; onOpen: () => void;
}) {
  return (
    <li className={cn("flex min-h-12 items-center gap-2.5 rounded-xl border border-transparent px-1.5 py-1", dashed && "border-dashed border-accent/50")}>
      <button type="button" onClick={onOpen} className={cn("flex min-w-0 flex-1 items-center gap-2.5 text-start", dimmed && "opacity-60")}>
        {face}
        <span className="min-w-0">
          <span className="block truncate text-[14px] leading-5 text-ink">{label}</span>
          {detail && <span className="block truncate text-[12px] leading-4 text-ink-secondary">{detail}</span>}
        </span>
      </button>
      {menu}
    </li>
  );
}

function Empty({ text }: { text: string }) {
  return <li className="px-1.5 py-2 text-[12px] leading-4 text-ink-secondary">{text}</li>;
}
