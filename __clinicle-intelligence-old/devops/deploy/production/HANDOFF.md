# Production images: build, move, load, start

Three linux/amd64 images, tagged `<version>-<commit>`:

| Image | Used by | What is compiled |
|---|---|---|
| `clinicle-intelligence:<tag>` | `omb` | the Python app (`be/app`); the Node server is a bundle and the web app is static files |
| `clinicle-documents-production:<tag>` | `documents`, `sandbox` | the same Python package |
| `clinicle-speech-production:<tag>` | `speech` (profile `speech`) | the same Python package |

## 1. Build (on the build machine, from the repository root)

```bash
make production
```

Needs Docker with buildx, `git`, `python3` and internet access. The result is `release/production/<tag>/`:
the image archive, `deploy/` (Compose files and `images.env`), `audit.txt`, `readable-first-party.txt`,
`images.txt`, `SHA256SUMS` and a copy of this file. The build stops if the layer audit fails.

The server image carries the engine CLIs and Grok that `compose.yaml` adds today. For none, as the HTTPS stack's
image has by default: `ENGINES= GROK_VERSION= make production`. The engine CLI versions are not pinned.

Check the built images with synthetic data (disposable project `clinicle-prodtest`, removed afterwards; it pulls
`caddy` and `milvus` the first time):

```bash
python3 devops/deploy/production/smoke.py <tag>
```

**Before every merge into `main`**, run both steps as one command:

```bash
make production-check
```

A feature that breaks the production build then gets fixed with that feature, not weeks later. GitHub does not run
this: it is a step for whoever merges. What the build allows by itself: any data file committed under `be/app/src`
(not one named like a copy of a source), and a module that needs a library from an optional group an image does not
install. A new optional library whose import name differs from its package name needs a line in `check_imports.py`.

## 2. Export and copy

`make production` already exported the images (`docker save | gzip`). Copy the whole `release/production/<tag>/`
folder to the server. By hand, the export is:

```bash
docker save clinicle-intelligence:<tag> clinicle-documents-production:<tag> clinicle-speech-production:<tag> \
  | gzip -1 > clinicle-production-<tag>.tar.gz
```

## 3. Load (on the server, in WSL, inside the copied folder)

```bash
sha256sum -c SHA256SUMS
docker load -i clinicle-production-<tag>.tar.gz
```

Loading adds new tags and changes nothing that is running.

The archive holds only the three images above. `caddy:2`, `milvusdb/milvus:v2.5.4` and, for speech, the STT engine
must already be on the server or be pulled there.

## 4. Find out what runs now (read-only)

```bash
docker compose ls                       # project name and the Compose files it was started with
docker compose version                  # must be 2.24.4 or newer (the override uses `!reset`)
docker ps --format '{{.Names}}  {{.Image}}'
docker inspect <omb container> --format '{{range .Mounts}}{{.Type}} {{.Name}}{{.Source}} -> {{.Destination}}{{println}}{{end}}'
```

Note four things: the **project name**, **every Compose file** `docker compose ls` lists, the **volume mounted at
`/data`** and the **current image** of `omb`.

If it lists more than `compose.yaml` or `docker-compose.yml` (such as `compose.desktops.yaml` or an override of your
own), add each with its own `-f` to every command below, or the cutover drops what it configures. The bundle's
`deploy/` also replaces the server's `Caddyfile` and Milvus settings: compare them and keep any change of yours.

The persistent data is that `/data` volume: the app's state in `/data/.openmausbot` (including the Python
features' databases) and the engine CLI logins. The Knowledge Base's vectors are in the `<project>_milvus` volume,
and Caddy's certificates in `<project>_caddy_data`. All are kept by keeping the project name.

If nothing runs in Docker today (the server runs from source), go to section 7.

## 5. Cutover (not part of this build; needs your decision and a quiet time)

Run from `deploy/` in the copied folder. Copy the server's current `.env` into it first. If `.env` sets
`OMB_STT_MODEL_DIR` or `OMB_SPEECH_LISTS_DIR`, or relies on their defaults, give them absolute paths to the current
folders: relative paths are resolved from the new folder.

