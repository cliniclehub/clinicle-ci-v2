import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Eye, Loader2, Network, RotateCw, Search, Send, Undo2, X } from "lucide-react";

import {
  applyMapChanges, diffMapViews, NEW_TEAM_PREFIX, type AccessMapChange, type AccessMapView, type MapPoint, type PersonRoster,
} from "../../../../../be/ai/shared/access-map";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { can, useViewer } from "@/lib/viewer";
import { useStore } from "@/state/store";
import { openPerson } from "../access/access-nav";
import { openBotSettings } from "../bot-panel/panel-link";
import { listPeople } from "../clinic/clinic-api";
import { useCaptionChrome } from "../DesktopCapabilities";
import { NoticeToast } from "../NoticeCard";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import { AccessMapCanvas } from "./AccessMapCanvas";
import { AccessMapList } from "./AccessMapList";
import { accessMapApi, messageOf, staleRefusal } from "./api";
import type { MapSelection } from "./contract";
import { Inspector } from "./Inspector";
import { BotFace, displayName, emailUnder, fieldCls, GroupDot, LocalBots, PersonFace, personName, shownSelection } from "./page-parts";
import { Palette } from "./Palette";
import { ReviewDialog } from "./ReviewDialog";
import { ViewAsPanel } from "./ViewAsPanel";

const LAYOUT_SAVE_MS = 800;
const SEARCH_RESULTS = 8;

const pendingLabel = (count: number) =>
  count === 0 ? t("accessMap.pending.none") : t(count === 1 ? "accessMap.pending.one" : "accessMap.pending.many", { count });

/** Saving replaces every saved position and refuses unknown nodes, so groups made in this batch (known by their `new:`
 * id until published) keep their positions here until the server gives them an id. */
const savable = (key: string) => !key.includes(NEW_TEAM_PREFIX);

function movedLayout(layout: AccessMapView["layout"], createdTeams: Record<string, string>): AccessMapView["layout"] {
  return Object.fromEntries(Object.entries(createdTeams).flatMap(([temporary, id]) => {
    const point = layout[`team:${temporary}`];
    return point ? [[`team:${id}`, point]] : [];
  }));
}

export function AccessMapPage() {
  const admin = useOwnerOrAdmin();
  if (admin === false) return <main data-access-map-page="denied" className="flex min-w-0 flex-1 bg-app" />;
  return admin === null ? <Shell><Loading /></Shell> : <AccessMapEditor />;
}

function Shell({ header, children }: { header?: ReactNode; children: ReactNode }) {
  const { dragProps } = useCaptionChrome();
  return (
    <main data-access-map-page className="flex min-w-0 flex-1 flex-col overflow-hidden bg-app text-ink">
      <header {...dragProps} className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-hairline/40 px-6 py-4 max-md:px-4 max-md:ps-12">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <Network size={18} aria-hidden className="text-ink-secondary" />
            <h1 className="text-[17px] font-semibold">{t("accessMap.title")}</h1>
          </div>
          <p className="mt-1 text-[12px] text-ink-secondary">{t("accessMap.subtitle")}</p>
        </div>
        {header}
      </header>
      {children}
    </main>
  );
}

function Loading() {
  return <div className="flex flex-1 items-center justify-center text-ink-secondary"><Loader2 size={20} aria-label={t("accessMap.loading")} className="animate-spin" /></div>;
}

