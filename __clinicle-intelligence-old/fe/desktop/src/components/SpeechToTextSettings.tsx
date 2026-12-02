import { useState } from "react";

import { api, useStore } from "@/state/store";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { NumberRow, SwitchRow, TextRow, useSectionSave } from "./ServiceSettingsRows";
import { SettingRow, SettingsFoldRow, SettingsGroup, SettingsRows, StatusDot } from "./SettingsPrimitives";
import { Select } from "./Select";

const HOP_NAME: Record<string, LocaleKey> = { "speech:local": "settings.speech.hop.service", "speech:engine": "settings.speech.hop.engine", "speech:fish": "voice.fish.label" };
const REASON: Record<string, LocaleKey> = { off: "settings.speech.off", "not-configured": "settings.speech.notConfigured", "no-key": "settings.speech.noKey" };

/** The numbers that tune the recording pipeline: [group or none, key, min, max]. A group is saved whole, because the config merge is shallow. */
const TUNING = [
  [null, "chunkSeconds", 0.1, 32], [null, "mergeSeconds", 0, 32], [null, "retries", 0, 3], [null, "runawayRatio", 0, 1], [null, "splitMinSeconds", 0, 32],
  [null, "tokensPerSecond", 1, 100], [null, "tokensExtra", 0, 1000], [null, "capWarningSeconds", 0, 120], [null, "livePauseMs", 0, 10_000],
  ["vad", "threshold", 0, 1], ["vad", "endThreshold", 0, 1], ["vad", "minGapSeconds", 0, 10], ["vad", "minSpeechSeconds", 0, 10], ["vad", "padSeconds", 0, 10],
  ["lid", "minSeconds", 0, 60], ["lid", "shortSeconds", 0, 60], ["lid", "sureMargin", 0, 100], ["lid", "maxSeconds", 1, 60],
  ["repeats", "charMax", 1, 50], ["repeats", "wordMax", 1, 50], ["repeats", "phraseMax", 1, 50],
] as const;

/** The group with one number changed, or dropped (back to its default) when `next` is null. */
function withKey(group: object, key: string, next: number | null) {
  const { [key as keyof typeof group]: _old, ...rest } = group as Record<string, number>;
  return next === null ? rest : { ...rest, [key]: next };
}

type SpeechTest = { ok: boolean; supportedLanguages?: string[]; hops?: Array<{ id: string; allowed: boolean }> };

/** One sentence for what /api/speech/test found: the hop data protection refuses first, then the engine's languages. */
function testText(result: SpeechTest): string {
  const refused = result.hops?.find((hop) => !hop.allowed);
  if (refused) return t("settings.speech.refused", { name: t(HOP_NAME[refused.id] ?? "settings.speech.hop.service") });
  if (!result.ok) return t("settings.speech.test.failed");
  return result.supportedLanguages?.length ? t("settings.speech.test.okLanguages", { languages: result.supportedLanguages.join(", ") }) : t("settings.speech.test.ok");
}

