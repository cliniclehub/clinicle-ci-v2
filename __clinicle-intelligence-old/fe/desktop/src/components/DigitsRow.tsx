import { activeLocale, type Digits, t } from "@/lib/i18n";
import { setDigitsChoice, useDigitsChoice } from "@/lib/language-preference";
import { SettingRow } from "./SettingsPrimitives";
import { Select } from "./Select";

// Shown only while Arabic is, the one language whose digits it changes: its keys exist in en.json and ar.json only, and
// it sits outside the files settings-words.test.ts scans.
export function DigitsRow({ simple = false }: { simple?: boolean }) {
  const digits = useDigitsChoice();
  if (activeLocale() !== "ar") return null;
  return (
    <SettingRow title={t("settings.digits.title")} subtitle={t("settings.digits.subtitle")}>
      <Select size="sm" variant={simple ? "ghost" : "field"} className={simple ? undefined : "w-full max-w-[240px]"}
        value={digits}
        aria-label={t("settings.digits.aria")}
        onChange={(event) => setDigitsChoice(event.target.value as Digits)}
      >
        <option value="latn">{t("settings.digits.latn")}</option>
        <option value="arab">{t("settings.digits.arab")}</option>
      </Select>
    </SettingRow>
  );
}
