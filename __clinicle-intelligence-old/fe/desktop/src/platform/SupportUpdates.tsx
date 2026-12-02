// Support's Updates tab (SPEC-P34.md P3 §3.9): the server's version and whether a newer one is out, from GET
// /api/updates/server, with the Update button where this install has one (POST /api/updates/server, the same request the
// clinic's admins make). Where the host updates another way, the command to run is shown instead.
import { useCallback, useEffect, useState } from "react";

import type { ServerUpdateStatus } from "../../../../be/ai/shared/server-update";
import { t } from "@/lib/i18n";
import { BUTTON, call } from "./platform-parts";

/** A version or a command reads left to right inside a sentence of any direction (LRI … PDI). */
const ltr = (text: string) => `\u2066${text}\u2069`;

export function SupportUpdates() {
  const [status, setStatus] = useState<ServerUpdateStatus | null>(null);
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try { setStatus(await call<ServerUpdateStatus>("/api/updates/server")); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const update = async () => {
    setBusy(true);
    setError("");
    try {
      await call("/api/updates/server", { method: "POST", body: {} });
      setAsked(true);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  if (!status) return error ? <p role="alert" className="text-[13px] text-danger">{error}</p> : null;
  return (
    <div className="flex flex-col items-start gap-3 text-[13px]">
      <p className="text-ink">{t("platform.updates.current", { version: ltr(status.current) })}</p>
      {status.available && status.latest && <p className="text-ink-secondary">{t("platform.updates.available", { version: ltr(status.latest) })}</p>}
      {status.available && status.mode === "command" && status.command && <p className="text-ink-secondary">{t("sidebar.update.how", { command: ltr(status.command) })}</p>}
      {status.available && status.mode === "button" && <button type="button" disabled={busy || asked} onClick={() => void update()} className={BUTTON}>{t("serverUpdate.updateServer")}</button>}
      {asked && <p role="status" className="text-ink-secondary">{t("platform.updates.requested")}</p>}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </div>
  );
}
