import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { ArrowLeftRight, ChevronLeft, ChevronRight, Globe, MoveLeft, MoveRight, Plus, Trash2, Undo2 } from "lucide-react";
import type { AccessMapBot, MapTarget } from "../../../../../be/ai/shared/access-map";
import type { GroupColor } from "../../../../../be/ai/shared/agent-platform";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { InitialsAvatar } from "../Avatar";
import { initialsOf } from "./parts";

export interface MenuTarget {
  key: string;
  target: MapTarget;
  label: string;
  detail?: string;
  color?: GroupColor | null;
  unavailable?: string;
}

export type MenuAction =
  | { kind: "move"; target: MapTarget }
  | { kind: "give"; target: MapTarget }
  | { kind: "remove" }
  | { kind: "restore" }
  | { kind: "earlier" }
  | { kind: "later" };

export interface ChipMenuProps {
  bot: AccessMapBot;
  variant: "chip" | "removed" | "band";
  bounds?: { first: boolean; last: boolean };
  moveTargets: MenuTarget[];
  giveTargets: MenuTarget[];
  anchor: { left: number; top: number; bottom: number };
  viewport: { width: number; height: number };
  onAction(action: MenuAction): void;
  onClose(): void;
}

const WIDTH = 272;
const SEARCH_FROM = 8;
const item = "flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-start text-[13px] text-ink outline-none hover:bg-menu-hover focus-visible:bg-menu-active disabled:cursor-default disabled:text-ink-tertiary disabled:hover:bg-transparent";

function items(menu: HTMLElement | null): HTMLElement[] {
  return [...(menu?.querySelectorAll<HTMLElement>("[role=menuitem]:not(:disabled)") ?? [])];
}

function TargetIcon({ target }: { target: MenuTarget }) {
  return <span aria-hidden className="flex size-5 shrink-0 items-center justify-center">
    {target.target.kind === "everyone" ? <Globe size={15} className="text-accent-text" />
      : target.target.kind === "person" ? <InitialsAvatar initials={initialsOf(target.label)} size={20} fontSize={11} />
        : <span className="size-2.5 rounded-full bg-ink-tertiary" style={target.color ? { backgroundColor: `var(--identity-${target.color})` } : undefined} />}
  </span>;
}

