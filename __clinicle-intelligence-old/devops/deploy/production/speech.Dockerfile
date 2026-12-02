# The production speech image: devops/deploy/speech/Dockerfile's with the app compiled to native extensions. Built only
# through docker-bake.hcl, which hands it that file's `models` stage as a context. Mirrors it: change them together.

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS venv
WORKDIR /opt/speech/app
COPY be/app/pyproject.toml be/app/uv.lock be/app/README.md ./
# uv is mounted for this step only, so no layer keeps it.
RUN --mount=from=ghcr.io/astral-sh/uv:0.13.4@sha256:9f130421e930bfbdc563c00740466603f8723158e90297d07957c2294640262b,source=/uv,target=/usr/local/bin/uv \
  UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy uv sync --locked --no-dev --extra speech --no-install-project && rm -f .venv/.lock

FROM venv AS compile
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev binutils
RUN python -m venv /opt/nuitka && /opt/nuitka/bin/pip install --no-cache-dir nuitka==4.4
COPY be/app/src /build/src
COPY devops/deploy/production/compile_app.py devops/deploy/production/check_imports.py /build/
ARG TRACKED_DATA
RUN /opt/nuitka/bin/python /build/compile_app.py /build/src /out/src
RUN PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=/out/src .venv/bin/python /build/check_imports.py /out/src --pyproject /opt/speech/app/pyproject.toml --extras speech

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
ENV ORT_DISABLE_TELEMETRY=1
WORKDIR /opt/speech/app
COPY --from=venv /opt/speech/app /opt/speech/app
COPY --from=compile /out/src /opt/speech/app/src
COPY --from=compile /out/src/clinicle_app_ort_off.pth /opt/speech/app/.venv/lib/python3.12/site-packages/clinicle_app_ort_off.pth
COPY --from=compile /out/launchers.txt /opt/speech/app/launchers.txt
COPY --from=models /m /opt/speech/models
USER 65532:65532
ENV OMB_SPEECH_HOST=0.0.0.0 PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=/opt/speech/app/src
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD ["/opt/speech/app/.venv/bin/python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/health' % os.environ.get('OMB_SPEECH_PORT', '8000'), timeout=4)"]
ENTRYPOINT ["/opt/speech/app/.venv/bin/python", "-m", "clinicle_app.speech"]
