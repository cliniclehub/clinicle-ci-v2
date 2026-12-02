// docs/features/monitoring/SPEC.md: what GET /api/platform/health answers. Each service from what already decides its
// health, in parallel and bounded; vLLM's figures from an engine's own /metrics with its own key; today's turns from the
// usage ledger. Fakes and a throwaway server on a free port only.
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { HEALTH_ALERTS } from "../shared/platform-health.ts";
import { createPlatformHealth, SERVER_QUERIES, vllmFigures, type PlatformHealthDeps } from "./platform-health.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { appendUsage, type UsageRow } from "./usage-ledger.ts";

const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime();
const METRICS = `# HELP vllm:num_requests_running Number of requests in model execution batches.
# TYPE vllm:num_requests_running gauge
vllm:num_requests_running{engine="0",model_name="CANARY-model"} 2.0
vllm:num_requests_running{engine="1",model_name="CANARY-model"} 1.0
vllm:num_requests_waiting{engine="0",model_name="CANARY-model"} 4.0
vllm:kv_cache_usage_perc{engine="0",model_name="CANARY-model"} 0.375
vllm:request_success_total{engine="0",finished_reason="stop",model_name="CANARY-model"} 90.0
vllm:request_success_total{engine="0",finished_reason="error",model_name="CANARY-model"} 3.0
vllm:request_success_total{engine="0",finished_reason="length",model_name="CANARY-model"} 7.0
vllm:time_to_first_token_seconds_bucket{engine="0",le="0.1",model_name="CANARY-model"} 2.0
vllm:time_to_first_token_seconds_bucket{engine="0",le="0.5",model_name="CANARY-model"} 6.0
vllm:time_to_first_token_seconds_bucket{engine="0",le="1.0",model_name="CANARY-model"} 10.0
vllm:time_to_first_token_seconds_bucket{engine="0",le="+Inf",model_name="CANARY-model"} 10.0
vllm:time_to_first_token_seconds_count{engine="0",model_name="CANARY-model"} 10.0
`;

describe("vllmFigures", () => {
  it("sums the queues over the engine's series, reads the cache share, the errors and the median time to the first token", () => {
    // Half of 10 is 5: between 2 at 0.1 s and 6 at 0.5 s, three quarters of the way: 0.4 s.
    expect(vllmFigures(METRICS)).toEqual({ running: 3, waiting: 4, cachePercent: 37.5, failed: 3, firstWordMs: 400 });
  });

  it("leaves out what the engine does not report, and is null when it reports none of vLLM's names", () => {
    expect(vllmFigures("vllm:num_requests_waiting 0\n")).toEqual({ running: null, waiting: 0, cachePercent: null, failed: null, firstWordMs: null });
    expect(vllmFigures("vllm:request_success_total{finished_reason=\"stop\"} 5\n")).toMatchObject({ failed: 0 });
    expect(vllmFigures("vllm:time_to_first_token_seconds_bucket{le=\"+Inf\"} 0\n")).toBeNull();
    expect(vllmFigures("# llama.cpp\nllamacpp:requests_processing 1\n")).toBeNull();
    expect(vllmFigures("<html>CANARY</html>")).toBeNull();
  });

  it("reads only vLLM's five names, and a line of huge labels, wanted or not, costs it no time", () => {
    const huge = "a".repeat(200_000);
    const text = `other_metric{${huge}} 1\nvllm:num_requests_running{${huge}} 9\nvllm:num_requests_waiting{x="${huge}} 9\n${METRICS}`;
    const started = performance.now();
    expect(vllmFigures(text)).toEqual({ running: 3, waiting: 4, cachePercent: 37.5, failed: 3, firstWordMs: 400 });
    expect(performance.now() - started).toBeLessThan(500);
  });
});

