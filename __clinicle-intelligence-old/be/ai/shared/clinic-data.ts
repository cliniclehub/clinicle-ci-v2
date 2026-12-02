// Clinic data tiers (spec Part E, merge decision E2): each governed SQL connector in the agent platform's registry
// (Settings → Databases) carries a tier an owner or admin sets. Pure, with no server imports: the server and the web app
// share it.
// Security invariant: a bot whose published SQL grant uses a finance or restricted connector is "locked": it lives in a
// department, is not a Chief of Staff and is not a person's own bot, and its data is used only when everyone behind the
// conversation is in that department.

export const DATA_TIERS = ["general", "finance", "restricted"] as const;
export type DataTier = (typeof DATA_TIERS)[number];
export const LOCKED_TIERS: ReadonlySet<DataTier> = new Set(["finance", "restricted"]);
export const RESTRICTED_DATA_DAYS = 7;
/** At most this many rows per object in a `sqlserver://` copy on a clinic server (decision Q5): audited, swept after 7 days. */
export const SNAPSHOT_MAX_ROWS = 200_000;

/** A stored tier, read loosely: anything that is not a known tier is general. */
export const dataTierOf = (value: unknown): DataTier => (DATA_TIERS as readonly unknown[]).includes(value) ? value as DataTier : "general";

/** Where a bot sits, for the placement rule. */
export interface DataPlacement {
  section?: string | null;
  chiefOfStaff?: boolean;
  defaultBot?: { person?: string };
}

/** Where a locked bot may be: in a department, not a Chief of Staff, not a person's own bot. */
export function lockedPlacementAllowed(bot: DataPlacement): boolean {
  return (bot.section?.trim() || "") !== "" && !bot.chiefOfStaff && !bot.defaultBot?.person;
}
