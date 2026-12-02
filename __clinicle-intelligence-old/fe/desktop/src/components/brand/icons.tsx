import type { ReactNode } from "react";

/** A few Clinicle Motion System icons (24px grid): the main shape takes currentColor, the accent is mint unless --cl-accent says otherwise. */
const ICONS = {
  "review-queue": {
    shape: <><path d="M4 13l2.2-6.6A2 2 0 0 1 8.1 5h7.8a2 2 0 0 1 1.9 1.4L20 13" /><path d="M4 13v4.5A1.5 1.5 0 0 0 5.5 19h13a1.5 1.5 0 0 0 1.5-1.5V13h-4.5l-1 2h-5l-1-2z" /></>,
    accent: <path d="M9.5 9.5l2 2 3.5-3.8" />,
  },
  organization: {
    shape: <><rect x="5" y="4" width="10" height="16" rx="2" /><path d="M15 9h3a1 1 0 0 1 1 1v10h-4M8.5 8h3M8.5 12h3" /></>,
    accent: <path d="M8.5 20v-3h3v3" />,
  },
  "audit-chain": {
    shape: <><rect x="2.5" y="7" width="8.5" height="10" rx="3" /><rect x="13" y="7" width="8.5" height="10" rx="3" /><path d="M5.2 12.2l1.5 1.5 2.3-3M15.7 12.2l1.5 1.5 2.3-3" /></>,
    accent: <path d="M11 12h2" strokeWidth="2.4" />,
  },
} satisfies Record<string, { shape: ReactNode; accent: ReactNode }>;

export type ClinicleIconName = keyof typeof ICONS;

export function ClinicleIcon({ name, className }: { name: ClinicleIconName; className?: string }) {
  const icon = ICONS[name];
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={className}>
      {icon.shape}
      <g style={{ stroke: "var(--cl-accent, #5EDEC8)" }}>{icon.accent}</g>
    </svg>
  );
}
