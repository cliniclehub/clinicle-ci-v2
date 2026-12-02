// The soak's probe inside the Node server: loaded with NODE_OPTIONS=--import before the server's own code, it changes
// nothing the server does. Every OMB_SOAK_PROBE_EVERY_MS it appends one JSON line to OMB_SOAK_PROBE_FILE: the event
// loop's delay over the window (monitorEventLoopDelay) and its utilisation, memory, open file descriptors, active
// resources by type, and every request this process made on a Unix socket (the Python app's): how many are in flight
// by kind (`shadow:<library>` or `fwd:<route>`), how many started and ended, their statuses and durations.
//
// Only the server process records (argv[1] is be/ai/server/index.ts): NODE_OPTIONS also reaches the Node children the
// server spawns (the fake engine CLI, the MCP proxies), which load this file and do nothing.
import { appendFileSync, readdirSync } from "node:fs";
import { createRequire, register, syncBuiltinESMExports } from "node:module";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";

const file = process.env.OMB_SOAK_PROBE_FILE;
const isServer = /be[\\/]ai[\\/]server[\\/]index\.ts$/.test(process.argv[1] ?? "");

if (file && isServer) {
  // The shadow's own counts, read from createShadow's result (node_probe_hooks.mjs).
  register("./node_probe_hooks.mjs", import.meta.url);
  const require = createRequire(import.meta.url);
  const http = require("node:http");
  const every = Number(process.env.OMB_SOAK_PROBE_EVERY_MS) || 5_000;
  const inFlight = new Map();
  const started = new Map();
  const ended = new Map();
  const statuses = new Map();
  /** Durations (ms) of requests that ended in this window, by kind. */
  let durations = new Map();
  const bump = (map, key, by = 1) => map.set(key, (map.get(key) ?? 0) + by);

  const kindOf = (options) => {
    const path = String(options.path ?? "").split("?")[0];
    if (path.startsWith("/internal/shadow/")) return `shadow:${path.slice("/internal/shadow/".length)}`;
    return `fwd:${path.replace(/\/[a-f\d]{64}(?=\/|$)/g, "/:doc").replace(/^\/api\/bots\/[\w-]+\//, "/api/bots/:id/").replace(/^\/api\/usage\/traces\/.+$/, "/api/usage/traces/:id")}`;
  };

  const original = http.request;
  http.request = function probedRequest(...args) {
    const options = args[0];
    const request = original.apply(this, args);
    if (!options || typeof options !== "object" || typeof options.socketPath !== "string" || !options.socketPath.endsWith("app.sock")) return request;
    const kind = kindOf(options);
    const begun = performance.now();
    let done = false;
    bump(inFlight, kind);
    bump(started, kind);
    const finish = (status) => {
      if (done) return;
      done = true;
      bump(inFlight, kind, -1);
      bump(ended, kind);
      bump(statuses, `${kind} ${status}`);
      const list = durations.get(kind) ?? [];
      list.push(performance.now() - begun);
      durations.set(kind, list);
    };
    request.on("response", (response) => {
      response.on("end", () => finish(response.statusCode));
      response.on("error", () => finish("response-error"));
      response.on("close", () => finish(response.complete ? response.statusCode : "response-closed"));
    });
    request.on("timeout", () => finish("timeout"));
    request.on("error", (error) => finish(`error:${error.code ?? error.message}`));
    request.on("close", () => finish("closed"));
    return request;
  };
  syncBuiltinESMExports();

  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  let lastElu = performance.eventLoopUtilization();
  const quantile = (sorted, q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.round(q * (sorted.length - 1)))] : null;
  const ms = (ns) => Math.round(ns / 1e4) / 100;

  const sample = () => {
    const memory = process.memoryUsage();
    const elu = performance.eventLoopUtilization(lastElu);
    lastElu = performance.eventLoopUtilization();
    let fds = null;
    try { fds = readdirSync("/dev/fd").length; } catch { /* not on this platform */ }
    const resources = {};
    for (const type of process.getActiveResourcesInfo()) resources[type] = (resources[type] ?? 0) + 1;
    const windowDurations = {};
    for (const [kind, list] of durations) {
      list.sort((a, b) => a - b);
      windowDurations[kind] = { n: list.length, p50: quantile(list, 0.5), p95: quantile(list, 0.95), max: list.at(-1) };
    }
    durations = new Map();
    const line = {
      t: Date.now(), pid: process.pid,
      rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal, external: memory.external, arrayBuffers: memory.arrayBuffers,
      lag: { p50: ms(lag.percentile(50)), p99: ms(lag.percentile(99)), max: ms(lag.max), mean: ms(lag.mean) },
      elu: Math.round(elu.utilization * 1000) / 1000,
      fds, resources,
      shadowCounts: typeof globalThis.__soakShadowCounts === "function" ? globalThis.__soakShadowCounts() : null,
      shadowCallers: globalThis.__soakShadowCallers instanceof Map
        ? Object.fromEntries([...globalThis.__soakShadowCallers].sort((a, b) => b[1] - a[1]).slice(0, 40)) : null,
      sock: {
        inFlight: Object.fromEntries([...inFlight].filter(([, n]) => n)),
        started: Object.fromEntries(started), ended: Object.fromEntries(ended), statuses: Object.fromEntries(statuses),
        durations: windowDurations,
      },
    };
    lag.reset();
    try { appendFileSync(file, JSON.stringify(line) + "\n"); } catch { /* the soak's folder is gone */ }
  };
  setInterval(sample, every).unref();
  process.once("exit", sample);
}