```bash
P=<project name>   VOL=<volume at /data>

# keep a way back: name the current image, stop, copy the data
docker image tag <current omb image> clinicle-before-cutover:omb
docker compose -p $P -f <current compose file> stop
docker run --rm --user root --entrypoint tar -v $VOL:/data:ro -v "$PWD":/backup \
  clinicle-intelligence:<tag> -C /data -czf /backup/data-before-cutover.tar.gz .
tar -tzf data-before-cutover.tar.gz >/dev/null && echo "data backup opens"
# the Knowledge Base's vectors, if the project has them
docker run --rm --user root --entrypoint tar -v ${P}_milvus:/data:ro -v "$PWD":/backup \
  clinicle-intelligence:<tag> -C /data -czf /backup/milvus-before-cutover.tar.gz .
```

Local stack (`compose.yaml`):

```bash
export OMB_DATA_VOLUME=$VOL OMB_DATA_EXTERNAL=true   # Compose then refuses to start on a new, empty volume
docker compose -p $P -f compose.yaml -f production/compose.production.yaml \
  --env-file .env --env-file images.env up -d --no-build
```

Add `--profile speech` if speech runs today. Without a `.env`, leave out `--env-file .env`. Keep the two exports in
`.env` so later commands see the same volume.

HTTPS stack (`docker-compose.yml`, server image only):

```bash
[ "$VOL" = "${P}_data" ] && docker volume inspect "$VOL" >/dev/null && \
docker compose -p $P -f docker-compose.yml -f production/compose.production.https.yaml \
  --env-file .env --env-file images.env up -d --no-build || echo "STOPPED or failed: check P and VOL"
```

This stack takes its volume from the project name (`<project>_data`). If `/data` was mounted from anything else,
stop and resolve that first.

Check: `docker compose -p $P ps`, then sign in and look for existing chats and agents.

Never: `--build` (rebuilds from source into these names), `update.sh` (pulls the published image over this one),
`down -v` (deletes the data).

The Python app stays off unless `.env` already turns it on. With `OMB_PYTHON_APP` unset, the compiled Python in the
server image does not run. Turning it on is a separate decision (`.env.example`).

## 6. Rollback

A newer server can rewrite stored data in a form an older one does not read, so the way back is the old image on a
**restored copy** of the data. The volume the new version used is left as it is.

```bash
docker compose -p $P -f <current compose file> stop
docker volume create ${P}_data_restored
docker run --rm --user root --entrypoint tar -v ${P}_data_restored:/restore -v "$PWD":/backup:ro \
  clinicle-intelligence:<tag> -C /restore -xzf /backup/data-before-cutover.tar.gz

export CLINICLE_RESTORED_VOLUME=${P}_data_restored
export OMB_LOCAL_IMAGE=clinicle-before-cutover:omb     # compose.yaml
export OMB_IMAGE=clinicle-before-cutover:omb           # docker-compose.yml
docker compose -p $P -f <current compose file> -f <this folder>/deploy/production/compose.restored-volume.yaml \
  up -d --no-build
```

Keep that `-f ... compose.restored-volume.yaml` and the variables for later commands, or Compose goes back to the
other volume. Documents and speech go back to their old images when those still exist under the names the old files
use. The vectors can be restored the same way from `milvus-before-cutover.tar.gz`: only with the stack stopped, and
into an emptied `${P}_milvus`.

## 7. If the server runs from source today

The data is then `~/.openmausbot` in WSL, not a volume. Moving it needs the app stopped, a copy into a new volume's
`.openmausbot` folder owned by the image's `maus` user, and a check of anything that stored absolute paths under the
old home folder. **This has not been tested.** Do not do it from these notes alone.

## What was verified, and what was not

Run on 2026-11-30 on the build machine (WSL2, Docker 29.9.2, Compose 5.6.1), synthetic data only. Image checks used
tag `0.1.155-052bb457e0a2`.

