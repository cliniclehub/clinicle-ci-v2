import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { Globe, GripVertical, UserRound, Users } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { CHIP_GAP, EMPTY_HEIGHT, PEOPLE_HEADER, PERSON_HEADER, PILL_ROW, ZONE_HEADER, ZONE_PADDING, type CardRect, type ZoneRect } from "@/lib/access-map-layout";
import { InitialsAvatar } from "../Avatar";
import type { MapSelection } from "./contract";
import { BotChip } from "./BotChip";
import { EVERYONE_KEY, PEOPLE_KEY, reachesZone, type GroupZone, type MapChip, type MapMember, type PersonEntry } from "./model";
import { focusRing, initialsOf, tint, useCanvas } from "./parts";

const MAX_AVATARS = 5;

export type ZoneNudge = (key: string, dx: number, dy: number) => void;

function nudgeKeys(key: string, onNudge: ZoneNudge | undefined) {
  return (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const delta = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[event.key];
    if (!delta || !onNudge) return;
    event.preventDefault(); event.stopPropagation();
    const step = event.shiftKey ? 40 : 10;
    onNudge(key, delta[0] * step, delta[1] * step);
  };
}

const bots = (count: number) => count === 1 ? t("accessMapCanvas.botCountOne") : t("accessMapCanvas.botCount", { count });

function Stack({ chips, pills, zoneKey, empty }: { chips: MapChip[]; pills: MapChip[]; zoneKey: string; empty: string }) {
  return <>
    {pills.length > 0 && <ul aria-label={t("accessMapCanvas.opens")} className="flex flex-col" style={{ gap: PILL_ROW - 26, marginBottom: PILL_ROW - 26 }}>
      {pills.map((chip) => <li key={chip.bot.id}><BotChip chip={chip} zoneKey={zoneKey} pill /></li>)}
    </ul>}
    {chips.length > 0
      ? <ul aria-label={t("accessMapCanvas.bots")} className="flex flex-col" style={{ gap: CHIP_GAP }}>
        {chips.map((chip) => <li key={chip.bot.id} className={cn(chip.staged === "added" && "animate-pop-in motion-reduce:animate-none")}><BotChip chip={chip} zoneKey={zoneKey} /></li>)}
      </ul>
      : <p className="flex items-center justify-center rounded-xl border border-dashed border-hairline px-4 text-center text-[12px] leading-4 text-ink-tertiary"
        style={{ height: EMPTY_HEIGHT }}>{empty}</p>}
  </>;
}

function Members({ members }: { members: MapMember[] }) {
  const current = members.filter((member) => member.staged !== "removed");
  const shown = members.slice(0, MAX_AVATARS);
  const label = current.length === 0 ? t("accessMapCanvas.noMembers")
    : current.length === 1 ? t("accessMapCanvas.peopleCountOne") : t("accessMapCanvas.peopleCount", { count: current.length });
  return <div className="flex h-6 min-w-0 items-center gap-2">
    {shown.length > 0 && <span className="flex shrink-0 items-center ps-1">
      {shown.map((member) => <span key={member.email} data-member={member.email} data-staged={member.staged ?? undefined}
        title={member.staged === "added" ? t("accessMapCanvas.memberAdded", { name: member.name })
          : member.staged === "removed" ? t("accessMapCanvas.memberRemoved", { name: member.name }) : member.name}
        className={cn("-ms-1 rounded-full ring-2 ring-card", member.staged === "added" && "outline-dashed outline-2 outline-offset-1 outline-accent",
          member.staged === "removed" && "opacity-40 grayscale")}>
        <InitialsAvatar initials={initialsOf(member.name)} size={24} fontSize={11} />
      </span>)}
      {members.length > MAX_AVATARS && <span className="-ms-1 flex size-6 items-center justify-center rounded-full bg-control text-[11px] font-medium tabular-nums text-ink-secondary ring-2 ring-card">
        +{members.length - MAX_AVATARS}</span>}
    </span>}
    <span className="truncate text-[12px] text-ink-secondary">{label}</span>
  </div>;
}

function zoneStyle(rect: ZoneRect, color: string, staged: GroupZone["staged"], dropping: boolean): CSSProperties {
  return {
    left: rect.x, top: rect.y, width: rect.width, height: rect.height,
    backgroundImage: `linear-gradient(${color}, ${color})`,
    ...(dropping ? { borderColor: "var(--color-accent)" } : staged === "added" ? { borderColor: "var(--color-accent)", borderStyle: "dashed" }
      : staged === "removed" ? { borderStyle: "dashed" } : {}),
  };
}

