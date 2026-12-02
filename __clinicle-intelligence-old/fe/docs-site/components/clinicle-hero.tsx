const INFOGRAPHICS = {
  pillars: {
    title: 'Three pillars, one platform',
    desc: 'Patients, providers and payers orbit one core: the agentic operating system for care networks.',
  },
  'how-work-moves': {
    title: 'How work is moving',
    desc: 'Agents do the work, people review it, actions carry it out, and insights show what changed.',
  },
  governed: {
    title: 'Every action is governed',
    desc: 'A proposal passes a governance check and a human approval, then the audit ledger seals it as a chain of linked entries.',
  },
} as const;

type InfographicName = keyof typeof INFOGRAPHICS;

/** The animated Clinicle orbit hero (its motion lives in the SVG and stops under reduced motion). */
export function ClinicleHero() {
  return (
    <figure className="not-prose my-6 overflow-hidden rounded-2xl border border-fd-border bg-[radial-gradient(120%_90%_at_50%_0%,#f4fafe,#ebf5ff)]">
      <img
        src="/hero/clinicle-hero-orbit.svg"
        alt="Patients, providers and payers orbit one living core while agents, reviews, insights and an audit chain move around it."
        width={1280}
        height={720}
        className="block h-auto w-full"
      />
    </figure>
  );
}

export function ClinicleInfographic({ name }: { name: InfographicName }) {
  const { title, desc } = INFOGRAPHICS[name];
  return (
    <figure className="not-prose my-6 overflow-hidden rounded-2xl border border-fd-border bg-[#f4fafe]">
      <img src={`/infographics/clinicle-infographic-${name}.svg`} alt={`${title}. ${desc}`} width={1200} height={675} loading="lazy" className="block h-auto w-full" />
      <figcaption className="border-t border-fd-border px-4 py-2.5 text-sm text-fd-muted-foreground">{title}</figcaption>
    </figure>
  );
}
