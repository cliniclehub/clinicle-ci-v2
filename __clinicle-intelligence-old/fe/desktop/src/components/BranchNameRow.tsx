// Settings -> Overview -> Branch name (docs/features/roles-and-access/SPEC-P6 §0.R R-S1): what this clinic calls its one branch
// (GET /api/sites, PUT /api/sites/default). The name is the clinic's own text, shown as typed in every language.
import { useEffect, useState } from "react";

import { t } from "@/lib/i18n";
import { can, useViewer } from "@/lib/viewer";
import { api } from "@/state/store";
import { SETTINGS_INLINE_INPUT, SettingRow, SettingsFormFoot, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

/** The server's bounds (sites.ts SITE_NAME_MAX), mirrored to refuse a name before the round trip. The input's maxLength counts
 * UTF-16 units, two for an emoji, so it allows twice that. */
const NAME_MAX = 60;

export function BranchNameRow() {
  const allowed = can(useViewer(), "settings-server.edit");
  const [saved, setSaved] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  /** What failed: reading the name or saving it, and the server's words. */
  const [error, setError] = useState<{ load: boolean; text: string } | null>(null);
  const failed = (load: boolean) => (cause: unknown) => setError({ load, text: cause instanceof Error ? cause.message : String(cause) });
  useEffect(() => {
    if (!allowed) return;
    let alive = true;
    api<{ name: string }>("/api/sites").then((site) => { if (alive) { setSaved(site.name); setDraft(site.name); } }).catch((cause) => { if (alive) failed(true)(cause); });
    return () => { alive = false; };
  }, [allowed]);
  if (!allowed) return null;
  const name = draft.trim();
  // Characters as the table CHECK counts them (code points), so an emoji counts once.
  const length = [...name].length;
  const valid = length >= 1 && length <= NAME_MAX;
  const save = async () => {
    setError(null);
    try {
      const site = await api<{ name: string }>("/api/sites/default", { method: "PUT", body: JSON.stringify({ name }) });
      setSaved(site.name);
      setDraft(site.name);
    } catch (cause) {
      failed(false)(cause);
    }
  };
  return (
    <SettingsGroup block="branch">
      <SettingsRows>
        <SettingRow title={t("settings.branch.title")} subtitle={t("settings.branch.help")}>
          <input value={draft} maxLength={2 * NAME_MAX + 20} onChange={(event) => setDraft(event.target.value)} aria-label={t("settings.branch.title")}
            aria-invalid={!valid || undefined} className={`${SETTINGS_INLINE_INPUT} w-[220px] text-start`} />
          <button type="button" disabled={!valid || name === saved} onClick={() => void save()} className="ui-button">{t("settings.branch.save")}</button>
        </SettingRow>
        {error && <SettingsFormFoot status={<span role="alert" className="text-danger">{t(error.load ? "settings.branch.loadError" : "settings.branch.error", { error: error.text })}</span>}>{null}</SettingsFormFoot>}
      </SettingsRows>
    </SettingsGroup>
  );
}