let dir: string;
let server: Server | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-platform-health-"));
  // stt-config.ts reads these from the environment; each test sets its own.
  for (const name of ["OMB_SPEECH_URL", "OMB_STT_URL", "OMB_SPEECH_TOKEN"]) vi.stubEnv(name, undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
  await removeTempDir(dir);
});

/** Nothing set up: no Python app, documents, Milvus, speech, engines or embeddings. */
const base = (more: Partial<PlatformHealthDeps> = {}): PlatformHealthDeps => ({
  startedAt: 1_234, dataDir: dir, python: () => null, config: () => ({ documents: { enabled: false }, stt: { provider: "off" } }), policy: () => ({}),
  instances: () => ({}), engines: async () => [], env: {}, now: () => NOW, timeoutMs: 200,
  fetch: async () => { throw new Error("nothing is set up"); },
  ...more,
});
const stateOf = (answer: Awaited<ReturnType<ReturnType<typeof createPlatformHealth>>>) => Object.fromEntries(answer.services.map((one) => [one.id, one.state]));

describe("createPlatformHealth: the services", () => {
  it("says Not set up for whatever is not configured, and the app server is up since it started", async () => {
    const answer = await createPlatformHealth(base())();
    expect(answer.checkedAt).toBe(NOW);
    expect(answer.services.map((one) => one.id)).toEqual(["app", "python", "milvus", "documents", "sandbox", "speech", "stt", "engines", "embeddings", "monitoring"]);
    expect(answer.services[0]).toEqual({ id: "app", state: "working", since: 1_234 });
    expect(answer.services.slice(1).map((one) => one.state)).toEqual(Array(9).fill("off"));
    expect(answer.model).toBeNull();
    expect(["server" in answer, "alerts" in answer], "no Server or Alerts section without monitoring").toEqual([false, false]);
  });

  it("says Not set up for speech in the default compose, which sets both addresses but no speech token (stt-config.ts describeStt)", async () => {
    vi.stubEnv("OMB_SPEECH_URL", "http://speech:8000");
    vi.stubEnv("OMB_STT_URL", "http://stt:8000/v1");
    vi.stubEnv("OMB_SPEECH_TOKEN", "");
    const asked: string[] = [];
    const answer = await createPlatformHealth(base({ config: () => ({ documents: { enabled: false } }), fetch: (async (url: string) => { asked.push(url); return new Response("OK"); }) as typeof fetch }))();
    expect([stateOf(answer).speech, stateOf(answer).stt, asked]).toEqual(["off", "off", []]);
  });

  it("asks each configured service the way its own health check does, and words a failure, a refusal and a hang alike", async () => {
    vi.stubEnv("OMB_SPEECH_TOKEN", "CANARY-token");
    const asked: string[] = [];
    const health = createPlatformHealth(base({
      python: () => "restarting",
      env: { OMB_MILVUS_URL: "http://milvus:19530" },
      config: () => ({ documents: { socket: "/run/CANARY-documents.sock", sandboxSocket: "/run/CANARY-sandbox.sock" }, stt: { provider: "local", serviceUrl: "http://speech:8000", engineUrl: "http://stt:8000/v1" } }),
      documents: () => ({ health: async (role) => { asked.push(`documents:${role}`); if (role === "sandbox") throw new Error("CANARY-socket refused"); return {}; } }),
      instances: () => ({ local: { driver: "openai-compat", config: { url: "http://127.0.0.1:11434/v1", catalog: "ollama" } } }),
      embeddingStatus: async (url, model) => { asked.push(`embeddings:${url}:${model}`); return "model-not-pulled"; },
      engines: async () => [{ instanceId: "a", hidden: false, snapshot: { state: "available" } }, { instanceId: "b", snapshot: { state: "unavailable", reason: "CANARY-reason" } },
        { instanceId: "c", hidden: true, snapshot: { state: "unavailable" } }],
      fetch: (async (url: string) => {
        asked.push(url);
        if (url.startsWith("http://milvus")) return new Response("OK");
        if (url.startsWith("http://speech")) return new Response("CANARY-down", { status: 503 });
        if (url.startsWith("http://stt")) return new Promise<Response>(() => {});
        return new Response("", { status: 404 });
      }) as typeof fetch,
    }));
    const answer = await health();
    expect(asked).toEqual(expect.arrayContaining(["http://milvus:9091/healthz", "http://speech:8000/health", "http://stt:8000/health", "documents:render", "documents:sandbox",
      "embeddings:http://127.0.0.1:11434/api/embed:qwen3-embedding:0.6b"]));
    expect(stateOf(answer)).toEqual({ app: "working", python: "restarting", milvus: "working", documents: "working", sandbox: "down", speech: "down", stt: "down", engines: "working", embeddings: "down", monitoring: "off" });
    const by = Object.fromEntries(answer.services.map((one) => [one.id, one]));
    expect(by.milvus!.ms).toEqual(expect.any(Number));
    expect(by.stt).toEqual({ id: "stt", state: "down", waitedS: 1 });
    expect(by.engines).toEqual({ id: "engines", state: "working", ready: 1, total: 2 });
    expect(JSON.stringify(answer)).not.toMatch(/CANARY|milvus:|speech:|stt:|11434|\.sock/);
  });

  it("maps the Python app's state, and shows engines that are all unavailable as not answering", async () => {
    for (const [status, state] of [["ready", "working"], ["starting", "starting"], ["stopped", "down"]] as const) {
      expect(stateOf(await createPlatformHealth(base({ python: () => status }))()).python).toBe(state);
    }
    const none = await createPlatformHealth(base({ engines: async () => [{ snapshot: { state: "unavailable" } }] }))();
    expect(none.services.find((one) => one.id === "engines")).toEqual({ id: "engines", state: "down", ready: 0, total: 1 });
  });

  it("takes the embeddings address from a switched-on engine only", async () => {
    const asked: string[] = [];
    const health = (enabled: boolean) => createPlatformHealth(base({
      instances: () => ({ off: { driver: "openai-compat", enabled: false, config: { url: "http://127.0.0.1:11434/v1", catalog: "ollama" } },
        ...(enabled ? { on: { driver: "openai-compat", config: { url: "http://localhost:11435/v1", catalog: "ollama" } } } : {}) }),
      embeddingStatus: async (url) => { asked.push(url); return "ready"; },
    }))();
    expect(stateOf(await health(false)).embeddings).toBe("off");
    expect(stateOf(await health(true)).embeddings).toBe("working");
    expect(asked).toEqual(["http://localhost:11435/api/embed"]);
  });

  it("answers within its timeout when a check hangs, and when one throws", async () => {
    const started = Date.now();
    const answer = await createPlatformHealth(base({ python: () => { throw new Error("CANARY"); }, engines: () => new Promise(() => {}) }))();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(stateOf(answer)).toMatchObject({ python: "down", engines: "down" });
  });
});

