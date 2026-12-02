import { useEffect, useState, type ReactNode } from "react";
import { Archive, Eye, Plus, Settings2, TriangleAlert, UsersRound, X } from "lucide-react";

import type { AccessMapBot, AccessMapPerson, AccessMapView, MapTarget } from "../../../../../be/ai/shared/access-map";
import type { AccessTeam } from "../../../../../be/ai/shared/agent-platform";
import type { LocaleKey } from "@/locales";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { MapSelection } from "./contract";
import {
  assignItems, BotFace, botStateLabel, botTypeLabel, ColorPicker, CopyId, displayName, emailUnder, fieldCls, grantItems, groupOrchestrators, GroupDot, Holder, MenuButton, membershipItems,
  PersonFace, personName, sectionTitleCls, teamMemberItems, type Stage,
} from "./page-parts";

const ROLE_LABEL: Record<AccessMapPerson["role"], LocaleKey> = { owner: "accessMap.person.roleOwner", admin: "accessMap.person.roleAdmin", member: "accessMap.person.roleMember" };

export function Inspector({ selection, view, onSelect, onStage, onViewAs, onOpenBot }: {
  selection: MapSelection;
  view: AccessMapView;
  onSelect: (selection: MapSelection) => void;
  onStage: Stage;
  onViewAs: (email: string) => void;
  onOpenBot: (botId: string) => void;
}) {
  const bot = selection?.kind === "bot" ? view.bots.find(({ id }) => id === selection.botId) : undefined;
  const team = selection?.kind === "team" ? view.teams.find(({ id }) => id === selection.teamId) : undefined;
  const person = selection?.kind === "person" ? view.people.find(({ email }) => email === selection.email) : undefined;
  const close = () => onSelect(null);
  if (bot) return <BotInspector bot={bot} view={view} onStage={onStage} onOpenBot={onOpenBot} onClose={close} />;
  if (team) return <TeamInspector key={team.id} team={team} view={view} onStage={onStage} onClose={close} />;
  if (person) return <PersonInspector person={person} view={view} onStage={onStage} onViewAs={onViewAs} onClose={close} />;
  if (selection?.kind === "everyone") return <EveryoneInspector view={view} onStage={onStage} onClose={close} />;
  return null;
}

function Shell({ kind, title, face, onClose, children }: { kind: string; title: string; face: ReactNode; onClose: () => void; children: ReactNode }) {
  return (
    <section data-inspector={kind} aria-label={title} className="flex flex-col gap-4 p-4">
      <header className="flex items-start gap-2.5">
        {face}
        <h2 className="min-w-0 flex-1 break-words pt-0.5 text-[15px] font-semibold leading-5 text-ink">{title}</h2>
        <button type="button" onClick={onClose} aria-label={t("accessMap.inspector.close")} className="ui-icon-button size-7 shrink-0"><X size={15} aria-hidden /></button>
      </header>
      {children}
    </section>
  );
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <h3 className={sectionTitleCls}>{title}</h3>
        {action}
      </div>
      {children}
    </div>
  );
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[12px] leading-5">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-ink-secondary">{label}</dt>
          <dd className="min-w-0 text-ink">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const Nobody = ({ text }: { text: string }) => <p className="px-1.5 text-[12px] leading-4 text-ink-secondary">{text}</p>;

function holders(bot: AccessMapBot, view: AccessMapView): { key: string; target: MapTarget; face: ReactNode; label: string; detail?: string }[] {
  if (!bot.access) return [];
  return [
    ...(bot.access.everyone ? [{ key: "everyone", target: { kind: "everyone" } as const, face: <UsersRound size={16} aria-hidden className="mx-1.5 text-ink-secondary" />, label: t("accessMap.everyone") }] : []),
    ...bot.access.teams.map((id) => {
      const team = view.teams.find((entry) => entry.id === id);
      return { key: `team:${id}`, target: { kind: "team", id } as const, face: <span className="flex size-7 items-center justify-center"><GroupDot color={team?.color ?? null} /></span>,
        label: team?.name ?? t("accessMap.group.unknown"), detail: team ? t("accessMap.group.members", { count: team.members.length }) : undefined };
    }),
    ...bot.access.people.map((email) => ({ key: `person:${email}`, target: { kind: "person", email } as const, face: <PersonFace name={personName(view, email)} email={email} />,
      label: personName(view, email), detail: emailUnder({ name: personName(view, email), email }) })),
  ];
}

