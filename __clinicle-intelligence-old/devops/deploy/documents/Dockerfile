# syntax=docker/dockerfile:1
# The documents image: the render service (LibreOffice, Chromium, fonts) and the run_python sandbox, one image with
# one entry point and a --role (docs/features/documents-and-speech/SPEC.md, A-3.7). Context = the repo root.
#
#   docker build -f devops/deploy/documents/Dockerfile -t clinicle-documents:local .
#   docker build -f devops/deploy/documents/Dockerfile --target test -t clinicle-documents:test . \
#     && docker run --rm --network none clinicle-documents:test
#
# The container flags (read-only root, no network, no capabilities, the socket folders) belong to the compose files.

FROM ghcr.io/astral-sh/uv:0.13.4 AS uv

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS deps
# onnxruntime (html_deck.subject_mask, and whatever run_python's code imports) keeps no telemetry (DECISIONS 104).
ENV ORT_DISABLE_TELEMETRY=1
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libreoffice-writer libreoffice-calc libreoffice-impress \
      poppler-utils libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz-subset0 libcairo2 \
      fonts-noto-core \
 && rm -rf /var/lib/apt/lists/*

# IBM Plex Sans and IBM Plex Sans Arabic, official release 1.1.0 (OFL).
ADD --checksum=sha256:fb365d910566e6d199cc2c15579a7dd9a267128e18431a394ed81f1970c69200 \
    https://github.com/IBM/plex/releases/download/%40ibm/plex-sans%401.1.0/ibm-plex-sans.zip /tmp/plex/
ADD --checksum=sha256:f03915581aea37d82792c188b08064023a73494d679b8e19f85f5971db714013 \
    https://github.com/IBM/plex/releases/download/%40ibm/plex-sans-arabic%401.1.0/ibm-plex-sans-arabic.zip /tmp/plex/
RUN cd /tmp/plex \
 && python -m zipfile -e ibm-plex-sans.zip . \
 && python -m zipfile -e ibm-plex-sans-arabic.zip . \
 && mkdir -p /usr/local/share/fonts/ibm-plex \
 && cp ibm-plex-sans/fonts/complete/ttf/*.ttf ibm-plex-sans-arabic/fonts/complete/ttf/*.ttf /usr/local/share/fonts/ibm-plex/ \
 && rm -rf /tmp/plex \
 && fc-cache -f
# Fonts for designed decks (all OFL): Inter 4.1 (static faces); Nunito, Montserrat and Cairo (variable, cut into static weights so PowerPoint and LibreOffice see "Montserrat",
# "Montserrat SemiBold", ...); Tajawal (static faces, renamed the same way). google/fonts at a
# pinned commit. Inter Tight, the Clinicle brand's text face (Nunito is its headings'), is the brand package's
# variable font, kept in the repository (devops/deploy/documents/fonts) and cut the same way.
# (Not Playfair Display: its licence reserves the name, so renamed weights cut from it
# may not be called that; the serif is Noto Serif Display from fonts-noto-core, Regular and Bold.)
ADD --checksum=sha256:9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e \
    https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip /tmp/inter/
ADD --checksum=sha256:bb55a5ca5c2042335b3991af27c4d0705d0ef41cac6164ac737fd8f2a1e85207 \
    https://raw.githubusercontent.com/googlefonts/nunito/8c6a9bb9732545b9ed53f29ec5e1ab0ff53c4e6f/fonts/variable/Nunito%5Bwght%5D.ttf /tmp/vf/Nunito.ttf
ADD --checksum=sha256:0f7b311b2f3279e4eef9b2f968bcdbab6e28f4daeb1f049f4f278a902bcd82f7 \
    https://raw.githubusercontent.com/google/fonts/6c1dbe27dcf7d817d4b62cec033ba77fa8e2a5ec/ofl/montserrat/Montserrat%5Bwght%5D.ttf /tmp/vf/Montserrat.ttf
ADD --checksum=sha256:667c987182391c91f4e57a2f455b1794fb5e3ee6ca4ef3383e86bb690fa9c964 \
    https://raw.githubusercontent.com/google/fonts/6c1dbe27dcf7d817d4b62cec033ba77fa8e2a5ec/ofl/cairo/Cairo%5Bslnt%2Cwght%5D.ttf /tmp/vf/Cairo.ttf
ADD --checksum=sha256:a12ffbfaaec30ab8142edc60fa4727b104a90eb54c6a200a76988a1ec2ec11dc \
    https://raw.githubusercontent.com/google/fonts/6c1dbe27dcf7d817d4b62cec033ba77fa8e2a5ec/ofl/tajawal/Tajawal-ExtraLight.ttf /tmp/tajawal/
ADD --checksum=sha256:ab26ed3e0c5af2c71b469b5780decff8088d290ab91aa29b07321580136e813a \
    https://raw.githubusercontent.com/google/fonts/6c1dbe27dcf7d817d4b62cec033ba77fa8e2a5ec/ofl/tajawal/Tajawal-Light.ttf /tmp/tajawal/
ADD --checksum=sha256:6882892da3e03527d5db2bbab3b48bde6ef2e878a43f522d1a4eebda90010a19 \
    https://raw.githubusercontent.com/google/fonts/6c1dbe27dcf7d817d4b62cec033ba77fa8e2a5ec/ofl/tajawal/Tajawal-Regular.ttf /tmp/tajawal/
ADD --checksum=sha256:1ff8bd943a261c9dd7906bdb1993cab87b6d925a7fb5f848cdb51ed301531090 \
    https://raw.githubusercontent.com/google/fonts/6c1dbe27dcf7d817d4b62cec033ba77fa8e2a5ec/ofl/tajawal/Tajawal-Medium.ttf /tmp/tajawal/
ADD --checksum=sha256:0342ab6b74b6bd1b4b5bf7beda45a9734a2b3147a31e8a3a45b6a3417a52d9d7 \
    https://raw.githubusercontent.com/google/fonts/6c1dbe27dcf7d817d4b62cec033ba77fa8e2a5ec/ofl/tajawal/Tajawal-Bold.ttf /tmp/tajawal/
ADD --checksum=sha256:3d1298b747c22579f9e1bdeb0d4165064cb17f7e66145e2f43f9deb12ad7a2cf \
    https://raw.githubusercontent.com/google/fonts/6c1dbe27dcf7d817d4b62cec033ba77fa8e2a5ec/ofl/tajawal/Tajawal-ExtraBold.ttf /tmp/tajawal/
ADD --checksum=sha256:da582a579d3200869535dc994d2349608a8582042f8776b3679b157015db287c \
    https://raw.githubusercontent.com/google/fonts/6c1dbe27dcf7d817d4b62cec033ba77fa8e2a5ec/ofl/tajawal/Tajawal-Black.ttf /tmp/tajawal/
COPY devops/deploy/documents/fonts/InterTight-VariableFont_wght.ttf /tmp/vf/InterTight.ttf
# The script is mounted for this step only, so no layer keeps it.
RUN --mount=type=bind,source=be/app/scripts/variable_statics.py,target=/opt/variable_statics.py \
    cd /tmp/inter && python -m zipfile -e Inter-4.1.zip . \
 && mkdir -p /usr/local/share/fonts/inter /usr/local/share/fonts/designed \
 && cp extras/ttf/Inter-*.ttf /usr/local/share/fonts/inter/ \
 && pip install --no-cache-dir fonttools==4.60.1 \
 && cd /tmp/vf \
 && python /opt/variable_statics.py Nunito.ttf Nunito /usr/local/share/fonts/designed \
 && python /opt/variable_statics.py InterTight.ttf "Inter Tight" /usr/local/share/fonts/designed \
 && python /opt/variable_statics.py Montserrat.ttf Montserrat /usr/local/share/fonts/designed \
 && python /opt/variable_statics.py Cairo.ttf Cairo /usr/local/share/fonts/designed \
 && for f in /tmp/tajawal/*.ttf; do python /opt/variable_statics.py "$f" Tajawal /usr/local/share/fonts/designed; done \
 && rm -rf /tmp/inter /tmp/vf /tmp/tajawal \
 && fc-cache -f
COPY devops/deploy/documents/font-licenses /usr/local/share/fonts/LICENSES

# The app and its [documents] extra in /opt/venv: the locked dependencies first, so a code-only change keeps that layer.
ENV UV_PROJECT_ENVIRONMENT=/opt/venv UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy
COPY be/app/pyproject.toml be/app/uv.lock be/app/README.md /app/
RUN --mount=from=uv,source=/uv,target=/usr/local/bin/uv \
    cd /app && uv sync --frozen --no-dev --extra documents --no-install-project
ENV PATH=/opt/venv/bin:$PATH

# Headless Chromium for HTML slides (designed decks): rendered with no network and no page scripts.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN playwright install --with-deps --only-shell chromium && rm -rf /var/lib/apt/lists/*
# Background removal for uploaded pictures (data-cutout): the isnet-general-use model, baked in so
# nothing is downloaded at run time; CPU only, run directly with onnxruntime (html_deck.subject_mask).
RUN mkdir -m 0755 /opt/models
ADD --chmod=0644 --checksum=sha256:60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a \
    https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx /opt/models/

RUN groupadd -g 10001 runner && useradd -u 10001 -g 10001 -M -d /tmp -s /usr/sbin/nologin runner
# Everything above holds no source of this repository: the production image (devops/deploy/production) starts here.
FROM deps AS runtime
COPY be/app/src /app/src
RUN --mount=from=uv,source=/uv,target=/usr/local/bin/uv \
    cd /app && uv sync --frozen --no-dev --extra documents --no-editable \
 && rm -rf /app/src
USER 10001
WORKDIR /app
ENV HOME=/tmp XDG_CACHE_HOME=/tmp PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
CMD ["python", "-m", "clinicle_app.documents", "serve", "--role", "render", "--socket", "/run/clinicle-documents/documents.sock"]

# The tests, with the dev group, for `pytest -m documents` (the documents tests need LibreOffice, Chromium and these fonts).
FROM runtime AS test
USER root
COPY be/app/tests /app/tests
RUN --mount=from=uv,source=/uv,target=/usr/local/bin/uv \
    cd /app && uv sync --frozen --extra documents --no-editable --no-install-project --inexact
USER 10001
CMD ["pytest", "-m", "documents", "-p", "no:cacheprovider", "tests/documents"]

# Last, so a plain `docker build` makes the service image and not the test one.
FROM runtime AS documents