describe("createPlatformHealth: the AI model's figures", () => {
  const listen = async (handle: (path: string, auth: string | undefined) => { status: number; body: string; location?: string }) => {
    server = createServer((req, res) => {
      const answer = handle(req.url ?? "", req.headers.authorization);
      res.writeHead(answer.status, answer.location ? { location: answer.location } : {});
      res.end(answer.body);
    });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it("reads <origin>/metrics of a configured OpenAI-compatible engine with that engine's own key", async () => {
    const seen: Array<[string, string | undefined]> = [];
    const origin = await listen((path, auth) => { seen.push([path, auth]); return { status: 200, body: METRICS }; });
    const answer = await createPlatformHealth(base({ fetch, instances: () => ({
      vllm: { driver: "openai-compat", config: { url: `${origin}/v1`, key: "CANARY-key" } },
      other: { driver: "anthropic", config: { url: `${origin}/other`, key: "CANARY-other-key" } },
    }) }))();
    expect(seen).toEqual([["/metrics", "Bearer CANARY-key"]]);
    expect(answer.model).toEqual({ running: 3, waiting: 4, cachePercent: 37.5, failed: 3, firstWordMs: 400 });
    expect(JSON.stringify(answer)).not.toMatch(/CANARY|127\.0\.0\.1/);
  });

  it("follows no redirect, and leaves the section out when nothing reads", async () => {
    const seen: string[] = [];
    const origin = await listen((path) => { seen.push(path); return path === "/metrics" ? { status: 302, body: "", location: "/elsewhere" } : { status: 200, body: METRICS }; });
    const answer = await createPlatformHealth(base({ fetch, instances: () => ({ vllm: { driver: "openai-compat", config: { url: `${origin}/v1`, key: "k" } } }) }))();
    expect(seen).toEqual(["/metrics"]);
    expect(answer.model).toBeNull();
  });

  it("reads a bounded number of bytes", async () => {
    const origin = await listen(() => ({ status: 200, body: `${"# padding\n".repeat(300_000)}${METRICS}` }));
    const answer = await createPlatformHealth(base({ fetch, instances: () => ({ vllm: { driver: "openai-compat", config: { url: `${origin}/v1`, key: "k" } } }) }))();
    expect(answer.model).toBeNull();
  });

  it("never asks a keyless engine away from this network: a provider's built-in entry the clinic did not set up", async () => {
    const asked: string[] = [];
    const answer = await createPlatformHealth(base({
      fetch: (async (url: string) => { asked.push(url); return new Response(METRICS); }) as typeof fetch,
      // A key variable of their own that nobody sets, so the workspace's key never stands in.
      instances: () => ({ cloud: { driver: "openai-compat", config: { url: "https://api.example.com/v1", apiKeyEnv: "OMB_TEST_UNSET_KEY" } },
        box: { driver: "openai-compat", config: { url: "http://vllm:8000/v1", apiKeyEnv: "OMB_TEST_UNSET_KEY" } } }),
    }))();
    expect(asked).toEqual(["http://vllm:8000/metrics"]);
    expect(answer.model).toMatchObject({ running: 3 });
  });

  it("skips a switched-off engine", async () => {
    const seen: string[] = [];
    const origin = await listen((path) => { seen.push(path); return { status: 200, body: METRICS }; });
    const answer = await createPlatformHealth(base({ fetch, instances: () => ({ vllm: { driver: "openai-compat", enabled: false, config: { url: `${origin}/v1`, key: "k" } } }) }))();
    expect([seen, answer.model]).toEqual([[], null]);
  });
});

describe("createPlatformHealth: server monitoring (step 2)", () => {
  type Sample = { metric: Record<string, string>; value: [number, string] };
  const vector = (result: Sample[]) => JSON.stringify({ status: "success", data: { resultType: "vector", result } });
  const gpu = (uuid: string, value: string): Sample => ({ metric: { uuid, name: "CANARY-card", instance: "CANARY-host:9835" }, value: [1, value] });
  const FIGURES: Record<string, Sample[]> = {
    [SERVER_QUERIES.cpu]: [{ metric: {}, value: [1, "12.25"] }],
    [SERVER_QUERIES.memory]: [{ metric: {}, value: [1, "NaN"] }],
    [SERVER_QUERIES.disk]: [{ metric: { mountpoint: "/CANARY" }, value: [1, "86.5"] }],
    [SERVER_QUERIES.gpuLoad]: [gpu("GPU-b", "40"), gpu("GPU-a", "97")],
    [SERVER_QUERIES.gpuMemory]: [gpu("GPU-a", "81.5"), gpu("GPU-b", "10")],
    [SERVER_QUERIES.gpuTemperature]: [gpu("GPU-a", "88")],
    [SERVER_QUERIES.gpuIndex]: [gpu("GPU-a", "1"), gpu("GPU-b", "0")],
  };
  const firing = (alertname: string, activeAt: string, state = "firing") => ({
    labels: { alertname, severity: "CANARY-severity", instance: "CANARY-host:9100", mountpoint: "/CANARY" },
    annotations: { summary: "CANARY summary" }, state, activeAt, value: "9.65e+01",
  });
  const ALERTS = JSON.stringify({ status: "success", data: { alerts: [
    firing("DiskFull", "2026-06-15T10:00:00Z"), firing("DiskFull", "2026-06-15T09:00:00Z"), firing("GpuHot", "2026-06-15T11:00:00Z"),
    firing("CpuHigh", "2026-06-15T11:30:00Z", "pending"), firing("CANARY-not-ours", "2026-06-15T08:00:00Z"),
  ] } });
  const prometheus = async (handle: (path: string, query: string | null) => { status: number; body: string }) => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "", "http://x");
      const answer = handle(url.pathname, url.searchParams.get("query"));
      res.writeHead(answer.status, answer.status === 302 ? { location: "/elsewhere" } : {});
      res.end(answer.body);
    });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it("reads the fixed queries and the overlay's own firing alerts, each by its fixed name, severity and since when, and nothing else", async () => {
    const seen: string[] = [];
    const url = await prometheus((path, query) => {
      seen.push(query ?? path);
      return path === "/-/ready" ? { status: 200, body: "Prometheus Server is Ready.\n" }
        : path === "/api/v1/alerts" ? { status: 200, body: ALERTS }
        : path === "/api/v1/query" ? { status: 200, body: vector(FIGURES[query ?? ""] ?? []) } : { status: 404, body: "" };
    });
    const answer = await createPlatformHealth(base({ fetch, env: { OMB_PROMETHEUS_URL: `${url}/` } }))();
    expect(seen.sort()).toEqual(["/-/ready", "/api/v1/alerts", ...Object.values(SERVER_QUERIES)].sort());
    expect(answer.services.at(-1)).toEqual({ id: "monitoring", state: "working", ms: expect.any(Number) });
    // Memory reads NaN and GPU-b has no temperature: absent, never zero. The GPUs in nvidia-smi's order, without their labels.
    expect(answer.server).toEqual({ cpuPercent: 12.3, memoryPercent: null, diskPercent: 86.5, gpus: [
      { loadPercent: 40, memoryPercent: 10, temperatureC: null }, { loadPercent: 97, memoryPercent: 81.5, temperatureC: 88 }] });
    expect(answer.alerts).toEqual([
      { name: "DiskFull", severity: "critical", since: Date.parse("2026-06-15T09:00:00Z") },
      { name: "GpuHot", severity: "warning", since: Date.parse("2026-06-15T11:00:00Z") },
    ]);
    expect(JSON.stringify(answer)).not.toMatch(/CANARY|127\.0\.0\.1|GPU-/);
  });

  it("knows exactly the overlay's rules, with their severities, and counts the disks they count", () => {
    const rules = (parse(readFileSync(new URL("../../../devops/deploy/monitoring/alerts.yml", import.meta.url), "utf8")) as {
      groups: Array<{ rules: Array<{ alert: string; expr: string; labels: { severity: string } }> }> }).groups.flatMap((group) => group.rules);
    expect(Object.fromEntries(rules.map((rule) => [rule.alert, rule.labels.severity]))).toEqual(HEALTH_ALERTS);
    const used = SERVER_QUERIES.disk.slice("max(".length, -1);
    for (const name of ["DiskAlmostFull", "DiskFull"]) expect(rules.find((rule) => rule.alert === name)!.expr.replace(/ > \d+( <= \d+)?\)/, ")")).toBe(`(${used.replace(" and on", ") and on")}`);
  });

  it("says Not answering when Prometheus does not answer, with no figure and alerts that could not be read", async () => {
    const answer = await createPlatformHealth(base({ env: { OMB_PROMETHEUS_URL: "http://prometheus:9090" }, fetch: () => new Promise<Response>(() => {}) }))();
    expect(answer.services.at(-1)).toEqual({ id: "monitoring", state: "down", waitedS: 1 });
    expect([answer.server, answer.alerts]).toEqual([{ cpuPercent: null, memoryPercent: null, diskPercent: null, gpus: [] }, null]);
  });

  it("follows no redirect and reads alerts it cannot parse as not read", async () => {
    const seen: string[] = [];
    const url = await prometheus((path) => {
      seen.push(path);
      return path === "/api/v1/alerts" ? { status: 200, body: "{\"status\":\"success\",\"data\":{\"alerts\":[CANARY" } : { status: 302, body: "" };
    });
    const answer = await createPlatformHealth(base({ fetch, env: { OMB_PROMETHEUS_URL: url } }))();
    expect(seen).not.toContain("/elsewhere");
    expect([answer.services.at(-1)?.state, answer.server?.cpuPercent, answer.alerts]).toEqual(["down", null, null]);
  });
});

