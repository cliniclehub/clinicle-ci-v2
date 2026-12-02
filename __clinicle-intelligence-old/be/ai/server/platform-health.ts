// Clinicle support's Health tab (docs/features/monitoring/SPEC.md): GET /api/platform/health, built here and served by
// routes/platform.ts. Each service is judged by what already decides its health (the Python app's sidecar status, the
// documents client's health call, the compose healthchecks' paths for Milvus, speech and stt, the engine list,
// embeddingModelStatus); every check runs at once, bounded by HEALTH_TIMEOUT_MS, and one that fails or hangs is only
// that service's "down". vLLM's figures come from <origin>/metrics of a configured OpenAI-compatible engine, with that
// engine's own key, no redirect and a bounded read. Today's activity is the usage ledger's, its failures classed as
// support's traces class them. The answer is built from fixed values: never a URL, socket, key, error text or content.
// Read-only, nothing stored. Step 2: with OMB_PROMETHEUS_URL (devops/deploy/monitoring/), the server's figures from fixed
// queries and the firing alerts of the overlay's own rules, by their fixed names; no label or text of Prometheus's.
import { HEALTH_ALERTS, type HealthAlert, type HealthAlertName, type HealthModel, type HealthServer, type HealthService, type HealthServiceId,
  type PlatformHealth } from "../shared/platform-health.ts";
import type { TraceErrorClass } from "../shared/usage-trace.ts";
import type { InstanceConfigMap } from "./contracts.ts";
import type { DataProtectionPolicy } from "./data-protection/policy.ts";
import { documentsReady, documentsSandboxReady, documentsSettings, type DocumentsConfig, type DocumentsSettings } from "./documents-config.ts";
import { createDocumentsClient, responseBound, type DocumentsClient } from "./documents/client.ts";
import { onThisNetwork, openAICompatEndpoint } from "./drivers/openai-compat.ts";
import { DEFAULT_EMBEDDING_MODEL, embeddingModelStatus, loopbackEmbeddingUrl, type EmbeddingModelStatus } from "./knowledge-base/embeddings.ts";
import type { PythonAppStatus } from "./python-app/sidecar.ts";
import { describeStt, sttSettings, type SttConfig } from "./stt-config.ts";
import { errorClass } from "./usage-trace/support-view.ts";
import { readUsage, type UsageRow } from "./usage-ledger.ts";

export const HEALTH_TIMEOUT_MS = 4_000;
/** vLLM's /metrics is some tens of kilobytes; anything past this is not read. */
export const METRICS_MAX_BYTES = 2 * 1024 * 1024;
/** Prometheus's answers to the fixed queries and its alert list are a few kilobytes; anything past this is not read. */
export const PROMETHEUS_MAX_BYTES = 1024 * 1024;
/** Each writable disk's share used, but memory-backed ones (devops/deploy/monitoring/alerts.yml has the same expression):
 * a read-only one, such as a mounted image, is full by design. */
const DISKS = 'fstype!~"tmpfs|ramfs"';
const DISK_USED = `100 * (1 - node_filesystem_avail_bytes{${DISKS}} / node_filesystem_size_bytes{${DISKS}}) and on (instance, device, mountpoint) node_filesystem_readonly == 0`;
/** The only queries asked of Prometheus: the host's from node-exporter, each GPU's from gpu-exporter (by its uuid label). */
export const SERVER_QUERIES = {
  cpu: '100 * (1 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m])))',
  memory: "max(100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes))",
  disk: `max(${DISK_USED})`,
  gpuLoad: "100 * nvidia_smi_utilization_gpu_ratio",
  gpuMemory: "100 * nvidia_smi_memory_used_bytes / nvidia_smi_memory_total_bytes",
  gpuTemperature: "nvidia_smi_temperature_gpu",
  gpuIndex: "nvidia_smi_index",
} as const;
/** The compose healthcheck's port for Milvus (devops/deploy/compose.yaml). */
const MILVUS_HEALTH_PORT = "9091";

