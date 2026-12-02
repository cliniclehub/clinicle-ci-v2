// The permission table's rules, pure (spec §C-3.2, §C-3.3, §C-3.14): what a box shows with a draft on it, what its pop-up
// says and offers, which drafts survive a reload, and where the arrow keys go. The server decides what may change
// (`mayChange`, `code`); nothing here re-implements a guard rail.
import type { AccessAction, AccessScope, Box, BoxChange } from "../../../../../be/ai/shared/access";
import type { LocaleKey } from "@/locales";

/** A person's page has five states; a role's has two (in it, or not) and the owner's lock. */
export type Mode = "person" | "role";
export type Shown = "role" | "mine" | "removed" | "none" | "owner";
/** One change per box, kept until Save (§C-3.3 F12). */
export type Drafts = ReadonlyMap<string, BoxChange>;

export const boxKey = (box: Pick<Box, "area" | "item" | "action">): string => `${box.area}|${box.item ?? ""}|${box.action}`;

const given = (box: Box): boolean => box.sources.some((source) => source.kind === "role");

const SHOWN: Record<Box["state"], Shown> = { role: "role", "personal-add": "mine", "personal-remove": "removed", none: "none", owner: "owner" };

/** What the box shows: the server's state, or the one a draft moves it to. */
export function shownState(box: Box, draft: BoxChange | undefined, mode: Mode): Shown {
  if (!draft || box.state === "owner") return SHOWN[box.state];
  if (mode === "role") return draft.set === "add" ? "role" : "none";
  if (draft.set === "clear") return given(box) ? "role" : "none";
  if (draft.set === "add") return box.state === "personal-remove" && given(box) ? "role" : box.state === "role" ? "role" : "mine";
  return given(box) ? "removed" : "none";
}

/** Whether the draft changes the box: another shown state, or (a role) the same tick at another scope. */
function changes(box: Box, draft: BoxChange, mode: Mode): boolean {
  if (shownState(box, draft, mode) !== shownState(box, undefined, mode)) return true;
  return mode === "role" && draft.set === "add" && draft.scope !== undefined && box.state === "role"
    && !box.sources.some((source) => source.kind === "role" && source.scope === draft.scope);
}

/** The drafts with `change` on `box` (null: Undo); a change that leaves the box as it was is no draft at all. */
export function applyDraft(drafts: Drafts, box: Box, change: BoxChange | null, mode: Mode): Drafts {
  const next = new Map(drafts);
  if (change && changes(box, change, mode)) next.set(boxKey(box), change);
  else next.delete(boxKey(box));
  return next;
}

/** After a reload (409): each draft that still changes the fresh box stays; the rest are dropped. */
export function reapplyDrafts(drafts: Drafts, fresh: readonly Box[], mode: Mode): Drafts {
  const next = new Map<string, BoxChange>();
  for (const box of fresh) {
    const draft = drafts.get(boxKey(box));
    if (draft && changes(box, draft, mode)) next.set(boxKey(box), draft);
  }
  return next;
}

export type PopupButton = "give" | "remove" | "back" | "undo" | "activity" | "audience";
export interface PopupSentence { key: LocaleKey; params: Record<string, string> }
export interface Popup { sentences: PopupSentence[]; buttons: PopupButton[]; /** A role's box in an area with several scopes: where it applies. */ scopes?: AccessScope[] }
export interface PopupCtx {
  mode: Mode;
  /** The person's name (person mode). */
  name: string;
  date: (at: number) => string;
  list: (names: string[]) => string;
  /** The departments a scoped grant covers, in words. */
  departments: string;
  /** The area's scopes (role mode). */
  scopes?: readonly AccessScope[];
}

/** The server's reasons for a refusal (§B-3.9 codes) in the words the app has for them. */
const REASONS: Partial<Record<string, LocaleKey>> = {
  access_forbidden: "serverError.access.forbidden", access_self: "serverError.access.self", access_holds_role: "serverError.access.holdsRole",
  access_role_fixed: "serverError.access.roleFixed", access_owner_only: "serverError.access.ownerOnly", access_above_own: "serverError.access.aboveOwn",
  access_admins_only: "serverError.access.adminsOnly", audience_item: "serverError.access.audienceItem", bad_change: "serverError.access.badChange",
  unknown_item: "serverError.access.unknownItem", access_owner_tier: "serverError.access.ownerTier",
};

/** The words for a server refusal's code (an assignable role that may not be given, a box that may not change). */
export const reasonFor = (code?: string): LocaleKey => REASONS[code ?? ""] ?? "access.pop.cantGive";

const say = (key: LocaleKey, params: Record<string, string> = {}): PopupSentence => ({ key, params });

