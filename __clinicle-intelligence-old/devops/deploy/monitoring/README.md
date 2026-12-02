# Server monitoring

For the server operator. An overlay for the Compose files in `devops/deploy/` that adds the server's CPU, memory, disk
and GPU figures, alerts and log search (docs/features/monitoring/SPEC.md, step 2).

| Service | What it does |
|---|---|
| `node-exporter` | The host's CPU, memory and disks, from a read-only view of `/` |
| `gpu-exporter` | Each NVIDIA GPU's load, memory and temperature, from `nvidia-smi` (only with `--profile gpu`) |
| `prometheus` | Reads both every 15 s, evaluates the alert rules (`alerts.yml`), keeps 30 days |
| `loki` | Keeps the containers' logs 14 days |
| `alloy` | Collects the logs of this Compose project's containers, and no other's, into Loki |
| `grafana` | Log search, for the operator only, on `127.0.0.1` |

The app's Health tab (Clinicle support's page) shows the figures and the firing alerts by their fixed names, never a
label, an annotation or a log line. Log search stays with the operator: logs can hold names and error text that Clinicle
support must never see.

## Start it

1. Set a Grafana password in `.env` (the overlay refuses to start without one; there is no default):

   ```sh
   echo "OMB_GRAFANA_PASSWORD=$(openssl rand -hex 16)" >> .env
   ```

   Grafana takes it at its first start only. To change it later: `docker compose exec grafana grafana cli admin
   reset-admin-password NEW`.

2. Name the overlay in `.env`, then start as usual from `devops/deploy/`. Edit the `COMPOSE_FILE` line `.env` already
   has, or add one:

   ```sh
   COMPOSE_FILE=compose.yaml:monitoring/compose.monitoring.yaml               # the local setup
   COMPOSE_FILE=docker-compose.yml:monitoring/compose.monitoring.yaml         # a server with Caddy on 80/443
   ```

   ```sh
   docker compose up -d
   ```

   With a GPU, add `COMPOSE_PROFILES=gpu` (it needs the NVIDIA Container Toolkit, as the `stt` service does).

   **Put it in `.env`, not on the command line with `-f`.** `update.sh` reads only `.env`: after an update, an overlay
   given with `-f` is gone from `omb`, and the Health tab shows "Server monitoring: Not set up" while the old
   containers still run.

   **A server set up with `install.sh` is not supported yet.** The installer does not fetch this folder, and running it
   again rewrites `COMPOSE_FILE` and removes these containers.

3. `omb` is recreated with `OMB_PROMETHEUS_URL=http://prometheus:9090`; the Health tab then lists "Server monitoring"
   and shows the Server and Alerts sections. Without the overlay they are left out.

## Search the logs

Grafana listens on `127.0.0.1:3000` of the server only (`OMB_GRAFANA_PORT` in `.env` to change the port). From your
computer:

```sh
ssh -L 3000:127.0.0.1:3000 you@server
```

then open http://127.0.0.1:3000, sign in as `admin` with the password from `.env`, and use Explore with the Loki data
source, for example `{service="omb"} |= "error"`. Each line is labelled with its Compose `service` and `container`.

## Alerts

Shown on the Health tab only (no email or chat). Each has a fixed name the app knows
(`be/ai/shared/platform-health.ts`): rename or add one there too.

| Rule | Fires when | Severity |
|---|---|---|
| `MonitoringTargetDown` | an exporter has not answered for 1 minute | warning |
| `DiskAlmostFull` | a writable disk is over 85% full | warning |
| `DiskFull` | a writable disk is over 95% full | critical |
| `MemoryHigh` | memory is over 90% used for 10 minutes | warning |
| `CpuHigh` | the CPUs are over 90% busy for 15 minutes | warning |
| `GpuHot` | a GPU is over 85 C for 5 minutes | warning |

Disks backed by memory (`tmpfs`, `ramfs`) and read-only ones (a mounted image is full by design) are not counted. The
GPU is found by name: without `--profile gpu` there is no GPU target and so no "target down".

## Who reaches what

- Nothing is published but Grafana, on `127.0.0.1`.
- `omb`, where bots run commands, is on Compose's `default` network and reaches Prometheus only. Prometheus holds
  numbers only, and its admin and lifecycle APIs stay off (no `--web.enable-admin-api`, no `--web.enable-lifecycle`;
  do not add them).
- Loki, Alloy, Grafana and the exporters are on `monitoring`, an internal network `omb` does not join: no way out, and
  no way in from another network. Grafana is also on `grafana`, a network of its own, only so that its port can be
  published. Docker on Linux keeps its networks apart; where it does not (Docker Desktop was seen not to), a container
  on another network could reach Grafana's login page by its address on `grafana`, never Loki or Alloy.
- No container is privileged. Every one has a read-only root, no capabilities and `no-new-privileges`. node-exporter
  sees the host's `/` read-only, with no host network or process namespace; gpu-exporter gets the GPUs as `stt` does.

**Alloy has the Docker socket.** Read-only or not, access to `/var/run/docker.sock` is root on the host: whoever
controls Alloy can start a privileged container. It runs as root with no capabilities (it opens the socket as its
owner) and its configuration reads only the logs of containers labelled with this Compose project. Leave it out (`docker
compose ... up -d` naming the other services) if that access is not acceptable on this server.

## Checking the files

From `devops/deploy/monitoring/`, with the images the overlay pins:

```sh
docker run --rm -v "$PWD":/w:ro -w /w --entrypoint promtool prom/prometheus:v3.16.0 check rules alerts.yml
docker run --rm -v "$PWD":/w:ro -w /w --entrypoint promtool prom/prometheus:v3.16.0 test rules alerts.test.yml
docker run --rm -v "$PWD/loki.yaml":/etc/loki/loki.yaml:ro grafana/loki:3.7.11 -config.file=/etc/loki/loki.yaml -verify-config
docker run --rm -v "$PWD":/w:ro grafana/alloy:v1.22.0 validate /w/config.alloy
```

and from `devops/deploy/`: `docker compose -f compose.yaml -f monitoring/compose.monitoring.yaml config -q`.
