# OpenMausBot harness server — hosted/self-hosted tenant image, and the
# OMB Cloud Pro home machine (devops/docs/agent-app/cloud-pro.md).
#
# Build the renderer + the self-contained server bundle, then ship only those
# artifacts on a slim Node runtime. The runtime stage holds what changes
# rarely (Chrome's libraries, agent-browser and its Chrome), and each image
# adds its engine CLIs before the app files, which change with every commit:
# a code-only change rebuilds only the small app layers, so a pull downloads
# only those. The server keeps binding 127.0.0.1 inside the container (the
# loopback-trust invariant is the auth model); devops/deploy/docker-compose.yml puts
# Caddy in the same network namespace to terminate TLS and authentication at
# the edge.
#
#   docker build -f devops/deploy/Dockerfile -t openmausbot .
#   docker build -f devops/deploy/Dockerfile --build-arg ENGINES="@anthropic-ai/claude-code @openai/codex" -t openmausbot .
#   docker build -f devops/deploy/Dockerfile --target cloud-home -t omb-cloud-home .
#   docker buildx build -f devops/deploy/Dockerfile --platform linux/arm64 -t openmausbot .   # Raspberry Pi 4/5, ARM servers
#
# HOME is the /data volume, so engine CLI logins (~/.claude, ~/.codex, ~/.grok,
# ...) and OpenMausBot's own state (~/.openmausbot) persist across container
# restarts.
#
# A plain `docker run` of either image wants `--init --shm-size=512m`, as the
# compose files set: the bots' browsers leave exited processes for an init to
# collect, and Chrome needs shared memory (devops/docs/agent-app/browser-packaging.md, "Process
# hygiene"). On Fly Machines (the Cloud home) Fly's own init is PID 1.

# The Node of the runtime stage (the server and Cloud home images) and of the icu and python-app stages, pinned by its
# multi-arch (amd64, arm64) digest, so the app's Unicode tables (be/app core/nodetables.py) and the built ICU stay its.
# Declared above the first FROM: declared later, it expands to nothing there. Bump it with
# devops/deploy/python-test/Dockerfile's; build-icu.sh stops a build whose Node has another ICU or Unicode.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

FROM caddy:2.10.2 AS edge
# Official Caddy carries a privileged-port file capability. The Cloud home's
# edge uses the unprivileged 8080, and a plain copy to a fresh inode drops the
# capability (and the build user's ownership).
RUN cp /usr/bin/caddy /caddy

# The Cloudflare tunnel's connector, for a Cloud home on a server with no
# inbound port: the release pinned in devops/scripts/agent-app/prepare-cloudflared.mjs, checked
# against its digest and run once on the image's own CPU before it is copied.
FROM node:24-bookworm-slim AS tunnel
COPY devops/scripts/agent-app/prepare-cloudflared.mjs /stage/prepare-cloudflared.mjs
RUN node /stage/prepare-cloudflared.mjs --current --root /stage \
 && cp /stage/dist-native/cloudflared/linux-*/cloudflared /cloudflared

# The Docker CLI the server uses for private desktops (be/ai/server/container-computer.ts), with no daemon: the opt-in
# devops/deploy/compose.desktops.yaml gives it one.
FROM docker:29.9.3-cli AS docker-cli

# ICU's libraries of that Node's version, which the Python app's collation loads (official Node keeps its own inside
# its binary). Built from ICU's source release; the server image takes the libraries and the licence, nothing else.
FROM ${NODE_IMAGE} AS icu
RUN apt-get update && apt-get install -y --no-install-recommends g++ make curl ca-certificates
COPY devops/deploy/build-icu.sh /usr/local/bin/
RUN build-icu.sh /opt/icu

# The Python app (be/app: new features written in Python), for the server image only; it runs only with OMB_PYTHON_APP=1.
# The interpreter and the locked default dependencies are installed on the runtime's own base, so glibc matches, in the
# repository's layout: the app reads be/ai/announcements/announcements.json beside be/app. Neither stage is shipped.
# The uv pin is devops/deploy/speech/Dockerfile's too: bump them together.
FROM ghcr.io/astral-sh/uv:0.13.4@sha256:9f130421e930bfbdc563c00740466603f8723158e90297d07957c2294640262b AS uv