export interface PlatformHealthDeps {
  startedAt: number;
  dataDir: string;
  /** The Python app's status; null when it is off here. */
  python(): PythonAppStatus | null;
  /** The server's settings, read at each check. */
  config(): { documents?: DocumentsConfig; stt?: SttConfig };
  policy(): Pick<DataProtectionPolicy, "documents" | "unreadable" | "untrusted">;
  /** The engines' entries as the registry loads them (index.ts providerConfigs). */
  instances(): InstanceConfigMap;
  /** The engines as /api/health/engines reads them (index.ts describeInstances). */
  engines(): Promise<readonly unknown[]>;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  documents?: (settings: DocumentsSettings) => Pick<DocumentsClient, "health">;
  embeddingStatus?: (url: string, model: string) => Promise<EmbeddingModelStatus>;
  timeoutMs?: number;
  now?(): number;
}

type Found = Omit<HealthService, "id">;

/** The only names read; every other line is skipped before it is looked into. */
const VLLM_NAMES = ["vllm:num_requests_running", "vllm:num_requests_waiting", "vllm:kv_cache_usage_perc", "vllm:request_success_total",
  "vllm:time_to_first_token_seconds_bucket"] as const;
/** vLLM's lines are a few hundred characters; a longer one is skipped unread. */
const MAX_LINE = 4_096;

/** `key="value",…` in one pass. */
function labelsOf(body: string): Record<string, string> {
  const labels: Record<string, string> = {};
  let at = 0;
  for (;;) {
    const equals = body.indexOf("=\"", at);
    if (equals < 0) return labels;
    let value = "";
    let end = equals + 2;
    for (; end < body.length && body[end] !== "\""; end++) value += body[end] === "\\" ? body[++end] ?? "" : body[end];
    labels[body.slice(at, equals).replace(/^[\s,]+/, "")] = value;
    at = end + 1;
  }
}

/** The wanted Prometheus samples: name, labels and value. */
function* samples(text: string): Generator<{ name: string; labels: Record<string, string>; value: number }> {
  for (const line of text.split("\n")) {
    if (line.length > MAX_LINE || !line.startsWith("vllm:")) continue;
    const name = VLLM_NAMES.find((wanted) => line.startsWith(wanted) && (line[wanted.length] === "{" || line[wanted.length] === " "));
    if (!name) continue;
    const close = line[name.length] === "{" ? line.indexOf("}", name.length) : name.length - 1;
    if (close < 0) continue;
    const raw = line.slice(close + 1).trim().split(" ")[0];
    const value = raw === "+Inf" ? Infinity : Number(raw);
    if (raw && !Number.isNaN(value)) yield { name, labels: close >= name.length ? labelsOf(line.slice(name.length + 1, close)) : {}, value };
  }
}

/** The median of a cumulative histogram, linear within its bucket; the last finite bound when it lies past them. */
function medianOf(buckets: Map<number, number>): number | null {
  const sorted = [...buckets].sort(([a], [b]) => a - b);
  const total = sorted.at(-1)?.[1] ?? 0;
  if (!(total > 0)) return null;
  let lower = 0;
  let below = 0;
  for (const [bound, count] of sorted) {
    if (count >= total / 2) {
      if (!Number.isFinite(bound)) return lower;
      return count === below ? lower : lower + (bound - lower) * (total / 2 - below) / (count - below);
    }
    lower = bound;
    below = count;
  }
  return null;
}

