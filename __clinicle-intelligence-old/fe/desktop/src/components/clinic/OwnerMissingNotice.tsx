// K41: while no owner row exists an admin acts as owner, but on a shared clinic server every admin is told.
import { t } from "@/lib/i18n";
import { isAdmin, useViewer } from "../../lib/viewer";

export const OWNER_COMMAND = "openmausbot people owner EMAIL";

export function OwnerMissingNotice() {
  const viewer = useViewer();
  if (viewer.kind !== "person" || !isAdmin(viewer) || !viewer.clinic.shared || viewer.clinic.ownerSet !== false) return null;
  return (
    <p role="note" data-owner-missing="" className="rounded-lg border border-warning/25 bg-warning/5 px-3 py-2 text-[13px] leading-relaxed text-ink-secondary">
      {t("clinicPeople.ownerMissing", { command: OWNER_COMMAND })}
    </p>
  );
}
