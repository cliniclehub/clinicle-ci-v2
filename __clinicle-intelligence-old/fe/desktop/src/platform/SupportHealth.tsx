// Support's Health tab (docs/features/monitoring/SPEC.md): GET /api/platform/health when the tab opens and on Refresh,
// never on a timer (each read is written to the support log). Which services answer, the AI model's figures where the
// engine reports them, and today's turns and failed turns by type. Step 2, when server monitoring is set up: the server's
// figures and the firing alerts, which the banner counts. A state reads in words beside its mark, never by color alone.
// Plain fetch, no store.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Activity, BellOff, CircleCheck, CircleMinus, CircleX, Clock, Cpu, Gauge, HardDrive, Hourglass, ListOrdered, MemoryStick, RefreshCw, RotateCw, Sparkles, TriangleAlert, Zap } from "lucide-react";

import type { HealthAlert, HealthService, HealthState, PlatformHealth } from "../../../../be/ai/shared/platform-health";
import { formatNumber, intlLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { BUTTON, call, StatCard, TABLE_BOX, TD, TH } from "./platform-parts";

const SECTION_TITLE = "text-[15px] font-semibold text-ink";
const when = (at: number | string) => new Date(at).toLocaleString(intlLocale());
const seconds = (ms: number) => t("platform.health.seconds", { seconds: formatNumber(Math.round(ms / 100) / 10) });
const MARKS: Record<HealthState, { icon: ReactNode; tone: string }> = {
  working: { icon: <CircleCheck size={14} aria-hidden />, tone: "text-success" },
  down: { icon: <CircleX size={14} aria-hidden />, tone: "text-danger" },
  off: { icon: <CircleMinus size={14} aria-hidden />, tone: "text-ink-tertiary" },
  starting: { icon: <RotateCw size={14} aria-hidden />, tone: "text-warning" },
  restarting: { icon: <RotateCw size={14} aria-hidden />, tone: "text-warning" },
};

const SEVERITY: Record<HealthAlert["severity"], { icon: ReactNode; tone: string }> = {
  critical: { icon: <CircleX size={14} aria-hidden />, tone: "text-danger" },
  warning: { icon: <TriangleAlert size={14} aria-hidden />, tone: "text-warning" },
};
const percent = (value: number | null) => (value === null ? t("platform.health.notReported") : t("platform.health.percent", { percent: formatNumber(value) }));

const serviceName = (service: HealthService) => t(`platform.health.service.${service.id}` as LocaleKey);
function note(service: HealthService): string {
  if (service.since !== undefined) return t("platform.health.upSince", { when: when(service.since) });
  if (service.waitedS !== undefined) return t("platform.health.noReply", { seconds: service.waitedS });
  if (service.total !== undefined) return t("platform.health.enginesReady", { ready: service.ready ?? 0, total: service.total });
  if (service.ms !== undefined) return t("platform.health.answeredIn", { ms: service.ms });
  return "";
}

export function SupportHealth() {
  const [health, setHealth] = useState<PlatformHealth | null>(null);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState("");
  const load = useCallback(async () => {
    setBusy(true);
    try {
      setHealth(await call<PlatformHealth>("/api/platform/health"));
      setFailed("");
    } catch (cause) {
      setFailed(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const refresh = <button type="button" data-health-refresh="" disabled={busy} onClick={() => void load()} className={BUTTON}>
    <RefreshCw size={14} aria-hidden className={busy ? "animate-spin" : ""} />{t("platform.health.refresh")}
  </button>;
  if (!health) {
    return failed
      ? <div className="flex flex-wrap items-center gap-3"><p role="alert" className="text-[13px] text-danger">{failed}</p>{refresh}</div>
      : <div aria-busy="true" aria-label={t("platform.health.loading")} className="h-[72px] animate-pulse rounded-xl border border-hairline/30 bg-card" />;
  }

  const down = health.services.filter((service) => service.state === "down");
  const starting = health.services.filter((service) => service.state === "starting" || service.state === "restarting");
  const names = (services: HealthService[]) => services.map(serviceName).join(t("platform.health.listSeparator"));
  const firing = health.alerts ?? [];
  const alertsUnread = health.alerts === null;
  const banner = down.length || firing.some((alert) => alert.severity === "critical") ? "down" : starting.length ? "starting"
    : firing.length || alertsUnread ? "warning" : "working";
  const BANNERS = {
    down: { box: "border-danger/25 bg-danger/10", mark: <CircleX size={18} className="text-danger" /> },
    starting: { box: "border-warning/25 bg-warning/10", mark: <RotateCw size={18} className="text-warning" /> },
    warning: { box: "border-warning/25 bg-warning/10", mark: <TriangleAlert size={18} className="text-warning" /> },
    working: { box: "border-success/25 bg-success/10", mark: <CircleCheck size={18} className="text-success" /> },
  } as const;
  const { activity, model, server } = health;
  const figures = model ? [
    ["running", model.running, <Zap size={16} />, (value: number) => formatNumber(value)],
    ["waiting", model.waiting, <Hourglass size={16} />, (value: number) => formatNumber(value)],
    ["firstWord", model.firstWordMs, <Clock size={16} />, seconds],
    ["failed", model.failed, <TriangleAlert size={16} />, (value: number) => formatNumber(value)],
    ["cache", model.cachePercent, <MemoryStick size={16} />, (value: number) => percent(value)],
  ] as const : [];
  const failedShare = activity.turns ? Math.round((activity.failed / activity.turns) * 1000) / 10 : 0;

  return (
    <div data-support-health className="flex flex-col gap-8">
      <div role="status" data-health-banner={banner} className={`flex flex-wrap items-center gap-3 rounded-xl border px-4 py-3 text-[13px] ${BANNERS[banner].box}`}>
        <span aria-hidden className="shrink-0">{BANNERS[banner].mark}</span>
        <div className="min-w-0 flex-1">
          {down.length > 0 && <p className="font-medium text-ink">{t("platform.health.notAnswering", { count: down.length, names: names(down) })}</p>}
          {starting.length > 0 && <p className="font-medium text-ink">{t("platform.health.stillStarting", { count: starting.length, names: names(starting) })}</p>}
          {firing.length > 0 && <p className="font-medium text-ink">{t("platform.health.alertsFiring", { count: firing.length,
            names: firing.map((alert) => t(`platform.health.alert.${alert.name}`)).join(t("platform.health.listSeparator")) })}</p>}
          {alertsUnread && <p className="font-medium text-ink">{t("platform.health.alertsUnread")}</p>}
          {banner === "working" && <p className="font-medium text-ink">{t("platform.health.allWorking")}</p>}
          <p className="text-[12px] text-ink-secondary">{t("platform.health.checkedAt", { when: when(health.checkedAt) })}</p>
        </div>
        {refresh}
      </div>
      {failed && <p role="alert" className="text-[13px] text-danger">{failed}</p>}

      <section aria-labelledby="health-services" className="flex flex-col gap-3">
        <h2 id="health-services" className={SECTION_TITLE}>{t("platform.health.services")}</h2>
        <div className={TABLE_BOX}>
          <table className="w-full text-[13px]">
            <thead><tr>{(["name", "state", "note"] as const).map((key) => <th key={key} scope="col" className={TH}>{t(`platform.health.col.${key}`)}</th>)}</tr></thead>
            <tbody>
              {health.services.map((service) => (
                <tr key={service.id} data-health-service={service.id} className="border-t border-hairline/25">
                  <td className={`${TD} text-ink`}>{serviceName(service)}</td>
                  <td className={`${TD} whitespace-nowrap`}>
                    <span data-health-state={service.state} className={`inline-flex items-center gap-1.5 ${MARKS[service.state].tone}`}>
                      {MARKS[service.state].icon}<span className="text-ink">{t(`platform.health.state.${service.state}`)}</span>
                    </span>
                  </td>
                  <td className={`${TD} tabular-nums text-ink-secondary`}>{note(service)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {model && (
        <section data-health-model aria-labelledby="health-model" className="flex flex-col gap-3">
          <h2 id="health-model" className={SECTION_TITLE}>{t("platform.health.model")}</h2>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {figures.map(([key, value, icon, shown]) => (
              <StatCard key={key} icon={icon} label={t(`platform.health.model.${key}`)} value={value === null ? t("platform.health.notReported") : shown(value)} />
            ))}
          </dl>
        </section>
      )}

      {server && (
        <section data-health-server aria-labelledby="health-server" className="flex flex-col gap-3">
          <h2 id="health-server" className={SECTION_TITLE}>{t("platform.health.server")}</h2>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <StatCard icon={<Cpu size={16} />} label={t("platform.health.server.cpu")} value={percent(server.cpuPercent)} />
            <StatCard icon={<MemoryStick size={16} />} label={t("platform.health.server.memory")} value={percent(server.memoryPercent)} />
            <StatCard icon={<HardDrive size={16} />} label={t("platform.health.server.disk")} value={percent(server.diskPercent)} />
          </dl>
          {server.gpus.length > 0 && (
            <div className={TABLE_BOX}>
              <table className="w-full text-[13px]">
                <thead><tr>{(["gpu", "load", "gpuMemory", "temperature"] as const).map((key) => <th key={key} scope="col" className={TH}>{t(`platform.health.col.${key}`)}</th>)}</tr></thead>
                <tbody>
                  {server.gpus.map((gpu, index) => (
                    <tr key={index} data-health-gpu="" className="border-t border-hairline/25 tabular-nums">
                      <td className={`${TD} text-ink`}>{t("platform.health.gpu", { number: formatNumber(index + 1) })}</td>
                      <td className={TD}>{percent(gpu.loadPercent)}</td>
                      <td className={TD}>{percent(gpu.memoryPercent)}</td>
                      <td className={TD}>{gpu.temperatureC === null ? t("platform.health.notReported") : t("platform.health.celsius", { degrees: formatNumber(gpu.temperatureC) })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {health.alerts !== undefined && (
        <section data-health-alerts aria-labelledby="health-alerts" className="flex flex-col gap-3">
          <h2 id="health-alerts" className={SECTION_TITLE}>{t("platform.health.alerts")}</h2>
          {alertsUnread ? (
            <p className="inline-flex items-center gap-1.5 text-[13px] text-ink"><TriangleAlert size={14} aria-hidden className="text-warning" />{t("platform.health.alertsUnread")}</p>
          ) : firing.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-hairline/60 px-4 py-8 text-center">
              <BellOff size={20} aria-hidden className="text-ink-tertiary" />
              <p className="text-[13px] text-ink-secondary">{t("platform.health.noAlerts")}</p>
            </div>
          ) : (
            <div className={TABLE_BOX}>
              <table className="w-full text-[13px]">
                <thead><tr>{(["alert", "severity", "since"] as const).map((key) => <th key={key} scope="col" className={TH}>{t(`platform.health.col.${key}`)}</th>)}</tr></thead>
                <tbody>
                  {firing.map((alert) => (
                    <tr key={alert.name} data-health-alert={alert.name} className="border-t border-hairline/25">
                      <td className={`${TD} text-ink`}>{t(`platform.health.alert.${alert.name}`)}</td>
                      <td className={`${TD} whitespace-nowrap`}>
                        <span data-health-severity={alert.severity} className={`inline-flex items-center gap-1.5 ${SEVERITY[alert.severity].tone}`}>
                          {SEVERITY[alert.severity].icon}<span className="text-ink">{t(`platform.health.severity.${alert.severity}`)}</span>
                        </span>
                      </td>
                      <td className={`${TD} whitespace-nowrap tabular-nums text-ink-secondary`}>{when(alert.since)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <section data-health-activity aria-labelledby="health-activity" className="flex flex-col gap-3">
        <h2 id="health-activity" className={SECTION_TITLE}>{t("platform.health.activity")}</h2>
        <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatCard icon={<Sparkles size={16} />} label={t("platform.health.activity.turns")} value={formatNumber(activity.turns)} />
          <StatCard icon={<TriangleAlert size={16} />} label={t("platform.health.activity.failed")} {...(activity.failed ? { tone: "warning" as const } : {})}
            value={t("platform.health.failedShare", { count: formatNumber(activity.failed), percent: formatNumber(failedShare) })} />
          <StatCard icon={<Activity size={16} />} label={t("platform.health.activity.typical")} value={activity.typicalMs === null ? t("platform.health.notReported") : seconds(activity.typicalMs)} />
          <StatCard icon={<Gauge size={16} />} label={t("platform.health.activity.slowest")} value={activity.slowestMs === null ? t("platform.health.notReported") : seconds(activity.slowestMs)} />
        </dl>
      </section>

      <section data-health-failures aria-labelledby="health-failures" className="flex flex-col gap-3">
        <h2 id="health-failures" className={SECTION_TITLE}>{t("platform.health.failures")}</h2>
        <p className="text-[13px] text-ink-secondary">{t("platform.health.noText")}</p>
        {health.failures.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-hairline/60 px-4 py-8 text-center">
            <ListOrdered size={20} aria-hidden className="text-ink-tertiary" />
            <p className="text-[13px] text-ink-secondary">{t("platform.health.noFailures")}</p>
          </div>
        ) : (
          <div className={TABLE_BOX}>
            <table className="w-full text-[13px]">
              <thead><tr>{(["type", "count", "latest"] as const).map((key) => <th key={key} scope="col" className={TH}>{t(`platform.health.col.${key}`)}</th>)}</tr></thead>
              <tbody>
                {health.failures.map((failure) => (
                  <tr key={failure.type} data-health-failure={failure.type} className="border-t border-hairline/25">
                    <td className={TD}>{t(`platform.traces.class.${failure.type}`)}</td>
                    <td className={`${TD} tabular-nums`}>{formatNumber(failure.count)}</td>
                    <td className={`${TD} whitespace-nowrap tabular-nums text-ink-secondary`}>{when(failure.latestAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