FROM ${NODE_IMAGE} AS python-app
ENV UV_PYTHON_INSTALL_DIR=/opt/clinicle-python UV_PYTHON_PREFERENCE=only-managed UV_NO_CACHE=1 UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1
COPY --from=uv /uv /usr/local/bin/uv
# The patch version comes from the list built into the pinned uv, so the digest above fixes it.
RUN uv python install 3.13
WORKDIR /app/be/app
COPY be/app/pyproject.toml be/app/uv.lock be/app/README.md be/app/.python-version ./
# uv leaves two empty lock files anyone may write; the image keeps none.
RUN uv sync --frozen --no-dev --no-install-project && rm -f .venv/.lock /opt/clinicle-python/.lock
# DOCLING=1 adds the Knowledge Base's Docling reader (the `docling` extra, about 1.5 GB with CPU torch) and its models,
# fetched here once: at run time it reads offline and never downloads. Empty, the default, leaves an empty models
# folder, and the app then leaves PDFs and images to the Node server's own reader.
ARG DOCLING=""
RUN mkdir -p /opt/docling-models && if [ -n "$DOCLING" ]; then \
      uv sync --frozen --no-dev --extra docling --no-install-project && rm -f .venv/.lock \
      && HF_HUB_DISABLE_TELEMETRY=1 DO_NOT_TRACK=1 HOME=/tmp/docling-home .venv/bin/docling-tools models download \
         -o /opt/docling-models layout tableformer easyocr --easyocr-lang ar --easyocr-lang en \
      && test -f /opt/docling-models/EasyOcr/arabic.pth && rm -rf /tmp/docling-home; \
    fi
COPY be/app/src ./src
COPY be/ai/announcements/announcements.json /app/be/ai/announcements/announcements.json
# The app must import and find that file. No bytecode is written into the src the server copies.
RUN PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=src .venv/bin/python -c "import sys, sqlite3, ssl, clinicle_app.app; from clinicle_app.settings import DEFAULT_ANNOUNCEMENTS_BUNDLE as bundle; assert sys.version_info[:2] == (3, 13), sys.version; assert bundle.is_file(), bundle"

# What Compose's `db-migrate` runs (profile `postgres`): the app with its PostgreSQL driver, which the server image does
# not take. psycopg2 is LGPL-3.0 with exceptions.
FROM python-app AS db-migrate
RUN uv sync --frozen --no-dev --extra postgres --no-install-project && rm -f .venv/.lock \
 && PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=src .venv/bin/python -c "import psycopg2, clinicle_app.kernel.migrate"
ENV PYTHONPATH=/app/be/app/src PYTHONDONTWRITEBYTECODE=1
USER node
ENTRYPOINT ["/app/be/app/.venv/bin/python", "-m", "clinicle_app.kernel.migrate"]
CMD ["apply"]

# The JavaScript build is the same for every CPU, so it runs once on the build
# host's own; only the Data engine's native tree below follows the image's CPU.
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS build
WORKDIR /src
# pinned to package.json#packageManager; corepack is being removed from Node
RUN npm install -g pnpm@10.33.0
# The image never runs Electron, so skip its ~100MB postinstall download.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# every workspace member's manifest must exist before install resolves the lockfile
COPY fe/docs-site/package.json ./fe/docs-site/package.json
COPY be/ai/cloudflare/control-plane/package.json ./be/ai/cloudflare/control-plane/package.json
# package.json's `prepare` runs during install. The script itself is written to
# no-op without a .git (it exits 0 here), but node still has to be able to LOAD
# it, and .dockerignore keeps .git out — so copy it in before install or the
# whole build dies on MODULE_NOT_FOUND.
COPY devops/scripts/agent-app/install-git-hooks.mjs ./devops/scripts/agent-app/install-git-hooks.mjs
RUN pnpm install --frozen-lockfile
COPY . .
# The Cloud home runs these as root, so nobody else may write them. The web app's
# build needs more heap than Node gives itself on a 4 GB server, where it ran out
# of memory: a fixed limit, which such a server meets with swap (devops/docs/agent-app/deploy-vps.md).
RUN pnpm build:server && NODE_OPTIONS=--max-old-space-size=6144 pnpm exec vite build fe/desktop && chmod -R go-w dist dist-server be/ai/skills
# The Data engine's native modules (be/ai/server/data/engine.ts), staged like the
# desktop app's extraResources for the image's CPU (amd64 -> x64, arm64), into
# one tree the runtime stages copy. pnpm installed both CPUs' packages
# (pnpm-workspace.yaml supportedArchitectures).
ARG TARGETARCH
RUN arch=x64 && if [ "$TARGETARCH" = arm64 ]; then arch=arm64; fi \
  && OMB_DUCKDB_ARCH=$arch node devops/scripts/agent-app/prepare-duckdb.mjs \
  && mv "dist-native/duckdb/linux-$arch" dist-native/duckdb/target && chmod -R go-w dist-native/duckdb

