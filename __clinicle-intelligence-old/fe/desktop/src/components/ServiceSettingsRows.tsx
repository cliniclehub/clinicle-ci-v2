import { useState } from "react";

import { api, useStore, type ConfigStatus } from "@/state/store";
import { t } from "@/lib/i18n";
import { SETTINGS_INLINE_INPUT, SETTINGS_INPUT, SettingRow, Switch } from "./SettingsPrimitives";

/** Saves one config section the way the image settings do: the whole answer replaces the status. */
export function useSectionSave(section: "stt" | "documents") {
  const { dispatch } = useStore();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (patch: object) => {
    setSaving(true);
    setError(null);
    try {
      const config: ConfigStatus = await api("/api/config", { method: "PUT", body: JSON.stringify({ [section]: patch }) });
      dispatch({ type: "configStatus", config });
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setSaving(false);
    }
  };
  return { save, saving, error };
}

/** A whole number or a decimal, shown in `scale` units (seconds for milliseconds). Empty goes back to the default; a number
 * out of range is refused here, anything else is the server's to refuse. Saved when the field is left. */
export function NumberRow({ title, subtitle, value, min, max, scale = 1, disabled, onSave }: {
  title: string; subtitle?: string; value: number; min: number; max: number; scale?: number; disabled?: boolean;
  onSave: (value: number | null) => Promise<boolean>;
}) {
  const shown = String(Math.round((value / scale) * 1e6) / 1e6);
  const [draft, setDraft] = useState<string | null>(null);
  const [range, setRange] = useState(false);
  const commit = async () => {
    if (draft === null) return;
    const text = draft.trim();
    const number = Number(text);
    if (text !== "" && !(Number.isFinite(number) && number >= min && number <= max)) return setRange(true);
    setRange(false);
    if (text === shown) return setDraft(null);
    if (await onSave(text === "" ? null : Math.round(number * scale * 1e6) / 1e6)) setDraft(null);
  };
  return (
    <SettingRow title={title} subtitle={subtitle} message={range ? <span role="alert" className="text-danger">{t("settings.service.range", { min, max })}</span> : undefined}>
      <input type="number" inputMode="decimal" step="any" value={draft ?? shown} disabled={disabled} aria-label={title} aria-invalid={range}
        onChange={(event) => { setDraft(event.target.value); setRange(false); }}
        onBlur={() => void commit()} onKeyDown={(event) => event.key === "Enter" && event.currentTarget.blur()}
        className={SETTINGS_INLINE_INPUT} />
    </SettingRow>
  );
}

/** A text field saved when it is left and changed. */
export function TextRow({ title, subtitle, value, placeholder, disabled, onSave }: {
  title: string; subtitle?: string; value: string; placeholder?: string; disabled?: boolean; onSave: (value: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = async () => {
    if (draft === null) return;
    if (draft.trim() === value || await onSave(draft.trim())) setDraft(null);
  };
  return (
    <SettingRow title={title} subtitle={subtitle}>
      <input value={draft ?? value} disabled={disabled} placeholder={placeholder} aria-label={title} autoComplete="off" spellCheck={false}
        onChange={(event) => setDraft(event.target.value)} onBlur={() => void commit()} onKeyDown={(event) => event.key === "Enter" && event.currentTarget.blur()}
        className={`${SETTINGS_INPUT} w-[240px] text-start`} />
    </SettingRow>
  );
}

export function SwitchRow({ title, subtitle, checked, disabled, inert, onChange }: {
  title: string; subtitle?: string; checked: boolean; disabled?: boolean; inert?: string; onChange: (checked: boolean) => void;
}) {
  return (
    <SettingRow title={title} subtitle={subtitle} inert={inert} inertText={inert}>
      <Switch checked={checked} disabled={disabled} aria-label={title} onClick={() => onChange(!checked)} />
    </SettingRow>
  );
}
