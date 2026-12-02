// Heads' requests to add people to a department (spec §C-3.7, G4): the pending ones this account may see, read again on the
// `access.requests` frame. An approver sees every pending request, a head their own.
import { useCallback, useEffect, useState } from "react";

import type { DepartmentRequest } from "../../../../../be/ai/shared/access";
import { listenLiveFrames } from "@/lib/live-events";
import { listRequests } from "./api";

export function useDepartmentRequests(wanted: boolean): { requests: DepartmentRequest[]; reload: () => Promise<void> } {
  const [requests, setRequests] = useState<DepartmentRequest[]>([]);
  const reload = useCallback(async () => {
    try { setRequests((await listRequests()).requests.filter((request) => request.status === "pending")); } catch { /* keep what is shown: the server checks every action */ }
  }, []);
  useEffect(() => {
    if (!wanted) return undefined;
    void reload();
    return listenLiveFrames({ onFrame: (frame) => { const kind: string = frame.kind; if (kind === "access.requests") void reload(); }, onMissedFrames: () => void reload() });
  }, [wanted, reload]);
  return { requests: wanted ? requests : [], reload };
}
