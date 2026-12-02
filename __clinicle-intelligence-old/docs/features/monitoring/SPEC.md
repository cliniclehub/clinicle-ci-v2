# Monitoring, step 1: the Health tab on the Clinicle support page

Approved 2026-12-01 from a mock-up. Clinicle support (the platform admin) only. Step 2 (server CPU, GPU, disk and
alerts with Prometheus and Grafana) is not part of this.

## Screen

A "Health" tab, second after Overview in `fe/desktop/src/platform/PlatformHome.tsx`, in `SupportHealth.tsx`, built
like the other Support tabs (plain `call`, no app store, the existing classes and parts). From the top:

1. A banner: how many services are not answering and their names, or that every service checked is working; the time
   of the check; a **Refresh** button.
2. **Services**, a table of name, state (Working / Not answering / Not set up; Starting or Restarting for the Python
   app) and a short fixed note (up since, answer time in ms, "No reply within N s").
3. **AI model**: Answering now, Waiting in line, Time to first word (typical), Failed requests (since the model
   started), Model memory cache (% of capacity). **Leave the whole section out when no figures can be read.**
4. **Activity today**: Turns, Failed (count and %), Typical turn, Slowest 5%.
5. **Failed turns today, by type**: type, count, time of the latest. Says that no message, answer or error text is shown.

No "Server" placeholder is built. State is shown in words and a mark, never by color alone. Every string is in the
locale files, by the rules their tests enforce. Works right to left and at phone width.

## Data: `GET /api/platform/health`

- Services: App server, Python app, Knowledge search (Milvus), Documents, Code sandbox, Speech service, Speech
  engine, AI engines, Embeddings. Reuse what already decides each one's health (sidecar status, the documents client's
  `health`, the documents tools' own sandbox heartbeat rule, the compose healthchecks' paths for Milvus, speech and
  stt, `describeInstances`, `embeddingModelStatus`). A service that is not configured is "Not set up", never
  "Not answering".
- Checks run in parallel, each with a short timeout (5 s or less); one failing or hanging never fails the answer.
- AI model figures: from `<origin>/metrics` of an OpenAI-compatible engine the clinic has configured, sending that
  engine's own API key to that same origin and nowhere else, following no redirect to another origin, reading a
  bounded number of bytes. Only vLLM's names are read: `vllm:num_requests_running`, `vllm:num_requests_waiting`,
  `vllm:kv_cache_usage_perc`, `vllm:request_success_total{finished_reason="error"}`,
  `vllm:time_to_first_token_seconds_bucket` (median estimated from the buckets). Anything else: section absent.
- Activity: from the usage ledger (`usage-ledger.ts` rows of today), failures classed as support's traces class them
  (`usage-trace/support-view.ts`). Rows without times count as turns and are left out of the durations.

## Commands and rules

- Only a platform session: `PLATFORM_ROUTES` gets `GET /api/platform/health` with `settings-server.view`, the handler
  answers `platform_only` to everyone else, and the Python app never serves it. No new permission or role.
- The answer is built field by field from fixed values: no URL, host, socket path, token, key, pid of others, error
  text, message, answer, bot prompt, task title or person. Engine names and model ids are the only configured strings
  (support already sees them on the Engines tab).
- Read-only. No restart or any other action. Nothing is stored; no history.
- The page is read when opened and on Refresh only, never on a timer: each request is written to the support log
  before it runs, as every support request is.
- `docs/clinic-roles-guide.md` lists the new tab.

# Step 2: server health, alerts and log search (Linux server)

Decided 2026-12-01: the target is a Linux server; alerts are shown on the platform admin page only (no email or chat);
log search is for the server operator only, because logs can hold names and error text that Clinicle support must
never see.

## Files: `devops/deploy/monitoring/`

An overlay for the Compose files in `devops/deploy/` (`docker compose -f compose.yaml -f
monitoring/compose.monitoring.yaml up -d`), its configuration files and a README for the operator.

- `node-exporter` (CPU, memory, disk of the host), `gpu-exporter` (nvidia-smi based, Compose profile `gpu`),
  `prometheus` (scrapes them, evaluates the alert rules, 30 days kept).
- `loki` (logs kept 14 days), `alloy` (collects the containers' logs), `grafana` (search them; Loki data source
  provisioned).
- Image versions are pinned.

## App

- `OMB_PROMETHEUS_URL` (set by the overlay). `GET /api/platform/health` gains:
  - a service "Server monitoring": Not set up / Working / Not answering;
  - `server`: CPU, memory and fullest disk as percentages, and per GPU load, memory and temperature, from fixed
    queries. A figure Prometheus does not have is absent, never zero;
  - `alerts`: the firing alerts whose rule name is one of the overlay's own, each as that fixed name, severity and
    since when. No label, annotation or text from Prometheus is passed on.
- The Health tab gains "Server" and "Alerts" sections, left out when monitoring is not set up. The banner counts
  firing alerts: it never says everything is working while one fires or while alerts could not be read.
- Alert rules: a monitoring target down; disk over 85% (warning) and 95% (critical); memory over 90% for 10 min; CPU
  over 90% for 15 min; GPU temperature over 85 C for 5 min.

## Commands and rules

- Everything in step 1's rules still holds.
- Nothing is published on a network but Grafana, on 127.0.0.1 only, with a password the operator must set (no
  default; the stack refuses to start without it).
- `omb` (where bots run commands) must not be able to reach Loki, Grafana or Alloy: they are on a network `omb` does
  not join. `omb` reaches Prometheus only, whose admin and lifecycle APIs stay off and which holds numbers only.
- No exporter gets more of the host than it needs (read-only mounts, no privileged containers). Alloy's access to the
  Docker socket is stated in the README as the root-equivalent access it is.
