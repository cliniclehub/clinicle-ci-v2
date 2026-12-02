import { useId, type CSSProperties } from "react";
import { CalendarCheck, FileText, HeartPulse, MessageSquareText, Microscope, Stethoscope, type LucideIcon } from "lucide-react";

import { cn } from "@/lib/cn";
import orbitUrl from "./assets/clinicle-hero-orbit-compact.svg";
import { brandCopy } from "./copy";
import "./clinicle-hero.css";

/** The orbit picture's own frame (its viewBox is 780 by 600); every overlay below is placed in it. */
export const HERO_WIDTH = 780;
export const HERO_HEIGHT = 600;
const CORE = { x: 390, y: 300 };
const CORE_GAP = 92;
const CARD_GAP = 34;

export interface HeroCard { id: string; Icon: LucideIcon; x: number; y: number; tint: "sky" | "mint" }

export const HERO_CARDS: readonly HeroCard[] = [
  { id: "care", Icon: Stethoscope, x: 128, y: 120, tint: "sky" },
  { id: "vitals", Icon: HeartPulse, x: 650, y: 104, tint: "mint" },
  { id: "schedule", Icon: CalendarCheck, x: 712, y: 352, tint: "sky" },
  { id: "lab", Icon: Microscope, x: 70, y: 392, tint: "mint" },
  { id: "documents", Icon: FileText, x: 236, y: 530, tint: "sky" },
  { id: "messages", Icon: MessageSquareText, x: 556, y: 530, tint: "mint" },
];

/** A dotted link from just outside the core's disc to just short of a card, so neither is drawn over. */
export function connector(card: Pick<HeroCard, "x" | "y">): { x1: number; y1: number; x2: number; y2: number } {
  const dx = card.x - CORE.x;
  const dy = card.y - CORE.y;
  const length = Math.hypot(dx, dy) || 1;
  const ux = dx / length;
  const uy = dy / length;
  const round = (value: number) => Math.round(value * 10) / 10;
  return { x1: round(CORE.x + ux * CORE_GAP), y1: round(CORE.y + uy * CORE_GAP), x2: round(card.x - ux * CARD_GAP), y2: round(card.y - uy * CARD_GAP) };
}

const ECG_LEFT = "M0 300 H120 l10 -6 l8 6 h14 l8 -46 l10 78 l9 -44 l7 12 h20 l8 -10 l8 10 H296";
const ECG_RIGHT = "M484 300 H520 l8 -10 l8 10 h14 l8 -40 l10 70 l9 -42 l7 12 h22 l9 -6 l7 6 H780";

function Connectors({ maskId }: { maskId: string }) {
  return (
    <svg aria-hidden="true" viewBox={`0 0 ${HERO_WIDTH} ${HERO_HEIGHT}`} className="absolute inset-0 size-full overflow-visible" fill="none">
      <defs>
        <linearGradient id={`${maskId}-scan`} x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stopColor="#fff" stopOpacity="0" />
          <stop offset=".5" stopColor="#fff" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width={HERO_WIDTH} height={HERO_HEIGHT}>
          <rect className="cl-scan" x="0" y="200" width="220" height="200" fill={`url(#${maskId}-scan)`} />
        </mask>
      </defs>
      {HERO_CARDS.map((card, index) => {
        const line = connector(card);
        const travel = { "--cl-dx": `${line.x2 - line.x1}px`, "--cl-dy": `${line.y2 - line.y1}px`, "--cl-t": `${3.2 + index * 0.35}s`, "--cl-d": `${-index * 0.9}s` } as CSSProperties;
        return (
          <g key={card.id}>
            <line {...line} stroke="#7ECEF5" strokeOpacity=".5" strokeWidth="1.4" strokeDasharray="1.5 6" strokeLinecap="round" className="cl-lit" style={{ "--cl-d": `${-index * 0.8}s` } as CSSProperties} />
            <circle cx={line.x1} cy={line.y1} r="2.6" fill={card.tint === "mint" ? "#5EDEC8" : "#7ECEF5"} className="cl-travel" style={travel} />
          </g>
        );
      })}
      <g strokeLinecap="round" strokeLinejoin="round">
        <path d={ECG_LEFT} stroke="#5EDEC8" strokeOpacity=".35" strokeWidth="1.6" />
        <path d={ECG_RIGHT} stroke="#5EDEC8" strokeOpacity=".35" strokeWidth="1.6" />
        <g mask={`url(#${maskId})`}>
          <path d={ECG_LEFT} stroke="#A6ECDD" strokeWidth="2.4" />
          <path d={ECG_RIGHT} stroke="#A6ECDD" strokeWidth="2.4" />
        </g>
      </g>
    </svg>
  );
}

function Card({ card, index }: { card: HeroCard; index: number }) {
  const { Icon } = card;
  return (
    <span className="absolute -translate-x-1/2 -translate-y-1/2" style={{ left: `${(card.x / HERO_WIDTH) * 100}%`, top: `${(card.y / HERO_HEIGHT) * 100}%` }}>
      <span className="cl-float cl-hero-card flex size-10 items-center justify-center rounded-xl lg:size-12 lg:rounded-2xl"
        style={{ "--cl-t": `${6 + (index % 3)}s`, "--cl-d": `${-index * 1.1}s` } as CSSProperties}>
        <Icon className={cn("size-[18px] lg:size-[22px]", card.tint === "mint" ? "text-[#5EDEC8]" : "text-[#7ECEF5]")} strokeWidth={1.75} />
      </span>
    </span>
  );
}

/** The animated Clinicle orbit with its six glass work cards and a pulse line through the core, for a dark brand panel.
 * All motion is transform and opacity, and stops under prefers-reduced-motion. */
export function ClinicleHero({ className }: { className?: string }) {
  const id = useId();
  const titleId = `${id}-title`;
  const descId = `${id}-desc`;
  return (
    <div role="img" aria-labelledby={`${titleId} ${descId}`} data-clinicle-hero="" className={cn("cl-brand relative aspect-[780/600] w-full", className)}>
      <span id={titleId} className="sr-only">{brandCopy("brand.hero.title")}</span>
      <span id={descId} className="sr-only">{brandCopy("brand.hero.desc")}</span>
      <img src={orbitUrl} alt="" draggable={false} className="absolute inset-0 size-full select-none" />
      <Connectors maskId={`${id.replace(/:/g, "")}-ecg`} />
      {HERO_CARDS.map((card, index) => <Card key={card.id} card={card} index={index} />)}
    </div>
  );
}

/** The orbit alone, for a light surface that introduces the app; decorative unless given a label. */
export function ClinicleOrbit({ size, label, className }: { size: number; label?: string; className?: string }) {
  return (
    <img src={orbitUrl} width={size} height={Math.round((size * HERO_HEIGHT) / HERO_WIDTH)} alt={label ?? ""} aria-hidden={label ? undefined : true}
      draggable={false} data-clinicle-orbit="" className={cn("pointer-events-none select-none", className)} />
  );
}
