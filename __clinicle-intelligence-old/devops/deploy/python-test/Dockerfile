# The Python app's tests on Linux (devops/scripts/agent-app/python-tests-in-docker.sh builds and runs it): the
# repository with Node 24 and its node_modules, and be/app's locked environment with every extra, so the unit,
# cross-language and contract tests run with no network. Holds the whole checkout and is never published.
#
#   docker build -f devops/deploy/python-test/Dockerfile -t clinicle-pytest .        (context = the repo root)
#
# The base is the server image's (devops/deploy/Dockerfile), and so are the Node pin, the icu stage, the uv pin and
# Python: bump them together. The collation tests compare with the ICU the icu stage builds, as the server image has it.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
FROM ghcr.io/astral-sh/uv:0.13.4@sha256:9f130421e930bfbdc563c00740466603f8723158e90297d07957c2294640262b AS uv

FROM ${NODE_IMAGE} AS icu
RUN apt-get update && apt-get install -y --no-install-recommends g++ make curl ca-certificates
COPY devops/deploy/build-icu.sh /usr/local/bin/
RUN build-icu.sh /opt/icu

FROM ${NODE_IMAGE}
# What the documents libraries load (devops/deploy/documents/Dockerfile), without LibreOffice.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      poppler-utils libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz-subset0 libcairo2 \
      fonts-noto-core \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g pnpm@10.33.0
COPY --from=icu /opt/icu/ship/ /usr/local/lib/
COPY --from=icu /opt/icu/LICENSE /usr/local/share/doc/icu/LICENSE
RUN ldconfig
COPY --from=uv /uv /usr/local/bin/uv
# onnxruntime (the documents and speech extras) keeps no telemetry (DECISIONS 104).
ENV ORT_DISABLE_TELEMETRY=1
# The tests never run Electron.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 LANG=C.UTF-8 UV_PYTHON_PREFERENCE=only-managed UV_NO_CACHE=1 UV_LINK_MODE=copy
# An ordinary user from here: tests expect a read-only file or folder to refuse them, which it never refuses root.
RUN install -d -o node -g node /src /src/be/app
USER node
WORKDIR /src
RUN uv python install 3.13
# The dependencies first, so a code-only change keeps these layers.
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chown=node:node fe/docs-site/package.json ./fe/docs-site/package.json
COPY --chown=node:node be/ai/cloudflare/control-plane/package.json ./be/ai/cloudflare/control-plane/package.json
COPY --chown=node:node devops/scripts/agent-app/install-git-hooks.mjs ./devops/scripts/agent-app/install-git-hooks.mjs
RUN pnpm install --frozen-lockfile
COPY --chown=node:node be/app/pyproject.toml be/app/uv.lock be/app/README.md be/app/.python-version ./be/app/
RUN cd be/app && uv sync --locked --all-extras --no-install-project
COPY --chown=node:node . .
RUN cd be/app && uv sync --locked --all-extras

ENV PATH=/src/be/app/.venv/bin:$PATH OMB_CONTRACT_NODE=/usr/local/bin/node
WORKDIR /src/be/app
CMD ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider"]
