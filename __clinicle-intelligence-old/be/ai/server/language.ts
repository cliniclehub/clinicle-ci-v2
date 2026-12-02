const ALIASES: Record<string, string> = { pt: "pt-br", "zh-hant": "zh-tw", "zh-hk": "zh-tw", "zh-mo": "zh-tw" };

/** The entry for the language set in Settings, else for its parent ("pt-br" → "pt"), else English. */
export function byLanguage<T>(table: { en: T } & Partial<Record<string, T>>, language: string | undefined): T {
  let candidate = language?.trim().toLowerCase() || "en";
  while (candidate) {
    const entry = table[ALIASES[candidate] ?? candidate];
    if (entry !== undefined) return entry;
    const separator = candidate.lastIndexOf("-");
    if (separator < 0) break;
    candidate = candidate.slice(0, separator);
  }
  return table.en;
}

/** The locale dates and times are formatted in: the language set in Settings, else US English. Arabic always writes
 * digits 0-9 and Gregorian dates, whatever its region would pick, because a stored line is read by everyone. */
export function intlLocale(language: string | undefined): string {
  try {
    const canonical = Intl.getCanonicalLocales(language?.trim() || "en-US")[0] ?? "en-US";
    return new Intl.Locale(canonical).language === "ar"
      ? new Intl.Locale(canonical, { numberingSystem: "latn", calendar: "gregory" }).toString()
      : canonical;
  } catch {
    return "en-US";
  }
}