FROM ${NODE_IMAGE} AS runtime
# Install Chrome's Bookworm libraries directly: agent-browser --with-deps
# invokes sudo even as root, and this image deliberately does not ship sudo.
# git + curl: agent CLIs shell out to git; curl backs the healthcheck
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git \
    libxcb-shm0 libx11-xcb1 libx11-6 libxcb1 libxext6 libxrandr2 \
    libxcomposite1 libxcursor1 libxdamage1 libxfixes3 libxi6 libgtk-3-0 \
    libpangocairo-1.0-0 libpango-1.0-0 libatk1.0-0 libcairo-gobject2 \
    libcairo2 libgdk-pixbuf-2.0-0 libxrender1 libasound2 libfreetype6 \
    libfontconfig1 libdbus-1-3 libnss3 libnss3-tools libnspr4 \
    libatk-bridge2.0-0 libdrm2 libxkbcommon0 libatspi2.0-0 libcups2 \
    libxshmfence1 libgbm1 fonts-noto-color-emoji fonts-noto-cjk fonts-freefont-ttf \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --home-dir /data --shell /bin/bash maus
# The bots' browser (devops/docs/agent-app/plans/browser-engine.md): the pinned agent-browser
# and a Chrome for Testing with its libraries, so a server bot can browse.
# Pin here and in be/ai/server/browser-engine-release.ts together.
ARG AGENT_BROWSER_VERSION=0.37.0
# `agent-browser install` fetches Chrome for Testing's last-known-good Stable;
# the publish job passes that version so a Chrome release rebuilds this layer.
ARG CHROME_CACHE_TAG=""
# Chrome for Testing has no Linux ARM64 build, so an arm64 image takes
# Debian's Chromium instead, linked at the same path; the publish job passes
# its newest bookworm version so a Debian security update rebuilds it too.
ARG CHROMIUM_CACHE_TAG=""
ARG TARGETARCH
# The global link must be the native binary for this platform (agent-browser's
# postinstall points it there); the other platforms' binaries are never run.
RUN echo "agent-browser ${AGENT_BROWSER_VERSION}, Chrome for Testing ${CHROME_CACHE_TAG:-Stable}, Debian Chromium ${CHROMIUM_CACHE_TAG:-latest}" \
  && npm install -g --cache /tmp/npm-cache agent-browser@${AGENT_BROWSER_VERSION} \
  && if [ "$TARGETARCH" = arm64 ]; then \
       apt-get update && apt-get install -y --no-install-recommends chromium && rm -rf /var/lib/apt/lists/* \
       && mkdir -p /opt/openmausbot-browser && ln -s /usr/lib/chromium/chromium /opt/openmausbot-browser/chrome; \
     else HOME=/opt/openmausbot-browser agent-browser install \
       && ln -s /opt/openmausbot-browser/.agent-browser/browsers/chrome-*/chrome /opt/openmausbot-browser/chrome; \
     fi \
  && native="$(readlink -f "$(command -v agent-browser)")" \
  && case "$native" in */agent-browser/bin/agent-browser-linux-*) ;; *) echo "agent-browser is not a native binary: $native" >&2; exit 1;; esac \
  && [ "$(head -c 4 "$native")" = "$(printf '\177ELF')" ] \
  && for binary in "${native%/*}"/agent-browser-*; do [ "$binary" = "$native" ] || rm "$binary"; done \
  && agent-browser --version \
  && rm -rf /tmp/npm-cache /tmp/node-compile-cache
