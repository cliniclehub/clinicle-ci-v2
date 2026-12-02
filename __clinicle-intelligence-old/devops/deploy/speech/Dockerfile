# syntax=docker/dockerfile:1.7
# The speech service (clinicle_app.speech): Silero VAD and VoxLingua107 language ID on CPU, in front of an OpenAI-style
# STT server. Build context: the repo root (docs/features/documents-and-speech/SPEC.md, C-3.7).
#
#   docker build -f devops/deploy/speech/Dockerfile -t clinicle-speech:local .
#
# Both models are fetched at build time and checked by sha256, so the running container needs no network and a changed
# file fails the build. Silero VAD is MIT, VoxLingua107 (ONNX) is Apache-2.0: both licences are kept with the models.

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS models
ADD --checksum=sha256:4ac390372ab796e13051684f3f61bb87e2ee49ed947626285f4d55a19e6a3b90 \
  https://files.pythonhosted.org/packages/py3/s/silero-vad/silero_vad-6.3-py3-none-any.whl /w/silero.whl
ADD --chmod=0644 --checksum=sha256:e2c3c3da39b99e3f9196d15fceef6a65f702320038bbc08813a4f21280255ce8 \
  https://huggingface.co/christopherthompson81/voxlingua107-lid-onnx/resolve/e02e1da805ae49635fe1aa7913c3f1e7f5f5fde6/voxlingua107.onnx /m/voxlingua107.onnx
RUN python -I -c "import zipfile; z = zipfile.ZipFile('/w/silero.whl'); open('/m/silero_vad.onnx', 'wb').write(z.read('silero_vad/data/silero_vad.onnx')); open('/m/LICENSE-silero-vad', 'wb').write(z.read('silero_vad-6.3.dist-info/licenses/LICENSE'))" \
 && echo "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31  /m/silero_vad.onnx" | sha256sum -c - \
 && echo "voxlingua107.onnx: Apache-2.0, christopherthompson81/voxlingua107-lid-onnx at e02e1da805ae49635fe1aa7913c3f1e7f5f5fde6" > /m/LICENSE-voxlingua107

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
# onnxruntime (speech/models.py) keeps no telemetry (DECISIONS 104).
ENV ORT_DISABLE_TELEMETRY=1
# The same uv as devops/deploy/Dockerfile, used only to install the locked dependencies.
COPY --from=ghcr.io/astral-sh/uv:0.13.4@sha256:9f130421e930bfbdc563c00740466603f8723158e90297d07957c2294640262b /uv /usr/local/bin/uv
WORKDIR /opt/speech/app
COPY be/app/pyproject.toml be/app/uv.lock be/app/README.md ./
COPY be/app/src ./src
RUN UV_PYTHON_DOWNLOADS=never uv sync --locked --no-dev --extra speech && rm /usr/local/bin/uv
COPY --from=models /m /opt/speech/models
USER 65532:65532
ENV OMB_SPEECH_HOST=0.0.0.0 PYTHONDONTWRITEBYTECODE=1
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD ["/opt/speech/app/.venv/bin/python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/health' % os.environ.get('OMB_SPEECH_PORT', '8000'), timeout=4)"]
ENTRYPOINT ["/opt/speech/app/.venv/bin/python", "-m", "clinicle_app.speech"]
