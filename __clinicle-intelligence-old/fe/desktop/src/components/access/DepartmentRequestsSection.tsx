// Settings → People → Requests from heads of department (spec §C-3.7): each pending request to add someone, for an admin to
// approve or deny. Hidden when none wait. The server decides who may answer and when a request is already closed.
import { useState } from "react";

import { formatLocale, t } from "@/lib/i18n";
import { can, useViewer } from "@/lib/viewer";
import { SettingsGroup, SettingsRows } from "../SettingsPrimitives";
import { decideRequest } from "./api";
import { useDepartmentRequests } from "./requests";

export function DepartmentRequestsSection() {
  const viewer = useViewer();
  const mayApprove = viewer.kind === "person" && can(viewer, "departments.approve");
  const { requests, reload } = useDepartmentRequests(mayApprove);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  if (!mayApprove || requests.length === 0) return null;
  const answer = async (id: string, verb: "approve" | "deny") => {
    setBusy(id);
    setError("");
    try { await decideRequest(id, verb); await reload(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setBusy(""); }
  };
  return (
    <SettingsGroup label={t("access.requests.title")} block="requests">
      <SettingsRows>
        <ul>
          {requests.map((request) => {
            const off = request.person.status === "disabled";
            return (
              <li key={request.id} data-request={request.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-hairline/20 px-4 py-3 text-[13px] last:border-b-0">
                <span className="min-w-0">
                  <span dir="auto" className="block break-words text-ink">{t("access.requests.line", { head: request.requestedBy.name, person: request.person.name || request.person.email, department: request.department })}</span>
                  <span className="block text-[12px] text-ink-secondary">
                    {t("access.requests.when", { date: new Date(request.at).toLocaleDateString(formatLocale()) })}{off && <> · {t("access.requests.inactive")}</>}{request.via && <> · {t("access.requests.for", { name: request.via.name })}</>}
                  </span>
                </span>
                <span className="flex gap-2">
                  <button type="button" disabled={off || busy === request.id} onClick={() => void answer(request.id, "approve")} className="ui-button ui-button-primary">{t("access.requests.approve")}</button>
                  <button type="button" disabled={busy === request.id} onClick={() => void answer(request.id, "deny")} className="ui-button">{t("access.requests.deny")}</button>
                </span>
              </li>
            );
          })}
        </ul>
      </SettingsRows>
      {error && <p role="alert" className="px-4 text-[12px] leading-4 text-danger">{error}</p>}
    </SettingsGroup>
  );
}
