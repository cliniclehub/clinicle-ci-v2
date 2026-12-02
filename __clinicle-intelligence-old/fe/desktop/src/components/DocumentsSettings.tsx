import { useStore } from "@/state/store";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { RESTRICTED_DATA_DAYS } from "../../../../be/ai/shared/clinic-data";
import { FILE_MAX_BYTES } from "../../../../be/ai/shared/upload-limits";
import { NumberRow, SwitchRow, TextRow, useSectionSave } from "./ServiceSettingsRows";
import { SettingRow, SettingsGroup, SettingsRows, StatusDot } from "./SettingsPrimitives";
import { Select } from "./Select";

const MIB = 1024 * 1024;
const OVERRIDES = ["themes", "fonts", "coverageLists", "words", "problemTexts", "messages", "toolText"] as const;
type Key = "maxFilesPerTurn" | "maxRendersPerFile" | "maxDesignsPerTurn" | "maxSlides" | "maxSlideChars" | "maxReviewImages" | "maxReviewImagesPerTurn" | "factCheckChars" | "sandboxMaxOutputs";
const COUNTS: [Key, LocaleKey, number, number][] = [
  ["maxFilesPerTurn", "settings.documents.maxFilesPerTurn", 1, 20], ["maxRendersPerFile", "settings.documents.maxRendersPerFile", 1, 5],
  ["maxDesignsPerTurn", "settings.documents.maxDesignsPerTurn", 1, 10], ["maxSlides", "settings.documents.maxSlides", 1, 60],
  ["maxSlideChars", "settings.documents.maxSlideChars", 1000, 60_000], ["maxReviewImages", "settings.documents.maxReviewImages", 0, 8],
  ["maxReviewImagesPerTurn", "settings.documents.maxReviewImagesPerTurn", 0, 16], ["factCheckChars", "settings.documents.factCheckChars", 0, 200_000],
];

export function DocumentsSettings() {
  const { state } = useStore();
  const documents = state.config?.documents;
  const { save, saving, error } = useSectionSave("documents");
  if (!documents) return null;
  const patch = (key: string) => (value: unknown) => save({ [key]: value });
  const overridden = OVERRIDES.filter((key) => Object.keys(documents[key] ?? {}).length > 0 || (Array.isArray(documents[key]) && documents[key].length > 0));
  const statusText = documents.ready ? t("settings.documents.ready") : !documents.enabled ? t("settings.documents.off") : t("settings.documents.noService");
  return (
    <>
      <SettingsGroup label={t("settings.documents.title")} block="documents" description={t("settings.documents.line")}
        footnote={<span role="status" className="inline-flex items-center"><StatusDot tone={documents.ready ? "success" : null} />{statusText}</span>}>
        <SettingsRows selectWidth={200}>
          <SwitchRow title={t("settings.documents.enabled")} checked={documents.enabled} disabled={saving} onChange={patch("enabled")} />
          <TextRow title={t("settings.documents.socket")} value={documents.socket} disabled={saving} onSave={patch("socket")} />
          <SettingRow title={t("settings.documents.outline")} subtitle={t("settings.documents.outlineLine")}>
            <Select value={documents.outline} disabled={saving} aria-label={t("settings.documents.outline")} onChange={(event) => void save({ outline: event.target.value })}>
              <option value="required">{t("settings.documents.outlineRequired")}</option>
              <option value="offered">{t("settings.documents.outlineOffered")}</option>
            </Select>
          </SettingRow>
          <NumberRow title={t("settings.documents.retentionDays")} subtitle={documents.adminRetentionDays ? t("settings.documents.retentionAdmin", { days: documents.adminRetentionDays }) : t("settings.documents.retentionLine")}
            value={documents.retentionDays} min={1} max={RESTRICTED_DATA_DAYS} disabled={saving} onSave={patch("retentionDays")} />
        </SettingsRows>
      </SettingsGroup>
      <SettingsGroup label={t("settings.documents.limits")} block="documents-limits">
        <SettingsRows>
          <NumberRow title={t("settings.documents.maxFileBytes")} value={documents.maxFileBytes} scale={MIB} min={1} max={FILE_MAX_BYTES / MIB} disabled={saving} onSave={patch("maxFileBytes")} />
          {COUNTS.map(([key, label, min, max]) => <NumberRow key={key} title={t(label)} value={documents[key]} min={min} max={max} disabled={saving} onSave={patch(key)} />)}
          <NumberRow title={t("settings.documents.renderTimeout")} value={documents.renderTimeoutMs} scale={1000} min={5} max={540} disabled={saving} onSave={patch("renderTimeoutMs")} />
        </SettingsRows>
      </SettingsGroup>
      <SettingsGroup label={t("settings.documents.sandbox")} block="documents-sandbox"
        footnote={<>{error && <span role="alert" className="block text-danger">{error}</span>}{overridden.length > 0 && t("settings.documents.overrides", { keys: overridden.join(", ") })}</>}>
        <SettingsRows>
          <SwitchRow title={t("settings.documents.sandboxEnabled")} subtitle={t("settings.documents.sandboxLine")} checked={documents.sandboxEnabled} disabled={saving}
            inert={documents.adminSandboxOff ? t("settings.documents.sandboxAdminOff") : undefined} onChange={patch("sandboxEnabled")} />
          <TextRow title={t("settings.documents.sandboxSocket")} value={documents.sandboxSocket} disabled={saving} onSave={patch("sandboxSocket")} />
          <NumberRow title={t("settings.documents.sandboxTimeout")} value={documents.sandboxTimeoutMs} scale={1000} min={5} max={540} disabled={saving} onSave={patch("sandboxTimeoutMs")} />
          <NumberRow title={t("settings.documents.sandboxMemory")} value={documents.sandboxMemoryMb} min={128} max={8192} disabled={saving} onSave={patch("sandboxMemoryMb")} />
          <NumberRow title={t("settings.documents.sandboxMaxOutputs")} value={documents.sandboxMaxOutputs} min={1} max={20} disabled={saving} onSave={patch("sandboxMaxOutputs")} />
        </SettingsRows>
      </SettingsGroup>
    </>
  );
}
