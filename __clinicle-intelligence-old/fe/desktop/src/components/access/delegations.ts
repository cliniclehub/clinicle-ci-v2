// Approvals handed to a colleague for a time window (SPEC-P6 D): the page GET /api/access/delegations answers, read again
// on the `access` frame (a hand-over made, ended or reaching its edge).
import { useCallback, useEffect, useState } from "react";

import type { DelegationsPage } from "../../../../../be/ai/shared/access";
import { listenLiveFrames } from "@/lib/live-events";
import { endHandOver, getDelegations } from "./api";

export function useDelegations(): { page: DelegationsPage | null; reload: () => Promise<void> } {
  const [page, setPage] = useState<DelegationsPage | null>(null);
  const reload = useCallback(async () => {
    try {
      const read = await getDelegations();
      if (Array.isArray(read.keys)) setPage(read);
    } catch { /* keep what is shown: the server checks every action */ }
  }, []);
  useEffect(() => {
    void reload();
    return listenLiveFrames({ onFrame: (frame) => { const kind: string = frame.kind; if (kind === "access") void reload(); }, onMissedFrames: () => void reload() });
  }, [reload]);
  return { page, reload };
}

/** Ending a hand-over (End now, Hand back): one at a time, the server's words kept for the alert. */
export function useEndHandOver(reload: () => Promise<void>): { busy: string; error: string; end: (id: string) => Promise<void> } {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const end = async (id: string) => {
    setBusy(id);
    setError("");
    try { await endHandOver(id); await reload(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setBusy(""); }
  };
  return { busy, error, end };
}
