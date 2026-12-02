import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Eye, Minus, Plus, Waypoints } from "lucide-react";
import type { AccessMapChange, MapPoint, MapTarget } from "../../../../../be/ai/shared/access-map";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { zoomAt, type View } from "@/lib/team-canvas";
import { bandIndexAt, bandWidthFor, dropZone, fitMap, layoutMap, layoutNodes, rowWidthFor, type ZoneContent } from "@/lib/access-map-layout";
import { MAP_DRAG_TYPE, type AccessMapCanvasProps } from "./contract";
import { ChipMenu, type MenuAction, type MenuTarget } from "./ChipMenu";
import { GroupZoneView, PeopleZoneView } from "./MapZone";
import { OrchestratorBand } from "./OrchestratorBand";
import {
  EVERYONE_KEY, PEOPLE_KEY, buildModel, grantChange, grants, moveChanges, normalEmail, paletteDrop, parseMapDrag, reachOf, reorderChange,
  revokeChange, targetKey, targetOf, type MapChip,
} from "./model";
import { CanvasContext, movingId, TypeIcon, type CanvasState, type MenuSubject } from "./parts";

type Gesture = { id: number; start: MapPoint; view: View; moved: boolean } & (
  | { kind: "pan"; blank: boolean }
  | { kind: "zone"; key: string; origin: MapPoint }
  | { kind: "chip"; chip: MapChip; zoneKey: string }
  | { kind: "band"; botId: string }
);

type Drop = { kind: "zone"; key: string } | { kind: "remove" } | { kind: "band"; index: number } | null;

const LAYOUT_DELAY_MS = 400;
const READABLE_FIT = 0.6;
const REFIT_GROWTH = 120;
const iconButton = "flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-control hover:text-ink focus-visible:outline-2 focus-visible:outline-focus";