| Check | Result |
|---|---|
| `make production`, with the layer audit on all three images | passed |
| The audit against five planted sources, one renamed and deleted in a later layer | all five caught |
| `smoke.py` | 15 of 15 |
| `docker load` of the exported archive, after removing the tags | same image IDs |
| Upgrade: source-built server writes a note, production server takes over the same volume | note and sign-in kept |
| Rollback with section 6's backup and restore commands (data volume only) | old data back, on the new volume |
| Documents tests against the final documents image | 477 passed |
| Python test suite against the compiled package (not the final image) | see below |

**Python suite against the compiled package:** 2,799 passed, 505 skipped, 531 failed. The failed ones were then run
against the uncompiled source:

- 6 fail on the source too, so compiling did not cause them: `test_automation_parity.py::test_each_deliberate_bug_is_caught`,
  and in `test_policy_parity.py` `test_readers_agree_read_for_read` and four cases of `test_each_deliberate_bug_is_caught`.
  Their cause was not investigated.
- 519 need the source text (mutation tests that edit a module's `.py`, and tests that read or scan sources), so they
  cannot run on a compiled package. **What they check is therefore not re-checked here.**
- 4 fake `sys.platform` to run macOS or Windows branches. The compiled code fixes the platform when it is built, so
  these branches follow Linux. Production is Linux.
- 2 found a real defect in a generated launcher (it ran on import). Fixed; that test file then passed (11, 1 skipped).

The 505 skips include the documents tests, run separately above; the others were not examined.

Not covered:

- PostgreSQL (`--profile postgres` and its `db-migrate` image, added to `main` after this work): not built, compiled or
  audited here, and `kernel/database.py` and `kernel/migrate.py` are not import-checked, because no image here has the
  driver. The app stores nothing in it yet. Do not turn the profile on with this bundle.
- `caddy`, `milvus`, the STT engine (vLLM image) and the private-desktops images: third-party, not rebuilt or audited.
- The `cloud-home` image target and linux/arm64.
- Python route groups other than `feature-notes` and the health route in the packaged server (the image supports
  only `feature-*` groups).
- A real transcription (it needs the GPU STT engine). Speech was checked up to voice detection.
- The HTTPS stack was checked only by rendering its Compose configuration; it was not started.
- Restoring the Milvus backup, and the move in section 7.
- The server this will run on, its data and its current images.
- Outside services the running app contacts by default: usage analytics (switched off per browser in Settings),
  announcement cards, the model list and the model catalog. The Compose files pass none of
  `OMB_DISABLE_ANNOUNCEMENTS`, `OMB_DISABLE_MODEL_MANIFEST_FETCH` or `OMB_DISABLE_MODEL_CATALOG_FETCH` through.

## What ships readable

`readable-first-party.txt` lists every file. In short:

- **Python:** only package `__init__.py` stubs (empty, or a few lines loading the compiled module) and six entry
  points: `clinicle_app/__main__.py`, `speech/__main__.py`, `documents/__main__.py`, `documents/sandbox_exec.py`, and
  the Knowledge Base readers' children `knowledgebase/docling_process.py` and `knowledgebase/pdf_text_process.py`.
  `launchers.txt` in each image names them. The package's data files ship as they are (two of them are code:
  `documents/extract.js` and `documents/pdf.html`), the PostgreSQL schema in `kernel/migrations/*.sql` ships as written, as do `pyproject.toml`, `uv.lock` and the app's `README.md`.
- **Node server:** `dist-server/` is JavaScript bundled with whitespace and syntax minification only. Function and
  variable names are largely intact: **treat the server as readable.**
- **Web app:** `dist/`, minified by Vite, no source maps. Anyone with a browser receives it anyway.
- **Skills:** `skills/` ships as written (the server reads them).

Compiling raises the effort needed to read the Python; it is not encryption. Names, string literals (including SQL
and messages) and docstrings can be recovered from the extensions.