export function ChipMenu({ bot, variant, bounds, moveTargets, giveTargets, anchor, viewport, onAction, onClose }: ChipMenuProps) {
  const menu = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<"main" | "move" | "give">("main");
  const [filter, setFilter] = useState("");
  const [height, setHeight] = useState(0);
  const targets = page === "move" ? moveTargets : giveTargets;
  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return needle ? targets.filter((target) => `${target.label} ${target.detail ?? ""}`.toLowerCase().includes(needle)) : targets;
  }, [filter, targets]);

  useLayoutEffect(() => { setHeight(menu.current?.offsetHeight ?? 0); }, [page, shown.length]);
  useEffect(() => {
    const search = menu.current?.querySelector<HTMLInputElement>("input");
    (search ?? items(menu.current)[0])?.focus({ preventScroll: true });
  }, [page]);

  const open = (next: "main" | "move" | "give") => { setFilter(""); setPage(next); };
  const keys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const list = items(menu.current);
    const at = list.indexOf(document.activeElement as HTMLElement);
    const focus = (index: number) => { event.preventDefault(); list[(index + list.length) % list.length]?.focus(); };
    if (event.key === "ArrowDown") focus(at + 1);
    else if (event.key === "ArrowUp") focus(at < 0 ? list.length - 1 : at - 1);
    else if (event.key === "Home" && at >= 0) focus(0);
    else if (event.key === "End" && at >= 0) focus(list.length - 1);
    else if (event.key === "ArrowLeft" && page !== "main" && at >= 0) { event.preventDefault(); open("main"); }
    else if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation();
      if (page === "main") onClose(); else open("main");
    } else if (event.key === "Tab") { event.preventDefault(); onClose(); }
  };

  const below = anchor.bottom + 6;
  const top = height && below + height > viewport.height - 8 && anchor.top - 6 - height >= 8 ? anchor.top - 6 - height : below;
  const left = Math.max(8, Math.min(anchor.left, viewport.width - WIDTH - 8));
  const action = (icon: ReactNode, label: string, run: () => void, options: { danger?: boolean; next?: boolean; disabled?: boolean } = {}) =>
    <button type="button" role="menuitem" disabled={options.disabled} aria-haspopup={options.next ? "menu" : undefined}
      onClick={run} className={cn(item, options.danger && "text-danger")}>
      {icon}<span className="min-w-0 flex-1 truncate">{label}</span>{options.next && <ChevronRight aria-hidden size={14} className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />}
    </button>;

  return (
    <div ref={menu} data-chip-menu-popup role="menu" aria-label={t("accessMapCanvas.chipMenu", { name: bot.name })} onKeyDown={keys}
      className="absolute z-50 flex max-h-[min(360px,calc(100%-16px))] flex-col rounded-xl border border-hairline bg-menu p-1.5 shadow-xl animate-pop-in motion-reduce:animate-none"
      style={{ left, top: Math.max(8, top), width: WIDTH }}>
      {page === "main" ? <>
        <div className="flex min-w-0 flex-col px-2.5 pb-1.5 pt-1">
          <span className="truncate text-[12px] font-semibold text-ink">{bot.name}</span>
          <span className="truncate font-mono text-[11px] text-ink-tertiary">{bot.id}</span>
        </div>
        {variant === "chip" && <>
          {action(<ArrowLeftRight aria-hidden size={15} className="shrink-0 text-ink-secondary" />, t("accessMapCanvas.menu.move"), () => open("move"), { next: true })}
          {action(<Plus aria-hidden size={15} className="shrink-0 text-ink-secondary" />, t("accessMapCanvas.menu.give"), () => open("give"), { next: true })}
          <div role="separator" className="mx-2 my-1 h-px bg-hairline/60" />
          {action(<Trash2 aria-hidden size={15} className="shrink-0" />, t("accessMapCanvas.menu.remove"), () => onAction({ kind: "remove" }), { danger: true })}
        </>}
        {variant === "removed" && action(<Undo2 aria-hidden size={15} className="shrink-0 text-ink-secondary rtl:-scale-x-100" />, t("accessMapCanvas.menu.restore"), () => onAction({ kind: "restore" }))}
        {variant === "band" && <>
          {action(<Plus aria-hidden size={15} className="shrink-0 text-ink-secondary" />, t("accessMapCanvas.menu.giveOrchestrator"), () => open("give"), { next: true })}
          {action(<MoveLeft aria-hidden size={15} className="shrink-0 text-ink-secondary" />, t("accessMapCanvas.menu.earlier"), () => onAction({ kind: "earlier" }), { disabled: bounds?.first })}
          {action(<MoveRight aria-hidden size={15} className="shrink-0 text-ink-secondary" />, t("accessMapCanvas.menu.later"), () => onAction({ kind: "later" }), { disabled: bounds?.last })}
        </>}
      </> : <>
        <button type="button" role="menuitem" onClick={() => open("main")} className={cn(item, "text-[12px] font-semibold text-ink-secondary")}>
          <ChevronLeft aria-hidden size={15} className="shrink-0 rtl:-scale-x-100" />
          <span className="min-w-0 flex-1 truncate">{page === "move" ? t("accessMapCanvas.menu.moveTitle", { name: bot.name }) : t("accessMapCanvas.menu.giveTitle", { name: bot.name })}</span>
        </button>
        {targets.length >= SEARCH_FROM && <input value={filter} onChange={(event) => setFilter(event.target.value)}
          aria-label={t("accessMapCanvas.menu.filter")} placeholder={t("accessMapCanvas.menu.filter")}
          onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); event.stopPropagation(); items(menu.current)[1]?.focus(); } }}
          className="mx-1 my-1 h-8 shrink-0 rounded-lg bg-inset px-2.5 text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus-visible:outline-2 focus-visible:outline-focus" />}
        <div className="min-h-0 overflow-y-auto">
          {shown.map((target) => <button key={target.key} type="button" role="menuitem" data-target-key={target.key} disabled={Boolean(target.unavailable)}
            onClick={() => onAction(page === "move" ? { kind: "move", target: target.target } : { kind: "give", target: target.target })} className={item}>
            <TargetIcon target={target} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{target.label}</span>
              {target.detail && <span className="truncate text-[11px] text-ink-tertiary">{target.detail}</span>}
            </span>
            {target.unavailable && <span className="shrink-0 text-[11px] text-ink-tertiary">{target.unavailable}</span>}
          </button>)}
          {shown.length === 0 && <p className="px-2.5 py-2 text-[12px] text-ink-tertiary">{t("accessMapCanvas.menu.noMatch")}</p>}
        </div>
      </>}
    </div>
  );
}