/** vLLM's figures from its /metrics text, each null when absent; null when it reports none of them. */
export function vllmFigures(text: string): HealthModel | null {
  const sums = new Map<string, number>();
  let cache: number | null = null;
  let failed: number | null = null;
  const buckets = new Map<number, number>();
  for (const { name, labels, value } of samples(text)) {
    if (name === "vllm:num_requests_running" || name === "vllm:num_requests_waiting") sums.set(name, (sums.get(name) ?? 0) + value);
    else if (name === "vllm:kv_cache_usage_perc") cache = Math.max(cache ?? 0, value);
    else if (name === "vllm:request_success_total") failed = (failed ?? 0) + (labels.finished_reason === "error" ? value : 0);
    else if (name === "vllm:time_to_first_token_seconds_bucket" && labels.le !== undefined) {
      const bound = labels.le === "+Inf" ? Infinity : Number(labels.le);
      if (!Number.isNaN(bound)) buckets.set(bound, (buckets.get(bound) ?? 0) + value);
    }
  }
  const median = medianOf(buckets);
  const figures: HealthModel = {
    running: sums.get("vllm:num_requests_running") ?? null, waiting: sums.get("vllm:num_requests_waiting") ?? null,
    cachePercent: cache === null ? null : Math.round(cache * 1000) / 10, failed, firstWordMs: median === null ? null : Math.round(median * 1000),
  };
  return Object.values(figures).some((value) => value !== null) ? figures : null;
}

/** At most `max` bytes of a body, whole lines only once it is cut. */
async function boundedText(body: ReadableStream<Uint8Array>, max: number): Promise<string> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > max) {
      chunks.push(value.subarray(0, max - size));
      cut = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return cut ? text.slice(0, text.lastIndexOf("\n") + 1) : text;
}

/** A figure to one decimal; null for NaN, infinities and what is not a number. */
const figure = (raw: unknown): number | null => {
  const value = typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
};

const percentile = (sorted: readonly number[], share: number) => (sorted.length ? sorted[Math.ceil(share * sorted.length) - 1]! : null);

/** Today's turns, failures and durations; the failures by class, most first, then the latest first. */
function activityOf(rows: readonly UsageRow[]): Pick<PlatformHealth, "activity" | "failures"> {
  const durations = rows.flatMap((row) => {
    const start = Date.parse(row.startedAt ?? ""), end = Date.parse(row.endedAt ?? "");
    return Number.isFinite(start) && Number.isFinite(end) && end >= start ? [end - start] : [];
  }).sort((a, b) => a - b);
  const failed = rows.filter((row) => row.outcome?.status === "error");
  const classes = new Map<TraceErrorClass, { count: number; latestAt: string }>();
  for (const row of failed) {
    const type = errorClass(row.outcome?.reason ?? "", "other");
    const known = classes.get(type);
    classes.set(type, { count: (known?.count ?? 0) + 1, latestAt: known && known.latestAt > row.at ? known.latestAt : row.at });
  }
  return {
    activity: { turns: rows.length, failed: failed.length, typicalMs: percentile(durations, 0.5), slowestMs: percentile(durations, 0.95) },
    failures: [...classes].map(([type, { count, latestAt }]) => ({ type, count, latestAt }))
      .sort((a, b) => b.count - a.count || (a.latestAt < b.latestAt ? 1 : a.latestAt > b.latestAt ? -1 : 0)),
  };
}