function BotInspector({ bot, view, onStage, onOpenBot, onClose }: { bot: AccessMapBot; view: AccessMapView; onStage: Stage; onOpenBot: (botId: string) => void; onClose: () => void }) {
  const given = holders(bot, view);
  return (
    <Shell kind="bot" title={bot.name} face={<BotFace bot={bot} size={32} />} onClose={onClose}>
      {bot.description && <p className="text-[12px] leading-4 text-ink-secondary">{bot.description}</p>}
      <Facts rows={[
        [t("accessMap.bot.id"), <CopyId key="id" id={bot.id} />],
        [t("accessMap.bot.type"), botTypeLabel(bot)],
        [t("accessMap.bot.version"), botStateLabel(bot)],
        ...(bot.delegation ? [[t("accessMap.bot.routes"), bot.delegation.scope === "accessible"
          ? t("accessMap.bot.routesAccessible") : t("accessMap.bot.routesListed", { count: bot.delegation.agentIds.length })] as [string, ReactNode]] : []),
      ]} />
      {bot.access ? (
        <Section title={t("accessMap.bot.whoHasIt")} action={<MenuButton label={t("accessMap.menu.assign")} icon={<Plus size={13} aria-hidden />} items={assignItems(bot, view, onStage)} />}>
          {given.length ? (
            <ul className="flex flex-col">
              {given.map((holder) => (
                <Holder key={holder.key} face={holder.face} label={holder.label} detail={holder.detail}
                  removeLabel={t("accessMap.remove", { name: holder.label })} onRemove={() => onStage([{ kind: "revoke", botId: bot.id, target: holder.target }])} />
              ))}
            </ul>
          ) : <Nobody text={t("accessMap.bot.nobody")} />}
        </Section>
      ) : <Nobody text={t("accessMap.bot.publishFirst")} />}
      <button type="button" onClick={() => onOpenBot(bot.id)} className="ui-button ui-button-md self-start"><Settings2 size={14} aria-hidden />{t("accessMap.bot.openInBuilder")}</button>
    </Shell>
  );
}

function CommitField({ label, value, multiline = false, required = false, onCommit }: { label: string; value: string; multiline?: boolean; required?: boolean; onCommit: (value: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    const next = draft.trim();
    if (next === value || (required && !next)) setDraft(value);
    else onCommit(next);
  };
  const shared = {
    value: draft,
    "aria-label": label,
    onChange: (event: { target: { value: string } }) => setDraft(event.target.value),
    onBlur: commit,
  };
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[12px] font-medium text-ink">{label}</span>
      {multiline
        ? <textarea {...shared} rows={2} className={cn(fieldCls, "h-auto resize-y py-1.5 leading-5")} />
        : <input {...shared} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); commit(); } else if (event.key === "Escape") setDraft(value); }} className={fieldCls} />}
    </label>
  );
}

function TeamInspector({ team, view, onStage, onClose }: { team: AccessTeam; view: AccessMapView; onStage: Stage; onClose: () => void }) {
  const bots = view.bots.filter((bot) => bot.access?.teams.includes(team.id));
  const orchestrators = groupOrchestrators(view, team.id);
  return (
    <Shell kind="team" title={team.name} face={<span className="flex size-8 items-center justify-center"><GroupDot color={team.color} size={14} /></span>} onClose={onClose}>
      <CommitField label={t("accessMap.group.name")} value={team.name} required onCommit={(name) => onStage([{ kind: "updateTeam", teamId: team.id, name }])} />
      <div className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-ink">{t("accessMap.group.color")}</span>
        <ColorPicker value={team.color} onChange={(color) => color !== team.color && onStage([{ kind: "updateTeam", teamId: team.id, color }])} />
      </div>
      <CommitField label={t("accessMap.group.description")} value={team.description} multiline onCommit={(description) => onStage([{ kind: "updateTeam", teamId: team.id, description }])} />
      <Section title={t("accessMap.group.orchestrator")}>
        {orchestrators.length
          ? <p className="px-1.5 text-[13px] leading-5 text-ink">{orchestrators.map(({ name }) => name).join(", ")}</p>
          : <p className="flex items-start gap-1.5 px-1.5 text-[12px] leading-4 text-warning"><TriangleAlert size={13} aria-hidden className="mt-px shrink-0" />{t("accessMap.warning.noOrchestrator", { name: team.name })}</p>}
      </Section>
      <Section title={t("accessMap.group.membersTitle", { count: team.members.length })} action={<MenuButton label={t("accessMap.menu.addPersonShort")} icon={<Plus size={13} aria-hidden />} items={teamMemberItems(team, view, onStage)} />}>
        {team.members.length ? (
          <ul className="flex flex-col">
            {team.members.map((email) => (
              <Holder key={email} face={<PersonFace name={personName(view, email)} email={email} />} label={personName(view, email)} detail={emailUnder({ name: personName(view, email), email })}
                removeLabel={t("accessMap.remove", { name: personName(view, email) })} onRemove={() => onStage([{ kind: "removeMember", teamId: team.id, email }])} />
            ))}
          </ul>
        ) : <Nobody text={t("accessMap.group.noMembers")} />}
      </Section>
      <Section title={t("accessMap.group.botsTitle", { count: bots.length })} action={<MenuButton label={t("accessMap.menu.giveBotShort")} icon={<Plus size={13} aria-hidden />} items={grantItems({ kind: "team", id: team.id }, view, onStage)} />}>
        {bots.length ? (
          <ul className="flex flex-col">
            {bots.map((bot) => (
              <Holder key={bot.id} face={<BotFace bot={bot} />} label={bot.name} detail={botTypeLabel(bot)}
                removeLabel={t("accessMap.remove", { name: bot.name })} onRemove={() => onStage([{ kind: "revoke", botId: bot.id, target: { kind: "team", id: team.id } }])} />
            ))}
          </ul>
        ) : <Nobody text={t("accessMap.group.noBots")} />}
      </Section>
      <button type="button" onClick={() => { onStage([{ kind: "archiveTeam", teamId: team.id }]); onClose(); }} className="ui-button ui-button-md self-start text-danger">
        <Archive size={14} aria-hidden />{t("accessMap.group.archive")}
      </button>
    </Shell>
  );
}

