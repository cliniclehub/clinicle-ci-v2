// GET /api/platform/health: Clinicle support's Health tab (docs/features/monitoring/SPEC.md). Fixed values only: no URL,
// host, socket, key, error text or content. Shared by the server's builder (server/platform-health.ts) and the page.
import type { TraceErrorClass } from "./usage-trace.ts";

export const HEALTH_SERVICES = ["app", "python", "milvus", "documents", "sandbox", "speech", "stt", "engines", "embeddings", "monitoring"] as const;
export type HealthServiceId = (typeof HEALTH_SERVICES)[number];

/** `off`: not set up here. `starting` and `restarting` are the Python app's only. */
export type HealthState = "working" | "down" | "off" | "starting" | "restarting";

export interface HealthService {
  id: HealthServiceId;
  state: HealthState;
  /** The app server: when it started (ms). */
  since?: number;
  /** How long a working service took to answer. */
  ms?: number;
  /** A service that did not answer in time: the seconds waited. */
  waitedS?: number;
  /** AI engines: how many are available, of how many shown. */
  ready?: number;
  total?: number;
}

/** vLLM's own figures; each is null when the engine does not report it. */
export interface HealthModel {
  running: number | null;
  waiting: number | null;
  /** The median time to the first token, estimated from its histogram. */
  firstWordMs: number | null;
  /** Requests that ended in an error since the engine started. */
  failed: number | null;
  cachePercent: number | null;
}

/** Step 2: the overlay's alert rules (devops/deploy/monitoring/alerts.yml), each with its fixed severity. */
export const HEALTH_ALERTS = {
  MonitoringTargetDown: "warning", DiskAlmostFull: "warning", DiskFull: "critical", MemoryHigh: "warning", CpuHigh: "warning", GpuHot: "warning",
} as const;
export type HealthAlertName = keyof typeof HEALTH_ALERTS;

/** The server's figures from Prometheus, each null when it does not have it; per GPU in a fixed order, unnamed. */
export interface HealthServer {
  cpuPercent: number | null;
  memoryPercent: number | null;
  /** The fullest disk. */
  diskPercent: number | null;
  gpus: Array<{ loadPercent: number | null; memoryPercent: number | null; temperatureC: number | null }>;
}

/** A firing alert of one of the overlay's own rules: its fixed name and severity, and since when (ms), the earliest of its kind. */
export interface HealthAlert {
  name: HealthAlertName;
  severity: (typeof HEALTH_ALERTS)[HealthAlertName];
  since: number;
}

export interface PlatformHealth {
  checkedAt: number;
  services: HealthService[];
  /** Absent (null) when no configured engine reports vLLM's figures. */
  model: HealthModel | null;
  /** Today's turns from the usage ledger; the durations only over the turns that have both times. */
  activity: { turns: number; failed: number; typicalMs: number | null; slowestMs: number | null };
  /** Today's failed turns by class (usage-trace/support-view.ts errorClass), most first. */
  failures: Array<{ type: TraceErrorClass; count: number; latestAt: string }>;
  /** Both absent when server monitoring is not set up (no OMB_PROMETHEUS_URL). */
  server?: HealthServer;
  /** null when they could not be read. */
  alerts?: HealthAlert[] | null;
}
