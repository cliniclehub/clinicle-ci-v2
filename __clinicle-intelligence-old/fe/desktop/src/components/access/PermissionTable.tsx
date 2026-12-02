// The permission table (spec §C-3.2, §C-3.10): catalog areas by the eight actions for a role or a person. Every box is a
// button with a spoken state; one tab stop, arrow keys between boxes; a click opens the pop-up that says where the state
// comes from, or (a role's box with one scope) ticks it as a draft. The server says what may change (`mayChange`).
import { useMemo, useRef, useState } from "react";
import { Check, ChevronRight, Lock, Minus } from "lucide-react";

import type { AccessAction, AccessCatalog, AccessItem, AccessItemKind, AccessScope, Box, BoxChange, CatalogArea, PersonAccess } from "../../../../../be/ai/shared/access";
import { cn } from "@/lib/cn";
import { formatLocale, t } from "@/lib/i18n";
import { en, type LocaleKey } from "@/locales";
import { CellPopover } from "./CellPopover";
import { boxKey, nextFocus, popupFor, rowKept, shownState, type Drafts, type Mode, type PopupButton, type PopupCtx, type RowFilter, type Shown } from "./model";

const SHOWN_ITEMS = 3;
const SHAPE: Record<Shown, string> = {
  role: "bg-raised text-accent-text", mine: "border-transparent bg-accent text-accent-ink", removed: "border-dashed border-ink-tertiary text-ink-secondary",
  none: "", owner: "border-transparent text-ink-secondary",
};
const LEGEND_PERSON: Array<[Shown, LocaleKey]> = [["role", "access.legend.role"], ["mine", "access.legend.mine"], ["removed", "access.legend.removed"], ["none", "access.legend.none"], ["owner", "access.legend.owner"]];
const LEGEND_ROLE: Array<[Shown, LocaleKey]> = [["role", "access.legend.inRole"], ["none", "access.legend.none"], ["owner", "access.legend.owner"]];

const areaLabel = (area: CatalogArea) => t(area.labelKey as LocaleKey);
const kindsOf = (area: CatalogArea): AccessItemKind[] => [...new Set(Object.values(area.items ?? {}).flat())];

function Mark({ shown, dot = false }: { shown: Shown; dot?: boolean }) {
  return (
    <span aria-hidden="true" data-access-mark={shown} className={cn("relative flex size-[18px] items-center justify-center rounded-[5px] border border-hairline", SHAPE[shown])}>
      {(shown === "role" || shown === "mine") && <Check size={12} strokeWidth={2.2} />}
      {shown === "removed" && <Minus size={12} strokeWidth={2.2} />}
      {shown === "owner" && <Lock size={12} strokeWidth={2.2} />}
      {dot && <span className="absolute -top-0.5 inset-e-[-2px] size-1.5 rounded-full bg-warning" />}
    </span>
  );
}

export function Legend({ mode, name }: { mode: Mode; name: string }) {
  return (
    <ul data-access-legend="" className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-ink-secondary">
      {(mode === "person" ? LEGEND_PERSON : LEGEND_ROLE).map(([shown, key]) => (
        <li key={shown} className="flex items-center gap-1.5"><Mark shown={shown} dot={shown === "mine" || shown === "removed"} />{t(key, { name })}</li>
      ))}
    </ul>
  );
}

/** `more`: an area's items the search and filter keep but the three shown leave out. */
/** What a box is about, in words: the item's name, or the area's. */
export function boxName(box: Box, catalog: AccessCatalog, items: PersonAccess["items"]): string {
  const kind = box.item?.slice(0, box.item.indexOf(":")) as AccessItemKind | undefined;
  return (kind && items[kind]?.find((item) => `${kind}:${item.id}` === box.item)?.name) || t(catalog.areas.find((area) => area.id === box.area)!.labelKey as LocaleKey);
}

interface Row { key: string; area: CatalogArea; label: string; item?: AccessItem & { ref: string }; boxes: Map<AccessAction, Box>; more: number }

