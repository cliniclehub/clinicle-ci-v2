import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { DocumentEngineStatus } from "@/state/config-status";
import { useStore } from "@/state/store";
import { KNOWLEDGE_DOCUMENT_ENGINES, type KnowledgeDocumentEngine } from "../../../../be/ai/shared/knowledge-document";
import { useConfigSave } from "./BrowserSettingsRows";
import { SettingRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

const STATUS: Record<DocumentEngineStatus, LocaleKey> = {
  "app-off": "settings.knowledge.engineAppOff",
  ready: "settings.knowledge.engineReady",
  on: "settings.knowledge.engineOn",
  "no-docling": "settings.knowledge.engineNoDocling",
};

const OPTION: Record<KnowledgeDocumentEngine, { title: LocaleKey; detail: LocaleKey }> = {
  typescript: { title: "settings.knowledge.engineTypescript", detail: "settings.knowledge.engineTypescriptDetail" },
  python: { title: "settings.knowledge.enginePython", detail: "settings.knowledge.enginePythonDetail" },
};

/** Why the Python app cannot read documents now, or null when it can. */
function pythonUnavailable(status: DocumentEngineStatus): LocaleKey | null {
  if (status === "app-off") return "settings.knowledge.enginePythonOff";
  if (status === "no-docling") return "settings.knowledge.enginePythonNoDocling";
  return null;
}

/** features.documentEngine. Shown only where the server reports it. */
export function DocumentEngineSettings() {
  const { state } = useStore();
  const { saving, error, save } = useConfigSave();
  const features = state.config?.features;
  if (features?.documentEngine === undefined) return null;
  const engine = features.documentEngine;
  const status = features.documentEngineStatus ?? "app-off";
  const unavailable = pythonUnavailable(status);

  return (
    <SettingsGroup label={t("settings.knowledge.documentReading")} block="document-reading"
      description={t("settings.knowledge.documentEngineDetail")}
      footnote={error ? <span role="alert" className="text-danger">{error}</span> : <span data-testid="document-engine-status">{t(STATUS[status])}</span>}>
      <SettingsRows>
        <div role="radiogroup" aria-label={t("settings.knowledge.documentEngine")} className="contents">
          {KNOWLEDGE_DOCUMENT_ENGINES.map((option) => {
            const reason = option === "python" ? unavailable : null;
            return (
              <SettingRow key={option} title={t(OPTION[option].title)} subtitle={t(OPTION[option].detail)}
                {...(reason ? { inert: t(reason), inertText: t(reason) } : {})}>
                <input type="radio" name="document-engine" value={option} className="size-4"
                  aria-label={t(OPTION[option].title)}
                  checked={engine === option}
                  disabled={saving || Boolean(reason)}
                  onChange={() => void save({ features: { documentEngine: option } })} />
              </SettingRow>
            );
          })}
        </div>
      </SettingsRows>
    </SettingsGroup>
  );
}
