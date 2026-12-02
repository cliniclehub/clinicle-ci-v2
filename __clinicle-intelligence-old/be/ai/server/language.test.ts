import { expect, it } from "vitest";

import { clockTime } from "./host/brief-cards.ts";
import { byLanguage, intlLocale } from "./language.ts";

it("picks the pack the app would: exact, alias, parent, else English", () => {
  const table = { en: "en", fr: "fr", "pt-br": "pt-br", "zh-tw": "zh-tw" };
  expect([" PT-BR ", "pt", "pt-PT", "zh-HK", "zh-Hant-TW", "fr-CA", "xx", undefined, ""].map((language) => byLanguage(table, language)))
    .toEqual(["pt-br", "pt-br", "pt-br", "zh-tw", "zh-tw", "fr", "en", "en", "en"]);
  expect(["ar", "ar-SA", "AR-eg", "ar-001"].map((language) => byLanguage({ en: "en", ar: "ar" }, language))).toEqual(["ar", "ar", "ar", "ar"]);
});

it("formats in the language set, and in US English when none or a bad one is set", () => {
  expect([intlLocale("pt-br"), intlLocale(undefined), intlLocale("not a locale!")]).toEqual(["pt-BR", "en-US", "en-US"]);
});

it("writes Arabic dates with digits 0-9 and Gregorian months, whatever the region would pick, since everyone reads a stored line", () => {
  expect([intlLocale("ar"), intlLocale("ar-SA"), intlLocale("ar-EG"), intlLocale("ar-SA-u-nu-arab-ca-islamic")])
    .toEqual(["ar-u-ca-gregory-nu-latn", "ar-SA-u-ca-gregory-nu-latn", "ar-EG-u-ca-gregory-nu-latn", "ar-SA-u-ca-gregory-nu-latn"]);
  expect([intlLocale("de"), intlLocale("en-GB"), intlLocale("zh-tw")]).toEqual(["de", "en-GB", "zh-TW"]);
  const monday = Date.UTC(2026, 10, 16, 9, 5);
  const date = new Date(monday).toLocaleDateString(intlLocale("ar-SA"), { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
  expect(date).toContain("16");
  expect(date).toContain("نوفمبر");
  expect(clockTime(monday, "UTC", "ar-EG")).toMatch(/^9:05\s/);
});


it("returns a present-but-falsy value instead of falling back to English", () => {
  expect(byLanguage({ en: true, fr: false }, "fr")).toBe(false);
  expect(byLanguage({ en: "E", fr: "" }, "fr")).toBe("");
  expect(byLanguage({ en: 1, fr: 0 }, "FR")).toBe(0);
});
