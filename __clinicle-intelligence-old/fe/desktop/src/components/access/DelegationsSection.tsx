// Settings → People → Approvals handed over (SPEC-P6 D §3.11): everyone's open hand-overs for an account that may see access
// (End now where it may end one), and the owner's longest hand-over. Hidden when there is nothing to show. The server decides
// who may end one and what the longest may be.
import { useState } from "react";

import { t } from "@/lib/i18n";
import { SETTINGS_INLINE_INPUT, SettingRow, SettingsFormFoot, SettingsGroup, SettingsRows } from "../SettingsPrimitives";
import { setLongestHandOver } from "./api";
import { DelegationRow } from "./DelegationRow";
import { useDelegations, useEndHandOver } from "./delegations";

export function DelegationsSection() {
  const { page, reload } = useDelegations();
  const { busy, error: endError, end } = useEndHandOver(reload);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState("");
  if (!page || (!page.others && !page.limitEditable)) return null;
  const days = draft ?? String(page.maxDays);
  const valid = /^\d+$/.test(days) && Number(days) >= 1 && Number(days) <= 365;
  const save = async () => {
    setError("");
    try { await setLongestHandOver(Number(days)); setDraft(null); await reload(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const rows = [...(page.others ?? []), ...page.given, ...page.received];
  return (
    <SettingsGroup label={t("access.delegations.allTitle")} block="delegations">
      <SettingsRows>
        {rows.length > 0 && <ul>
          {rows.map((row) => (
            <DelegationRow key={row.id} row={row} line={t("access.delegations.allLine", { from: row.from.name, to: row.to.name })} action={t("access.delegations.end")}
              busy={busy === row.id} onEnd={() => void end(row.id)} />
          ))}
        </ul>}
        {page.limitEditable && (
          <SettingRow title={t("access.delegations.limit")}>
            <input type="number" min={1} max={365} value={days} onChange={(event) => setDraft(event.target.value)} aria-label={t("access.delegations.limit")}
              aria-invalid={!valid || undefined} className={SETTINGS_INLINE_INPUT} />
            <button type="button" disabled={!valid || days === String(page.maxDays)} onClick={() => void save()} className="ui-button">{t("common.save")}</button>
          </SettingRow>
        )}
        {(endError || error) && <SettingsFormFoot status={<span role="alert" className="text-danger">{endError || error}</span>}>{null}</SettingsFormFoot>}
      </SettingsRows>
    </SettingsGroup>
  );
}