describe("createPlatformHealth: today's activity", () => {
  const row = (at: Date, more: Partial<UsageRow> = {}): Omit<UsageRow, "at"> & { at: string } => ({
    at: at.toISOString(), botId: "b1", botName: "CANARY-bot", threadId: "t1", instanceId: "i", driverKind: "fake", model: "m", input: 1, output: 1, costUsd: null,
    trigger: { kind: "user", email: "CANARY@clinic.example" }, ...more,
  });
  const turn = (startHour: number, seconds: number, more: Partial<UsageRow> = {}) => {
    const start = new Date(2026, 5, 15, startHour);
    return row(new Date(start.getTime() + seconds * 1000), { startedAt: start.toISOString(), endedAt: new Date(start.getTime() + seconds * 1000).toISOString(), ...more });
  };

  it("counts today's turns and failures, times only the timed ones, and classes failures as support's traces do, without their text", async () => {
    await appendUsage(dir, row(new Date(2026, 5, 14, 23), { outcome: { status: "error", reason: "timed out" } }));
    for (let second = 1; second <= 18; second++) await appendUsage(dir, turn(8, second));
    await appendUsage(dir, turn(9, 100, { outcome: { status: "error", reason: "CANARY: request timed out" } }));
    await appendUsage(dir, turn(10, 20, { outcome: { status: "error", reason: "429 Too Many Requests CANARY" } }));
    await appendUsage(dir, row(new Date(2026, 5, 15, 11), { outcome: { status: "error", reason: "CANARY ETIMEDOUT" } }));
    await appendUsage(dir, row(new Date(2026, 5, 15, 11, 30), { outcome: { status: "error" } }));
    await appendUsage(dir, row(new Date(2026, 5, 15, 11, 40), { outcome: { status: "interrupted", reason: "cancelled" } }));
    const answer = await createPlatformHealth(base())();
    // 20 timed turns of 1..18, 20 and 100 seconds: the median is the 10th, the slowest 5% begins at the 19th.
    expect(answer.activity).toEqual({ turns: 23, failed: 4, typicalMs: 10_000, slowestMs: 20_000 });
    expect(answer.failures).toEqual([
      { type: "timeout", count: 2, latestAt: new Date(2026, 5, 15, 11).toISOString() },
      { type: "other", count: 1, latestAt: new Date(2026, 5, 15, 11, 30).toISOString() },
      { type: "rate_limited", count: 1, latestAt: new Date(2026, 5, 15, 10, 0, 20).toISOString() },
    ]);
    expect(JSON.stringify(answer)).not.toMatch(/CANARY/);
  });

  it("has no durations and no failures on a quiet day", async () => {
    await appendUsage(dir, row(new Date(2026, 5, 15, 9)));
    const answer = await createPlatformHealth(base())();
    expect([answer.activity, answer.failures]).toEqual([{ turns: 1, failed: 0, typicalMs: null, slowestMs: null }, []]);
  });
});
