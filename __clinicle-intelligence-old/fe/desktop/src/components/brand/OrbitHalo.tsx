import type { CSSProperties, ReactNode } from "react";

import { cn } from "@/lib/cn";
import "./clinicle-hero.css";

const TILT = "translate(50 50) rotate(-14) scale(1 .41)";
const UNSQUASH = "scale(1 2.44)";
const DOTS = [
  { r: 2.6, fill: "#4DB8F0", ring: 46, turn: "26s", delay: "-4s" },
  { r: 3.4, fill: "#2E9FDC", ring: 46, turn: "26s", delay: "-15s" },
  { r: 2.4, fill: "#5EDEC8", ring: 38, turn: "19s", delay: "-9s" },
] as const;

/** The Clinicle orbit drawn around whatever it holds (a bot's picture on a welcome surface); it takes no layout space
 * and no click, and stands still under reduced motion. */
export function OrbitHalo({ children, spread = 1.8, className }: { children: ReactNode; spread?: number; className?: string }) {
  const inset = `${-((spread - 1) / 2) * 100}%`;
  return (
    <span className={cn("cl-brand relative inline-flex", className)}>
      <svg aria-hidden="true" data-orbit-halo="" viewBox="0 0 100 100" fill="none" className="pointer-events-none absolute overflow-visible" style={{ inset }}>
        <circle cx="50" cy="50" r="30" fill="#4DB8F0" opacity=".10" />
        <g transform={TILT}>
          <circle r="46" stroke="#7ECEF5" strokeWidth="1.2" strokeDasharray="1 3" opacity=".75" vectorEffect="non-scaling-stroke" />
          <circle r="38" stroke="#5EDEC8" strokeWidth="1" strokeDasharray="2 3" opacity=".6" vectorEffect="non-scaling-stroke" />
          {DOTS.map((dot) => (
            <g key={dot.fill} className="cl-orbit" style={{ "--cl-t": dot.turn, "--cl-d": dot.delay } as CSSProperties}>
              <g transform={`translate(${dot.ring} 0)`}>
                <g className="cl-spin cl-spin-reverse"><g transform={UNSQUASH}><circle r={dot.r} fill={dot.fill} /></g></g>
              </g>
            </g>
          ))}
        </g>
      </svg>
      <span className="relative">{children}</span>
    </span>
  );
}
