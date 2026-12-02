import type { AccessMapBot, AccessMapChange, AccessMapView, MapTarget, PersonRoster, RosterWarning } from "../../../../../be/ai/shared/access-map";
import type { GroupColor } from "../../../../../be/ai/shared/agent-platform";
import { reorderBot } from "@/lib/team-canvas";
import type { MapDragItem } from "./contract";

export type Staged = "added" | "removed" | null;

export interface MapChip {
  bot: AccessMapBot;
  staged: Staged;
}

export interface MapMember {
  email: string;
  name: string;
  staged: Staged;
}

export interface GroupZone {
  key: string;
  kind: "everyone" | "team";
  target: MapTarget;
  name: string;
  description: string;
  color: GroupColor | null;
  members: MapMember[];
  chips: MapChip[];
  pills: MapChip[];
  staged: Staged;
}

export interface PersonEntry {
  key: string;
  email: string;
  name: string;
  target: MapTarget;
  chips: MapChip[];
  pills: MapChip[];
}

export interface BandItem {
  bot: AccessMapBot;
  precedence: number;
  published: number | null;
}

export interface MapModel {
  groups: GroupZone[];
  people: PersonEntry[];
  band: BandItem[];
  bandOrder: string[];
}

export const EVERYONE_KEY = "everyone";
export const PEOPLE_KEY = "people";
export const teamKey = (id: string) => `team:${id}`;
export const personKey = (email: string) => `person:${email}`;

export function targetKey(target: MapTarget): string {
  return target.kind === "everyone" ? EVERYONE_KEY : target.kind === "team" ? teamKey(target.id) : personKey(target.email);
}

export function targetOf(key: string): MapTarget | null {
  if (key === EVERYONE_KEY) return { kind: "everyone" };
  if (key.startsWith("team:") && key.length > 5) return { kind: "team", id: key.slice(5) };
  if (key.startsWith("person:") && key.length > 7) return { kind: "person", email: key.slice(7) };
  return null;
}

export const normalEmail = (email: string) => email.trim().toLowerCase();

export function grants(bot: AccessMapBot, target: MapTarget): boolean {
  if (!bot.access) return false;
  if (target.kind === "everyone") return bot.access.everyone;
  if (target.kind === "team") return bot.access.teams.includes(target.id);
  return bot.access.people.includes(normalEmail(target.email));
}

export const isOrchestrator = (bot: AccessMapBot) => bot.botType === "orchestrator";
export const isPlaceable = (bot: AccessMapBot) => bot.access !== null && bot.botType !== null;

const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

function chipsAt(base: AccessMapView, view: AccessMapView, target: MapTarget): MapChip[] {
  const published = new Map(base.bots.map((bot) => [bot.id, bot]));
  const shown = new Set<string>();
  const chips: MapChip[] = [];
  for (const bot of view.bots) {
    if (!isPlaceable(bot) || !grants(bot, target)) continue;
    const before = published.get(bot.id);
    shown.add(bot.id);
    chips.push({ bot, staged: before && grants(before, target) ? null : "added" });
  }
  for (const bot of base.bots) {
    if (shown.has(bot.id) || !isPlaceable(bot) || !grants(bot, target)) continue;
    chips.push({ bot: view.bots.find((item) => item.id === bot.id) ?? bot, staged: "removed" });
  }
  return chips.sort((a, b) => byName(a.bot, b.bot));
}

const split = (chips: MapChip[]) => ({
  chips: chips.filter((chip) => !isOrchestrator(chip.bot)),
  pills: chips.filter((chip) => isOrchestrator(chip.bot)),
});

export function bandOrderOf(view: AccessMapView): string[] {
  const orchestrators = view.bots.filter((bot) => isOrchestrator(bot) && isPlaceable(bot));
  const listed = view.orchestratorOrder.filter((id) => orchestrators.some((bot) => bot.id === id));
  const rest = orchestrators.filter((bot) => !listed.includes(bot.id)).sort(byName).map((bot) => bot.id);
  return [...new Set([...listed, ...rest])];
}

