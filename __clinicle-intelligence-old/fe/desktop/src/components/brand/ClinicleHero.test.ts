import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { loadLocale, setLocale } from "@/lib/i18n";
import ar from "@/locales/ar.json";
import en from "@/locales/en.json";

import { ClinicleHero, ClinicleOrbit, connector, HERO_CARDS, HERO_HEIGHT, HERO_WIDTH } from "./ClinicleHero";

const css = readFileSync(new URL("./clinicle-hero.css", import.meta.url), "utf8");

function keyframeBodies(source: string): string[] {
  return [...source.matchAll(/@keyframes [\w-]+\s*\{/g)].map((match) => {
    const start = match.index! + match[0].length;
    let depth = 1;
    let at = start;
    for (; at < source.length && depth > 0; at++) {
      if (source[at] === "{") depth++;
      else if (source[at] === "}") depth--;
    }
    return source.slice(start, at - 1);
  });
}

describe("ClinicleHero", () => {
  afterEach(() => setLocale("en"));

  it("is one labelled picture: its title and description are read, the orbit and the cards are not", () => {
    const html = renderToStaticMarkup(createElement(ClinicleHero));
    const labelled = /role="img" aria-labelledby="([^"]+) ([^"]+)"/.exec(html);
    expect(labelled).not.toBeNull();
    expect(html).toContain(`id="${labelled![1]}" class="sr-only">${en["brand.hero.title"]}`);
    expect(html).toContain(`id="${labelled![2]}" class="sr-only">${en["brand.hero.desc"]}`);
    expect(html).toMatch(/<img src="[^"]*clinicle-hero-orbit-compact\.svg[^"]*" alt=""/);
    expect(html.match(/cl-hero-card/g)).toHaveLength(HERO_CARDS.length);
  });

  it("under Arabic its title and description read from the Arabic pack", async () => {
    await loadLocale("ar");
    const html = renderToStaticMarkup(createElement(ClinicleHero));
    for (const key of ["brand.hero.title", "brand.hero.desc"] as const) {
      expect((ar as Record<string, string>)[key], key).toMatch(/[\u0600-\u06FF]/);
      expect(html).toContain(`class="sr-only">${(ar as Record<string, string>)[key]}<`);
    }
  });

  it("links every card to the core without drawing over either, inside the picture's frame", () => {
    for (const card of HERO_CARDS) {
      const line = connector(card);
      const core = Math.hypot(line.x1 - HERO_WIDTH / 2, line.y1 - HERO_HEIGHT / 2);
      expect(core).toBeCloseTo(92, 0);
      expect(Math.hypot(card.x - line.x2, card.y - line.y2)).toBeCloseTo(34, 0);
      expect(card.x).toBeGreaterThan(0); expect(card.x).toBeLessThan(HERO_WIDTH);
      expect(card.y).toBeGreaterThan(0); expect(card.y).toBeLessThan(HERO_HEIGHT);
    }
  });

  it("moves only transform and opacity, and stands still under reduced motion", () => {
    const keyframes = keyframeBodies(css);
    expect(keyframes.length).toBe(5);
    for (const body of keyframes) {
      const properties = [...body.matchAll(/([a-z-]+)\s*:/g)].map((match) => match[1]);
      expect(properties.every((property) => property === "transform" || property === "opacity")).toBe(true);
    }
    const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*)\}\s*$/.exec(css)?.[1] ?? "";
    for (const name of ["cl-float", "cl-lit", "cl-travel", "cl-scan", "cl-spin"]) expect(reduced).toContain(`.${name}`);
    expect(reduced).toContain("animation: none");
  });

  it("the orbit alone is decorative unless it is given a label", () => {
    expect(renderToStaticMarkup(createElement(ClinicleOrbit, { size: 260 }))).toMatch(/alt="" aria-hidden="true"/);
    const labelled = renderToStaticMarkup(createElement(ClinicleOrbit, { size: 260, label: "Clinicle" }));
    expect(labelled).toContain('alt="Clinicle"');
    expect(labelled).not.toContain("aria-hidden");
    expect(labelled).toContain('height="200"');
  });
});
