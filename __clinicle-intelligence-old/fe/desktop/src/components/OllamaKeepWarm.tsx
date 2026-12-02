import { useCallback, useEffect, useRef, useState } from "react";
import { api, useStore, type InstanceInfo } from "@/state/store";
import { intlLocale, t } from "@/lib/i18n";
import { KEEP_LOADED_CHOICES, type OllamaKeepWarmStatus, type OllamaWarmModel } from "../../../../be/ai/shared/local-model";
import { Select } from "./Select";
import { Switch } from "./SettingsPrimitives";

const statusPath = (instanceId: string) => `/api/instances/${encodeURIComponent(instanceId)}/ollama`;

export function keepLoadedLabel(minutes: number): string {
  if (minutes < 0) return t("ollama.keepWarm.untilStopped");
  if (minutes === 0) return t("ollama.keepWarm.unloadEach");
  return minutes % 60 === 0 ? t("ollama.keepWarm.hours", { hours: String(minutes / 60) }) : t("ollama.keepWarm.minutes", { minutes: String(minutes) });
}

export function warmLine(warm: OllamaWarmModel): string {
  const model = `⁨${warm.model}⁩`;
  switch (warm.state) {
    case "ready": return t("ollama.keepWarm.warmReady", { model, load: String(warm.loadSeconds ?? 0), warm: String(warm.warmSeconds ?? 0) });
    case "skipped": return t("ollama.keepWarm.warmSkipped", { model });
    case "failed": return t(warm.problem === "not-running" ? "ollama.keepWarm.warmFailedNotRunning" : warm.problem === "refused" ? "ollama.keepWarm.warmFailedRefused" : "ollama.keepWarm.warmFailed", { model });
    default: return t("ollama.keepWarm.warming", { model, attempt: String(Math.max(1, warm.attempts)) });
  }
}

export function loadedLine(loaded: OllamaKeepWarmStatus["loaded"]["models"][number]): string {
  const model = `⁨${loaded.name}⁩`;
  const gpu = String(loaded.gpuPercent);
  return loaded.until === null
    ? t("ollama.keepWarm.loadedForever", { model, gpu })
    : t("ollama.keepWarm.loadedUntil", { model, gpu, time: new Date(loaded.until).toLocaleTimeString(intlLocale(), { hour: "2-digit", minute: "2-digit" }) });
}

/** An Ollama server's "keep the model loaded" setting, whether the server loads its models at start-up, and what Ollama
 * holds in memory now. */
export function OllamaKeepWarm({ instance }: { instance: InstanceInfo }) {
  const { dispatch, refreshInstances } = useStore();
  const [status, setStatus] = useState<OllamaKeepWarmStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const keep = instance.keepLoadedMinutes ?? -1;
  const warmOnStart = instance.warmOnStart !== false;

  const look = useCallback(() => {
    const request = ++latest.current;
    void api<OllamaKeepWarmStatus>(statusPath(instance.instanceId))
      .then((result) => { if (request === latest.current) setStatus(result); })
      .catch(() => { if (request === latest.current) setStatus(null); });
  }, [instance.instanceId]);
  useEffect(look, [look]);

  const save = (settings: { keepLoadedMinutes?: number | null; warmOnStart?: boolean }) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void api<{ instances?: unknown }>(`/api/instances/${encodeURIComponent(instance.instanceId)}`, { method: "PATCH", body: JSON.stringify(settings) })
      .then(async ({ instances }) => {
        if (Array.isArray(instances)) dispatch({ type: "instances", instances: instances as InstanceInfo[] });
        else await refreshInstances({ reportErrors: true });
        look();
      })
      .catch((cause: Error) => setError(cause.message || t("apiInstances.failed")))
      .finally(() => setBusy(false));
  };

  const choices = [...new Set([-1, ...KEEP_LOADED_CHOICES, keep])];
  return (
    <div data-ollama-keep-warm className="mt-3 flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={`keep-loaded-${instance.instanceId}`} className="text-[13px] leading-[18px] text-ink">{t("ollama.keepWarm.keepLoaded")}</label>
        <Select id={`keep-loaded-${instance.instanceId}`} size="sm" className="shrink-0" value={String(keep)} disabled={busy}
          onChange={(event) => {
            const minutes = Number(event.target.value);
            save({ keepLoadedMinutes: minutes < 0 ? null : minutes });
          }}>
          {choices.map((minutes) => <option key={minutes} value={minutes}>{minutes < 0 ? t("ollama.keepWarm.untilStoppedDefault") : keepLoadedLabel(minutes)}</option>)}
        </Select>
      </div>
      <p className="text-[12px] leading-4 text-ink-secondary">{t("ollama.keepWarm.keepLoadedHint")}</p>
      <div className="flex items-center justify-between gap-2">
        <span id={`warm-on-start-${instance.instanceId}`} className="text-[13px] leading-[18px] text-ink">{t("ollama.keepWarm.warmOnStart")}</span>
        <Switch checked={warmOnStart} disabled={busy} aria-labelledby={`warm-on-start-${instance.instanceId}`} onClick={() => save({ warmOnStart: !warmOnStart })} />
      </div>
      <div role="status" aria-live="polite" className="flex flex-col gap-0.5 text-[12px] leading-4 text-ink-secondary">
        {status && (status.loaded.reachable
          ? status.loaded.models.length
            ? status.loaded.models.map((loaded) => <p key={loaded.name} data-ollama-loaded={loaded.name}>{loadedLine(loaded)}</p>)
            : <p>{t("ollama.keepWarm.nothingLoaded")}</p>
          : <p>{t("ollama.keepWarm.notReachable")}</p>)}
        {status?.warmOnStart && status.warmup.map((warm) => <p key={`${warm.kind}:${warm.model}`} data-ollama-warm={warm.state}>{warmLine(warm)}</p>)}
      </div>
      <button type="button" onClick={look} disabled={busy} className="settings-quiet cursor-pointer self-end text-[12px]">{t("common.checkAgain")}</button>
      {error && <div role="alert" className="text-[12px] leading-4 text-danger">{error}</div>}
    </div>
  );
}
