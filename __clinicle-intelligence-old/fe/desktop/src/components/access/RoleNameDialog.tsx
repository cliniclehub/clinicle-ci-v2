// New role, Duplicate and Rename (spec §C-3.4): a name (1 to 60 characters) and an optional description (up to 200). The
// server's refusal (a name taken, a name that doesn't fit) shows in the dialog.
import { useState } from "react";

import { t } from "@/lib/i18n";
import { ClinicModal } from "../clinic/ClinicModal";

const INPUT = "mt-1 w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink focus:border-focus focus:outline-none";

export function RoleNameDialog({ title, name: first = "", description: firstDescription = "", onSubmit, onClose }: {
  title: string; name?: string; description?: string; onSubmit: (name: string, description: string) => Promise<void>; onClose: () => void;
}) {
  const [name, setName] = useState(first);
  const [description, setDescription] = useState(firstDescription);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = name.trim().length > 0 && name.trim().length <= 60 && description.length <= 200;
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try { await onSubmit(name.trim(), description.trim()); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setBusy(false); }
  };
  return (
    <ClinicModal label={title} onClose={busy ? () => {} : onClose}>
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }} className="flex flex-col gap-3">
        <h2 className="text-[15px] font-semibold text-ink">{title}</h2>
        <label className="block text-[12px] text-ink-secondary">{t("access.roles.name")}
          <input value={name} onChange={(event) => setName(event.target.value)} maxLength={60} required autoFocus className={INPUT} /></label>
        <label className="block text-[12px] text-ink-secondary">{t("access.roles.description")}
          <input value={description} onChange={(event) => setDescription(event.target.value)} maxLength={200} className={INPUT} /></label>
        {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="ui-button">{t("common.cancel")}</button>
          <button type="submit" disabled={!ready || busy} className="ui-button ui-button-primary">{t("common.save")}</button>
        </div>
      </form>
    </ClinicModal>
  );
}
