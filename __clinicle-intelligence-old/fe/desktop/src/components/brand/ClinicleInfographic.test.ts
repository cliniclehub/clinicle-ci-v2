import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";

import { loadLocale, setLocale } from "@/lib/i18n";
import ar from "@/locales/ar.json";
import en from "@/locales/en.json";

import { ClinicleInfographic, infographicAlt, type InfographicName } from "./ClinicleInfographic";
import { ClinicleLockup } from "./ClinicleMark";
import { BRAND_COPY_KEYS, brandCopy } from "./copy";

afterEach(() => setLocale("en"));

const NAMES: InfographicName[] = ["pillars", "how-work-moves", "governed"];

it("each infographic is its own SVG, described in words a screen reader reads", () => {
  for (const name of NAMES) {
    const html = renderToStaticMarkup(createElement(ClinicleInfographic, { name }));
    expect(html).toMatch(new RegExp(`src="[^"]*clinicle-infographic-${name}\\.svg`));
    expect(html).toContain(`data-clinicle-infographic="${name}"`);
    expect(infographicAlt(name).length).toBeGreaterThan(40);
    expect(html).not.toContain("<figcaption");
  }
  expect(infographicAlt("governed")).toBe(`${en["brand.infographic.governed.title"]}. ${en["brand.infographic.governed.desc"]}`);
});

it("a captioned infographic names itself under the picture", () => {
  const html = renderToStaticMarkup(createElement(ClinicleInfographic, { name: "pillars", caption: true }));
  expect(html).toContain(`<figcaption class="border-t border-hairline/30 px-4 py-3 text-[13px] text-ink-secondary">${en["brand.infographic.pillars.title"]}</figcaption>`);
});

it("brand copy is in en.json, every key of it, and reads its English there", () => {
  expect(BRAND_COPY_KEYS.filter((key) => !Object.hasOwn(en, key))).toEqual([]);
  expect(brandCopy("pair.secureSignIn")).toBe("Secure sign-in");
  expect(BRAND_COPY_KEYS.map((key) => en[key]).some((text) => /organis|—/i.test(text))).toBe(false);
});

it("under Arabic brand copy and the infographics' words read from the Arabic pack", async () => {
  await loadLocale("ar");
  const arabic = ar as Record<string, string>;
  for (const key of BRAND_COPY_KEYS) {
    expect(arabic[key], key).toMatch(/[\u0600-\u06FF]/);
    expect(brandCopy(key)).toBe(arabic[key]);
  }
  expect(infographicAlt("governed")).toBe(`${arabic["brand.infographic.governed.title"]}. ${arabic["brand.infographic.governed.desc"]}`);
  expect(renderToStaticMarkup(createElement(ClinicleInfographic, { name: "pillars", caption: true }))).toContain(`${arabic["brand.infographic.pillars.title"]}</figcaption>`);
});

it("the lockup reads as the product's name, with the mark's three dots never joined", () => {
  const html = renderToStaticMarkup(createElement(ClinicleLockup));
  expect(html).toContain('role="img"');
  expect(html).toMatch(/aria-label="[^"]+"/);
  expect(html.match(/<circle /g)).toHaveLength(3);
  expect(html).not.toMatch(/<(path|line|polyline)/);
});
