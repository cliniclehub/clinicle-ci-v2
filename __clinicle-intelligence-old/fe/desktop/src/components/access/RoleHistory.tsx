// A role's History tab (spec §C-3.4): its changes, newest first, 50 at a time.
import { useCallback, useEffect, useState } from "react";

import type { RoleHistory as History } from "../../../../../be/ai/shared/access";
import type { ActivityEntry } from "@/lib/activity";
import { t } from "@/lib/i18n";
import { ActivityRow } from "../ActivitySection";
import { roleHistory } from "./api";

export function RoleHistory({ roleId, reloadKey }: { roleId: string; reloadKey: string }) {
  const [entries, setEntries] = useState<History["entries"] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async (before?: string) => {
    try {
      const page = await roleHistory(roleId, before);
      setEntries((now) => (before ? [...(now ?? []), ...page.entries] : page.entries));
      setMore(page.more);
      setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }, [roleId]);
  useEffect(() => { void load(); }, [load, reloadKey]);
  return (
    <div className="flex flex-col gap-2">
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      {entries?.length === 0 && <p className="text-[13px] text-ink-secondary">{t("access.roles.empty.history")}</p>}
      <ul>{entries?.map((entry) => <ActivityRow key={`${entry.at}-${entry.action}`} entry={entry as ActivityEntry} />)}</ul>
      {more && entries && <button type="button" onClick={() => void load(entries.at(-1)!.at)} className="ui-button self-start">{t("access.roles.older")}</button>}
    </div>
  );
}