export function PermissionTable({ catalog, boxes, items, mode, subject, drafts, departments = "—", rtl = false, query = "", filter = "all", gives, onChange, onAudience, onActivity }: {
  catalog: AccessCatalog;
  boxes: readonly Box[];
  items: PersonAccess["items"];
  mode: Mode;
  /** The person's or the role's name. */
  subject: string;
  drafts: Drafts;
  /** The person's departments in words, for a scoped grant's sentence. */
  departments?: string;
  rtl?: boolean;
  /** A person's page: the search text and the filter (the rows that stay, auto-opening the areas with matching items). */
  query?: string;
  filter?: RowFilter;
  /** A role's page: whether the editor may give this key (`area.action`) at all, so its pop-up offers a scope (G6). */
  gives?: (key: string) => boolean;
  onChange: (box: Box, change: BoxChange | null) => void;
  onAudience?: () => void;
  onActivity?: (box: Box) => void;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [all, setAll] = useState<ReadonlySet<string>>(new Set());
  const [pop, setPop] = useState<{ box: Box; left: number; top: number } | null>(null);
  const [active, setActive] = useState("");
  const wrap = useRef<HTMLDivElement>(null);
  const byKey = useMemo(() => new Map(boxes.map((box) => [boxKey(box), box])), [boxes]);
  const toggle = (set: ReadonlySet<string>, id: string) => { const next = new Set(set); if (!next.delete(id)) next.add(id); return next; };

  const filtering = query.trim() !== "" || filter !== "all";
  const rows = useMemo(() => {
    const out: Row[] = [];
    const cells = (area: CatalogArea, item?: string) => new Map(area.actions.flatMap((action) => { const box = byKey.get(boxKey({ area: area.id, item, action })); return box ? [[action, box] as const] : []; }));
    for (const area of catalog.areas) {
      const own = cells(area);
      const listed = kindsOf(area).flatMap((kind) => (items[kind] ?? []).map((item) => ({ ...item, ref: `${kind}:${item.id}` })))
        .filter((item) => !filtering || rowKept({ labels: [item.name], boxes: [...cells(area, item.ref).values()] }, drafts, query, filter));
      if (filtering && listed.length === 0 && !rowKept({ labels: [areaLabel(area), en[area.labelKey as LocaleKey] ?? ""], boxes: [...own.values()] }, drafts, query, filter)) continue;
      const shown = open.has(area.id) || filtering ? (all.has(area.id) ? listed : listed.slice(0, SHOWN_ITEMS)) : [];
      out.push({ key: area.id, area, label: areaLabel(area), boxes: own, more: open.has(area.id) || filtering ? listed.length - shown.length : 0 });
      for (const item of shown) out.push({ key: `${area.id}|${item.ref}`, area, label: item.name, item, boxes: cells(area, item.ref), more: 0 });
    }
    return out;
  }, [catalog, byKey, items, open, all, filtering, query, filter, drafts]);
  const grid = rows.map((row) => catalog.actions.map((action) => (row.boxes.has(action) ? boxKey(row.boxes.get(action)!) : null)));
  const first = grid.flat().find((key) => key !== null) ?? "";
  const focusKey = active && byKey.has(active) && grid.flat().includes(active) ? active : first;

  const move = (event: React.KeyboardEvent<HTMLTableElement>) => {
    const from = (event.target as HTMLElement).closest<HTMLElement>("[data-box]")?.dataset.box;
    if (!from || !["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const to = nextFocus(grid, from, event.key, rtl);
    setActive(to);
    wrap.current?.querySelector<HTMLElement>(`[data-box="${CSS.escape(to)}"]`)?.focus();
  };
  const closePop = (focus = true) => {
    const was = pop && boxKey(pop.box);
    setPop(null);
    if (focus && was) window.setTimeout(() => wrap.current?.querySelector<HTMLElement>(`[data-box="${CSS.escape(was)}"]`)?.focus(), 0);
  };
  const changeOf = (box: Box, set: BoxChange["set"], scope?: AccessScope): BoxChange => ({ area: box.area, ...(box.item ? { item: box.item } : {}), action: box.action, set, ...(scope ? { scope } : {}) });
  const scopeOf = (area: CatalogArea, box: Box): AccessScope | undefined => (box.item || area.scopes.length === 0 ? undefined : area.scopes[0]);
  const press = (area: CatalogArea, box: Box, button: HTMLButtonElement) => {
    const shown = shownState(box, drafts.get(boxKey(box)), mode);
    // A role's box ticks at a click when the area has one scope and nothing stands in the way.
    if (mode === "role" && box.mayChange && box.state !== "owner" && (box.item || area.scopes.length <= 1)) {
      onChange(box, changeOf(box, shown === "role" ? "remove" : "add", scopeOf(area, box)));
      return;
    }
    if (pop && boxKey(pop.box) === boxKey(box)) return closePop();
    const place = button.getBoundingClientRect(), outer = wrap.current!.getBoundingClientRect();
    setPop({ box, left: Math.max(0, Math.min(place.left - outer.left, outer.width - 268)), top: place.bottom - outer.top + 6 });
  };
  const popCtx = (area: CatalogArea, box: Box): PopupCtx => ({
    mode, name: subject, date: (at) => new Date(at).toLocaleDateString(formatLocale()), list: (names) => new Intl.ListFormat(formatLocale(), { type: "conjunction" }).format(names),
    departments, scopes: gives && !gives(`${area.id}.${box.action}`) ? [] : area.scopes,
  });
  const popArea = pop ? catalog.areas.find((area) => area.id === pop.box.area)! : null;
  const popRow = pop ? rows.find((row) => row.boxes.get(pop.box.action) === pop.box) : undefined;

  return (
    <div ref={wrap} className="relative">
      <div className="overflow-x-auto rounded-xl bg-card">
        <table onKeyDown={move} className="w-full min-w-[720px] border-collapse text-[13px]">
          <caption className="sr-only">{mode === "role" ? t("access.roles.captionFor", { role: subject }) : t("access.person.openFor", { name: subject })}</caption>
          <thead>
            <tr className="text-[12px] font-medium text-ink-secondary">
              <th scope="col" className="sticky inset-s-0 z-10 w-[37%] bg-card px-3 py-2 text-start">{t("access.col.area")}</th>
              {catalog.actions.map((action) => <th key={action} scope="col" className="whitespace-nowrap px-2 py-2 text-center">{t(`permissions.action.${action}` as LocaleKey)}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const { area } = row;
              const lead = !row.item && rows.find((one) => !one.item && one.area.group === area.group)?.area === area;
              const itemArea = !row.item && kindsOf(area).length > 0;
              const itemRows = itemArea ? [...new Set(boxes.filter((box) => box.area === area.id && box.item).map((box) => box.item))] : [];
              const granted = itemRows.filter((ref) => boxes.some((box) => box.area === area.id && box.item === ref && box.state === "role")).length;
              const hidden = row.more;
              const adminsOnly = !row.item && [...row.boxes.values()].some((box) => box.code === "access_admins_only");
              return [
                lead && <tr key={`group-${area.group}`}><th scope="rowgroup" colSpan={catalog.actions.length + 1} className="bg-ink/[0.03] px-3 py-1.5 text-start text-[12px] font-medium text-ink-secondary">{t(`permissions.group.${area.group}` as LocaleKey)}</th></tr>,
                <tr key={row.key} className="h-9 border-t border-hairline/20" data-access-row={row.key}>
                  <th scope="row" className={cn("sticky inset-s-0 z-10 bg-card px-3 py-1.5 text-start font-normal leading-5", row.item ? "ps-8 text-ink-secondary" : "text-ink")}>
                    {/* The caret keeps to its label's first line; a long name wraps beside it, the tags after the name. */}
                    <span className="flex items-start gap-x-1.5">
                      {itemArea && <button type="button" aria-expanded={open.has(area.id)} aria-label={areaLabel(area)} onClick={() => setOpen(toggle(open, area.id))}
                        onKeyDown={(event) => { if (event.key === (rtl ? "ArrowLeft" : "ArrowRight") && !open.has(area.id)) setOpen(toggle(open, area.id)); else if (event.key === (rtl ? "ArrowRight" : "ArrowLeft") && open.has(area.id)) setOpen(toggle(open, area.id)); }}
                        className="-my-0.5 -ms-1 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-ink-secondary hover:bg-ink/[0.06] focus-visible:outline-2 focus-visible:outline-focus">
                        <ChevronRight size={14} aria-hidden="true" className={cn("transition-transform rtl:-scale-x-100", open.has(area.id) && "rotate-90")} />
                      </button>}
                      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                        <bdi dir="auto">{row.label}</bdi>
                        {row.item && <span className="whitespace-nowrap rounded-full bg-control px-2 py-0.5 text-[11px] leading-4 text-ink-secondary"><bdi dir="auto">{row.item.department || t("teamSettings.general")}</bdi></span>}
                        {itemArea && mode === "role" && itemRows.length > 0 && <span className="whitespace-nowrap text-[12px] text-ink-secondary">{t("access.itemsOf", { granted, total: itemRows.length })}</span>}
                        {adminsOnly && <span className="whitespace-nowrap rounded-full bg-control px-2 py-0.5 text-[11px] leading-4 text-ink-secondary">{t("access.box.adminsOnly")}</span>}
                      </span>
                    </span>
                  </th>
                  {catalog.actions.map((action) => {
                    const box = row.boxes.get(action);
                    if (!box) return <td key={action} aria-hidden="true" className="text-center text-ink-tertiary">—</td>;
                    const key = boxKey(box), draft = drafts.get(key), shown = shownState(box, draft, mode);
                    const cant = !box.mayChange && box.state !== "owner";
                    const state = t(mode === "role" && shown === "role" ? "access.legend.inRole" : LEGEND_PERSON.find(([one]) => one === shown)![1], { name: subject });
                    const label = [t("access.box.label", { action: t(`permissions.action.${action}` as LocaleKey), item: row.label, state }), cant && t("access.state.cant"), draft && t("access.state.draft")].filter(Boolean).join(", ");
                    const ticks = mode === "role" && box.state !== "owner" && !cant && (box.item || area.scopes.length <= 1);
                    const scope = shown === "role" && !box.item && area.scopes.length > 1 ? (draft?.scope ?? box.sources.find((source) => source.kind === "role")?.scope) : undefined;
                    return (
                      <td key={action} className="p-0 text-center last:pe-2">
                        <button type="button" data-box={key} tabIndex={key === focusKey ? 0 : -1} aria-label={label}
                          {...(ticks ? { role: "checkbox", "aria-checked": shown === "role" } : { "aria-haspopup": "dialog" as const, "aria-expanded": pop !== null && boxKey(pop.box) === key })}
                          onClick={(event) => { setActive(key); press(area, box, event.currentTarget); }}
                          className="mx-auto flex h-8 min-w-8 cursor-pointer items-center justify-center gap-1 rounded-md focus-visible:outline-2 focus-visible:outline-focus">
                          <span className={cn("rounded-[5px]", cant && "opacity-55 [&>span]:border-dotted", draft && "outline-2 outline-offset-2 outline-accent")}>
                            <Mark shown={shown} dot={shown === "mine" || shown === "removed"} />
                          </span>
                          {scope && scope !== "all" && <span data-access-scope={scope} title={t(`access.scopeTag.${scope}` as LocaleKey)} className="whitespace-nowrap text-[11px] text-ink-secondary">{t(`access.scopeShort.${scope}` as LocaleKey)}</span>}
                        </button>
                      </td>
                    );
                  })}
                </tr>,
                itemArea && open.has(area.id) && !filtering && kindsOf(area).every((kind) => !items[kind]?.length) && <tr key={`empty-${area.id}`}>
                  <td colSpan={catalog.actions.length + 1} className="ps-8 pb-1 text-[12px] text-ink-secondary" data-access-items-empty={area.id}>{t("access.empty.items", { area: areaLabel(area) })}</td>
                </tr>,
                hidden > 0 && <tr key={`more-${area.id}`}><td colSpan={catalog.actions.length + 1} className="ps-8 pb-1">
                  <button type="button" onClick={() => setAll(toggle(all, area.id))} className="cursor-pointer text-[12px] text-accent-text hover:underline">{t("access.more", { count: hidden })}</button>
                </td></tr>,
              ];
            })}
            {rows.length === 0 && <tr><td colSpan={catalog.actions.length + 1} className="px-3 py-4 text-center text-[13px] text-ink-secondary" data-access-empty="">
              {query.trim() !== "" ? t("access.empty.search", { query: query.trim() }) : t(filter === "personal" ? "access.empty.personal" : "access.empty.can", { name: subject })}
            </td></tr>}
            <tr className="border-t border-hairline/20"><td colSpan={catalog.actions.length + 1} className="px-3 py-2.5 text-[12px] text-ink-secondary" data-access-private="">
              <Lock size={12} aria-hidden="true" className="me-1.5 inline" />{t("access.fixed.private")}
            </td></tr>
          </tbody>
        </table>
      </div>
      {pop && popArea && (
        <CellPopover key={boxKey(pop.box)} left={pop.left} top={pop.top} mode={mode} name={subject}
          title={t("access.pop.title", { action: t(`permissions.action.${pop.box.action}` as LocaleKey), item: popRow ? popRow.label : areaLabel(popArea) })}
          popup={popupFor(pop.box, drafts.get(boxKey(pop.box)), popCtx(popArea, pop.box))}
          scope={drafts.get(boxKey(pop.box))?.scope ?? pop.box.sources.find((source) => source.kind === "role")?.scope}
          onScope={(scope) => { onChange(pop.box, changeOf(pop.box, "add", scope)); closePop(); }}
          onButton={(button: PopupButton) => {
            const box = pop.box;
            if (button === "audience") onAudience?.();
            else if (button === "activity") onActivity?.(box);
            else onChange(box, button === "undo" ? null : changeOf(box, button === "give" ? "add" : button === "remove" ? "remove" : "clear", button === "give" ? scopeOf(popArea, box) : undefined));
            closePop(button !== "audience" && button !== "activity");
          }}
          onClose={closePop} />
      )}
    </div>
  );
}
