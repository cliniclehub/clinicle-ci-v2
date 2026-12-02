import { Ellipsis, Route, Users, Waypoints } from "lucide-react";
import type { AccessMapBot, MapPoint } from "../../../../../be/ai/shared/access-map";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { BAND_GAP, BAND_ITEM_HEIGHT, BAND_ITEM_WIDTH, BAND_LABEL, BAND_PADDING, type Rect } from "@/lib/access-map-layout";
import type { BandItem } from "./model";
import { focusRing, useCanvas } from "./parts";

function audience(bot: AccessMapBot): string {
  const access = bot.access;
  if (!access) return t("accessMapCanvas.audience.nobody");
  const parts = [
    ...(access.everyone ? [t("accessMapCanvas.everyone")] : []),
    ...(access.teams.length ? [access.teams.length === 1 ? t("accessMapCanvas.groupCountOne") : t("accessMapCanvas.groupCount", { count: access.teams.length })] : []),
    ...(access.people.length ? [access.people.length === 1 ? t("accessMapCanvas.peopleCountOne") : t("accessMapCanvas.peopleCount", { count: access.people.length })] : []),
  ];
  return parts.length ? parts.join(" · ") : t("accessMapCanvas.audience.nobody");
}

function scope(bot: AccessMapBot): string {
  if (!bot.delegation) return t("accessMapCanvas.scope.none");
  if (bot.delegation.scope === "accessible") return t("accessMapCanvas.scope.accessible");
  const count = bot.delegation.agentIds.length;
  return count === 1 ? t("accessMapCanvas.scope.listedOne") : t("accessMapCanvas.scope.listed", { count });
}

