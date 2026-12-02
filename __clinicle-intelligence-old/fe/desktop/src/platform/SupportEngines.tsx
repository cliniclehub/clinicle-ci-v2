// Support's Engines tab (SPEC-P34.md P3 §3.9): the clinic's engines and their state, read-only. Plain fetch, no store.
import { useEffect, useState } from "react";

import { t } from "@/lib/i18n";
import { call, TABLE_BOX, TD, TH } from "./platform-parts";

/** GET /api/platform/engines (routes/platform.ts SupportEngine). */
export interface SupportEngine { instanceId: string; driverKind: string; displayName: string; state: string; hidden: boolean; models: number; modelIds: string[] }

export function SupportEngines() {
  const [engines, setEngines] = useState<SupportEngine[] | null>(null);
  const [failed, setFailed] = useState("");
  useEffect(() => { void call<{ engines: SupportEngine[] }>("/api/platform/engines").then((answer) => setEngines(answer.engines), (cause: Error) => setFailed(cause.message)); }, []);
  if (failed) return <p role="alert" className="text-[13px] text-danger">{failed}</p>;
  if (!engines) return null;
  if (engines.length === 0) return <p className="text-[13px] text-ink-secondary">{t("platform.empty")}</p>;
  return (
    <div className={TABLE_BOX}>
      <table className="w-full text-[13px]">
        <thead><tr>{(["name", "type", "state", "models"] as const).map((key) => <th key={key} scope="col" className={TH}>{t(`platform.engines.col.${key}`)}</th>)}</tr></thead>
        <tbody>
          {engines.map((engine) => (
            <tr key={engine.instanceId} className="border-t border-hairline/25">
              <td className={TD}><bdi dir="auto">{engine.displayName}</bdi>{engine.hidden && <span className="ms-2 text-[12px] text-ink-secondary">{t("platform.engines.hidden")}</span>}</td>
              <td className={TD}><bdi dir="ltr">{engine.driverKind}</bdi></td>
              <td className={TD}><bdi dir="ltr">{engine.state}</bdi></td>
              <td className={`${TD} tabular-nums`}>{engine.models}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