function Handle({ zoneKey, name, selected, onSelect, onNudge, children }: {
  zoneKey: string; name: string; selected: boolean; onSelect?: () => void; onNudge?: ZoneNudge; children: ReactNode;
}) {
  const { canEdit } = useCanvas();
  return <button type="button" data-zone-handle={zoneKey} aria-label={canEdit ? t("accessMapCanvas.zoneHandle", { name }) : name} aria-pressed={onSelect ? selected : undefined}
    title={canEdit ? t("accessMapCanvas.arrangeHint") : undefined}
    onClick={onSelect} onKeyDown={canEdit ? nudgeKeys(zoneKey, onNudge) : undefined}
    className={cn("-ms-1 flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded-md ps-0.5 text-start", canEdit && "cursor-grab active:cursor-grabbing", focusRing)}>
    {canEdit && <GripVertical aria-hidden size={14} className="shrink-0 text-ink-tertiary" />}
    {children}
  </button>;
}

const zoneShell = "glass-card absolute flex flex-col rounded-2xl transition-[opacity,box-shadow] duration-200 ease-out motion-reduce:transition-none";

export function GroupZoneView({ zone, rect, peopleCount, onNudge }: { zone: GroupZone; rect: ZoneRect; peopleCount: number; onNudge?: ZoneNudge }) {
  const canvas = useCanvas();
  const everyone = zone.key === EVERYONE_KEY;
  const selection: MapSelection = everyone ? { kind: "everyone" } : { kind: "team", teamId: zone.key.slice(5) };
  const selected = everyone ? canvas.selection?.kind === "everyone" : canvas.selection?.kind === "team" && `team:${canvas.selection.teamId}` === zone.key;
  const dropping = canvas.dropKey === zone.key && zone.staged !== "removed";
  const dimmed = canvas.reach !== null && !reachesZone(canvas.reach, zone.key);
  const name = everyone ? t("accessMapCanvas.everyone") : zone.name;
  const live = zone.chips.filter((chip) => chip.staged !== "removed").length;
  const fill = everyone ? "color-mix(in srgb, var(--color-accent) 7%, transparent)" : tint(zone.color, 9);
  return (
    <section data-zone={zone.key} data-drop-key={zone.staged === "removed" ? undefined : zone.key} data-staged={zone.staged ?? undefined}
      data-dimmed={dimmed || undefined} aria-label={everyone ? t("accessMapCanvas.everyoneRegion") : t("accessMapCanvas.groupRegion", { name })}
      className={cn(zoneShell, (dropping || selected) && "ring-2", dropping ? "ring-accent/40" : selected && "ring-accent/50",
        dimmed && "opacity-40", zone.staged === "removed" && "opacity-60")}
      style={zoneStyle(rect, fill, zone.staged, dropping)}>
      {zone.color && !everyone && <span aria-hidden className="pointer-events-none absolute inset-x-5 top-0 h-[3px] rounded-b-full" style={{ backgroundColor: `var(--identity-${zone.color})` }} />}
      <header className="flex shrink-0 flex-col px-3 pt-3" style={{ height: ZONE_HEADER }}>
        <div className="flex h-6 min-w-0 items-center gap-2">
          <Handle zoneKey={zone.key} name={name} selected={selected}
            onSelect={zone.staged === "removed" ? undefined : () => canvas.select(selection)} onNudge={onNudge}>
            {everyone
              ? <Globe aria-hidden size={15} className="shrink-0 text-accent-text" />
              : <span aria-hidden className="size-2.5 shrink-0 rounded-full bg-ink-tertiary" style={zone.color ? { backgroundColor: `var(--identity-${zone.color})` } : undefined} />}
            <h3 className={cn("truncate text-[15px] font-semibold leading-6 text-ink", zone.staged === "removed" && "line-through")}>{name}</h3>
          </Handle>
          {zone.staged === "added" && <span className="ui-chip shrink-0 bg-accent/10 text-[11px] text-accent-text">{t("accessMapCanvas.newGroup")}</span>}
          <span className="ui-chip shrink-0 bg-control text-[11px] tabular-nums text-ink-secondary">{bots(live)}</span>
        </div>
        <p className="mt-0.5 h-4 truncate text-[11px] leading-4 text-ink-tertiary">
          {everyone ? t("accessMapCanvas.everyoneHint") : zone.staged === "removed" ? t("accessMapCanvas.groupRemoved") : zone.description}</p>
        <div className="mt-2">
          {everyone
            ? <div className="flex h-6 items-center gap-2 text-[12px] text-ink-secondary"><Users aria-hidden size={14} className="shrink-0" />
              {peopleCount === 1 ? t("accessMapCanvas.peopleCountOne") : t("accessMapCanvas.peopleCount", { count: peopleCount })}</div>
            : <Members members={zone.members} />}
        </div>
      </header>
      <div className="flex min-h-0 flex-col px-3" style={{ paddingBottom: ZONE_PADDING }}>
        <Stack chips={zone.chips} pills={zone.pills} zoneKey={zone.key}
          empty={canvas.canEdit && zone.staged !== "removed" ? t("accessMapCanvas.dropBots") : t("accessMapCanvas.noBots")} />
      </div>
    </section>
  );
}