function BandCard({ item, onReorder }: { item: BandItem; onReorder: (botId: string, delta: number) => void }) {
  const canvas = useCanvas();
  const { bot, precedence, published } = item;
  const selected = canvas.selection?.kind === "bot" && canvas.selection.botId === bot.id;
  const highlighted = canvas.hovered === bot.id;
  const moved = published !== null && published !== precedence;
  const theirs = canvas.reach?.orchestrator === bot.id;
  const outranked = canvas.reach?.outranked.has(bot.id) ?? false;
  const dimmed = canvas.reach !== null && !theirs && !outranked;
  return (
    <div data-band-item={bot.id} data-staged={moved ? "moved" : undefined} data-dimmed={dimmed || undefined}
      onPointerEnter={() => canvas.hover(bot.id)} onPointerLeave={() => canvas.hover(null)}
      onContextMenu={(event) => { if (!canvas.canEdit) return; event.preventDefault(); canvas.openMenu({ kind: "band", botId: bot.id }, event.currentTarget); }}
      className={cn("relative flex h-full items-start gap-2.5 rounded-xl border bg-card p-2.5 shadow-sm transition-[opacity,border-color,box-shadow] duration-150 ease-out motion-reduce:transition-none",
        moved ? "border-dashed border-accent" : "border-hairline/70",
        canvas.canEdit && "cursor-grab active:cursor-grabbing",
        highlighted && "border-accent ring-2 ring-accent/30", selected && "border-accent ring-2 ring-accent/60",
        dimmed && "opacity-35", canvas.moving === `band ${bot.id}` && "opacity-30")}>
      <span aria-hidden className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-accent text-[12px] font-bold tabular-nums">{precedence}</span>
      <button type="button" data-band-button aria-pressed={selected}
        aria-label={[t("accessMapCanvas.bandItem", { name: bot.name, precedence }), scope(bot), audience(bot),
          moved ? t("accessMapCanvas.movedFrom", { precedence: published }) : null, theirs ? t("accessMapCanvas.theirs") : null,
          outranked ? t("accessMapCanvas.outranked") : null].filter(Boolean).join(", ")}
        title={canvas.canEdit ? t("accessMapCanvas.reorderHint") : undefined}
        onClick={() => canvas.select({ kind: "bot", botId: bot.id })}
        onFocus={() => canvas.hover(bot.id)} onBlur={() => canvas.hover(null)}
        onKeyDown={(event) => {
          if (canvas.canEdit && event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
            event.preventDefault(); event.stopPropagation();
            onReorder(bot.id, event.key === "ArrowLeft" ? -1 : 1);
          } else if (canvas.canEdit && (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) {
            event.preventDefault(); event.stopPropagation();
            canvas.openMenu({ kind: "band", botId: bot.id }, event.currentTarget);
          }
        }}
        className={cn("flex min-w-0 flex-1 flex-col gap-0.5 rounded-md text-start", focusRing)}>
        <span className="truncate text-[13px] font-semibold leading-5 text-ink">{bot.name}</span>
        <span className="flex h-4 min-w-0 items-center gap-1.5">
          <span className="truncate font-mono text-[11px] leading-4 text-ink-tertiary">{bot.id}</span>
          {moved && <span className="ui-chip min-h-0 shrink-0 bg-accent/10 px-1.5 py-0 text-[11px] leading-4 text-accent-text">{t("accessMapCanvas.was", { precedence: published })}</span>}
        </span>
        <span className="mt-1 flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-ink-secondary">
          <Route aria-hidden size={12} className="shrink-0 text-ink-tertiary" /><span className="truncate">{scope(bot)}</span></span>
        <span className="flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-ink-secondary">
          <Users aria-hidden size={12} className="shrink-0 text-ink-tertiary" /><span className="truncate">{audience(bot)}</span></span>
      </button>
      {theirs && <span className="ui-chip absolute -top-2.5 inset-e-2 border border-success/40 bg-card text-[11px] text-success shadow-sm">{t("accessMapCanvas.theirs")}</span>}
      {outranked && <span className="ui-chip absolute -top-2.5 inset-e-2 border border-hairline bg-card text-[11px] text-ink-secondary shadow-sm">{t("accessMapCanvas.outranked")}</span>}
      {canvas.canEdit && <button type="button" data-chip-menu aria-haspopup="menu" aria-label={t("accessMapCanvas.chipMenu", { name: bot.name })}
        onClick={(event) => canvas.openMenu({ kind: "band", botId: bot.id }, event.currentTarget)}
        className={cn("-me-1 -mt-1 flex size-7 shrink-0 items-center justify-center rounded-md text-ink-tertiary hover:bg-control hover:text-ink", focusRing)}>
        <Ellipsis size={15} />
      </button>}
    </div>
  );
}

export function OrchestratorBand({ items, rect, slots, insertion, onReorder }: {
  items: BandItem[];
  rect: Rect;
  slots: MapPoint[];
  insertion: { botId: string; index: number } | null;
  onReorder: (botId: string, delta: number) => void;
}) {
  const others = insertion ? items.filter((item) => item.bot.id !== insertion.botId) : [];
  const slotOf = (botId: string) => slots[items.findIndex((item) => item.bot.id === botId)]!;
  const bar = !insertion || !others.length ? null : insertion.index < others.length
    ? { ...slotOf(others[insertion.index]!.bot.id), x: slotOf(others[insertion.index]!.bot.id).x - BAND_GAP / 2 }
    : { ...slotOf(others.at(-1)!.bot.id), x: slotOf(others.at(-1)!.bot.id).x + BAND_ITEM_WIDTH + BAND_GAP / 2 };
  return (
    <section data-band aria-label={t("accessMapCanvas.bandRegion")} className="glass-card absolute rounded-2xl"
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height, backgroundImage: "linear-gradient(color-mix(in srgb, var(--color-accent) 5%, transparent), color-mix(in srgb, var(--color-accent) 5%, transparent))" }}>
      <header className="flex items-center gap-2 px-3" style={{ height: BAND_LABEL, marginTop: BAND_PADDING - 6 }}>
        <Waypoints aria-hidden size={15} className="shrink-0 text-accent-text" />
        <h3 className="shrink-0 text-[14px] font-semibold text-ink">{t("accessMapCanvas.orchestrators")}</h3>
        <p className="min-w-0 truncate text-[11px] text-ink-tertiary">{t("accessMapCanvas.bandHint")}</p>
      </header>
      {items.length === 0
        ? <p className="mx-3 mt-1.5 flex items-center justify-center rounded-xl border border-dashed border-hairline px-4 text-center text-[12px] text-ink-tertiary"
          style={{ height: BAND_ITEM_HEIGHT }}>{t("accessMapCanvas.noOrchestrators")}</p>
        : <ol aria-label={t("accessMapCanvas.orchestrators")}>
          {items.map((item, index) => <li key={item.bot.id} className="absolute"
            style={{ left: slots[index]!.x - rect.x, top: slots[index]!.y - rect.y, width: BAND_ITEM_WIDTH, height: BAND_ITEM_HEIGHT }}>
            <BandCard item={item} onReorder={onReorder} />
          </li>)}
        </ol>}
      {bar && <span aria-hidden data-band-insertion className="pointer-events-none absolute w-[3px] rounded-full bg-accent"
        style={{ left: bar.x - rect.x - 1.5, top: bar.y - rect.y, height: BAND_ITEM_HEIGHT }} />}
    </section>
  );
}