function AccessMapEditor() {
  const { state, dispatch } = useStore();
  const viewer = useViewer();
  const phone = useMediaQuery(PHONE_LAYOUT);
  const localBots = useMemo(() => new Map(state.bots.map((bot) => [bot.id, bot])), [state.bots]);
  const [base, setBase] = useState<AccessMapView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [staged, setStaged] = useState<AccessMapChange[][]>([]);
  const [selection, setSelection] = useState<MapSelection>(null);
  const [reviewing, setReviewing] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [rebased, setRebased] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [viewAs, setViewAs] = useState<string | null>(null);
  const [roster, setRoster] = useState<PersonRoster | null>(null);
  const [rosterLoading, setRosterLoading] = useState(false);
  const [rosterError, setRosterError] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoadError(null);
    accessMapApi.load().then(setBase, (error) => setLoadError(messageOf(error)));
  }, []);
  useEffect(load, [load]);

  const flat = useMemo(() => staged.flat(), [staged]);
  const edited = useMemo(() => base && applyMapChanges(base, flat), [base, flat]);
  const pending = useMemo(() => base && edited ? diffMapViews(base, edited) : [], [base, edited]);
  const stage = useCallback((changes: AccessMapChange[]) => { if (changes.length) setStaged((list) => [...list, changes]); }, []);
  const undo = useCallback(() => setStaged((list) => list.slice(0, -1)), []);
  const shown = useMemo(() => edited && shownSelection(edited, selection), [edited, selection]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (reviewing || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable], [role='menu'], [role='dialog']")) return;
      if (event.key === "Escape" && shown) {
        event.preventDefault();
        setSelection(null);
        return;
      }
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "z") return;
      event.preventDefault();
      undo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [reviewing, shown, undo]);

  const layout = useRef<AccessMapView["layout"]>({});
  const layoutDirty = useRef(false);
  const layoutTimer = useRef<number | undefined>(undefined);
  useEffect(() => { layout.current = base?.layout ?? {}; }, [base]);
  const flushLayout = useCallback(() => {
    window.clearTimeout(layoutTimer.current);
    if (!layoutDirty.current) return;
    layoutDirty.current = false;
    const nodes = Object.fromEntries(Object.entries(layout.current).filter(([key]) => savable(key)));
    void accessMapApi.saveLayout({ nodes }).catch((error) => setProblem(messageOf(error)));
  }, []);
  const queueLayout = useCallback(() => {
    layoutDirty.current = true;
    window.clearTimeout(layoutTimer.current);
    layoutTimer.current = window.setTimeout(flushLayout, LAYOUT_SAVE_MS);
  }, [flushLayout]);
  useEffect(() => flushLayout, [flushLayout]);
  const onLayout = useCallback((nodes: Record<string, MapPoint>) => {
    setBase((current) => current && { ...current, layout: { ...current.layout, ...nodes } });
    queueLayout();
  }, [queueLayout]);

  useEffect(() => {
    if (!viewAs) return;
    let live = true;
    setRosterLoading(true);
    setRosterError(null);
    accessMapApi.preview({ person: viewAs, changes: pending })
      .then((next) => { if (live) setRoster(next); }, (error) => { if (live) setRosterError(messageOf(error)); })
      .finally(() => { if (live) setRosterLoading(false); });
    return () => { live = false; };
  }, [viewAs, pending]);
  const chooseViewAs = useCallback((email: string | null) => {
    setRoster(null);
    setRosterError(null);
    setViewAs(email);
  }, []);

  /** The person's Permissions page: People in Settings, with their page open. */
  const openPermissionsOf = async (email: string) => {
    try {
      const found = (await listPeople()).people.find((person) => person.email === email);
      if (!found) return;
      openPerson(found.id);
      dispatch({ type: "toggleAppSettings", open: true, section: "people" });
    } catch (error) { setProblem(messageOf(error)); }
  };

  const publish = async () => {
    if (!base || !pending.length) return;
    setPublishing(true);
    setPublishError(null);
    try {
      const result = await accessMapApi.apply({ revision: base.revision, changes: pending });
      const moved = movedLayout(base.layout, result.createdTeams);
      setBase({ ...result.view, layout: { ...result.view.layout, ...moved } });
      if (Object.keys(moved).length) queueLayout();
      setStaged([]);
      setReviewing(false);
      setRebased(false);
      setSelection((current) => current?.kind === "team" && result.createdTeams[current.teamId] ? { kind: "team", teamId: result.createdTeams[current.teamId]! } : current);
      setNotice(t(pending.length === 1 ? "accessMap.publishedOne" : "accessMap.published", { count: pending.length }));
    } catch (error) {
      const stale = staleRefusal(error);
      if (!stale) {
        setPublishError(messageOf(error));
        return;
      }
      try {
        setBase(stale.view ?? await accessMapApi.load());
        setRebased(true);
      } catch (reload) {
        setPublishError(messageOf(reload));
      }
    } finally {
      setPublishing(false);
    }
  };

  const openBuilder = useCallback(() => dispatch({ type: "toggleAppSettings", open: true, section: "botBuilder" }), [dispatch]);
  const openBot = useCallback((botId: string) => {
    if (localBots.has(botId)) openBotSettings(dispatch, "capabilities", { botId });
    else openBuilder();
  }, [dispatch, localBots, openBuilder]);

  if (!base || !edited) {
    return (
      <Shell>
        {loadError ? (
          <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-[13px] text-danger">{loadError}</p>
            <button type="button" onClick={load} className="ui-button"><RotateCw size={14} aria-hidden />{t("accessMap.retry")}</button>
          </div>
        ) : <Loading />}
      </Shell>
    );
  }

  const viewAsName = viewAs ? personName(edited, viewAs) : "";
  const viewAsPanel = viewAs && (
    <ViewAsPanel name={viewAsName} roster={roster} loading={rosterLoading} error={rosterError} withPending={pending.length > 0} onClose={() => chooseViewAs(null)}
      onOpenPermissions={viewer.kind === "person" && can(viewer, "access.view") ? () => void openPermissionsOf(viewAs) : undefined} />
  );
  const inspector = <Inspector selection={shown ?? null} view={edited} onSelect={setSelection} onStage={stage} onViewAs={chooseViewAs} onOpenBot={openBot} />;

  const header = (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <MapSearch view={edited} onPick={setSelection} />
      <ViewAsPicker view={edited} current={viewAs} onChoose={chooseViewAs} />
      <button type="button" onClick={undo} disabled={!staged.length || publishing} aria-label={t("accessMap.undo")} title={t("accessMap.undoHint")} className="ui-icon-button">
        <Undo2 size={16} aria-hidden className="rtl:-scale-x-100" />
      </button>
      <span data-pending-count={pending.length} aria-live="polite" className={cn("ui-chip", pending.length ? "bg-accent/15 text-ink" : "bg-ink/[0.06] text-ink-secondary")}>
        {pendingLabel(pending.length)}
      </span>
      <button type="button" data-review onClick={() => { setPublishError(null); setReviewing(true); }} disabled={!pending.length || publishing} className="ui-button ui-button-primary">
        <Send size={14} aria-hidden className="rtl:-scale-x-100" />{t("accessMap.reviewAndPublish")}
      </button>
    </div>
  );

  return (
    <LocalBots.Provider value={localBots}>
      <Shell header={header}>
        {problem && (
          <div role="alert" className="flex shrink-0 items-center justify-between gap-3 border-b border-danger/20 bg-danger/10 px-6 py-2 text-[12px] text-danger">
            {problem}
            <button type="button" aria-label={t("common.close")} onClick={() => setProblem(null)} className="rounded p-1 hover:bg-danger/10"><X size={14} aria-hidden /></button>
          </div>
        )}
        {phone ? (
          <>
            {viewAsPanel && <div className="shrink-0 px-4 pt-3">{viewAsPanel}</div>}
            <AccessMapList view={edited} base={base} onSelect={setSelection} onStage={stage} onOpenBuilder={openBuilder} />
            {shown && <PhoneSheet onClose={() => setSelection(null)}>{inspector}</PhoneSheet>}
          </>
        ) : (
          <div className="flex min-h-0 flex-1">
            <Palette view={edited} selection={shown ?? null} onSelect={setSelection} onStage={stage} onOpenBuilder={openBuilder} />
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
              <AccessMapCanvas base={base} view={edited} selection={shown ?? null} onSelect={setSelection} onStage={stage} onLayout={onLayout}
                viewAs={viewAs ? roster : null} canEdit={!publishing} />
            </div>
            {(shown || viewAsPanel) && (
              <aside aria-label={t("accessMap.inspector.label")} data-access-map-side
                className="animate-pop-in flex w-[320px] shrink-0 flex-col overflow-y-auto border-s border-hairline/40 bg-panel max-lg:w-[288px]">
                {viewAsPanel && <div className={cn("p-3", shown && "pb-0")}>{viewAsPanel}</div>}
                {shown && inspector}
              </aside>
            )}
          </div>
        )}
        {reviewing && (
          <ReviewDialog base={base} edited={edited} changes={pending} publishing={publishing} rebased={rebased} error={publishError}
            onPublish={() => void publish()} onClose={() => { setReviewing(false); setRebased(false); }} />
        )}
        {notice && <NoticeToast text={notice} onDone={() => setNotice(null)} />}
      </Shell>
    </LocalBots.Provider>
  );
}

function PhoneSheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const sheetRef = useRef<HTMLDivElement>(null);
  useModalDialog(sheetRef, onClose);
  return createPortal(
    <div className="ui-scrim fixed inset-0 z-40 flex items-end" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={sheetRef} role="dialog" aria-modal="true" aria-label={t("accessMap.inspector.label")} tabIndex={-1} data-access-map-sheet
        className="ui-modal animate-pop-in max-h-[80dvh] w-full overflow-y-auto rounded-b-none pb-[env(safe-area-inset-bottom)] outline-none">
        {children}
      </div>
    </div>,
    document.body,
  );
}

type Found = { key: string; label: string; detail: string; face: ReactNode; selection: NonNullable<MapSelection> };

function MapSearch({ view, onPick }: { view: AccessMapView; onPick: (selection: MapSelection) => void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const q = query.trim().toLowerCase();
  const results = useMemo<Found[]>(() => {
    if (!q) return [];
    const has = (...values: string[]) => values.some((value) => value.toLowerCase().includes(q));
    return [
      ...view.bots.filter((bot) => has(bot.name, bot.id)).map((bot): Found => ({ key: `bot:${bot.id}`, label: bot.name, detail: t("accessMap.search.bot"), face: <BotFace bot={bot} size={20} />, selection: { kind: "bot", botId: bot.id } })),
      ...view.teams.filter((team) => has(team.name)).map((team): Found => ({ key: `team:${team.id}`, label: team.name, detail: t("accessMap.search.group"), face: <GroupDot color={team.color} />, selection: { kind: "team", teamId: team.id } })),
      ...view.people.filter((person) => has(person.name, person.email)).map((person): Found => ({ key: `person:${person.email}`, label: displayName(person), detail: emailUnder(person) ?? "",
        face: <PersonFace name={person.name} email={person.email} size={20} />, selection: { kind: "person", email: person.email } })),
    ].slice(0, SEARCH_RESULTS);
  }, [q, view]);
  const pick = (found: Found | undefined) => {
    if (!found) return;
    onPick(found.selection);
    setQuery("");
  };
  const onKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!results.length) return;
      event.preventDefault();
      setActive((index) => (index + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      pick(results[active]);
    } else if (event.key === "Escape" && query) {
      event.preventDefault();
      setQuery("");
    }
  };
  const open = results.length > 0;
  return (
    <div className="relative w-[220px] max-md:w-full">
      <Search size={14} aria-hidden className="pointer-events-none absolute inset-s-2.5 top-1/2 -translate-y-1/2 text-ink-secondary" />
      <input role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list" aria-activedescendant={open ? `${listId}-${active}` : undefined}
        value={query} onChange={(event) => { setQuery(event.target.value); setActive(0); }} onKeyDown={onKey} onBlur={() => setQuery("")}
        placeholder={t("accessMap.search.placeholder")} aria-label={t("accessMap.search.placeholder")} className={cn(fieldCls, "ps-8")} />
      {open && (
        <ul id={listId} role="listbox" aria-label={t("accessMap.search.placeholder")} className="popover-surface absolute inset-x-0 top-full z-40 mt-1 rounded-xl border border-hairline/50 bg-menu p-1 shadow-lg">
          {results.map((found, index) => (
            <li key={found.key} id={`${listId}-${index}`} role="option" aria-selected={index === active} onMouseDown={(event) => { event.preventDefault(); pick(found); }}
              onMouseEnter={() => setActive(index)}
              className={cn("flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] leading-5 text-ink", index === active && "bg-menu-hover")}>
              {found.face}
              <span className="min-w-0 flex-1 truncate">{found.label}</span>
              <span className="shrink-0 truncate text-[11px] text-ink-secondary">{found.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ViewAsPicker({ view, current, onChoose }: { view: AccessMapView; current: string | null; onChoose: (email: string | null) => void }) {
  const name = current ? personName(view, current) : null;
  const items: SidebarMenuItem[] = [
    ...(current ? [{ key: "stop", label: t("accessMap.viewAs.stop"), icon: <X size={14} aria-hidden />, onSelect: () => onChoose(null) }] : []),
    ...view.people.map((person, index): SidebarMenuItem => ({
      key: person.email, label: displayName(person), subtitle: emailUnder(person), checked: person.email === current,
      trailing: person.email === current ? <Check size={14} aria-hidden className="shrink-0 text-accent" /> : undefined,
      ...(index === 0 && current ? { separatorBefore: true } : {}), onSelect: () => onChoose(person.email),
    })),
  ];
  if (!view.people.length) return null;
  return (
    <SidebarPopoverMenu items={items} ariaLabel={t("accessMap.viewAs.pick")} align="end" triggerClassName="shrink-0"
      renderTrigger={({ open }) => (
        <span data-view-as-trigger className={cn("ui-button", (open || current) && "border-accent/40 bg-accent/10")}>
          <Eye size={14} aria-hidden />
          <span className="max-w-[160px] truncate">{name ? t("accessMap.viewAs.current", { name }) : t("accessMap.viewAs.pick")}</span>
          <ChevronDown size={14} aria-hidden className="text-ink-secondary" />
        </span>
      )} />
  );
}