function PersonInspector({ person, view, onStage, onViewAs, onClose }: { person: AccessMapPerson; view: AccessMapView; onStage: Stage; onViewAs: (email: string) => void; onClose: () => void }) {
  const groups = view.teams.filter((team) => team.members.includes(person.email));
  const direct = view.bots.filter((bot) => bot.access?.people.includes(person.email));
  const name = displayName(person);
  return (
    <Shell kind="person" title={name} face={<PersonFace name={person.name} email={person.email} size={32} />} onClose={onClose}>
      <Facts rows={[
        ...(emailUnder(person) ? [[t("accessMap.person.email"), <span key="email" className="break-all">{person.email}</span>] as [string, ReactNode]] : []),
        [t("accessMap.person.role"), t(ROLE_LABEL[person.role])],
      ]} />
      <Section title={t("accessMap.person.groupsTitle")} action={<MenuButton label={t("accessMap.menu.addToGroupShort")} icon={<Plus size={13} aria-hidden />} items={membershipItems(person.email, view, onStage)} />}>
        {groups.length ? (
          <ul className="flex flex-col">
            {groups.map((team) => (
              <Holder key={team.id} face={<span className="flex size-7 items-center justify-center"><GroupDot color={team.color} /></span>} label={team.name}
                removeLabel={t("accessMap.remove", { name: team.name })} onRemove={() => onStage([{ kind: "removeMember", teamId: team.id, email: person.email }])} />
            ))}
          </ul>
        ) : <Nobody text={t("accessMap.person.noGroups")} />}
      </Section>
      <Section title={t("accessMap.person.directTitle")} action={<MenuButton label={t("accessMap.menu.giveBotShort")} icon={<Plus size={13} aria-hidden />} items={grantItems({ kind: "person", email: person.email }, view, onStage)} />}>
        {direct.length ? (
          <ul className="flex flex-col">
            {direct.map((bot) => (
              <Holder key={bot.id} face={<BotFace bot={bot} />} label={bot.name} detail={botTypeLabel(bot)}
                removeLabel={t("accessMap.remove", { name: bot.name })} onRemove={() => onStage([{ kind: "revoke", botId: bot.id, target: { kind: "person", email: person.email } }])} />
            ))}
          </ul>
        ) : <Nobody text={t("accessMap.person.noDirect")} />}
      </Section>
      <button type="button" onClick={() => onViewAs(person.email)} className="ui-button ui-button-md self-start"><Eye size={14} aria-hidden />{t("accessMap.viewAs.person", { name })}</button>
    </Shell>
  );
}

function EveryoneInspector({ view, onStage, onClose }: { view: AccessMapView; onStage: Stage; onClose: () => void }) {
  const bots = view.bots.filter((bot) => bot.access?.everyone);
  return (
    <Shell kind="everyone" title={t("accessMap.everyone")} face={<span className="flex size-8 items-center justify-center"><UsersRound size={18} aria-hidden className="text-ink-secondary" /></span>} onClose={onClose}>
      <p className="text-[12px] leading-4 text-ink-secondary">{t("accessMap.everyoneHint")}</p>
      <Section title={t("accessMap.group.botsTitle", { count: bots.length })} action={<MenuButton label={t("accessMap.menu.giveBotShort")} icon={<Plus size={13} aria-hidden />} items={grantItems({ kind: "everyone" }, view, onStage)} />}>
        {bots.length ? (
          <ul className="flex flex-col">
            {bots.map((bot) => (
              <Holder key={bot.id} face={<BotFace bot={bot} />} label={bot.name} detail={botTypeLabel(bot)}
                removeLabel={t("accessMap.remove", { name: bot.name })} onRemove={() => onStage([{ kind: "revoke", botId: bot.id, target: { kind: "everyone" } }])} />
            ))}
          </ul>
        ) : <Nobody text={t("accessMap.group.noBots")} />}
      </Section>
    </Shell>
  );
}