export function createPlatformHealth(deps: PlatformHealthDeps): () => Promise<PlatformHealth> {
  const send = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? HEALTH_TIMEOUT_MS;
  const env = deps.env ?? process.env;
  const clientFor = deps.documents ?? ((settings: DocumentsSettings) => createDocumentsClient({ socket: settings.socket, sandboxSocket: settings.sandboxSocket, maxResponseBytes: responseBound(settings) }));
  const embeddingStatus = deps.embeddingStatus ?? ((url: string, model: string) => embeddingModelStatus(url, model));

  /** The check, or `down` once it throws or outlasts timeoutMs (the seconds waited are said). */
  const bounded = async <T>(run: (signal: AbortSignal) => Promise<T> | T, late: T): Promise<T> => {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<T>((resolve) => { timer = setTimeout(() => { controller.abort(); resolve(late); }, timeoutMs); });
    try {
      return await Promise.race([Promise.resolve().then(() => run(controller.signal)), waited]);
    } finally {
      clearTimeout(timer);
    }
  };
  const check = (id: HealthServiceId, run: (signal: AbortSignal) => Promise<Found> | Found): Promise<HealthService> =>
    bounded(run, { state: "down", waitedS: Math.ceil(timeoutMs / 1000) } as Found).then((found) => ({ id, ...found }), () => ({ id, state: "down" }));
  /** Working with the time it took when `asked` is true, else down. */
  const timed = async (asked: () => Promise<boolean>): Promise<Found> => {
    const start = performance.now();
    return (await asked()) ? { state: "working", ms: Math.round(performance.now() - start) } : { state: "down" };
  };
  const answers = async (url: string, signal: AbortSignal) => {
    const response = await send(url, { redirect: "manual", signal });
    await response.body?.cancel();
    return response.status >= 200 && response.status < 300;
  };
  const OFF: Found = { state: "off" };

  const metrics = async (url: string, key: string, signal: AbortSignal): Promise<HealthModel | null> => {
    const response = await send(`${new URL(url).origin}/metrics`, { redirect: "manual", signal, headers: key ? { authorization: `Bearer ${key}` } : {} });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      return null;
    }
    return vllmFigures(await boundedText(response.body, METRICS_MAX_BYTES));
  };
  /** The first configured OpenAI-compatible engine, in the config's order, whose /metrics reads as vLLM's. One with no
   * key is asked only on this network or under a one-word host name (a container's): a provider's built-in entry with no
   * key is not one the clinic set up. */
  const model = async (): Promise<HealthModel | null> => {
    const targets = new Map<string, { url: string; key: string }>();
    for (const entry of Object.values(deps.instances())) {
      if (entry.driver !== "openai-compat" || entry.enabled === false) continue;
      const endpoint = openAICompatEndpoint(entry.config, { ...entry.environment });
      if (!endpoint) continue;
      try {
        const { origin, hostname } = new URL(endpoint.url);
        if (endpoint.key || onThisNetwork(endpoint.url) || !hostname.includes(".")) targets.set(`${origin}\0${endpoint.key}`, endpoint);
      } catch { /* not a URL */ }
    }
    const read = await Promise.all([...targets.values()].map(({ url, key }) => bounded((signal) => metrics(url, key, signal), null).catch(() => null)));
    return read.find((figures) => figures !== null) ?? null;
  };

  const prometheusUrl = env.OMB_PROMETHEUS_URL?.replace(/\/+$/, "");
  /** Prometheus's JSON `data` at a path, or null: no redirect, a bounded read, status "success" only. */
  const prometheus = (path: string) => bounded(async (signal): Promise<unknown> => {
    const response = await send(`${prometheusUrl}${path}`, { redirect: "manual", signal });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      return null;
    }
    const answer: unknown = JSON.parse(await boundedText(response.body, PROMETHEUS_MAX_BYTES));
    return Object(answer).status === "success" ? Object(answer).data : null;
  }, null).catch(() => null);
  /** A query's samples, by their `uuid` label ("" without one), each value a figure. */
  const query = async (expression: string): Promise<Map<string, number | null>> => {
    const data = await prometheus(`/api/v1/query?query=${encodeURIComponent(expression)}`);
    const result: unknown = Object(data).resultType === "vector" ? Object(data).result : [];
    return new Map(Array.isArray(result) ? result.map((sample) => [String(Object(Object(sample).metric).uuid ?? ""), figure(Object(sample).value?.[1])]) : []);
  };
  const server = async (): Promise<HealthServer> => {
    const [cpu, memory, disk, load, used, temperature, index] = await Promise.all(Object.values(SERVER_QUERIES).map(query));
    const one = (read: Map<string, number | null>) => read.get("") ?? null;
    const gpus = [...new Set([...load.keys(), ...used.keys(), ...temperature.keys()])].filter(Boolean)
      .sort((a, b) => (index.get(a) ?? Infinity) - (index.get(b) ?? Infinity) || (a < b ? -1 : a > b ? 1 : 0));
    return {
      cpuPercent: one(cpu), memoryPercent: one(memory), diskPercent: one(disk),
      gpus: gpus.map((uuid) => ({ loadPercent: load.get(uuid) ?? null, memoryPercent: used.get(uuid) ?? null, temperatureC: temperature.get(uuid) ?? null })),
    };
  };
  /** The firing alerts whose rule is one of the overlay's own, one per name, since the earliest; null when not read. */
  const alerts = async (): Promise<HealthAlert[] | null> => {
    const listed: unknown = Object(await prometheus("/api/v1/alerts")).alerts;
    if (!Array.isArray(listed)) return null;
    const since = new Map<HealthAlertName, number>();
    for (const alert of listed) {
      const name = String(Object(Object(alert).labels).alertname);
      const at = Date.parse(String(Object(alert).activeAt));
      if (Object(alert).state !== "firing" || !Object.hasOwn(HEALTH_ALERTS, name) || !Number.isFinite(at)) continue;
      since.set(name as HealthAlertName, Math.min(since.get(name as HealthAlertName) ?? Infinity, at));
    }
    return [...since].map(([name, at]) => ({ name, severity: HEALTH_ALERTS[name], since: at })).sort((a, b) => a.since - b.since);
  };

  return async () => {
    const cfg = deps.config();
    const documents = documentsSettings(cfg);
    const client = clientFor(documents);
    const healthWait = Math.min(documents.healthTimeoutMs, timeoutMs);
    const speech = sttSettings(cfg);
    // The app's own rule (describeStt): no address or no speech token is not set up. The default compose sets both
    // addresses whether or not the speech services run. The data protection decision does not matter here.
    const local = speech.provider === "local" && describeStt(cfg, () => ({ allowed: true, destination: { kind: "local", engine: "" } })).ready;
    const milvus = env.OMB_MILVUS_URL;
    const embeddings = Object.values(deps.instances()).filter((entry) => entry.enabled !== false).map((entry) => loopbackEmbeddingUrl(entry.config)).find(Boolean);

    const [services, figures, monitoring] = await Promise.all([Promise.all([
      Promise.resolve<HealthService>({ id: "app", state: "working", since: deps.startedAt }),
      check("python", () => {
        const status = deps.python();
        return status === null ? OFF : { state: status === "ready" ? "working" : status === "stopped" ? "down" : status };
      }),
      check("milvus", (signal) => {
        if (!milvus) return OFF;
        const url = new URL(milvus);
        url.port = MILVUS_HEALTH_PORT;
        url.pathname = "/healthz";
        return timed(() => answers(url.href, signal));
      }),
      check("documents", () => (documentsReady(cfg) ? timed(() => client.health("render", healthWait).then(() => true)) : OFF)),
      check("sandbox", () => (documentsSandboxReady(cfg, deps.policy()) ? timed(() => client.health("sandbox", healthWait).then(() => true)) : OFF)),
      check("speech", (signal) => (local && speech.serviceUrl ? timed(() => answers(new URL("/health", speech.serviceUrl).href, signal)) : OFF)),
      check("stt", (signal) => (local && speech.engineUrl ? timed(() => answers(new URL("/health", speech.engineUrl).href, signal)) : OFF)),
      check("engines", async () => {
        const shown = (await deps.engines()).filter((one) => Object(one).hidden !== true);
        const ready = shown.filter((one) => Object(Object(one).snapshot).state === "available").length;
        return { state: shown.length === 0 ? "off" : ready > 0 ? "working" : "down", ...(shown.length ? { ready, total: shown.length } : {}) };
      }),
      check("embeddings", () => (embeddings
        ? timed(async () => (await embeddingStatus(embeddings, env.OMB_KNOWLEDGE_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL)) === "ready")
        : OFF)),
      check("monitoring", (signal) => (prometheusUrl ? timed(() => answers(`${prometheusUrl}/-/ready`, signal)) : OFF)),
    ]), model(), prometheusUrl ? Promise.all([server(), alerts()]) : null]);

    const at = new Date(now());
    const rows = readUsage(deps.dataDir, { from: new Date(at.getFullYear(), at.getMonth(), at.getDate()), to: at });
    return { checkedAt: at.getTime(), services, model: figures, ...activityOf(rows), ...(monitoring ? { server: monitoring[0], alerts: monitoring[1] } : {}) };
  };
}