export function AccessMapCanvas({ base, view, selection, onSelect, onStage, onLayout, viewAs, canEdit }: AccessMapCanvasProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const suppressClick = useRef(false);
  const keyboardFocus = useRef(false);
  const firstFit = useRef<{ width: number; refitted: boolean; moved: boolean } | null>(null);
  const pendingLayout = useRef<{ nodes: Record<string, MapPoint>; timer: number } | null>(null);
  const [camera, setCamera] = useState<View>({ x: 40, y: 40, scale: 1 });
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [placed, setPlaced] = useState<Record<string, MapPoint>>({});
  const [dragged, setDragged] = useState<{ key: string; point: MapPoint } | null>(null);
  const [ghost, setGhost] = useState<{ point: MapPoint; drop: Drop } | null>(null);
  const [paletteKey, setPaletteKey] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ subject: MenuSubject; anchor: HTMLElement } | null>(null);
  const [focusAfter, setFocusAfter] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string[]>([]);
  const [announcement, setAnnouncement] = useState("");

  const extraPeople = useMemo(() => [...pinned, ...(viewAs ? [viewAs.person.email] : []), ...(selection?.kind === "person" ? [selection.email] : [])],
    [pinned, viewAs, selection]);
  const model = useMemo(() => buildModel(base, view, extraPeople), [base, view, extraPeople]);
  const reach = useMemo(() => reachOf(viewAs), [viewAs]);
  const contents = useMemo<ZoneContent[]>(() => [
    ...model.groups.map((zone) => ({ key: zone.key, kind: "group" as const, chips: zone.chips.length, pills: zone.pills.length })),
    { key: PEOPLE_KEY, kind: "people", people: model.people.map((person) => ({ key: person.key, chips: person.chips.length, pills: person.pills.length })) },
  ], [model]);
  const saved = useMemo(() => ({ ...view.layout, ...placed }), [view.layout, placed]);
  const layout = useMemo(() => layoutMap({ zones: contents, saved, orchestrators: model.band.length,
    rowWidth: rowWidthFor(size, contents.length + model.people.length / 2), bandWidth: bandWidthFor(size) }),
  [contents, saved, model.band.length, size, model.people.length]);
  const chips = useMemo(() => new Map([...model.groups, ...model.people].flatMap((zone) =>
    [...zone.chips, ...zone.pills].map((chip) => [movingId(zone.key, chip.bot.id), chip] as const))), [model]);
  const current = useRef({ camera, layout, model, view });
  current.current = { camera, layout, model, view };

  const labelOf = useCallback((key: string) => {
    if (key === EVERYONE_KEY) return t("accessMapCanvas.everyone");
    if (key === PEOPLE_KEY) return t("accessMapCanvas.people");
    const zone = model.groups.find((item) => item.key === key) ?? model.people.find((item) => item.key === key);
    return zone?.name ?? key.replace(/^(team|person):/, "");
  }, [model]);
  const botName = useCallback((botId: string) => view.bots.find((bot) => bot.id === botId)?.name ?? botId, [view.bots]);

  const stage = useCallback((changes: AccessMapChange[], message: string) => {
    if (changes.length) onStage(changes);
    setAnnouncement(message);
  }, [onStage]);

  const flushLayout = useCallback(() => {
    const pending = pendingLayout.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pendingLayout.current = null;
    onLayout(pending.nodes);
  }, [onLayout]);
  const flushRef = useRef(flushLayout);
  flushRef.current = flushLayout;
  useEffect(() => () => flushRef.current(), []);
  const placeZone = useCallback((key: string, point: MapPoint) => {
    const landed = dropZone(current.current.layout, key, point);
    setPlaced((previous) => ({ ...previous, [key]: landed }));
    const nodes = { ...layoutNodes(current.current.layout), [key]: landed };
    if (pendingLayout.current) window.clearTimeout(pendingLayout.current.timer);
    pendingLayout.current = { nodes, timer: window.setTimeout(() => flushRef.current(), LAYOUT_DELAY_MS) };
  }, []);

  const fit = useCallback((readable = 0) => {
    const bounds = viewport.current?.getBoundingClientRect();
    if (bounds?.width) setCamera(fitMap(current.current.layout, bounds.width, Math.max(200, bounds.height), readable));
  }, []);
  const moveCamera = useCallback((next: View | ((previous: View) => View)) => {
    if (firstFit.current) firstFit.current.moved = true;
    setCamera(next);
  }, []);
  const fitByHand = useCallback(() => {
    if (firstFit.current) firstFit.current.moved = true;
    fit();
  }, [fit]);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => {
      const bounds = element.getBoundingClientRect();
      setSize((previous) => previous.width === bounds.width && previous.height === bounds.height ? previous : { width: bounds.width, height: bounds.height });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!size.width) return;
    const first = firstFit.current;
    if (!first) {
      firstFit.current = { width: size.width, refitted: false, moved: false };
      fit(READABLE_FIT);
    } else if (!first.refitted && !first.moved && size.width >= first.width + REFIT_GROWTH) {
      first.refitted = true;
      fit(READABLE_FIT);
    }
  }, [size.width, layout, fit]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if ((event.target as HTMLElement).closest("[data-chip-menu-popup]")) return;
      event.preventDefault();
      if (gesture.current) return;
      const previous = current.current.camera;
      const bounds = element.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) {
        const scale = Math.min(1.5, Math.max(0.3, previous.scale * Math.exp(-event.deltaY * 0.006)));
        moveCamera(zoomAt(previous, scale, { x: event.clientX - bounds.left, y: event.clientY - bounds.top }));
      } else {
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1;
        moveCamera({ ...previous, x: previous.x - event.deltaX * unit, y: previous.y - event.deltaY * unit });
      }
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [moveCamera]);

  useLayoutEffect(() => {
    if (!focusAfter) return;
    viewport.current?.querySelector<HTMLElement>(focusAfter)?.focus({ preventScroll: true });
    setFocusAfter(null);
  }, [focusAfter, model]);

  const removeChip = useCallback((chip: MapChip, zoneKey: string) => {
    const target = targetOf(zoneKey);
    if (!target) return;
    stage([revokeChange(chip.bot.id, target)], t("accessMapCanvas.announce.removed", { bot: chip.bot.name, target: labelOf(zoneKey) }));
  }, [labelOf, stage]);

  const moveChip = useCallback((chip: MapChip, zoneKey: string, to: MapTarget) => {
    const from = targetOf(zoneKey);
    if (!from) return;
    const changes = moveChanges(chip.bot, from, to);
    if (!changes.length) return;
    stage(changes, t("accessMapCanvas.announce.moved", { bot: chip.bot.name, from: labelOf(zoneKey), target: labelOf(targetKey(to)) }));
  }, [labelOf, stage]);

  const give = useCallback((botId: string, to: MapTarget) => {
    const bot = view.bots.find((item) => item.id === botId);
    if (!bot) return;
    const key = targetKey(to);
    if (grants(bot, to)) { setAnnouncement(t("accessMapCanvas.announce.already", { bot: bot.name, target: labelOf(key) })); return; }
    stage([grantChange(bot.id, to)], t("accessMapCanvas.announce.granted", { bot: bot.name, target: labelOf(key) }));
  }, [labelOf, stage, view.bots]);

  const reorder = useCallback((botId: string, index: number) => {
    const order = current.current.model.bandOrder;
    const change = reorderChange(order, botId, index);
    if (!change) return;
    const precedence = (change.kind === "orderOrchestrators" ? change.botIds.indexOf(botId) : index) + 1;
    stage([change], t("accessMapCanvas.announce.reordered", { bot: botName(botId), precedence }));
  }, [botName, stage]);
  const reorderBy = useCallback((botId: string, delta: number) => {
    const index = current.current.model.bandOrder.indexOf(botId);
    if (index >= 0) reorder(botId, index + delta);
    setFocusAfter(`[data-band-item="${CSS.escape(botId)}"] [data-band-button]`);
  }, [reorder]);

  const toWorld = (clientX: number, clientY: number) => {
    const bounds = viewport.current!.getBoundingClientRect();
    const { camera: now } = current.current;
    return { x: (clientX - bounds.left - now.x) / now.scale, y: (clientY - bounds.top - now.y) / now.scale };
  };
  const dropAt = (active: Gesture, clientX: number, clientY: number): Drop => {
    const element = document.elementFromPoint(clientX, clientY);
    if (!(element instanceof Element) || !viewport.current?.contains(element)) return null;
    const key = element.closest<HTMLElement>("[data-drop-key]")?.dataset.dropKey;
    if (active.kind === "band") {
      if (element.closest("[data-band]")) {
        const { layout: now, model: shown } = current.current;
        return { kind: "band", index: bandIndexAt(shown.bandOrder, active.botId, now.bandSlots, toWorld(clientX, clientY)) };
      }
      return key && targetOf(key) ? { kind: "zone", key } : null;
    }
    if (element.closest("[data-band]")) return null;
    if (key) return targetOf(key) ? { kind: "zone", key } : null;
    return { kind: "remove" };
  };

  const start = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || gesture.current) return;
    const element = event.target as HTMLElement;
    if (element.closest("[data-chip-menu-popup], [data-chip-menu]")) return;
    const common = { id: event.pointerId, start: { x: event.clientX, y: event.clientY }, view: camera, moved: false };
    const chipElement = element.closest<HTMLElement>("[data-chip]");
    const bandElement = element.closest<HTMLElement>("[data-band-item]");
    const handle = element.closest<HTMLElement>("[data-zone-handle]");
    suppressClick.current = false;
    if (chipElement) {
      const zoneKey = chipElement.dataset.zoneKey ?? "";
      const chip = chips.get(movingId(zoneKey, chipElement.dataset.botId ?? ""));
      if (canEdit && chip && chip.staged !== "removed" && targetOf(zoneKey)) gesture.current = { ...common, kind: "chip", chip, zoneKey };
      return;
    }
    if (bandElement) {
      if (canEdit) gesture.current = { ...common, kind: "band", botId: bandElement.dataset.bandItem ?? "" };
      return;
    }
    if (handle) {
      const key = handle.dataset.zoneHandle ?? "";
      const rect = layout.zones.find((zone) => zone.key === key);
      if (canEdit && rect) gesture.current = { ...common, kind: "zone", key, origin: { x: rect.x, y: rect.y } };
      return;
    }
    if (element.closest("button, input, a, textarea")) return;
    gesture.current = { ...common, kind: "pan", blank: !element.closest("[data-zone], [data-band]") };
    // Captured only past the drag threshold: capturing earlier retargets a plain click to the canvas.
  };

  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = gesture.current;
    if (!active || active.id !== event.pointerId) return;
    if (event.buttons === 0) { finish(event, true); return; }
    const dx = event.clientX - active.start.x, dy = event.clientY - active.start.y;
    if (!active.moved && Math.hypot(dx, dy) < 5) return;
    if (!active.moved) {
      active.moved = true;
      setMenu(null);
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    if (active.kind === "pan") moveCamera({ ...active.view, x: active.view.x + dx, y: active.view.y + dy });
    if (active.kind === "zone") setDragged({ key: active.key, point: { x: active.origin.x + dx / active.view.scale, y: active.origin.y + dy / active.view.scale } });
    if (active.kind === "chip" || active.kind === "band") {
      const bounds = event.currentTarget.getBoundingClientRect();
      setGhost({ point: { x: event.clientX - bounds.left, y: event.clientY - bounds.top }, drop: dropAt(active, event.clientX, event.clientY) });
    }
  };

  const finish = (event?: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    const active = gesture.current;
    if (!active || (event && active.id !== event.pointerId)) return;
    gesture.current = null;
    suppressClick.current = active.moved;
    window.setTimeout(() => { suppressClick.current = false; }, 0);
    setGhost(null);
    setDragged(null);
    if (viewport.current?.hasPointerCapture(active.id)) viewport.current.releasePointerCapture(active.id);
    if (cancelled) {
      if (active.kind === "pan") setCamera(active.view);
      if (active.moved && active.kind !== "pan") setAnnouncement(t("accessMapCanvas.announce.cancelled"));
      return;
    }
    if (!active.moved) {
      if (active.kind === "pan" && active.blank) onSelect(null);
      return;
    }
    if (!event) return;
    if (active.kind === "zone") {
      placeZone(active.key, { x: active.origin.x + (event.clientX - active.start.x) / active.view.scale, y: active.origin.y + (event.clientY - active.start.y) / active.view.scale });
      setAnnouncement(t("accessMapCanvas.announce.zoneMoved", { name: labelOf(active.key) }));
      return;
    }
    const drop = dropAt(active, event.clientX, event.clientY);
    if (active.kind === "chip") {
      const from = targetOf(active.zoneKey);
      if (!from || !drop) return;
      if (drop.kind === "remove") removeChip(active.chip, active.zoneKey);
      else if (drop.kind === "zone" && drop.key !== active.zoneKey) {
        const to = targetOf(drop.key);
        if (to) moveChip(active.chip, active.zoneKey, to);
      }
      return;
    }
    if (active.kind === "band") {
      if (drop?.kind === "band") reorder(active.botId, drop.index);
      if (drop?.kind === "zone") { const to = targetOf(drop.key); if (to) give(active.botId, to); }
    }
  };

  const zoom = (factor: number) => {
    const bounds = viewport.current?.getBoundingClientRect();
    if (bounds) moveCamera(zoomAt(camera, Math.max(0.3, Math.min(1.5, camera.scale * factor)), { x: bounds.width / 2, y: bounds.height / 2 }));
  };
  const nudge = useCallback((key: string, dx: number, dy: number) => {
    const rect = current.current.layout.zones.find((zone) => zone.key === key);
    if (!rect) return;
    placeZone(key, { x: rect.x + dx, y: rect.y + dy });
    setFocusAfter(`[data-zone-handle="${CSS.escape(key)}"]`);
  }, [placeZone]);

  const openMenu = useCallback((subject: MenuSubject, anchor: HTMLElement) => { if (canEdit) setMenu({ subject, anchor }); }, [canEdit]);
  const closeMenu = useCallback(() => {
    setMenu((open) => {
      if (open?.anchor.isConnected) open.anchor.focus({ preventScroll: true });
      return null;
    });
  }, []);

  const peopleTargets = useMemo<MenuTarget[]>(() => {
    const listed = new Map(view.people.map((person) => [normalEmail(person.email), person.name || person.email]));
    for (const person of model.people) if (!listed.has(person.email)) listed.set(person.email, person.name);
    return [...listed].map(([email, name]) => ({ key: `person:${email}`, target: { kind: "person" as const, email }, label: name, detail: name === email ? undefined : email }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [view.people, model.people]);
  const allTargets = useMemo<MenuTarget[]>(() => [
    { key: EVERYONE_KEY, target: { kind: "everyone" }, label: t("accessMapCanvas.everyone"), detail: t("accessMapCanvas.everyoneHint") },
    ...view.teams.map((team): MenuTarget => ({ key: `team:${team.id}`, target: { kind: "team", id: team.id }, label: team.name, color: team.color,
      detail: team.members.length === 1 ? t("accessMapCanvas.peopleCountOne") : t("accessMapCanvas.peopleCount", { count: team.members.length }) })),
    ...peopleTargets,
  ], [view.teams, peopleTargets]);

  const menuProps = (() => {
    if (!menu || !viewport.current) return null;
    const subject = menu.subject;
    const botId = subject.kind === "chip" ? subject.chip.bot.id : subject.botId;
    const bot = view.bots.find((item) => item.id === botId);
    if (!bot) return null;
    const bounds = viewport.current.getBoundingClientRect(), anchor = menu.anchor.getBoundingClientRect();
    const index = model.bandOrder.indexOf(botId);
    const fromKey = subject.kind === "chip" ? subject.zoneKey : null;
    const act = (action: MenuAction) => {
      setMenu(null);
      if (subject.kind === "band") {
        if (action.kind === "earlier" || action.kind === "later") { reorderBy(botId, action.kind === "earlier" ? -1 : 1); return; }
        if (action.kind === "give") { give(botId, action.target); setFocusAfter(`[data-band-item="${CSS.escape(botId)}"] [data-band-button]`); }
        return;
      }
      const chip = subject.chip, from = targetOf(subject.zoneKey);
      if (!from) return;
      const stay = `[data-chip][data-zone-key="${CSS.escape(subject.zoneKey)}"][data-bot-id="${CSS.escape(botId)}"] [data-chip-button]`;
      if (action.kind === "move") {
        moveChip(chip, subject.zoneKey, action.target);
        setFocusAfter(`[data-chip][data-zone-key="${CSS.escape(targetKey(action.target))}"][data-bot-id="${CSS.escape(botId)}"] [data-chip-button]`);
      } else if (action.kind === "give") { give(botId, action.target); setFocusAfter(stay); }
      else if (action.kind === "remove") { removeChip(chip, subject.zoneKey); setFocusAfter(stay); }
      else if (action.kind === "restore") {
        stage([grantChange(botId, from)], t("accessMapCanvas.announce.restored", { bot: bot.name, target: labelOf(subject.zoneKey) }));
        setFocusAfter(stay);
      }
    };
    return {
      bot,
      variant: subject.kind === "band" ? "band" as const : subject.chip.staged === "removed" ? "removed" as const : "chip" as const,
      bounds: { first: index <= 0, last: index === model.bandOrder.length - 1 },
      moveTargets: allTargets.map((target) => target.key === fromKey ? { ...target, unavailable: t("accessMapCanvas.menu.here") } : target),
      giveTargets: allTargets.map((target) => grants(bot, target.target) ? { ...target, unavailable: t("accessMapCanvas.menu.has") } : target),
      anchor: { left: anchor.left - bounds.left, top: anchor.top - bounds.top, bottom: anchor.bottom - bounds.top },
      viewport: { width: bounds.width, height: bounds.height },
      onAction: act,
      onClose: closeMenu,
    };
  })();

  const active = gesture.current;
  const ghostChip = active?.kind === "chip" ? active.chip.bot : active?.kind === "band" ? view.bots.find((bot) => bot.id === active.botId) : undefined;
  const ghostHint = (() => {
    if (!ghost || !active || (active.kind !== "chip" && active.kind !== "band")) return null;
    const drop = ghost.drop;
    if (!drop) return { text: t("accessMapCanvas.drag.nowhere"), danger: false };
    if (drop.kind === "remove") return { text: t("accessMapCanvas.drag.remove", { target: labelOf((active as { zoneKey: string }).zoneKey) }), danger: true };
    if (drop.kind === "band") return { text: t("accessMapCanvas.drag.reorder", { precedence: drop.index + 1 }), danger: false };
    const to = targetOf(drop.key)!;
    if (active.kind === "chip" && drop.key === active.zoneKey) return { text: t("accessMapCanvas.drag.here"), danger: false };
    const bot = view.bots.find((item) => item.id === (active.kind === "chip" ? active.chip.bot.id : active.botId));
    if (bot && grants(bot, to) && active.kind === "band") return { text: t("accessMapCanvas.drag.has", { target: labelOf(drop.key) }), danger: false };
    return { text: active.kind === "chip" ? t("accessMapCanvas.drag.move", { target: labelOf(drop.key) }) : t("accessMapCanvas.drag.give", { target: labelOf(drop.key) }), danger: false };
  })();
  const dropKey = paletteKey ?? (ghost?.drop?.kind === "zone" && !(active?.kind === "chip" && ghost.drop.key === active.zoneKey) ? ghost.drop.key : null);
  const staged = model.groups.some((zone) => zone.staged || zone.members.some((member) => member.staged) || [...zone.chips, ...zone.pills].some((chip) => chip.staged))
    || model.people.some((person) => [...person.chips, ...person.pills].some((chip) => chip.staged))
    || model.band.some((item) => item.published !== null && item.published !== item.precedence);

  const context = useMemo<CanvasState>(() => ({
    canEdit, selection, hovered, reach, dropKey,
    moving: active?.kind === "chip" && ghost ? movingId(active.zoneKey, active.chip.bot.id) : active?.kind === "band" && ghost ? `band ${active.botId}` : null,
    select: onSelect, hover: setHovered, openMenu, removeChip,
  }), [canEdit, selection, hovered, reach, dropKey, active, ghost, onSelect, openMenu, removeChip]);

  const hint = canEdit ? t("accessMapCanvas.hint") : t("accessMapCanvas.readOnly");
  const zoneRects = new Map(layout.zones.map((zone) => [zone.key, dragged?.key === zone.key ? { ...zone, ...dragged.point } : zone]));
  const peopleRect = zoneRects.get(PEOPLE_KEY)!;

  return <CanvasContext.Provider value={context}>
    <div data-access-map-canvas data-read-only={!canEdit || undefined} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div ref={viewport} role="region" aria-label={t("accessMapCanvas.region")} tabIndex={0} data-canvas-viewport
        className="relative min-h-0 flex-1 touch-none select-none overflow-clip outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/40"
        style={{ backgroundImage: "radial-gradient(circle, color-mix(in srgb, var(--color-ink-secondary) 18%, transparent) 1px, transparent 1px)",
          backgroundSize: `${24 * camera.scale}px ${24 * camera.scale}px`, backgroundPosition: `${camera.x}px ${camera.y}px` }}
        onPointerDown={start} onPointerMove={move} onPointerUp={(event) => finish(event)} onPointerCancel={(event) => finish(event, true)}
        onPointerDownCapture={(event) => {
          keyboardFocus.current = false;
          if (menu && !(event.target as HTMLElement).closest("[data-chip-menu-popup]")) setMenu(null);
        }}
        onKeyDownCapture={(event) => { if (event.key === "Tab") keyboardFocus.current = true; }}
        onPointerLeave={() => { if (gesture.current && !gesture.current.moved) finish(undefined, true); }}
        onLostPointerCapture={() => { if (gesture.current) finish(undefined, true); }}
        onFocusCapture={(event) => {
          if (!keyboardFocus.current || !(event.target instanceof HTMLElement) || !event.target.closest("[data-canvas-world]")) return;
          const bounds = event.currentTarget.getBoundingClientRect(), target = event.target.getBoundingClientRect();
          const dx = target.left < bounds.left + 16 ? bounds.left + 16 - target.left : target.right > bounds.right - 16 ? bounds.right - 16 - target.right : 0;
          const dy = target.top < bounds.top + 16 ? bounds.top + 16 - target.top : target.bottom > bounds.bottom - 16 ? bounds.bottom - 16 - target.bottom : 0;
          if (dx || dy) moveCamera((previous) => ({ ...previous, x: previous.x + dx, y: previous.y + dy }));
        }}
        onClickCapture={(event) => { if (suppressClick.current) { suppressClick.current = false; event.preventDefault(); event.stopPropagation(); } }}
        onDragOver={(event) => {
          if (!canEdit || !event.dataTransfer.types.includes(MAP_DRAG_TYPE)) return;
          const target = (event.target as HTMLElement).closest<HTMLElement>("[data-drop-key]");
          const key = target && event.currentTarget.contains(target) ? target.dataset.dropKey ?? null : null;
          setPaletteKey(key);
          if (key) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; }
        }}
        onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setPaletteKey(null); }}
        onDrop={(event) => {
          setPaletteKey(null);
          if (!canEdit || !event.dataTransfer.types.includes(MAP_DRAG_TYPE)) return;
          const key = (event.target as HTMLElement).closest<HTMLElement>("[data-drop-key]")?.dataset.dropKey;
          const item = parseMapDrag(event.dataTransfer.getData(MAP_DRAG_TYPE));
          if (!key || !item) return;
          event.preventDefault();
          const result = paletteDrop(view, item, key);
          const subject = item.kind === "bot" ? botName(item.botId) : model.people.find((person) => person.email === item.email)?.name
            ?? view.people.find((person) => normalEmail(person.email) === item.email)?.name ?? item.email;
          if (result.kind === "stage") {
            const change = result.changes[0]!;
            stage(result.changes, change.kind === "addMember"
              ? t("accessMapCanvas.announce.memberAdded", { person: subject, group: labelOf(key) })
              : t("accessMapCanvas.announce.granted", { bot: subject, target: labelOf(key) }));
          } else if (result.kind === "pin") {
            setPinned((previous) => previous.includes(result.email) ? previous : [...previous, result.email]);
            setAnnouncement(t("accessMapCanvas.announce.pinned", { person: subject }));
          } else if (result.kind === "already") {
            setAnnouncement(item.kind === "person" ? t("accessMapCanvas.announce.alreadyMember", { person: subject, group: labelOf(key) })
              : t("accessMapCanvas.announce.already", { bot: subject, target: labelOf(key) }));
          } else setAnnouncement(item.kind === "person" ? t("accessMapCanvas.announce.refusedPerson") : t("accessMapCanvas.announce.refusedBot"));
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && gesture.current) { event.preventDefault(); finish(undefined, true); return; }
          if (event.target !== event.currentTarget) return;
          const directions: Record<string, MapPoint> = { ArrowLeft: { x: 60, y: 0 }, ArrowRight: { x: -60, y: 0 }, ArrowUp: { x: 0, y: 60 }, ArrowDown: { x: 0, y: -60 } };
          const delta = directions[event.key];
          if (delta) { event.preventDefault(); moveCamera({ ...camera, x: camera.x + delta.x, y: camera.y + delta.y }); }
          if (event.key === "+" || event.key === "=") { event.preventDefault(); zoom(1.2); }
          if (event.key === "-") { event.preventDefault(); zoom(1 / 1.2); }
          if (event.key === "0") { event.preventDefault(); fitByHand(); }
        }}>
        <div data-canvas-world className="absolute left-0 top-0 origin-top-left" style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})` }}>
          <OrchestratorBand items={model.band} rect={layout.band} slots={layout.bandSlots} onReorder={reorderBy}
            insertion={active?.kind === "band" && ghost?.drop?.kind === "band" ? { botId: active.botId, index: ghost.drop.index } : null} />
          {model.groups.map((zone) => <GroupZoneView key={zone.key} zone={zone} rect={zoneRects.get(zone.key)!} peopleCount={view.people.length} onNudge={nudge} />)}
          <PeopleZoneView people={model.people} rect={peopleRect} cards={layout.cards} onNudge={nudge} />
        </div>
        {ghost && ghostChip && <div data-drag-ghost aria-hidden className={cn("pointer-events-none absolute z-40 flex max-w-[280px] items-center gap-2.5 rounded-xl border bg-card px-3 py-2 shadow-xl",
          ghostHint?.danger ? "border-danger/60" : "border-accent/60")} style={{ left: ghost.point.x + 14, top: ghost.point.y + 14 }}>
          {active?.kind === "band" ? <Waypoints size={16} className="shrink-0 text-accent-text" /> : <TypeIcon bot={ghostChip} size={26} />}
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-[13px] font-semibold text-ink">{ghostChip.name}</span>
            {ghostHint && <span className={cn("truncate text-[11px]", ghostHint.danger ? "text-danger" : "text-ink-secondary")}>{ghostHint.text}</span>}
          </span>
        </div>}
        {menuProps && <ChipMenu {...menuProps} />}
      </div>
      <div data-canvas-bar className="flex h-11 shrink-0 items-center gap-3 border-t border-hairline/50 bg-app ps-4 pe-1.5 text-[12px] leading-4 text-ink-secondary">
        {viewAs && <span data-viewing-as className="flex min-w-0 max-w-[45%] shrink items-center gap-1.5 font-medium text-ink">
          <Eye aria-hidden size={14} className="shrink-0 text-accent-text" />
          <span className="truncate">{t("accessMapCanvas.viewingAs", { name: viewAs.person.name || viewAs.person.email })}</span>
        </span>}
        {staged && <span data-legend className="flex shrink-0 items-center gap-3 max-lg:hidden">
          <span className="flex items-center gap-1.5"><span aria-hidden className="h-2.5 w-4 rounded-[3px] border border-dashed border-accent" />{t("accessMapCanvas.legend.staged")}</span>
          <span className="flex items-center gap-1.5"><span aria-hidden className="text-ink-tertiary line-through">Aa</span>{t("accessMapCanvas.legend.removed")}</span>
        </span>}
        <p className="min-w-0 flex-1 truncate" title={announcement || hint}>
          <span role="status" aria-live="polite" data-announcement>{announcement}</span>
          {!announcement && <span data-hint className="max-sm:hidden">{hint}</span>}
        </p>
        <div className="flex shrink-0 items-center gap-0.5 rounded-lg border border-hairline/60 bg-card p-0.5">
          <button type="button" className={iconButton} aria-label={t("accessMapCanvas.zoomOut")} onClick={() => zoom(1 / 1.2)}><Minus size={15} /></button>
          <button type="button" className="h-8 min-w-12 rounded-md px-1 text-[11px] tabular-nums text-ink-secondary hover:bg-control focus-visible:outline-2 focus-visible:outline-focus"
            aria-label={t("accessMapCanvas.fit")} title={t("accessMapCanvas.fitHint")} onClick={fitByHand}>{Math.round(camera.scale * 100)}%</button>
          <button type="button" className={iconButton} aria-label={t("accessMapCanvas.zoomIn")} onClick={() => zoom(1.2)}><Plus size={15} /></button>
        </div>
      </div>
    </div>
  </CanvasContext.Provider>;
}

