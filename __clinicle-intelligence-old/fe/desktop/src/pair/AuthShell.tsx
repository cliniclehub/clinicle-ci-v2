import type { CSSProperties, ReactNode } from "react";

import { ClinicleHero, ClinicleOrbit } from "../components/brand/ClinicleHero";
import { ClinicleLockup } from "../components/brand/ClinicleMark";
import { brandCopy, type BrandCopyKey } from "../components/brand/copy";
import { ClinicleIcon, type ClinicleIconName } from "../components/brand/icons";
import { brand, brandStatus } from "../lib/brand";

export const authInput = "mt-1.5 h-11 w-full rounded-xl border border-hairline/50 bg-panel/80 px-3.5 text-[14px] text-ink outline-none transition-[border-color,box-shadow] placeholder:text-ink-tertiary focus:border-accent-border focus-visible:ring-4 focus-visible:ring-accent/15";
export const authButton = "mt-6 h-11 w-full rounded-xl bg-accent bg-[linear-gradient(100deg,var(--color-accent),var(--cl-button-end,var(--color-accent)))] px-4 text-[14px] font-semibold text-accent-ink shadow-[0_10px_24px_-12px_var(--color-accent)] transition-[opacity,transform] hover:opacity-95 active:translate-y-px motion-reduce:transition-none motion-reduce:active:translate-y-0 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-accent/25 disabled:cursor-not-allowed disabled:opacity-50 disabled:shadow-none";
export const authLabel = "mt-5 block text-[12px] font-medium text-ink-secondary";

const STEPS: ReadonlyArray<{ icon: ClinicleIconName; title: BrandCopyKey; hint: BrandCopyKey }> = [
  { icon: "review-queue", title: "pair.hero.step.approval", hint: "pair.hero.step.approvalHint" },
  { icon: "organization", title: "pair.hero.step.scoped", hint: "pair.hero.step.scopedHint" },
  { icon: "audit-chain", title: "pair.hero.step.audit", hint: "pair.hero.step.auditHint" },
];

/** A white-label accent keeps its own colour; the default skin's button runs from the accent toward mint. */
function buttonEnd(): CSSProperties | undefined {
  return brand().accent ? undefined : ({ "--cl-button-end": "color-mix(in srgb, #5EDEC8 38%, var(--color-accent))" } as CSSProperties);
}

function Steps() {
  return (
    <ol className="mt-8 hidden gap-3 md:grid md:grid-cols-3">
      {STEPS.map((step, index) => (
        <li key={step.icon} className="rounded-2xl border border-white/10 bg-white/[0.04] p-3.5 backdrop-blur-sm xl:p-4">
          <span className="flex items-center justify-between">
            <span className="flex size-9 items-center justify-center rounded-xl bg-[#4DB8F0]/12 text-[#7ECEF5] ring-1 ring-[#7ECEF5]/20">
              <ClinicleIcon name={step.icon} className="size-[18px]" />
            </span>
            <span className="cl-mono text-[10px] font-semibold text-[#A6ECDD]/70">{String(index + 1).padStart(2, "0")}</span>
          </span>
          <span className="mt-3 block text-[13px] font-semibold leading-tight text-white xl:text-[14px]">{brandCopy(step.title)}</span>
          <span className="mt-1 hidden text-[12px] leading-snug text-[#BFE3F5]/70 lg:block">{brandCopy(step.hint)}</span>
        </li>
      ))}
    </ol>
  );
}

function BrandPanel() {
  // A white-label brand file's own tagline wins; the built-in one is read from the language pack.
  const tagline = (brandStatus().source === "file" && brand().tagline) || brandCopy("pair.hero.tagline");
  return (
    <aside className="cl-panel relative isolate flex flex-col overflow-hidden px-5 pb-8 pt-6 md:min-h-screen md:px-10 md:py-9 xl:px-14 xl:py-11">
      <div aria-hidden="true" className="cl-grid pointer-events-none absolute inset-0 -z-10" />
      <ClinicleOrbit size={240} className="absolute -inset-e-28 -top-8 -z-10 opacity-50 md:hidden" />
      <ClinicleLockup tone="dark" />
      <div className="hidden flex-1 items-center justify-center py-6 md:flex">
        <ClinicleHero className="max-w-[640px]" />
      </div>
      <div className="mt-8 md:mt-0">
        <p className="cl-mono text-[11px] font-semibold text-[#5EDEC8]">{tagline}</p>
        <p className="cl-display mt-3 max-w-[560px] text-[28px] leading-[1.1] text-white md:text-[36px] xl:text-[44px]">
          {brandCopy("pair.hero.headline")}<br />
          <span className="cl-gradient-text">{brandCopy("pair.hero.headlineAccent")}</span>
        </p>
        <Steps />
      </div>
    </aside>
  );
}

/** The sign-in surface: the Clinicle brand panel beside a glass sign-in card on wide screens, above it on narrow ones. */
export function AuthShell({ children, banner, corner }: { children: ReactNode; banner?: ReactNode; corner?: ReactNode }) {
  return (
    <main className="cl-brand grid min-h-screen bg-app text-ink md:grid-cols-2 xl:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]" style={buttonEnd()}>
      <BrandPanel />
      <section className="cl-frost relative flex items-start justify-center px-4 pb-12 pt-8 md:items-center md:px-8 md:py-12">
        {corner ? <div className="absolute inset-s-3 top-3 max-w-[280px]">{corner}</div> : null}
        <div className="cl-glass-card w-full max-w-[420px] rounded-[24px] px-6 py-8 sm:px-9 sm:py-10">
          <p className="cl-mono mb-3 text-[11px] font-semibold text-accent-text">{brandCopy("pair.secureSignIn")}</p>
          {banner}
          {children}
        </div>
      </section>
    </main>
  );
}
