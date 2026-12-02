import { brand, brandStatus, productName } from "@/lib/brand";
import { cn } from "@/lib/cn";
import "./clinicle-hero.css";

/** Patients, providers and payers: three dots in an upward arc, never joined by a line. */
export function ClinicleMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="6 26 88 50" className={cn("h-7 w-auto", className)} fill="none">
      <circle cx="20" cy="62" r="9" fill="#4DB8F0" />
      <circle cx="50" cy="44" r="13" fill="#2E9FDC" />
      <circle cx="80" cy="56" r="8" fill="#5EDEC8" />
    </svg>
  );
}

/** The logo a person reads: a white-label brand's own logo and name, else the Clinicle mark and wordmark. */
export function ClinicleLockup({ tone = "light", className }: { tone?: "light" | "dark"; className?: string }) {
  const name = productName();
  const logo = brand().logo;
  if (brandStatus().source === "file") {
    return (
      <span className={cn("flex items-center gap-2.5", className)}>
        {logo ? <img src={logo} alt="" className="h-8 w-8 rounded-lg object-contain" /> : <ClinicleMark />}
        <span className="text-[18px] font-semibold tracking-tight">{name}</span>
      </span>
    );
  }
  const [first, ...rest] = name.split(" ");
  const suffix = rest.join(" ");
  return (
    <span className={cn("cl-brand flex items-center gap-2.5", className)} aria-label={name} role="img">
      <ClinicleMark />
      <span aria-hidden="true" className="flex items-baseline gap-2">
        {first === "Clinicle" ? (
          <span className="cl-display text-[22px] leading-none">
            <span className={tone === "dark" ? "text-[#7ECEF5]" : "text-[#2E9FDC]"}>Clinic</span>
            <span className="text-[#5EDEC8]">le</span>
          </span>
        ) : <span className="cl-display text-[22px] leading-none">{first}</span>}
        {suffix ? <span className={cn("cl-mono text-[10px] font-semibold", tone === "dark" ? "text-[#A6ECDD]/80" : "text-[#6FA8C9]")}>{suffix}</span> : null}
      </span>
    </span>
  );
}
