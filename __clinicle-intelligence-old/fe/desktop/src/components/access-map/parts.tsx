import { createContext, useContext, type CSSProperties } from "react";
import { ChartColumn, FileText, Layers, Sparkles, Waypoints, Workflow, type LucideIcon } from "lucide-react";
import type { AccessMapBot, RosterWarning } from "../../../../../be/ai/shared/access-map";
import type { BotType, GroupColor } from "../../../../../be/ai/shared/agent-platform";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { MapSelection } from "./contract";
import type { MapChip, Reach } from "./model";

const TYPES: Record<BotType, { icon: LucideIcon; color: GroupColor; label: LocaleKey }> = {
  document: { icon: FileText, color: "blue", label: "botBuilder.type.document" },
  analytics: { icon: ChartColumn, color: "teal", label: "botBuilder.type.analytics" },
  workflow: { icon: Workflow, color: "orange", label: "botBuilder.type.workflow" },
  hybrid: { icon: Layers, color: "purple", label: "botBuilder.type.hybrid" },
  orchestrator: { icon: Waypoints, color: "cyan", label: "botBuilder.type.orchestrator" },
  custom: { icon: Sparkles, color: "pink", label: "botBuilder.type.custom" },
};

export const typeLabel = (bot: AccessMapBot) => t(TYPES[bot.botType ?? "custom"].label);

export function tint(color: GroupColor | null, percent: number): string {
  return color ? `color-mix(in srgb, var(--identity-${color}) ${percent}%, transparent)` : "transparent";
}

export function TypeIcon({ bot, size = 28 }: { bot: AccessMapBot; size?: number }) {
  const { icon: Icon, color } = TYPES[bot.botType ?? "custom"];
  const style: CSSProperties = { width: size, height: size, color: `var(--identity-${color})`, backgroundColor: tint(color, 13) };
  return <span aria-hidden className="flex shrink-0 items-center justify-center rounded-lg" style={style}><Icon size={Math.round(size * 0.52)} /></span>;
}

export function initialsOf(name: string): string {
  const words = name.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  return ((words[0]?.[0] ?? "") + (words.length > 1 ? words.at(-1)![0] : words[0]?.[1] ?? "")).toUpperCase() || "?";
}

const WARNINGS: Record<RosterWarning, LocaleKey> = {
  knowledgeOff: "accessMapCanvas.warning.knowledgeOff",
  noSpaces: "accessMapCanvas.warning.noSpaces",
  noDocuments: "accessMapCanvas.warning.noDocuments",
};

export const warningText = (warnings: readonly RosterWarning[]) =>
  warnings.length ? warnings.map((warning) => t(WARNINGS[warning])).join(" · ") : t("accessMapCanvas.warning.unreachable");

export type MenuSubject =
  | { kind: "chip"; chip: MapChip; zoneKey: string }
  | { kind: "band"; botId: string };

export interface CanvasState {
  canEdit: boolean;
  selection: MapSelection;
  hovered: string | null;
  reach: Reach | null;
  moving: string | null;
  dropKey: string | null;
  select(selection: MapSelection): void;
  hover(botId: string | null): void;
  openMenu(subject: MenuSubject, anchor: HTMLElement): void;
  removeChip(chip: MapChip, zoneKey: string): void;
}

export const CanvasContext = createContext<CanvasState | null>(null);

export function useCanvas(): CanvasState {
  const state = useContext(CanvasContext);
  if (!state) throw new Error("useCanvas outside AccessMapCanvas");
  return state;
}

export const movingId = (zoneKey: string, botId: string) => `${zoneKey} ${botId}`;

export const focusRing = "outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus";
