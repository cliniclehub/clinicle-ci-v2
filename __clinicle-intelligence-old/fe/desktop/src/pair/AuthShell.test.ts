import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";

import { applyBrand, DEFAULT_BRAND } from "@/lib/brand";
import { loadLocale, setLocale } from "@/lib/i18n";
import ar from "@/locales/ar.json";
import en from "@/locales/en.json";
import { BRAND_COPY_KEYS } from "../components/brand/copy";
import { AuthShell } from "./AuthShell";

afterEach(() => setLocale("en"));

const render = (props: { banner?: string; corner?: string } = {}) => renderToStaticMarkup(createElement(AuthShell, {
  banner: props.banner ? createElement("p", { "data-banner": "" }, props.banner) : undefined,
  corner: props.corner ? createElement("span", { "data-corner": "" }, props.corner) : undefined,
  children: createElement("h1", null, "Sign in"),
}));

it("puts the brand panel, with its hero, headline and three steps, beside the sign-in card", () => {
  const html = render();
  expect(html).toContain("data-clinicle-hero");
  expect(html).toContain(en["pair.hero.tagline"]);
  expect(html).toContain(en["pair.hero.headline"].replace("'", "&#x27;"));
  expect(html).toContain(en["pair.hero.headlineAccent"]);
  for (const key of ["pair.hero.step.approval", "pair.hero.step.scoped", "pair.hero.step.audit"] as const) expect(html).toContain(en[key]);
  expect(html.indexOf("<aside")).toBeLessThan(html.indexOf(en["pair.secureSignIn"]));
  expect(html.match(/<h1/g), "the page's one heading is the card's").toHaveLength(1);
});

it("the card leads with its eyebrow, then the banner, then the form; the corner sits outside the card", () => {
  const html = render({ banner: "Not encrypted", corner: "Switcher" });
  const eyebrow = html.indexOf(en["pair.secureSignIn"]);
  expect(eyebrow).toBeLessThan(html.indexOf("data-banner"));
  expect(html.indexOf("data-banner")).toBeLessThan(html.indexOf("<h1"));
  expect(html.indexOf("data-corner")).toBeLessThan(html.indexOf("cl-glass-card"));
});

it("without a corner there is no empty corner box", () => {
  expect(render()).not.toContain("absolute inset-s-3 top-3");
});

it("under Arabic the brand panel and the card's eyebrow read from the Arabic pack", async () => {
  await loadLocale("ar");
  const html = render();
  for (const key of BRAND_COPY_KEYS.filter((key) => key.startsWith("pair."))) {
    const arabic = (ar as Record<string, string>)[key];
    expect(arabic, key).toMatch(/[\u0600-\u06FF]/);
    expect(html, key).toContain(arabic!.replace("'", "&#x27;"));
  }
});

it("shows a white-label brand file's own tagline in every language", async () => {
  await loadLocale("ar");
  applyBrand({ brand: { name: "Acme Care", tagline: "Care that keeps up." }, source: "file", file: "/data/brand.json" });
  try {
    expect(render()).toContain("Care that keeps up.");
  } finally {
    applyBrand({ brand: DEFAULT_BRAND, source: "default", file: "" });
  }
});
