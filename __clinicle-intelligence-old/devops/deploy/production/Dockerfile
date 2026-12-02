# The production server image: devops/deploy/Dockerfile's `server` target with the Python app compiled to native
# extensions. Built only through docker-bake.hcl (build.sh), which hands it that Dockerfile's stages as the contexts
# runtime, python-app, icu, docker-cli and build, so what it shares with the published image is built from one place.
# The `server` stage below mirrors that file's: change them together.
#
# No stage that holds Python source is a parent of the shipped stage, which copies only finished artifacts.

FROM python-app AS compile
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev binutils
RUN uv pip install --python .venv/bin/python nuitka==4.4
COPY devops/deploy/production/compile_app.py /build/compile_app.py
ARG TRACKED_DATA
RUN .venv/bin/python /build/compile_app.py /app/be/app/src /out/src
# Every compiled module must import, but for those needing an optional group this image does not install (it has none).
COPY devops/deploy/production/check_imports.py /build/check_imports.py
RUN PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=/out/src .venv/bin/python /build/check_imports.py /out/src --pyproject /app/be/app/pyproject.toml
# The Knowledge Base readers start their children from the compiled tree; a copy, since those write bytecode.
COPY devops/deploy/production/check_children.py /build/check_children.py
RUN cp -a /out/src /tmp/children-src \
  && PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=/tmp/children-src .venv/bin/python /build/check_children.py \
  && rm -rf /tmp/children-src

# The Node bundle as it ships. Beside the bundled entry points, `build:server`'s tsc step leaves a readable .js of every
# server module in be/, fe/ and devops/ that no bundle loads: removed here, and the repository's own smoke check then
# starts the pruned bundle with no node_modules in reach.
FROM build AS node-ship
RUN rm -rf dist-server/be dist-server/fe dist-server/devops && chmod -R go-w dist-server \
  && node devops/scripts/agent-app/smoke-packaged-server.mjs

FROM runtime AS server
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
COPY --from=icu /opt/icu/ship/ /usr/local/lib/
COPY --from=icu /opt/icu/LICENSE /usr/local/share/doc/icu/LICENSE
RUN ldconfig
COPY --from=docker-cli /usr/local/bin/docker /opt/openmausbot-docker/bin/docker
# The Python app: the locked environment from the repository's own stage, and the compiled package instead of its src.
COPY --from=python-app /opt/clinicle-python /opt/clinicle-python
COPY --from=python-app /app/be/app/.venv /app/be/app/.venv
COPY --from=python-app /app/be/app/pyproject.toml /app/be/app/uv.lock /app/be/app/README.md /app/be/app/.python-version /app/be/app/
COPY --from=compile /out/src /app/be/app/src
COPY --from=compile /out/launchers.txt /app/be/app/launchers.txt
COPY --from=python-app /app/be/ai/announcements/announcements.json /app/be/ai/announcements/announcements.json
ENV OMB_PYTHON_APP_DIR=/app/be/app
COPY --from=python-app /opt/docling-models /opt/docling-models
ENV DOCLING_ARTIFACTS_PATH=/opt/docling-models HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
COPY --from=build --chown=maus:maus /src/dist-native/duckdb/target ./duckdb
COPY --from=node-ship --chown=maus:maus /src/dist-server ./dist-server
COPY --from=build --chown=maus:maus /src/dist ./dist
COPY --from=build --chown=maus:maus /src/be/ai/skills ./skills
RUN printf '#!/bin/sh\nexec node /app/dist-server/openmausbot.js "$@"\n' > /usr/local/bin/openmausbot && chmod 0755 /usr/local/bin/openmausbot
ENV HOME=/data \
    OMB_CLI_PREFIX="docker compose exec omb openmausbot"
VOLUME ["/data"]
USER maus
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -sf http://127.0.0.1:8799/api/health | grep -q openmausbot || exit 1
CMD ["node", "dist-server/server-launcher.js"]
