// Settings → People → Clinic rules (the owner, or an admin acting as one, spec D§3.5/§3.8): the approval level new conversations start at and the
// highest anyone may choose. Saved on change with PATCH /api/config { clinic }; the session's `clinic` is what is shown.
import { useState } from "react";

import { CLINIC_APPROVAL_LEVELS, type ClinicApprovalLevel } from "../../../../../be/ai/shared/clinic";
import { t } from "@/lib/i18n";
import { approvalModeOptions } from "../../lib/approval-mode-options";
import { can, clinicOf, refreshViewer, useViewer } from "../../lib/viewer";
import { Select } from "../Select";
import { SettingRow, SettingsGroup, SettingsRows } from "../SettingsPrimitives";
import { saveClinicPolicy } from "./clinic-api";

/** The levels at or above `floor`, in order. */
export const levelsFrom = (floor: ClinicApprovalLevel): ClinicApprovalLevel[] => CLINIC_APPROVAL_LEVELS.slice(CLINIC_APPROVAL_LEVELS.indexOf(floor));

/** The levels at or below `top`, in order: the server refuses a default above the ceiling (people-host.ts configRefusal). */
export const levelsUpTo = (top: ClinicApprovalLevel): ClinicApprovalLevel[] => CLINIC_APPROVAL_LEVELS.slice(0, CLINIC_APPROVAL_LEVELS.indexOf(top) + 1);

const asLevel = (mode: string): ClinicApprovalLevel => (CLINIC_APPROVAL_LEVELS as readonly string[]).includes(mode) ? mode as ClinicApprovalLevel : "ask";

export function ClinicRulesSection() {
  const viewer = useViewer();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // The owner, or an admin acting as one while no owner is set (D§3.5, K41): the server lets both change the rules.
  const clinic = clinicOf(viewer);
  if (!clinic || !can(viewer, "owner-clinic-rules.edit")) return null;
  const approvalDefault = asLevel(clinic.approvalDefault);
  const approvalCeiling = asLevel(clinic.approvalCeiling);
  const labels = new Map(approvalModeOptions().map((option) => [option.mode as string, option.label]));
  const save = async (change: { approvalDefault?: ClinicApprovalLevel; approvalCeiling?: ClinicApprovalLevel }) => {
    setSaving(true);
    setError("");
    try {
      await saveClinicPolicy(change);
      await refreshViewer();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  const options = (levels: readonly ClinicApprovalLevel[]) => levels.map((level) => <option key={level} value={level}>{labels.get(level) ?? level}</option>);
  return (
    <SettingsGroup label={t("clinicPolicy.title")} block="clinic-rules">
      <SettingsRows selectWidth={200}>
        <SettingRow title={t("clinicPolicy.approvalDefault")} subtitle={t("clinicPolicy.approvalDefaultHint")}>
          <Select aria-label={t("clinicPolicy.approvalDefault")} value={approvalDefault} disabled={saving} data-clinic-default=""
            onChange={(event) => void save({ approvalDefault: event.target.value as ClinicApprovalLevel })}>
            {options(levelsUpTo(approvalCeiling))}
          </Select>
        </SettingRow>
        <SettingRow title={t("clinicPolicy.approvalCeiling")} subtitle={t("clinicPolicy.approvalCeilingHint")}>
          <Select aria-label={t("clinicPolicy.approvalCeiling")} value={approvalCeiling} disabled={saving} data-clinic-ceiling=""
            onChange={(event) => void save({ approvalCeiling: event.target.value as ClinicApprovalLevel })}>
            {options(levelsFrom(approvalDefault))}
          </Select>
        </SettingRow>
      </SettingsRows>
      {error && <p role="alert" className="px-4 text-[12px] leading-4 text-danger">{error}</p>}
    </SettingsGroup>
  );
}
