# The production documents image (render and sandbox roles): devops/deploy/documents/Dockerfile's with the app compiled
# to native extensions. Built only through docker-bake.hcl, which hands it that file's `deps` stage as a context.
# The last stage mirrors that file's `runtime` stage: change them together.

FROM deps AS compile
USER root
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev binutils
RUN python -m venv /opt/nuitka && /opt/nuitka/bin/pip install --no-cache-dir nuitka==4.4
COPY be/app/src /build/src
COPY devops/deploy/production/compile_app.py devops/deploy/production/check_imports.py /build/
ARG TRACKED_DATA
RUN /opt/nuitka/bin/python /build/compile_app.py /build/src /out/src
RUN PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=/out/src python /build/check_imports.py /out/src --pyproject /app/pyproject.toml --extras documents

FROM deps AS documents
# Where the repository's image installs the package: `python -I -m` finds it there without PYTHONPATH.
COPY --from=compile /out/src/clinicle_app /opt/venv/lib/python3.12/site-packages/clinicle_app
COPY --from=compile /out/src/clinicle_app_ort_off.pth /opt/venv/lib/python3.12/site-packages/clinicle_app_ort_off.pth
COPY --from=compile /out/launchers.txt /app/launchers.txt
USER 10001
WORKDIR /app
ENV HOME=/tmp XDG_CACHE_HOME=/tmp PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
CMD ["python", "-m", "clinicle_app.documents", "serve", "--role", "render", "--socket", "/run/clinicle-documents/documents.sock"]
