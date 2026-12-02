import { cn } from "@/lib/cn";
import governedUrl from "./assets/clinicle-infographic-governed.svg";
import howWorkMovesUrl from "./assets/clinicle-infographic-how-work-moves.svg";
import pillarsUrl from "./assets/clinicle-infographic-pillars.svg";
import { brandCopy, type BrandCopyKey } from "./copy";

export type InfographicName = "pillars" | "how-work-moves" | "governed";

const INFOGRAPHICS: Record<InfographicName, { src: string; title: BrandCopyKey; desc: BrandCopyKey }> = {
  pillars: { src: pillarsUrl, title: "brand.infographic.pillars.title", desc: "brand.infographic.pillars.desc" },
  "how-work-moves": { src: howWorkMovesUrl, title: "brand.infographic.howWorkMoves.title", desc: "brand.infographic.howWorkMoves.desc" },
  governed: { src: governedUrl, title: "brand.infographic.governed.title", desc: "brand.infographic.governed.desc" },
};

export function infographicAlt(name: InfographicName): string {
  const entry = INFOGRAPHICS[name];
  return `${brandCopy(entry.title)}. ${brandCopy(entry.desc)}`;
}

/** One of the three Clinicle explainers (1200 by 675, animated inside the SVG, still under reduced motion). */
export function ClinicleInfographic({ name, caption = false, className }: { name: InfographicName; caption?: boolean; className?: string }) {
  const entry = INFOGRAPHICS[name];
  const image = <img src={entry.src} alt={infographicAlt(name)} width={1200} height={675} loading="lazy" draggable={false} data-clinicle-infographic={name}
    className="h-auto w-full select-none" />;
  if (!caption) return <div className={cn("overflow-hidden rounded-2xl", className)}>{image}</div>;
  return (
    <figure className={cn("overflow-hidden rounded-2xl border border-hairline/40 bg-panel", className)}>
      {image}
      <figcaption className="border-t border-hairline/30 px-4 py-3 text-[13px] text-ink-secondary">{brandCopy(entry.title)}</figcaption>
    </figure>
  );
}
