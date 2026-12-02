import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { Ellipsis, TriangleAlert, Waypoints } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { CHIP_HEIGHT } from "@/lib/access-map-layout";
import { reaches, type MapChip } from "./model";
import { focusRing, movingId, TypeIcon, typeLabel, useCanvas, warningText } from "./parts";

function focusSibling(from: HTMLElement, step: number) {
  const scope = from.closest("[data-drop-key]");
  const buttons = [...(scope?.querySelectorAll<HTMLElement>("[data-chip-button]") ?? [])]
    .filter((button) => button.closest("[data-drop-key]") === scope);
  const index = buttons.indexOf(from);
  buttons[(index + step + buttons.length) % buttons.length]?.focus();
}

export function BotChip({ chip, zoneKey, pill = false }: { chip: MapChip; zoneKey: string; pill?: boolean }) {
  const canvas = useCanvas();
  const { bot, staged } = chip;
  const selected = canvas.selection?.kind === "bot" && canvas.selection.botId === bot.id;
  const highlighted = canvas.hovered === bot.id;
  const dimmed = canvas.reach !== null && !reaches(canvas.reach, bot.id);
  const unreachable = canvas.reach?.unreachable.get(bot.id);
  const editable = canvas.canEdit;
  const status = staged === "added" ? t("accessMapCanvas.staged.added") : staged === "removed" ? t("accessMapCanvas.staged.removed") : null;
  const menu = (anchor: HTMLElement) => canvas.openMenu({ kind: "chip", chip, zoneKey }, anchor);
  const keys = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (editable && (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) {
      event.preventDefault(); event.stopPropagation(); menu(event.currentTarget);
    } else if (editable && (event.key === "Delete" || event.key === "Backspace") && staged !== "removed") {
      event.preventDefault(); event.stopPropagation(); canvas.removeChip(chip, zoneKey);
    } else if (["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"].includes(event.key) && !event.altKey) {
      event.preventDefault(); event.stopPropagation();
      focusSibling(event.currentTarget, event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1);
    }
  };

  return (
    <div data-chip data-bot-id={bot.id} data-zone-key={zoneKey} data-staged={staged ?? undefined} data-dimmed={dimmed || undefined}
      data-highlighted={highlighted || undefined}
      onPointerEnter={() => canvas.hover(bot.id)} onPointerLeave={() => canvas.hover(null)}
      onContextMenu={(event) => { if (!editable) return; event.preventDefault(); menu(event.currentTarget.querySelector<HTMLElement>("[data-chip-button]") ?? event.currentTarget); }}
      className={cn("relative flex min-w-0 items-center border bg-card transition-[opacity,border-color,box-shadow,background-color] duration-150 ease-out motion-reduce:transition-none",
        pill ? "h-[26px] rounded-full pe-0.5 ps-1" : "rounded-xl pe-1 ps-2 shadow-sm",
        staged === "added" ? "border-dashed border-accent bg-accent/5" : staged === "removed" ? "border-dashed border-hairline" : "border-hairline/70",
        editable && staged !== "removed" && "cursor-grab active:cursor-grabbing",
        highlighted && "border-accent ring-2 ring-accent/30",
        selected && "border-accent ring-2 ring-accent/60",
        dimmed && "opacity-35",
        canvas.moving === movingId(zoneKey, bot.id) && "opacity-30")}
      style={pill ? undefined : { height: CHIP_HEIGHT }}>
      <button type="button" data-chip-button aria-pressed={selected}
        aria-label={[bot.name, bot.id, typeLabel(bot), status, unreachable ? warningText(unreachable) : null].filter(Boolean).join(", ")}
        onClick={() => canvas.select({ kind: "bot", botId: bot.id })}
        onFocus={() => canvas.hover(bot.id)} onBlur={() => canvas.hover(null)} onKeyDown={keys}
        className={cn("flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-lg text-start", pill ? "gap-1.5 rounded-full ps-1" : "", focusRing)}>
        {pill
          ? <Waypoints aria-hidden size={13} className="shrink-0 text-accent-text" />
          : <TypeIcon bot={bot} />}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={cn("truncate font-semibold text-ink", pill ? "text-[12px] leading-4" : "text-[13px] leading-4",
            staged === "removed" && "text-ink-tertiary line-through decoration-ink-tertiary")}>{bot.name}</span>
          {!pill && <span className={cn("truncate font-mono text-[11px] leading-4 text-ink-tertiary", staged === "removed" && "line-through")}>{bot.id}</span>}
        </span>
      </button>
      {unreachable && <span title={warningText(unreachable)} data-unreachable
        className="ui-chip absolute -top-2 inset-e-9 z-10 min-h-0 gap-1 border border-warning/40 bg-card px-1.5 py-0 text-[11px] leading-[14px] text-warning shadow-sm">
        <TriangleAlert aria-hidden size={11} />{t("accessMapCanvas.notRouted")}</span>}
      {editable && <button type="button" data-chip-menu aria-haspopup="menu" aria-label={t("accessMapCanvas.chipMenu", { name: bot.name })}
        onClick={(event) => menu(event.currentTarget)}
        className={cn("flex shrink-0 items-center justify-center rounded-md text-ink-tertiary hover:bg-control hover:text-ink", pill ? "size-[22px] rounded-full" : "size-7", focusRing)}>
        <Ellipsis size={pill ? 13 : 15} />
      </button>}
    </div>
  );
}