# Keep the baked-in browser outside both root's private home and /data,
# which may be an existing mounted volume. Session state still lives in HOME,
# which each image sets after its last build step, so no build step writes
# into what a fresh volume starts with.
#  OMB_DUCKDB_DIR: the DuckDB binding tree the server requires (no node_modules here).
ENV AGENT_BROWSER_EXECUTABLE_PATH=/opt/openmausbot-browser/chrome \
    OMB_DUCKDB_DIR=/app/duckdb \
    OMB_DATA_DIR=/data/.openmausbot \
    OMB_STATIC_DIR=/app/dist \
    OMB_PORT=8799 \
    OMB_WEBHOOK_PORT=8800 \
    NODE_ENV=production
WORKDIR /app

FROM runtime AS cloud-home
# Tools bots reach for in their shell on a My Cloud: Python, pdftotext and
# unzip (about 28 MB unpacked), and the bot box (be/ai/server/bot-box): bubblewrap
# runs every bot turn in its own namespaces, socat bridges a box's loopback
# ports to the server's gates. Their own layer, so the Chrome layers beneath
# stay cached. pnpm, so a bot's shell can install what its project asks for.
# uv and uvx, so a connector someone runs with uvx comes along when they move here
# (be/ai/server/cloud-connections.ts) as an npx one does: about 32 MB, on every user's
# PATH and out of the volume. What it downloads lives in the volume's cache.
ARG UV_VERSION=0.13.4
ARG TARGETARCH
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 poppler-utils unzip bubblewrap socat \
  && rm -rf /var/lib/apt/lists/* \
  && HOME=/tmp/omb-build-home npm install -g pnpm@10.33.0 \
  && uv_arch=x86_64 && if [ "$TARGETARCH" = arm64 ]; then uv_arch=aarch64; fi \
  && mkdir -p /tmp/uv-install \
  && curl -fsSL "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${uv_arch}-unknown-linux-gnu.tar.gz" | tar -xz -C /tmp/uv-install --strip-components=1 \
  && install -m 0755 /tmp/uv-install/uv /tmp/uv-install/uvx /usr/local/bin/ \
  && bwrap --version && socat -V | head -1 && HOME=/tmp/omb-build-home pnpm --version && uv --version | grep -qF "uv ${UV_VERSION}" \
  && rm -rf /tmp/omb-build-home /tmp/uv-install /tmp/node-compile-cache
# Caddy and Grok are pinned, so they sit beneath the engines, which change
# more often.
COPY --from=edge /caddy /usr/local/bin/caddy
COPY --from=tunnel /cloudflared /usr/local/bin/cloudflared
# cloudflared's own user: its token rides its environment, which maus can't read.
RUN useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin omb-tunnel
# Grok Build, the grok.com subscription engine: xAI's own installer, pinned to
# the version the Grok driver is verified against (be/ai/server/drivers/acp/grok.ts).
# People sign it in from the app with a device code; its login lands in
# ~/.grok on the volume. Only the binary goes to /usr/local/bin, on every
# user's PATH and out of the volume; the installer's PATH links and shell
# setup stay in a throwaway home that the same step removes. If xAI's
# installer cannot be reached, the build fails: an image without Grok would
# offer a sign-in that cannot run. GROK_VERSION= (empty) leaves Grok out on
# purpose.
ARG GROK_VERSION=1.0.41
RUN if [ -n "$GROK_VERSION" ]; then \
      mkdir -p /tmp/grok-install \
      && curl -fsSL https://x.ai/cli/install.sh -o /tmp/grok-install/install.sh \
      && HOME=/tmp/grok-install PATH="/tmp/grok-install/.grok/bin:$PATH" bash /tmp/grok-install/install.sh "$GROK_VERSION" \
      && install -m 0755 "$(readlink -f /tmp/grok-install/.grok/bin/grok)" /usr/local/bin/grok \
      && HOME=/tmp/grok-install grok --version | grep -qF "grok $GROK_VERSION " \
      && rm -rf /tmp/grok-install; \
    fi
# Engine CLIs baked into the image (space-separated npm packages). The publish
# job passes each one's current version, or names only and today's date as
# ENGINES_CACHE_TAG when it cannot look them up. Build-time CLI caches must
# not end up in the image or a customer's volume.
ARG CLOUD_HOME_ENGINES="@anthropic-ai/claude-code @openai/codex"
ARG ENGINES_CACHE_TAG=""
RUN echo "engines: ${CLOUD_HOME_ENGINES:-none} ${ENGINES_CACHE_TAG}" \
  && if [ -n "$CLOUD_HOME_ENGINES" ]; then HOME=/tmp/omb-build-home npm install -g $CLOUD_HOME_ENGINES; fi \
  && rm -rf /tmp/omb-build-home /tmp/node-compile-cache
COPY devops/deploy/fly/Caddyfile devops/deploy/fly/Caddyfile.tls devops/deploy/fly/Caddyfile.tunnel devops/deploy/fly/edge-routes.caddy /app/cloud/
# The root supervisor runs /app's code and hands the server its secrets, so
# no file there may be one `maus` can change: unlike the server image's, these
# copies stay root's. Only the /data volume is maus's; the launcher refuses to
# start otherwise (codeTrustProblem), and this check refuses to build.
# DuckDB and resvg change on a version bump, not per commit: beneath the app files.
COPY --from=build /src/dist-native/duckdb/target ./duckdb
COPY --from=build /src/dist-server ./dist-server
COPY --from=build /src/dist ./dist
# The bundled skills (be/ai/server/skill-library.ts reads ./skills from /app).
COPY --from=build /src/be/ai/skills ./skills
RUN export HOME=/tmp/omb-build-home \
 && chmod go-w /app/cloud /app/cloud/Caddyfile /app/cloud/Caddyfile.tls /app/cloud/Caddyfile.tunnel /app/cloud/edge-routes.caddy \
 && caddy version \
 && cloudflared version \
 && OMB_CLOUD_PUBLIC_HOST=validate.fly.dev caddy validate --config /app/cloud/Caddyfile --adapter caddyfile \
 && OMB_CLOUD_PUBLIC_HOST=validate.example.com OMB_CLOUD_EDGE_STORAGE=/tmp/omb-build-home/edge caddy validate --config /app/cloud/Caddyfile.tls --adapter caddyfile \
 && OMB_CLOUD_PUBLIC_HOST=validate.example.com OMB_CLOUD_EDGE_STORAGE=/tmp/omb-build-home/edge OMB_CLOUD_EDGE_CERT_ISSUERS="$(OMB_CLOUD_EDGE_ACME_EMAIL=validate@example.com node --input-type=module -e 'import { edgeCertIssuers } from "/app/dist-server/cloud-home-start.js"; process.stdout.write(edgeCertIssuers(process.env));')" caddy validate --config /app/cloud/Caddyfile.tls --adapter caddyfile \
 && OMB_CLOUD_PUBLIC_HOST=validate.example.com caddy validate --config /app/cloud/Caddyfile.tunnel --adapter caddyfile \
 && test -f /app/dist-server/cloud-home-start.js \
 && untrusted="$(find /app /usr/local/bin/caddy /usr/local/bin/cloudflared \( ! -user root -o ! -type l -perm /022 \) -print)" \
 && if [ -n "$untrusted" ]; then echo "not root's, or writable by others:" >&2; echo "$untrusted" >&2; exit 1; fi \
 && rm -rf /tmp/omb-build-home
ENV HOME=/data
VOLUME ["/data"]
EXPOSE 8080
# Fly uses the checks in fly.toml; this one serves a plain `docker run`.
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD curl -sf http://127.0.0.1:8080/api/health | grep -q openmausbot || exit 1
# Starts as root: hands a fresh volume to `maus`, runs the server and the edge
# as `maus`, and hands the server its secrets over a pipe, never an
# environment `maus` could read (be/ai/server/cloud-home-start.ts). It runs only
# root's code from the image, never anything on the volume.
USER root
CMD ["node", "/app/dist-server/cloud-home-start.js"]

# The self-hosted server, last so a plain `docker build -f devops/deploy/Dockerfile .` builds it.
FROM runtime AS server
# Optional engine CLIs baked into the image (space-separated npm packages).
ARG ENGINES=""
RUN if [ -n "$ENGINES" ]; then HOME=/tmp/omb-build-home npm install -g $ENGINES && rm -rf /tmp/omb-build-home /tmp/node-compile-cache; fi
# Grok Build, installed as in the cloud-home target, only for a build that names a version: devops/deploy/compose.yaml
# does. Empty, the default, leaves it out.
ARG GROK_VERSION=""
RUN if [ -n "$GROK_VERSION" ]; then \
      mkdir -p /tmp/grok-install \
      && curl -fsSL https://x.ai/cli/install.sh -o /tmp/grok-install/install.sh \
      && HOME=/tmp/grok-install PATH="/tmp/grok-install/.grok/bin:$PATH" bash /tmp/grok-install/install.sh "$GROK_VERSION" \
      && install -m 0755 "$(readlink -f /tmp/grok-install/.grok/bin/grok)" /usr/local/bin/grok \
      && HOME=/tmp/grok-install grok --version | grep -qF "grok $GROK_VERSION " \
      && rm -rf /tmp/grok-install; \
    fi
# ICU for the app's collation, beneath what changes more often: it changes only with Node, so an update of the app does
# not download its 39 MB again. ldconfig, because the app's process is given no LD_LIBRARY_PATH.
COPY --from=icu /opt/icu/ship/ /usr/local/lib/
COPY --from=icu /opt/icu/LICENSE /usr/local/share/doc/icu/LICENSE
RUN ldconfig
# A static binary, off PATH: the server finds a container runtime by name, so without compose.desktops.yaml (which puts
# this folder on its PATH with OMB_EXTRA_PATH and points DOCKER_HOST at its daemon) it still reports none, as before.
COPY --from=docker-cli /usr/local/bin/docker /opt/openmausbot-docker/bin/docker
# The Python app, off until OMB_PYTHON_APP=1: root's, so no bot can change it, at the paths it was built at (the venv
# names them). Beneath the app files, which change with every commit.
COPY --from=python-app /opt/clinicle-python /opt/clinicle-python
COPY --from=python-app /app/be/app/.venv /app/be/app/.venv
COPY --from=python-app /app/be/app/pyproject.toml /app/be/app/uv.lock /app/be/app/README.md /app/be/app/.python-version /app/be/app/
COPY --from=python-app /app/be/app/src /app/be/app/src
COPY --from=python-app /app/be/ai/announcements/announcements.json /app/be/ai/announcements/announcements.json
ENV OMB_PYTHON_APP_DIR=/app/be/app
COPY --from=python-app /opt/docling-models /opt/docling-models
ENV DOCLING_ARTIFACTS_PATH=/opt/docling-models HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
COPY --from=build --chown=maus:maus /src/dist-native/duckdb/target ./duckdb
COPY --from=build --chown=maus:maus /src/dist-server ./dist-server
COPY --from=build --chown=maus:maus /src/dist ./dist
COPY --from=build --chown=maus:maus /src/be/ai/skills ./skills
# `docker compose exec omb openmausbot pair`: the commands the CLI prints start the same way.
RUN printf '#!/bin/sh\nexec node /app/dist-server/openmausbot.js "$@"\n' > /usr/local/bin/openmausbot && chmod 0755 /usr/local/bin/openmausbot
ENV HOME=/data \
    OMB_CLI_PREFIX="docker compose exec omb openmausbot"
VOLUME ["/data"]
USER maus
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -sf http://127.0.0.1:8799/api/health | grep -q openmausbot || exit 1
# The launcher runs dist-server/index.js and starts it again when it asks to
# (a copied workspace committing, be/ai/server/restart.ts), so the container, and a
# Caddy sharing its network, stays up through that restart.
CMD ["node", "dist-server/server-launcher.js"]