function PersonCard({ person, rect, origin }: { person: PersonEntry; rect: CardRect; origin: ZoneRect }) {
  const canvas = useCanvas();
  const selected = canvas.selection?.kind === "person" && canvas.selection.email === person.email;
  const dropping = canvas.dropKey === person.key;
  const dimmed = canvas.reach !== null && !reachesZone(canvas.reach, person.key);
  return (
    <article data-person={person.email} data-drop-key={person.key} data-dimmed={dimmed || undefined}
      aria-label={t("accessMapCanvas.personRegion", { name: person.name })}
      className={cn("absolute flex flex-col rounded-xl border bg-card px-2.5 shadow-sm transition-[opacity,border-color,box-shadow] duration-150 ease-out motion-reduce:transition-none",
        dropping ? "border-accent ring-2 ring-accent/40" : selected ? "border-accent ring-2 ring-accent/50" : "border-hairline/70", dimmed && "opacity-40")}
      style={{ left: rect.x - origin.x, top: rect.y - origin.y, width: rect.width, height: rect.height, paddingBottom: ZONE_PADDING }}>
      <button type="button" data-person-button={person.email} aria-pressed={selected} aria-label={t("accessMapCanvas.selectPerson", { name: person.name })}
        onClick={() => canvas.select({ kind: "person", email: person.email })}
        className={cn("flex shrink-0 items-center gap-2.5 rounded-lg text-start", focusRing)} style={{ height: PERSON_HEADER }}>
        <InitialsAvatar initials={initialsOf(person.name)} size={30} fontSize={12} />
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-[13px] font-semibold leading-4 text-ink">{person.name}</span>
          {person.name !== person.email && <span className="truncate text-[11px] leading-4 text-ink-tertiary">{person.email}</span>}
        </span>
      </button>
      <Stack chips={person.chips} pills={person.pills} zoneKey={person.key}
        empty={canvas.canEdit ? t("accessMapCanvas.dropOnPerson") : t("accessMapCanvas.noBots")} />
    </article>
  );
}

export function PeopleZoneView({ people, rect, cards, onNudge }: { people: PersonEntry[]; rect: ZoneRect; cards: CardRect[]; onNudge?: ZoneNudge }) {
  const canvas = useCanvas();
  const dropping = canvas.dropKey === PEOPLE_KEY;
  const byKey = new Map(cards.map((card) => [card.key, card]));
  return (
    <section data-zone={PEOPLE_KEY} data-drop-key={PEOPLE_KEY} aria-label={t("accessMapCanvas.peopleRegion")}
      className={cn(zoneShell, dropping && "ring-2 ring-accent/40")} style={zoneStyle(rect, "transparent", null, dropping)}>
      <header className="flex shrink-0 flex-col px-3 pt-3" style={{ height: PEOPLE_HEADER }}>
        <div className="flex h-6 min-w-0 items-center gap-2">
          <Handle zoneKey={PEOPLE_KEY} name={t("accessMapCanvas.people")} selected={false} onNudge={onNudge}>
            <UserRound aria-hidden size={15} className="shrink-0 text-ink-secondary" />
            <h3 className="truncate text-[15px] font-semibold leading-6 text-ink">{t("accessMapCanvas.people")}</h3>
          </Handle>
          <span className="ui-chip shrink-0 bg-control text-[11px] tabular-nums text-ink-secondary">
            {people.length === 1 ? t("accessMapCanvas.peopleCountOne") : t("accessMapCanvas.peopleCount", { count: people.length })}</span>
        </div>
        <p className="mt-0.5 h-4 truncate text-[11px] leading-4 text-ink-tertiary">{t("accessMapCanvas.peopleHint")}</p>
      </header>
      {people.length === 0 && <div className="px-3" style={{ paddingBottom: ZONE_PADDING }}>
        <p className="flex items-center justify-center rounded-xl border border-dashed border-hairline px-4 text-center text-[12px] leading-4 text-ink-tertiary"
          style={{ height: EMPTY_HEIGHT }}>{canvas.canEdit ? t("accessMapCanvas.dropPeople") : t("accessMapCanvas.noPeople")}</p>
      </div>}
      {people.map((person) => {
        const card = byKey.get(person.key);
        return card ? <PersonCard key={person.key} person={person} rect={card} origin={rect} /> : null;
      })}
    </section>
  );
}