export function SpeechToTextSettings() {
  const { state } = useStore();
  const stt = state.config?.stt;
  const { save, saving, error } = useSectionSave("stt");
  const [tuning, setTuning] = useState(false);
  const [testing, setTesting] = useState(false);
  const [verdict, setVerdict] = useState<string | null>(null);
  if (!stt) return null;
  const patch = (key: string) => (value: unknown) => save({ [key]: value });
  const test = async () => {
    setTesting(true);
    setVerdict(null);
    try {
      setVerdict(testText(await api<SpeechTest>("/api/speech/test", { method: "POST" })));
    } catch (cause) {
      setVerdict(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTesting(false);
    }
  };
  const statusText = stt.ready ? t("settings.speech.ready")
    : stt.reason === "data-protection" ? t("settings.speech.refused", { name: t(HOP_NAME[stt.hop ?? ""] ?? "settings.speech.hop.service") })
    : t(REASON[stt.reason ?? "off"]);
  return (
    <SettingsGroup label={t("settings.speech.title")} block="speech" description={t("settings.speech.line")}
      footnote={<><span role="status" className="inline-flex items-center"><StatusDot tone={stt.ready ? "success" : "warning"} />{statusText}</span>
        {verdict && <span role="status" className="block">{verdict}</span>}
        {error && <span role="alert" className="block text-danger">{error}</span>}</>}>
      <SettingsRows selectWidth={200}>
        <SettingRow title={t("settings.speech.provider")}>
          <Select value={stt.provider} disabled={saving} aria-label={t("settings.speech.provider")} onChange={(event) => void save({ provider: event.target.value })}>
            <option value="local">{t("settings.speech.providerLocal")}</option>
            <option value="fish">{t("voice.fish.label")}</option>
            <option value="off">{t("settings.speech.providerOff")}</option>
          </Select>
        </SettingRow>
        {stt.provider === "local" && <>
          <TextRow title={t("settings.speech.serviceUrl")} value={stt.serviceUrl} placeholder="http://speech:8000" disabled={saving} onSave={patch("serviceUrl")} />
          <TextRow title={t("settings.speech.engineUrl")} value={stt.engineUrl} placeholder="http://stt:8000/v1" disabled={saving} onSave={patch("engineUrl")} />
          <TextRow title={t("settings.speech.model")} value={stt.model} disabled={saving} onSave={patch("model")} />
        </>}
        <TextRow title={t("settings.speech.languages")} subtitle={t("settings.speech.languagesLine")} value={stt.languages.join(", ")} disabled={saving}
          onSave={(value) => save({ languages: value.split(",").map((tag) => tag.trim()).filter(Boolean) })} />
        <SettingRow title={t("settings.speech.defaultLanguage")}>
          <Select value={stt.defaultLanguage} disabled={saving} aria-label={t("settings.speech.defaultLanguage")} onChange={(event) => void save({ defaultLanguage: event.target.value })}>
            {["auto", ...stt.languages].map((tag) => <option key={tag} value={tag}>{tag === "auto" ? t("settings.speech.auto") : tag}</option>)}
          </Select>
        </SettingRow>
        <NumberRow title={t("settings.speech.maxClipSeconds")} value={stt.maxClipSeconds} min={1} max={3600} disabled={saving} onSave={patch("maxClipSeconds")} />
        <NumberRow title={t("settings.speech.timeout")} value={stt.timeoutMs} scale={1000} min={1} max={290} disabled={saving} onSave={patch("timeoutMs")} />
        <SwitchRow title={t("settings.speech.phraseFilter")} subtitle={t("settings.speech.phraseFilterLine")} checked={stt.phraseFilter} disabled={saving} onChange={patch("phraseFilter")} />
        <SettingsFoldRow id="speech-tuning" title={t("settings.speech.tuning")} open={tuning} onToggle={() => setTuning(!tuning)}>
          {stt.languages.map((tag) => (
            <SwitchRow key={tag} title={t("settings.speech.tuning.general.stretchLanguage", { language: tag })} checked={stt.stretchLanguages.includes(tag)} disabled={saving}
              onChange={(on) => save({ stretchLanguages: on ? [...stt.stretchLanguages, tag] : stt.stretchLanguages.filter((x) => x !== tag) })} />
          ))}
          {TUNING.map(([group, key, min, max]) => {
            const title = t(`settings.speech.tuning.${group ?? "general"}.${key}` as LocaleKey);
            const value = group ? (stt[group] as Record<string, number>)[key]! : (stt as unknown as Record<string, number>)[key]!;
            return <NumberRow key={`${group}.${key}`} title={title} value={value} min={min} max={max} disabled={saving}
              onSave={(next) => group ? save({ [group]: withKey(stt[group], key, next) }) : save({ [key]: next })} />;
          })}
        </SettingsFoldRow>
        <SettingRow title={t("settings.speech.testRow")}>
          <button type="button" onClick={() => void test()} disabled={testing || saving} className="ui-button ui-button-md cursor-pointer rounded-full">{testing ? t("keys.testing") : t("keys.test")}</button>
        </SettingRow>
      </SettingsRows>
    </SettingsGroup>
  );
}