export function buildModel(base: AccessMapView, view: AccessMapView, extraPeople: readonly string[] = []): MapModel {
  const names = new Map([...base.people, ...view.people].map((person) => [normalEmail(person.email), person.name || person.email]));
  const nameOf = (email: string) => names.get(normalEmail(email)) || email;
  const baseTeams = new Map(base.teams.map((team) => [team.id, team]));
  const viewTeamIds = new Set(view.teams.map((team) => team.id));

  const everyone: GroupZone = {
    key: EVERYONE_KEY, kind: "everyone", target: { kind: "everyone" }, name: "", description: "", color: null,
    members: [], ...split(chipsAt(base, view, { kind: "everyone" })), staged: null,
  };
  const teams = [...view.teams, ...base.teams.filter((team) => !viewTeamIds.has(team.id))].map((team): GroupZone => {
    const before = baseTeams.get(team.id);
    const removed = !viewTeamIds.has(team.id);
    const members: MapMember[] = [
      ...team.members.map((email) => ({ email, name: nameOf(email), staged: removed || !before || before.members.includes(email) ? null : "added" as const })),
      ...(removed ? [] : (before?.members ?? []).filter((email) => !team.members.includes(email))
        .map((email) => ({ email, name: nameOf(email), staged: "removed" as const }))),
    ];
    const target: MapTarget = { kind: "team", id: team.id };
    const chips = removed
      ? chipsAt(base, base, target).map((chip) => ({ ...chip, staged: "removed" as const }))
      : chipsAt(base, view, target);
    return {
      key: teamKey(team.id), kind: "team", target, name: team.name, description: team.description, color: team.color,
      members, ...split(chips), staged: removed ? "removed" : before ? null : "added",
    };
  });

  const emails = new Set<string>(extraPeople.map(normalEmail));
  for (const bot of [...base.bots, ...view.bots]) for (const email of bot.access?.people ?? []) emails.add(normalEmail(email));
  const people = [...emails].filter(Boolean).map((email): PersonEntry => {
    const target: MapTarget = { kind: "person", email };
    return { key: personKey(email), email, name: nameOf(email), target, ...split(chipsAt(base, view, target)) };
  }).sort(byName);

  const order = bandOrderOf(view);
  const baseOrder = bandOrderOf(base);
  const botById = new Map(view.bots.map((bot) => [bot.id, bot]));
  const band = order.map((id, index): BandItem => {
    const published = baseOrder.indexOf(id);
    return { bot: botById.get(id)!, precedence: index + 1, published: published < 0 ? null : published + 1 };
  });
  return { groups: [everyone, ...teams], people, band, bandOrder: order };
}

export function grantChange(botId: string, target: MapTarget): AccessMapChange {
  return { kind: "grant", botId, target };
}

export function revokeChange(botId: string, target: MapTarget): AccessMapChange {
  return { kind: "revoke", botId, target };
}

export function moveChanges(bot: AccessMapBot, from: MapTarget, to: MapTarget): AccessMapChange[] {
  if (targetKey(from) === targetKey(to)) return [];
  return [revokeChange(bot.id, from), ...(grants(bot, to) ? [] : [grantChange(bot.id, to)])];
}

export function reorderChange(order: readonly string[], botId: string, index: number): AccessMapChange | null {
  const next = reorderBot(order.map((id) => ({ id })), botId, index);
  return next.every((id, position) => order[position] === id) ? null : { kind: "orderOrchestrators", botIds: next };
}

export function parseMapDrag(raw: string): MapDragItem | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object") return null;
    const item = value as Record<string, unknown>;
    if (item.kind === "bot" && typeof item.botId === "string" && item.botId) return { kind: "bot", botId: item.botId };
    if (item.kind === "person" && typeof item.email === "string" && item.email.trim()) return { kind: "person", email: normalEmail(item.email) };
    return null;
  } catch {
    return null;
  }
}

export type PaletteDrop =
  | { kind: "stage"; changes: AccessMapChange[] }
  | { kind: "pin"; email: string }
  | { kind: "already" }
  | { kind: "refused" };

export function paletteDrop(view: AccessMapView, item: MapDragItem, key: string): PaletteDrop {
  if (item.kind === "person") {
    if (key === PEOPLE_KEY || key.startsWith("person:")) return { kind: "pin", email: item.email };
    const target = targetOf(key);
    if (target?.kind !== "team") return { kind: "refused" };
    const team = view.teams.find((entry) => entry.id === target.id);
    if (!team) return { kind: "refused" };
    return team.members.includes(item.email) ? { kind: "already" } : { kind: "stage", changes: [{ kind: "addMember", teamId: team.id, email: item.email }] };
  }
  const bot = view.bots.find((entry) => entry.id === item.botId);
  const target = targetOf(key);
  if (!bot || !isPlaceable(bot) || !target) return { kind: "refused" };
  if (target.kind === "team" && !view.teams.some((team) => team.id === target.id)) return { kind: "refused" };
  return grants(bot, target) ? { kind: "already" } : { kind: "stage", changes: [grantChange(bot.id, target)] };
}

export interface Reach {
  email: string;
  orchestrator: string | null;
  outranked: Set<string>;
  routed: Set<string>;
  unreachable: Map<string, RosterWarning[]>;
  groups: Set<string>;
}

export function reachOf(roster: PersonRoster | null): Reach | null {
  if (!roster) return null;
  return {
    email: normalEmail(roster.person.email),
    orchestrator: roster.orchestrator?.botId ?? null,
    outranked: new Set(roster.outranked.map((entry) => entry.botId)),
    routed: new Set(roster.bots.map((bot) => bot.botId)),
    unreachable: new Map(roster.unreachable.map((bot) => [bot.botId, bot.warnings])),
    groups: new Set(roster.groups.map((group) => teamKey(group.id))),
  };
}

export function reaches(reach: Reach, botId: string): boolean {
  return reach.orchestrator === botId || reach.outranked.has(botId) || reach.routed.has(botId) || reach.unreachable.has(botId);
}

export function reachesZone(reach: Reach, key: string): boolean {
  return key === EVERYONE_KEY || key === PEOPLE_KEY || reach.groups.has(key) || key === personKey(reach.email);
}
