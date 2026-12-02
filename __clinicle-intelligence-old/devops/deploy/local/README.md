# Local Docker Compose

In `devops/deploy` of a checkout of this repository, run
`docker compose up -d --build`, then open http://localhost:8080. The server
image is built from your checkout; the first build takes several minutes and
needs about 6 GB of memory. Docker with Linux containers is required.
Compose supplies defaults; no `.env` file is required.
The application container uses Docker's init process to reap orphaned agent
subprocesses.

To customize, copy the repository root's `.env.example` to `.env`: into
`devops/deploy` for `docker compose`, or at the repository root for
`maus.ps1`. The `.env` file is ignored by Git. Shell environment variables take precedence.
`OMB_HTTP_PORT` changes the host port and the default public URL.
Caddy reaches the server over Unix sockets in the `edge` volume, never its ports.
`ENGINES` selects space-separated npm packages; an empty value skips installation.
The image also carries Grok Build, pinned by `GROK_VERSION` in
`devops/deploy/compose.yaml` (set it empty to leave it out); Grok and Codex sign in from the app's engine setup
with a one-time code, no terminal needed.

For Tailscale Serve, set `OMB_PUBLIC_URL` to your HTTPS URL and
`OMB_HTTPS_HOST` to its hostname without scheme or path. Configure Tailscale
Serve on the host to forward to the chosen localhost HTTP port.
Keep the default `OMB_BIND_ADDRESS=127.0.0.1`. Caddy refuses to start when
`OMB_HTTPS_HOST` is set with any other bind address, so direct remote HTTP
clients cannot claim HTTPS semantics by supplying that hostname.
The hostname mapping preserves HTTPS
semantics for that host while localhost access continues to use HTTP.
Private tailnet webhook URLs are only reachable by callers on that tailnet.
Without `OMB_HTTPS_HOST`, the bind address can be changed for HTTP access.
Only use HTTPS hostname mapping with a trusted local TLS-terminating proxy.

Sign in and pair:

```sh
docker compose exec omb codex login --device-auth
docker compose exec omb openmausbot pair
```

With the defaults, `pair` prints a sign-in link for a browser on the Docker
host. For the desktop app or a phone on the same network, publish the port
there and name the address they use (only on a machine behind your router):

```sh
OMB_BIND_ADDRESS=0.0.0.0 OMB_PUBLIC_URL=http://192.168.1.20:8080 docker compose up -d
docker compose exec omb openmausbot pair    # Link http://192.168.1.20:8080/pair#code=…
```

Paste that link into MausBot under **＋ → Connect to a server**; the app
accepts plain http on a private network address. The other install methods
are in [Self-hosting](../../docs/agent-app/self-hosting.md#golden-paths).

On Windows, `devops/deploy/maus.ps1` forwards arguments to Compose using the repository
directory. It respects Docker's selected context and `DOCKER_CONTEXT`.

Data and engine credentials persist in the named data volume. For an existing
volume, set `OMB_DATA_VOLUME` to its name and `OMB_DATA_EXTERNAL=true`.
Fresh installs create their volume automatically.

Update with `git pull && docker compose up -d --build`. That keeps the Chrome
and the engines it installed first, which sit beneath the app; to take current
ones:

```sh
docker compose build --build-arg CHROME_CACHE_TAG=$(date +%F) --build-arg CHROMIUM_CACHE_TAG=$(date +%F) omb && docker compose up -d
```

An install set up while this file built on the upstream project's image ran
that project's server. Copy the data before you update it: the published version
may be newer than your checkout. In `devops/deploy`, with the volume's name
(`openmausbot_data` unless you changed the project or set `OMB_DATA_VOLUME`):

```sh
docker compose stop
backup_dir=$(mktemp -d "$HOME/openmausbot-backup.XXXXXX")
docker volume inspect openmausbot_data >/dev/null && docker run --rm -v openmausbot_data:/data:ro -v "$backup_dir":/b alpine sh -c 'umask 077; tar czf /b/openmausbot-data.tgz -C /data . && chmod 600 /b/openmausbot-data.tgz'
```

Then update as above. `OMB_BASE_IMAGE` and `OMB_LOCAL_IMAGE` in an older `.env`
are no longer read.
Stop with `docker compose stop`. `docker compose down -v` deletes managed volumes.