/** What the pop-up on a box says (where the state comes from, who changed it) and the buttons it offers (§C-3.3). */
export function popupFor(box: Box, draft: BoxChange | undefined, ctx: PopupCtx): Popup {
  const roles = box.sources.flatMap((source) => (source.kind === "role" ? [source] : []));
  const audience = box.sources.find((source) => source.kind === "audience");
  const by = { name: ctx.name, by: box.personal?.by ?? "", date: box.personal ? ctx.date(box.personal.at) : "" };
  const state: PopupSentence = box.state === "role"
    ? roles.length === 1 && roles[0]!.scope !== "all"
      ? say("access.pop.roleScoped", { role: roles[0]!.name, departments: ctx.departments })
      : say("access.pop.role", { roles: ctx.list([...new Set(roles.map((source) => source.name))]) })
    : box.state === "personal-add" ? say(roles.length > 0 ? "access.pop.mineAlso" : "access.pop.mine", by)
    : box.state === "personal-remove" ? (roles.length > 0 ? say("access.pop.removed", { ...by, roles: ctx.list([...new Set(roles.map((source) => source.name))]) }) : say("access.pop.removedIdle", by))
    : box.state === "owner" ? say("access.pop.owner") : say("access.pop.none");
  if (box.state === "owner") return { sentences: [state], buttons: [] };
  if (!box.mayChange) {
    const reason = say(REASONS[box.code ?? ""] ?? "access.pop.cantGive");
    return {
      sentences: [...(ctx.mode === "person" ? [state] : []), reason, ...(audience?.kind === "audience" ? [say("access.pop.audience", { group: audience.name })] : [])],
      buttons: audience ? ["audience"] : [],
    };
  }
  // A role's box says nothing of where it comes from: it is the role. Its pop-up is the choice of scope.
  const scopes = ctx.mode === "role" && ctx.scopes && ctx.scopes.length > 1 ? { scopes: [...ctx.scopes] } : {};
  if (draft) return { sentences: [...(ctx.mode === "person" ? [state] : []), say("access.pop.unsaved")], buttons: ["undo"], ...scopes };
  // A role's scope choice is also how a box is ticked there, so it has no Give.
  const buttons: PopupButton[] = box.state === "role" ? ["remove"] : box.state === "none" ? (scopes.scopes ? [] : ["give"]) : ["back", "activity"];
  return { sentences: ctx.mode === "person" ? [state] : [], buttons, ...scopes };
}

/** A person's page: what the search and the filter (All, Personal changes, Only what they can do) keep. */
export type RowFilter = "all" | "personal" | "can";
const on = (shown: Shown): boolean => shown === "role" || shown === "mine";

/** The boxes that differ from what the roles give, saved or drafted, in the order given (catalog order). */
export function personalChanges(boxes: readonly Box[], drafts: Drafts): Array<{ box: Box; added: boolean }> {
  return boxes.flatMap((box) => {
    const shown = shownState(box, drafts.get(boxKey(box)), "person");
    return shown === "mine" || shown === "removed" ? [{ box, added: shown === "mine" }] : [];
  });
}

/** The summary card: the items they can use or view now (drafts included) and how many personal changes they have. */
export function summaryCounts(boxes: readonly Box[], drafts: Drafts): { bots: number; knowledge: number; data: number; personal: number } {
  const items = (area: string, action: AccessAction) =>
    boxes.filter((box) => box.area === area && box.action === action && box.item !== undefined && on(shownState(box, drafts.get(boxKey(box)), "person"))).length;
  return { bots: items("bots", "use"), knowledge: items("knowledge", "view"), data: items("clinic-data", "view"), personal: personalChanges(boxes, drafts).length };
}

/** Whether a row stays under the search (any of its labels, in either language) and the filter. */
export function rowKept(row: { labels: readonly string[]; boxes: readonly Box[] }, drafts: Drafts, query: string, filter: RowFilter): boolean {
  const wanted = query.trim().toLowerCase();
  if (wanted && !row.labels.some((label) => label.toLowerCase().includes(wanted))) return false;
  const shown = (box: Box) => shownState(box, drafts.get(boxKey(box)), "person");
  if (filter === "personal") return row.boxes.some((box) => drafts.has(boxKey(box)) || shown(box) === "mine" || shown(box) === "removed");
  if (filter === "can") return row.boxes.some((box) => on(shown(box)));
  return true;
}

/** The box the arrow keys reach from `from`: the grid is rows of box keys, `null` where the action doesn't exist (skipped). */
export function nextFocus(grid: ReadonlyArray<ReadonlyArray<string | null>>, from: string, key: string, rtl: boolean): string {
  const row = grid.findIndex((cells) => cells.includes(from));
  if (row < 0) return from;
  const col = grid[row]!.indexOf(from);
  const flat = grid.flat().filter((cell): cell is string => cell !== null);
  const at = flat.indexOf(from);
  const step = key === "ArrowRight" ? (rtl ? -1 : 1) : key === "ArrowLeft" ? (rtl ? 1 : -1) : 0;
  if (step !== 0) return flat[Math.min(flat.length - 1, Math.max(0, at + step))]!;
  const cells = grid[row]!.filter((cell): cell is string => cell !== null);
  if (key === "Home") return cells[0]!;
  if (key === "End") return cells[cells.length - 1]!;
  const down = key === "ArrowDown";
  if (!down && key !== "ArrowUp") return from;
  for (let next = row + (down ? 1 : -1); next >= 0 && next < grid.length; next += down ? 1 : -1) {
    const cell = grid[next]![col];
    if (cell) return cell;
  }
  return from;
}
