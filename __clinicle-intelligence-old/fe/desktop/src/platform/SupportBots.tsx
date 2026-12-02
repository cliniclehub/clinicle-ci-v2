// Support's Bots tab (SPEC-P34.md P3 §3.9): the roster with a "Change engine" control per bot. It offers the engines whose state
// is "available" and their models, and sends PATCH /api/platform/bots/:id/model; the server's own checks and refusals
// answer (the data-protection model policy among them). Plain fetch, no store.
import { useCallback, useEffect, useState } from "react";

import { t } from "@/lib/i18n";
import { Select } from "@/components/Select";
import { call, TABLE_BOX, TD, TH } from "./platform-parts";
import type { SupportEngine } from "./SupportEngines";

/** GET /api/platform/bots (routes/platform.ts SupportBot), the fields shown. */
interface SupportBot { id: string; name: string; department: string; busy: boolean; engine: { instanceId: string; model: string; effort?: string } }

function ChangeEngine({ bot, engines, onDone }: { bot: SupportBot; engines: SupportEngine[]; onDone: () => void }) {
  const [instanceId, setInstanceId] = useState(engines.some((engine) => engine.instanceId === bot.engine.instanceId) ? bot.engine.instanceId : engines[0]?.instanceId ?? "");
  const models = engines.find((engine) => engine.instanceId === instanceId)?.modelIds ?? [];
  const [model, setModel] = useState(instanceId === bot.engine.instanceId && models.includes(bot.engine.model) ? bot.engine.model : models[0] ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      // The server stores the selection whole: the bot's effort stays on the same engine, as the clinic's own model picker
      // keeps it (lib/model-choices.ts modelSelectionForPick).
      const effort = instanceId === bot.engine.instanceId && bot.engine.effort ? { effort: bot.engine.effort } : {};
      await call(`/api/platform/bots/${encodeURIComponent(bot.id)}/model`, { method: "PATCH", body: { instanceId, model, ...effort } });
      onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select size="sm" data-support-engine="" aria-label={t("platform.bots.engine")} value={instanceId} disabled={busy}
        onChange={(event) => { setInstanceId(event.target.value); setModel(engines.find((engine) => engine.instanceId === event.target.value)?.modelIds[0] ?? ""); }}>
        {engines.map((engine) => <option key={engine.instanceId} value={engine.instanceId}>{engine.displayName}</option>)}
      </Select>
      <Select size="sm" data-support-model="" aria-label={t("platform.bots.model")} value={model} disabled={busy} onChange={(event) => setModel(event.target.value)}>
        {models.map((id) => <option key={id} value={id}>{id}</option>)}
      </Select>
      <button type="button" disabled={busy || model === "" || (instanceId === bot.engine.instanceId && model === bot.engine.model)} onClick={() => void save()} className="ui-button ui-button-primary">{t("common.save")}</button>
      <button type="button" disabled={busy} onClick={onDone} className="ui-button">{t("common.cancel")}</button>
      {error && <p role="alert" className="basis-full text-[12px] text-danger">{error}</p>}
    </div>
  );
}

export function SupportBots() {
  const [roster, setRoster] = useState<SupportBot[] | null>(null);
  const [engines, setEngines] = useState<SupportEngine[]>([]);
  const [changing, setChanging] = useState("");
  const [failed, setFailed] = useState("");
  const load = useCallback(async () => {
    try {
      const [bots, found] = await Promise.all([call<{ roster: SupportBot[] }>("/api/platform/bots"), call<{ engines: SupportEngine[] }>("/api/platform/engines")]);
      setRoster(bots.roster);
      setEngines(found.engines.filter((engine) => engine.state === "available"));
    } catch (cause) {
      setFailed(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  if (failed) return <p role="alert" className="text-[13px] text-danger">{failed}</p>;
  if (!roster) return null;
  if (roster.length === 0) return <p className="text-[13px] text-ink-secondary">{t("platform.empty")}</p>;
  return (
    <div className={TABLE_BOX}>
      <table className="w-full text-[13px]">
        <thead><tr>{(["name", "department", "engine"] as const).map((key) => <th key={key} scope="col" className={TH}>{t(`platform.bots.col.${key}`)}</th>)}<th className={TH} /></tr></thead>
        <tbody>
          {roster.map((bot) => (
            <tr key={bot.id} data-support-bot={bot.id} className="border-t border-hairline/25">
              <td className={TD}><bdi dir="auto">{bot.name}</bdi>{bot.busy && <span className="ms-2 text-[12px] text-ink-secondary">{t("platform.bots.busy")}</span>}</td>
              <td className={TD}><bdi dir="auto">{bot.department}</bdi></td>
              <td className={TD}>{bot.engine.instanceId || bot.engine.model
                ? <bdi dir="ltr">{bot.engine.instanceId} · {bot.engine.model}</bdi> : t("canvas.defaultModel")}</td>
              <td className={`${TD} text-end`}>
                {changing === bot.id
                  ? <ChangeEngine bot={bot} engines={engines} onDone={() => { setChanging(""); void load(); }} />
                  : <button type="button" disabled={engines.length === 0} onClick={() => setChanging(bot.id)} className="ui-button">{t("platform.bots.changeEngine")}</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
