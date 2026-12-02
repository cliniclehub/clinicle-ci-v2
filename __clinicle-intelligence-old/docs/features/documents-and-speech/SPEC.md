# Documents and speech: build spec

Status: merged spec, 2026-11-26. It was written from four designs (parts a to d in
`~/clinicle-intelligence-pr49-notes/design/design_{a,b,c,d}.md`), checked by a completeness and safety critic against
the code at `58ffd8a3` (`feature/documents-speech` = `migration/slice-5b-analytics`) and against `PLAN.md`.

Where this spec differs from a design, the spec wins. Every change made in review is marked **[fix]**, with its reason.
`file:line` points at our repo unless the path starts with `placeholder/`, which means `/home/clinicle/clinicle-placeholder`
at `95909f3`.

---

## 0. Decisions (verbatim from PLAN.md, "Decisions (answers, the user, 2026-11-26)")

- D1: be/app + own containers: source in `be/app/src/clinicle_app/{documents,speech}`, run as `documents` and
  `speech` services in the compose stack; Node owns tools, auth, attachments, settings, UI.
- D2: run_python: sandbox only, no approval card (the sandbox must stand on its own: no network, read-only root,
  non-root, CPU/memory/time limits, configurable).
- D3: new `speech` data-protection purpose, local-only by default; admin file can pin the STT origin as local; Fish
  refused under local-only; an audit row per transcription; separate commit for Slice 6a's verifier.
- D4: default kept (sweep after `RESTRICTED_DATA_DAYS`, configurable).
- D5: multi-agent workflows (design-spec, then build-step per step).

The user's standing rules:
- **Configurability.** Every limit, list, threshold, prompt or tool wording the model sees, language, model and
  endpoint is configuration per installation. That means a config.json section with its defaults in code, plus the
  Settings UI. The admin data-protection file may only tighten it. Lists and prompts are overridable files or a bundled
  skill. No new hard-coded constant may appear beyond a default.
- **Native integration.** Use the same repo, settings, auth, attachments, audit, UI, tests and compose stack.
- **Simplicity first.** Minimum code, port rules rather than code, no speculative features.
- **Accuracy.** Never assert a fact about the code that you did not read, and cite `file:line`.

PLAN's "Defaults I chose" stand, except where this spec names a concrete flaw:
- `plan_presentation` must be hot too (B-2).
- "an imported skill can override" is false (B-2).
- `outline: off` is dropped (B-2).
- PLAN's `documents.engineUrl` becomes two socket paths (A-3.1).
- `stt.maxBytes` and `stt.key` are dropped (C/D).
- The STT engine URL is checked by data protection too (S-1).

---

## 1. Commands and rules

### 1.1 Branches and commits
- Work on `feature/documents-speech`, cut from `migration/slice-5b-analytics`. The PR targets `main` once 5b merges
  (rebase then). Never push to `main` or `migration/*`. Never merge: merging is the user's call.
- One commit per reviewed change. The data-protection `speech` purpose is **its own commit** (step 1, commit 1a), so the
  Slice 6a author can cherry-pick it. Its body carries the note in S-4.
- Every commit message ends with:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  ```
  A PR description ends with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.
- Do not touch the migration agent's files except where this spec says so: `index.ts` only in the internal-route block,
  the agents host flags, `configStatus`/`configForAccess`, the ROUTES list and the hourly timer. Do not touch
  `python-app/*`, `be/app/src/clinicle_app/core/*` or `sidecar.py`.

### 1.2 Test and lint commands (run from the repo root unless noted)
`node_modules` is not installed in this checkout. Run `pnpm install --frozen-lockfile` once, in this checkout only.
Never run it in a worktree whose `node_modules` is a symlink to another checkout, because pnpm 12 auto-installs. In a
worktree, call the binaries directly (`node_modules/.bin/vitest`).

| What | Command |
|---|---|
| TS tests for one area | `node_modules/.bin/vitest run --config fe/desktop/vite.config.ts --root . <paths>` |
| TS types | `node_modules/.bin/tsc -b fe/desktop && node_modules/.bin/tsc -p be/ai/tsconfig.server.json` |
| Lint | `node_modules/.bin/oxlint --deny-warnings .` |
| Locales | `node devops/scripts/agent-app/generate-locale.mjs --check` (= `pnpm i18n:check`) |
| Agents catalog goldens | `UPDATE_AGENTS_CATALOG_GOLDENS=1 node_modules/.bin/vitest run … be/ai/server/drivers/agents-catalog-wire.test.ts`, then review the diff and move `BUDGET_BASELINE` by hand (`agents-catalog-wire.test.ts:93`) |
| Python (in `be/app`) | `uv sync --locked --all-extras`, then `uv run ruff check . && uv run ruff format --check . && uv run pyright && uv run pytest -ra` |
| Python, one area | `uv run pytest tests/unit/test_speech_*.py`, or `uv run pytest -m documents` (only inside the documents image's `test` stage) |
| Documents image tests | `docker build -f devops/deploy/documents/Dockerfile --target test -t clinicle-documents:test . && docker run --rm --network none clinicle-documents:test` |
| Compose config | `docker compose -f devops/deploy/compose.yaml --profile speech config -q` |
| Full suite | `pnpm test` plus the Python suite: **once**, right before the merge the user approves |

### 1.3 Forbidden actions (live systems on this box)
- Do not stop, restart, reconfigure or load-test the following:
  - `clinicle-stt` (127.0.0.1:8651);
  - `vllm` (the live Gemma chat model);
  - `llm-gateway` (127.0.0.1:8080);
  - `clinicle-sqltest`, `clinicle-intelligence-db` and `ci_db`;
  - the placeholder app (:3650/:8650);
  - live V2 (:8799/:8800/:5199, `~/.openmausbot`).
  Live STT tests may *send clips* to :8651 sequentially, one at a time, and nothing more.
- **Never start the `stt` compose service on this box.** It would put a second vLLM on the shared GPU (the WDDM
  eviction trap). The `speech` profile is started here only with `--scale stt=0`, pointed at :8651 through
  `host.docker.internal`. Check `nvidia-smi` before anything touches the GPU.
- No real patient data in tests or fixtures. Use the model-eval clips and synthetic documents only.
- Never write audio to disk in code or tests (except the read-only model-eval fixtures), and never log transcript text,
  audio, options or keys.

### 1.4 Throwaway infrastructure
- **Documents.** Build the image locally (`clinicle-documents:local`). Run it with `docker run --rm` and a socket
  folder under the scratchpad, for example `-v $SCRATCH/docsock:/run/clinicle-documents`, plus the compose flags from
  A-3.6. Remove the container afterwards.
- **Speech.** Run `uv run python -m clinicle_app.speech` on a free loopback port with `OMB_SPEECH_HOST=127.0.0.1`. The
  per-request `stt.url` is `http://127.0.0.1:8651/v1`.
- **Node e2e.** Use `OMB_VITEST_E2E`, a temp data folder and stub services on free ports or sockets.
- Stop and remove everything you started. List it in the step report.

---

## 2. Shared contracts

| Contract | Owner (writes) | Users (read) | Defined in |
|---|---|---|---|
| Documents service API (Unix socket, `/v1/*`) | part a (Python) | part b (`documents/client.ts`) | A-3.4. Part b's own sketch (design b 3.9) is **replaced** **[fix: the two designs disagreed on transport, field names, errors and problem shape]** |
| `documents` config section | part b (`documents/config.ts`) | part a gets values per call; FE panel | B-3.7 (merged table) |
| Speech service API (`POST /v1/transcribe`, `GET /health`) | part c | part d (`routes/speech.ts`) | C-3.3. Part d's sketch (design d 3.4) is **replaced** **[fix: they disagreed on auth, header name, where the language goes and the error codes]** |
| `stt` config section | part d (`stt-config.ts`) | part c gets values per call (options header); FE | D-3.2 (merged table). Python defaults = Node defaults (crosslang test C-27) |
| `data-protection/policy.ts` admin file schema | one owner per commit: commit 1a (speech, part d), then commit 1c (`documents` block, part b) | guard, Settings | S-1, B-3.7 |
| Audit row (`ai-outbound.jsonl`) | Node `guard.ts` | Slice 6a verifier | S-4 |
| Locale keys | each part adds its own keys to `en.json`/`ar.json` | `i18n:check` | B-3.13, D-3.7 |
| `PlacePages.tsx:143` mount point | parts b and d each add one `AdvancedSection` | — | step 1 adds both panels in one edit |
| Compose files | step 7 owner | — | A-3.8, C-3.8 |
| `pyproject.toml` extras and `uv.lock` | step 2 adds `[documents]`, step 5 adds `[speech]` | CI | **[fix]** `onnxruntime`/`numpy` are not pinned differently in the two extras: design a pinned `onnxruntime==1.31.1` and design c `>=1.32`, which one lock cannot satisfy. Both say `onnxruntime>=1.31`, `numpy>=2.3`, and the lock picks one version |

There are no database tables. There are no new events: config saves use the existing `broadcast({kind:"config"})`.
The only new persistent files are `<data>/documents/retention.json` (B-3.10), the stored inputs
`<data>/documents/sources/<attachment>.json` (B-3.15) and the new audit rows.

### 2.1 Build order (PLAN's steps, with the commit order made explicit)
| Step | Contents | Depends on |
|---|---|---|
| 0 | Checkpoint: branch exists; record this spec | — |
| 1 | **1a** data-protection `speech` purpose (S-1..S-4), its own commit. **1b** `stt` and `documents` config schemas, readiness, `configStatus`/`configForAccess`, Settings panels, locale strings. **1c** the admin-file `documents` block (B-3.7) | — |
| 2 | `clinicle_app.documents` + image + ported tests (part a) | 1b (for the defaults' parity test only) |
| 3 | Agents tools, `/api/internal/documents/*`, publishing, turn state, review images, retention, skills, goldens (part b) | 1b, 1c, 2's API |
| 4 | Chat PDF preview (part b 3.12) | 3 |
| 5 | `clinicle_app.speech` + image (part c) | 1b (parity test) |
| 6 | Transcribe route + composer (part d) | 1a, 1b, 5's API |
| 7 | Compose services, e2e with services down | 2, 5 |

PHI-relevant steps (1a, 3, 6) are flagged for the user's review as PHI reviewer.

---

## S. Cross-cutting safety rules (the critic's fixes; every part must honour them)

### S-1. Speech data protection checks both hops [fix]
- Design d put the STT engine URL in the speech service's environment only, so that Node judged one hop. That breaks
  the configurability rule: an endpoint has to be a setting.
- Design c sent the engine URL per request, so Node must check both hops.
- **Decision:** the engine URL is the setting `stt.engineUrl` and travels in the options header. `authorizeSpeech`
  judges **every hop the audio takes**:
  - provider `local`: hop `speech:local` = `stt.serviceUrl`, then hop `speech:engine` = `stt.engineUrl`;
  - provider `fish`: hop `speech:fish` = `fishApiBase()`.
- Each hop is `decide("speech", id, { driver: "speech-local" | "fish-audio", displayName, config: { url } })`.
  - The call is allowed only if every hop is allowed.
  - The row's `instanceId` is the first refused hop's id, or else the first hop's id.
  - The row's `destination` is `hosted` if any hop resolved hosted, else `local`.
- In compose, the admin file therefore pins **two** ids:
  - `{"id":"speech:local","origin":"http://speech:8000","destination":"local"}`
  - `{"id":"speech:engine","origin":"http://stt:8000","destination":"local"}`
- This keeps D3 ("admin file can pin the STT origin as local") and means a config edit can never send audio to an
  unpinned engine.

### S-2. Node → speech is authenticated; Node → documents is not [fix: c and d disagreed]
- Bots run inside the `omb` container, which is on the compose network. They can reach `speech:8000` and `stt:8000`
  directly. Without a secret, a boxed bot could use the speech service to send audio to any `stt.url` it chooses. That
  is a relay outside Node's data protection, with no audit row.
- So the speech service requires `Authorization: Bearer $OMB_SPEECH_TOKEN` (part c, compared with
  `hmac.compare_digest`, and the service refuses to start without it).
- `OMB_SPEECH_TOKEN` is **not** in `BOX_ENV_OMB_NAMES` (`bot-box/env.ts:20`), so boxed processes never see it.
  `env.test.ts` gets the name added as server-only.
- The documents services have `network_mode: none` and Unix sockets in volumes that only `omb` mounts, so they need no
  secret (A-3.1).

### S-3. Prompt injection and file-derived text [fix]
- Problem texts can carry strings taken from files: font names, sheet names, a template's text and so on. Those files
  may come from the person or from model code. Every string parameter in a `Problem` is cut to `limits.paramChars`
  (default 200) and wrapped in quotes. At most `limits.maxProblems` (default 40) problems are returned, and the rest
  are summarised by count (`problems.more`).
- `stdout`/`stderr` stay at `outputChars`. They are the model's own program's output about the thread's own files,
  which is no new exposure.
- Transcripts go into the composer text box. The person sees them and sends them. No tool is called on a transcript.
- None of the document tools reads the network or another thread. A tool result can only lead the model to further tool
  calls that carry their own existing approvals.

### S-4. Audit row and Slice 6a [verified]
- `OutboundRecord.call` gains `"transcribe"` (`audit.ts:10-11`), and `Purpose` gains `"speech"` (`policy.ts:9`).
- The row is written through the same path as `record()` (`guard.ts:51-56`), so its key order is unchanged:
  ```
  {"seq":N,"prev":P,"at":T,"purpose":"speech","call":"transcribe","instanceId":"speech:local","destination":"local","characters":0,"policy":F,"decision":"sent"}
  ```
  It has no `botId` and `characters: 0`.
- **[fix]** Because of S-1, the decision is computed before the row is written. Split `record()` into
  `decision = decide(...)` and `writeRow(purpose, call, instanceId, decision, botId, characters)`. This is a pure
  refactor. The existing callers' bytes are unchanged, and a test pins them (S-test 6).
- The 6a writer and verifier list no purposes or calls (verified: grep of
  `origin/migration/slice-6a-audit:be/app/src/clinicle_app/dataprotection/audit.py`). Only the parity corpus does:
  `tests/crosslang/audit_corpus.py` `CALLS`, `PURPOSES` (lines 56-58 there).
- **Commit body note for the 6a author:** add `"transcribe"` to `CALLS` and `"speech"` to `PURPOSES` in
  `audit_corpus.py`. In `audit_driver.ts`'s switch (`:84-99`), add
  `case "speech": protection.authorizeSpeech({ provider: text("provider") as never, serviceUrl: text("serviceUrl"), engineUrl: text("engineUrl") }); break;`.

### S-5. The guard's two-way allowance pick (bug the new purpose would trigger) [verified, d]
`guard.ts:28`: `purpose === "knowledge-base" ? policy.knowledgeBase : policy.conversations`. Without a fix, `speech`
would silently get `conversations` (`"any"` by default, `policy.ts:67`). Replace it with a total map
`{ "knowledge-base": "knowledgeBase", conversation: "conversations", speech: "speech" } as const`. The refusal message
(`guard.ts:16-18`) uses a word map. Speech reads "recordings", and the other two strings stay byte-identical.

### S-6. The sandbox must stand alone (D2): three escape routes closed [fix]
Design a's sandbox ran the model's code at the **same uid** as the sandbox server, with `init: true` (tini as pid 1). The
review found three routes that cross threads:

1. **Socket hijack.** The socket volume is `mode=1777` and the socket file belongs to the shared uid. Running code can
   unlink `/run/clinicle-sandbox/sandbox.sock` and bind its own listener there. While the code runs, Node's next
   `/v1/run` from **another thread** (code and input files, which means PHI) would reach the attacker.
   - **Fix (Node):** `documents/client.ts` keeps **one** sandbox call in flight per server process, through a FIFO
     queue that waits at most `queueMs` before answering `sandboxBusy`. No other thread's job is ever sent while model
     code runs.
   - **Fix (service):** after each job's sweep, the server compares `os.stat(socket_path).st_ino` with its listening
     socket's inode. If they differ, it sends that job's response and then `os._exit(70)`. Compose restarts the
     container, and the start-up removes the stale socket.
   - The same inode check runs in the render role after every job.
2. **Heap remnants and process injection.** At the same uid, code can read `/proc/<server>/mem` and `environ` and can
   ptrace the server or tini when `kernel.yama.ptrace_scope` is 0. It could then read earlier jobs' freed buffers, or
   plant a process that survives the sweep.
   - **Fix:** the sandbox service runs **without tini**: `init: false`, and the server is pid 1. At start it calls
     `prctl(PR_SET_DUMPABLE, 0)` through `ctypes`, which makes its `/proc` entries root-owned and blocks same-uid ptrace
     whatever YAMA says. As pid 1 it also ignores signals it has no handler for, so code cannot kill it.
   - The sweep becomes `os.kill(-1, SIGKILL)`, repeated until `/proc` lists only pid 1, then `waitpid(-1, WNOHANG)`
     until there is nothing left to reap. The kernel delivers `kill(-1)` under the tasklist lock, so a fork race
     cannot escape it. This replaces design a's listed-pid loop and its "tolerated healthcheck" special case.
   - The healthcheck no longer `exec`s into the container. The service writes a heartbeat line to its socket folder,
     and `omb` probes the socket.
     - In compose, `healthcheck` becomes `test: ["NONE"]` for `sandbox`. Node's readiness does not depend on it (B-3.7).
     - For `documents` (render), the `exec` healthcheck is kept, because render's sweep is per worker process, not
       per uid.
3. **Leftovers between jobs.** Design a wiped only `/work`. Model code often writes `/tmp/chart.png` or `/tmp/data.csv`.
   `/tmp`, `/dev/shm`, `/dev/mqueue` and SysV IPC objects would all survive into the next thread's job.
   - **Fix:** the sweep also empties `/tmp`, `/dev/shm` and `/dev/mqueue`, and removes every SysV IPC object listed in
     `/proc/sysvipc/{shm,msg,sem}` (`shmctl`/`msgctl`/`semctl` `IPC_RMID` through `ctypes`).
   - The start-up self-check gains two items:
     - (7) the writable mounts in `/proc/self/mountinfo` are exactly `{/work, /tmp, /dev/shm, /dev/mqueue}`, plus the
       socket folder;
     - (8) `/proc/sysvipc/*` are empty.
   - `shm_size: 16m` for `sandbox`.
   - Any wipe failure → `os._exit(70)`, as before.

What code can still do, and why that is acceptable:
- Burn its own CPU, memory and time up to the limits.
- Create files in `/work/out` that Node then treats as untrusted documents (S-7).
- Connect to its own socket (it queues behind itself and gets `busy`).

It cannot reach the network, Node, the render service, `/data`, another thread's files, or anything that outlives its
job.

### S-7. Untrusted documents in the render service [fix]
The render role opens files it did not make: templates the person uploads, `run_python` outputs, and model HTML.
LibreOffice can follow linked files (an `INCLUDETEXT` field, linked images `file:///…`), and a concurrent worker's files
are reachable at `/proc/<pid>/cwd` and `/proc/<pid>/fd` at the same uid. Design a's unlistable `/tmp/jobs` does not
close that.
- **Fix:**
  - `DOCUMENTS_RENDER_CONCURRENCY` defaults to **1** (design a had 2). Raising it is an admin choice, stated in
    `.env.example` with this risk.
  - Each LibreOffice run gets a fresh profile (as `checks.py:106-124`) with a `registrymodifications.xcu` that sets
    `MacroSecurityLevel` 3 and `DisableMacrosExecution` true, and turns off link updates (`UpdateLinkMode`/
    `LinkUpdateMode` 0, "never").
- Chromium keeps JavaScript off, offline mode, and the route allow-list for this job's folder and the icons only
  (A-1). It checks the URL after normalisation.

### S-8. Hard-coded constants that remain on purpose (contracts, not policy)
These are not settings, and each has a reason:
- **The canvas size** (1280×720, `EMU 9525`).
- **The service-side allow-lists:**
  - the file kinds and their mimes;
  - the asset mimes (png, jpeg, webp, gif, svg);
  - the types `check` takes (docx, xlsx, pptx, pdf).
- **The Silero window** (512/64) and the LID class indexes. These are the model's contract.
- **`MAX_CHUNK_SECONDS = 32`.** It is vLLM's 1 MiB spool bound (C-2.1).
- **Sandbox concurrency 1.** It is the invariant behind S-6.
- **The PNG magic bytes, and the reuse of `IMAGE_MAX_BYTES`** (`attachments.ts:22`) and `CHAT_IMAGE_BUDGET`
  (`chat-images.ts:9`).
- **The Arabic-letter test** (`/[؀-ۿ]/`) that picks the example deck.
- **The `localStorage` key name.**

Everything else is a setting with a default (B-3.7, D-3.2) or a compose env ceiling (A-3.5).

---

## A. Part a: the documents engine (Python, `be/app/src/clinicle_app/documents`)

Scope covers:
- the package;
- its two service roles, `render` and `sandbox`;
- the internal API;
- the `[documents]` extra;
- the image;
- compose;
- the ported tests.

Retention, attachments, audit and caps are Node's; the service is stateless.

### A-1. Reference rules worth keeping (exact constants)

| Rule | Value | Where (ref) |
|---|---|---|
| Spec kinds and file types | document→docx, pdf→pdf, workbook→xlsx, presentation→pptx | `docs-engine/clinicle_docs/cli.py:28-33` |
| A spec error is data the model fixes, not a crash | pydantic errors flattened to `path: message`, without union tags | `cli.py:85-95,199-213,221-222` |
| Report shape | `{ok, kind, file, preview, pages, problems}` (+ review images for designed decks) | `cli.py:114-121,145-152` |
| A PDF is its own preview | `preview = file if ext == "pdf"` | `cli.py:108,178` |
| File name from title, Arabic kept | `re.sub(r"\W+","-",title.lower())…[:60]`, fallback = kind | `cli.py:216-218` |
| Checks after every render | opens; empty document/sheet; Arabic font embedded in the preview (themed files only); formula errors after a LibreOffice recalculation | `checks.py:27-89` |
| Formula error values | `#REF! #DIV/0! #NAME? #VALUE! #N/A #NUM! #NULL!` | `checks.py:24` |
| LibreOffice: fresh profile per conversion, headless, `--norestore` | timeout from limits | `checks.py:106-124` |
| A failed preview is a problem, not a failure | `check.preview_failed`, preview null | `checks.py:92-103` |
| Designed deck canvas | 1280×720 px, `EMU = 9525` per px | `html_deck.py:28-29` |
| Chromium: no page scripts, offline, every request routed; only `data:` and `file:` under the job and the icons load | `java_script_enabled=False, offline=True`, `context.route("**/*")` | `html_deck.py:235-243,260-277` |
| Per-slide and per-deck layout time | from limits (ref 20 s / 120 s); a late slide becomes an empty slide plus a problem | `html_deck.py:41,279-303` |
| Forbidden elements removed (repeated until none) | `script iframe object embed frame` (tidying only; not a boundary) | `html_deck.py:75-89` |
| Fonts a slide may use = known list ∩ installed (`fc-list`) | 8 families (default list; overridable) | `html_deck.py:39-40,53-62` |
| Fonts used but missing are reported | `fonts not available: …` | `html_deck.py:736-742` |
| Fonts embedded in the pptx, subset, EOT 2.1, all layout features (Arabic shaping) | | `fontembed.py:1-6` |
| Review images | ≤ k slides: one 1024×576 PNG each; more: sheets (A-2.6); PNG ≥ `reviewImageMaxBytes` re-saved quantised to 256 colours | `html_deck.py:757-797` |
| Deck bounds | from limits (ref ≤20 slides, slide HTML ≤15 000, css ≤15 000, total ≤200 000) | `specs.py:717-740` |
| Coverage check | thresholds from limits (ref 0.5, 1/3, `MIN_WORD` 3); number words, filler words, Arabic prefixes, NFKC + Arabic-Indic digits + `1,200→1200` + `3x→3` + diacritics/tatweel + alef/ya/ta-marbuta folding, `08→8`, `1.50→1.5`, plural `s` for words >4 letters, visible text only | `backend/app/deckplan.py:15-123` |
| Code output rules | only regular files directly in `out` (no symlinks), allowed types, size and count from limits, sorted by name, skipped files reported with a reason | `backend/app/files.py:24-48` |
| Code output tails | last `outputChars` of stdout and stderr each, read in 64 KiB chunks keeping ≤4 bytes/char | `docs_runner.py:22,203-214,243-244` |
| Sandbox limits | no network, read-only root, non-root, `cap_drop ALL`, `no-new-privileges`, memory, CPU, pids, wall; refuse to run as root | `docs_runner.py:86-93,111-116,153-166` |
| On timeout or cancel the job is killed before its slot is freed | | `docs_runner.py:168-200` |
| Plan size | 1–`maxSlides` slides | `backend/app/tools.py:134-139` |

### A-2. Reference flaws, and what we do instead
1. **A `docker run` per job** (`docs_runner.py:153-166`) needs the Docker socket, which is root-equivalent. **Instead:**
   two long-running compose services from one image.
2. **Disk caps by polling** (`docs_runner.py:26,118-129`). **Instead:** `/work` is a tmpfs with `size=` and
   `nr_inodes=`, so the kernel enforces them. The watcher is not ported.
3. **The JSON-spec render ran without hardening** (`docs_runner.py:50`). **Instead:** every job runs in the hardened
   container.
4. **The whole uploads folder is mounted into the sandbox and the designer** (`docs_runner.py:59-61,87`). **Instead:**
   Node sends only the files the call names. Neither service mounts `/data`.
5. **Code and renders in one container** would let code read other threads' jobs. **Instead:** a separate `sandbox`
   service, one job at a time, with the S-6 rules.
6. **Review images are cut off** (`html_deck.py:770-791`, `tools.py:55`). Past 16 slides the last sheet is never seen,
   and `pdftoppm -l 20` drops pages silently. **Instead:** with `n` pages and `reviewImages = k`:
   - `t = ceil(n/k)` tiles per sheet (`t = 1` gives a plain image);
   - the grid is `cols = ceil(sqrt(t))`, `rows = ceil(t/cols)`;
   - `pdftoppm -l` is `maxSlides`.
7. **Hard-coded policy everywhere.** **Instead:** every limit arrives per call from Node (A-3.5). Themes, fonts,
   coverage lists, document words and problem wording keep their reference values as code defaults and can be
   overridden per call. Theme names are checked against the merged set at request time.
8. **`deckplan._covered` passes a point with no countable words** (`deckplan.py:110` `return not words or …`).
   **Instead:** such a point (for example "CT" or "ECG") counts as covered only when its whole normalised text appears
   in the deck text. One line, plus test A-14.
9. **`strip_forbidden` is not a boundary.** It is kept as tidying and reports a problem. The real boundaries are JS off,
   offline mode, the route allow-list and `network_mode: none`.
10. **Not ported**, because PLAN's tool list does not include them:
    - `reader.py` and the `read` command;
    - `read_file` (`get_file_spec` was added later, see B-3.15);
    - the `schema`/`themes`/`fonts` CLI commands;
    - `scripts/gallery.sh` and `make_sample_image.py`.

    `make_templates.py`'s outputs stay as test fixtures.

### A-3. Design

#### A-3.1 Where things run
```
omb (Node) ──node:http socketPath──► /run/clinicle-documents/documents.sock ── documents (role render: health, render, design, check)
          └─────────────────────────► /run/clinicle-sandbox/sandbox.sock ─────── sandbox   (role sandbox: health, run)
```
- One image (`clinicle-documents`) and one entry point with `--role`.
- Both services have `network_mode: none`. Each socket is in its own tmpfs volume, mounted only by `omb` and that one
  service (the `edge` pattern, `compose.yaml:17,109-115`). The volumes are under `/run`, not `/data`, so boxed bots never
  see them.
- No shared secret. Only `omb` and the service mount the volume. An unboxed bot inside `omb` could read any key in
  `omb`'s environment, and the services hold no credential and no data (design a 3.1).
- **[fix]** Node talks to the socket with `node:http` `request({ socketPath })`, as `agents-client.ts:3-21` does over
  TCP. Design b's `fetch` cannot use a socket path, and it would bring back undici's 300 s header limit.
- A Node server outside compose (the desktop) gets document tools only when `documents.socket` points at a socket
  folder bind-mounted from a locally run container. That is documented; there is no TCP mode.

#### A-3.2 Package layout
| Module | Origin | What it holds |
|---|---|---|
| `__main__.py` | new, ~40 lines | `serve --role render\|sandbox --socket P`; `health --socket P` (exit 0/1); `job <dir>` (internal render worker) |
| `service.py` | new, ~220 | `create_documents_app(role, env)`: routes (A-3.4), a body cap checked while streaming, the slot semaphore with `queueMs`, a worker per render job killed at `limits.timeoutMs` or on client disconnect (polls `request.is_disconnected()` every second), base64 in and out, job-dir cleanup, and the socket-inode check (S-6.1). `serve()` with uvicorn `uds=` and socket mode `0o660` (**[fix]** design a had `0o666`: `omb` and the service share gid 10001 through `group_add`), its own stale-socket removal and a JSON log line (copies, not imports, of `sidecar.py:169-181`). Sandbox role: `prctl(PR_SET_DUMPABLE,0)` at start, and child reaping as pid 1 (S-6.2) |
| `api.py` | new, ~150 | pydantic models for A-3.4. Limits fields are **required, with no defaults**; bounds are sanity ranges |
| `worker.py` | port of `cli.py` | `render`, `design`, `check` over `<job>/job.json` → `<job>/report.json` + files |
| `messages.py` | new, ~60 | `Problem(code, params)`, `DEFAULT_MESSAGES` (the reference sentences verbatim as `str.format` templates), `text(problem, overrides, param_chars)`. An unknown override key is ignored. An override with a missing or unknown placeholder falls back to the default |
| `deckplan.py` | port | `missing(plan, slides, coverage)`; flaw-8 fix |
| `sandbox.py` | port of `docs_runner.run_python`, `tails`, `files.outputs` | `run(req)`, `self_check()`, `sweep()` (S-6), `outputs()` |
| `sandbox_exec.py` | new, ~30 | child launcher: `setrlimit` (CPU soft/hard = `cpuSeconds`/`+1`, AS = `memoryMb`, FSIZE = `maxFileBytes`, CORE = 0), then `os.execve(sys.executable, [python, "-I", "/work/main.py"], env)` |
| `specs.py, themes.py, document.py, pdf.py, pdf.html, workbook.py, presentation.py, layouts.py, looks.py, design.py, charts.py, rtl.py, icons.py, html_deck.py, extract.js, fontembed.py, checks.py` | ported | problems become `Problem`s (extract.js returns `{code, params}`); `theme` checked against the merged themes through the pydantic validation context; deck bounds from the context; `upload:<id>` resolves only to request assets; LibreOffice/Chromium/pdftoppm timeouts from limits; LibreOffice profile per S-7 |
| `icons/` | ref `docs-engine/icons` (+ LICENSE) | package data |

- Typing: `src` is pyright strict.
  - A ported module that calls python-pptx, python-docx, openpyxl or lxml may start with
    `# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false`, and
    relax nothing else.
  - Add `types-openpyxl` and `lxml-stubs` to the dev group.
- Ruff: use absolute tool paths (`/usr/bin/soffice`, `/usr/bin/pdftoppm`, `/usr/bin/fc-list`).

#### A-3.3 Optional extra
```toml
[project.optional-dependencies]
documents = [
  "python-docx==1.2.0", "openpyxl==3.1.5", "python-pptx==1.0.2", "weasyprint==70.0", "Jinja2==3.1.6",
  "pypdf==7.1.1", "playwright==1.55.0", "matplotlib==3.11.2", "pandas==3.1.1", "CairoSVG==2.8.2",
  "onnxruntime>=1.31", "scipy==1.18.1", "fonttools==4.60.1", "lxml", "Pillow", "numpy>=2.3",
]
```
- The pins come from ref `docs-engine/requirements.txt`. **[fix]** onnxruntime and numpy are left unpinned, so they agree
  with `[speech]`.
- `markitdown` is dropped.
- `uv.lock` is regenerated. The core keeps its four dependencies.
- New marker: `documents: needs the documents image (LibreOffice, Chromium, fonts); run in the image's test stage`.
- **[fix]** CI (`.github/workflows/python-app.yml`) changes `uv sync --locked` to `uv sync --locked --all-extras`, so
  pyright sees both extras.

#### A-3.4 Internal API (the contract part b calls)
- HTTP/1.1 over the Unix socket, with JSON both ways. `File = {name, mime, base64}`.
- Paths are under `/v1`:
  - the render role serves `health`, `render`, `design` and `check`;
  - the sandbox role serves `health` and `run`;
  - any other path, or a path for the other role, gives 404.
- **[fix]** Design a's `GET /v1/catalog` is folded into `/v1/health`. It had one consumer, the Settings panel.

| Method, path | Request | 200 response |
|---|---|---|
| `GET /v1/health` | – | `{ok, role, version, checks: {chromium, libreoffice, fonts, selfCheck: [failures]}, ceilings: {memoryBytes, cpus, pids, workBytes, workInodes, maxRequestBytes, concurrency}, themes: [name], defaultTheme, fonts: [family]}` |
| `POST /v1/render` | `{kind, spec, template?: File, assets?: [Asset], limits: RenderLimits, overrides?: Overrides, userText?}` | `{ok, kind, file: File, preview: File\|null, pages, problems: [Problem]}`. `preview` is null for a pdf, and when LibreOffice failed (then a `check.preview_failed` problem is listed) |
| `POST /v1/design` | `{deck: {title, direction, css, slides: [{html, notes?}]}, plan?: [{title, points: [str]}], assets?, limits: DesignLimits, overrides?, userText?}` | `{ok, file, preview, pages, problems, missing: [{slide, point}], review: [File(png)]}`. `missing` is empty without a plan. `ok` is false when `missing` is not empty. Node words the missing points |
| `POST /v1/check` | `{file: File, limits: RenderLimits, overrides?}` | `{ok, kind, preview, pages, problems}`. Used for run_python outputs |
| `POST /v1/run` (sandbox) | `{code, files?: [File], limits: SandboxLimits, overrides?: {messages?}}` | `{exitCode, timedOut, stdout, stderr, outputs: [File], skipped: [{name, size, problem: Problem}]}`. A timeout or a limit hit is a 200 (`timedOut`, or a `sandbox.*` problem), because the model needs the tails |

- `Problem = {code, text, slide?}`. `text` is filled in already (S-3 caps apply).
- `userText` (str ≤ 200 000, added for the Phase 3 fact check, `facts.py`) is what the person wrote in the conversation,
  newest first, then what tools returned (connectors, `run_python`; not the documents tools' own results) and the bot's
  replies before the person's last message, newest first. Without it nothing is checked. With it, render and design report the numbers of the file's visible text
  (a spec's text and number fields, settings and formulas left out; a deck's slide text as `deckplan.text_of` reads it)
  that the text does not hold, as one `facts.unsupported` problem listing up to `maxProblems` of them as written. A
  problem, never a refusal: the file is made, and `ok` is false like any other problem. The numbers are read as the
  coverage check reads them (`deckplan.normalised`: Arabic-Indic digits, `1,200` = 1200, `08` = 8, `1.50` = 1.5, the
  number words), a number glued to its unit (`500mg`) counts, a phone number passes when the person wrote its digits
  grouped another way (spaces too) or with or without its country code, a date or time in words counts as its numbers
  ("26 November" holds 11, "2pm" 14; coverage lists `monthWords` / `pmWords` replace the month names and afternoon
  words), a percent column's fraction counts as its percent (0.94 as 94), and a total of the numbers just before it
  passes. Not checked: whole numbers up to `factSmallCount`; years 1900-2100 within `factYearWindow` years of one the
  text holds (this year counts as held when the text gives a date without a year); page and slide
  numbers the engine adds (they are not in the checked text); and a file that shows an example label, the document
  words `example_figures` / `example_data` ("Example figures" / "أرقام توضيحية", "Example data" / "بيانات توضيحية",
  overridable through `words`).
- `Asset = {id, name, mime, base64}`:
  - `id` matches `[0-9A-Za-z-]{1,64}`;
  - it is written as `<job>/assets/<id><ext>`, and `upload:<id>` is rewritten in the deck HTML/CSS and in spec image
    `path`s;
  - the extension comes from the mime allow-list.
- `RenderLimits = {timeoutMs, convertTimeoutMs, maxFileBytes, queueMs, maxProblems, paramChars}`.
- `DesignLimits = RenderLimits + {slideTimeoutMs, deckLayoutTimeoutMs, maxSlides, maxSlideChars, maxDeckChars,
  reviewImages, reviewImageMaxBytes, boxOverlapPx, coverage: {wordsNeeded, wordsWithNumbers, minWord}}`.
- `SandboxLimits = {timeoutMs, cpuSeconds, memoryMb, maxOutputs, maxFileBytes, outputTypes: [ext], outputChars, queueMs,
  maxProblems, paramChars}`. `skipped` holds at most `maxProblems` entries (the last one `problems.more`, named `""`),
  and each `name` is cut to `paramChars` (S-3).
- `Overrides = {themes?: {name: Theme}, defaultTheme?, fonts?: [family], messages?: {code: template}, words?: {lang: {key: template}}, coverage?: {numberWords?, filler?, prefixes?, monthWords?, pmWords?}}`.

Errors are `{error, message}`. `message` goes to Node's log only.

| Status | `error` | When |
|---|---|---|
| 400 | `bad_request` | the envelope fails `api.py` validation |
| 404 | `not_found` | unknown path or wrong role |
| 413 | `too_large` | body > `DOCUMENTS_MAX_REQUEST_BYTES`, checked while streaming |
| 415 | `unsupported_type` | `check` of a non-docx/xlsx/pptx/pdf, or an asset mime outside the allow-list |
| 422 | `invalid_spec` | spec or deck validation. Adds `errors: [str]` (the `plain()` sentences), which Node gives the model. No file is made |
| 503 | `busy` | no slot within `limits.queueMs` |
| 504 | `timeout` | the render/design/check worker passed `limits.timeoutMs` (killed first) |
| 500 | `engine_failed` | the worker crashed or wrote no report. The detail goes to stderr only |

#### A-3.5 What reaches the engine
- Every per-call value comes from Node's `documents` config (B-3.7). Python keeps no copy of those defaults.
- Themes, fonts, coverage lists, document words and problem wording default to the reference values in Python and are
  overridden by `overrides` when Node sends one.
- Container ceilings are compose env values. They need a container restart, so Settings shows them read-only through
  `/v1/health.ceilings`.

| Env (`.env`) | Default | Applies to |
|---|---|---|
| `DOCUMENTS_RENDER_CONCURRENCY` | **1** **[fix S-7]** | render slots |
| `DOCUMENTS_MAX_REQUEST_BYTES` | 134217728 | both |
| `DOCUMENTS_MEMORY` / `_CPUS` / `_PIDS` / `_TMP_SIZE` | 2g / 2 / 512 / 2g | `documents` |
| `DOCUMENTS_SANDBOX_MEMORY` / `_CPUS` / `_PIDS` | 1536m / 1 / 128 | `sandbox` |
| `DOCUMENTS_SANDBOX_WORK_SIZE` / `_WORK_INODES` / `_TMP_SIZE` | 1g / 10000 / 64m | sandbox tmpfs |
| `DOCUMENTS_SANDBOX_RUNTIME` | `runc` (`runsc` = gVisor) | `sandbox` `runtime:` |

#### A-3.6 The sandbox (D2, with S-6 applied)
**Container** (`sandbox` service):
- `network_mode: none`, `read_only: true`, `user: "10001:10001"`, `cap_drop: [ALL]`,
  `security_opt: [no-new-privileges:true]`.
- **`init: false`** (S-6.2) and `runtime: ${DOCUMENTS_SANDBOX_RUNTIME:-runc}`.
- `mem_limit`, `cpus` and `pids_limit` from env; `shm_size: 16m`.
- `tmpfs: /work:size=…,nr_inodes=…,mode=1777` and `/tmp:size=${DOCUMENTS_SANDBOX_TMP_SIZE:-64m},mode=1777`.
- No `/data` and no env secrets. `WORKDIR /app` (root-owned, read-only). `PYTHONDONTWRITEBYTECODE=1`.

**Start-up self-check.** The server refuses to start (exit 2, JSON log `start-refused`) unless every item holds:
1. uid ≠ 0;
2. `CapEff` is 0 and `NoNewPrivs` is 1;
3. `/proc/net/dev` lists only `lo`;
4. `/` is read-only;
5. `/work` is writable and empty;
6. the server is pid 1 and no other process has our uid;
7. the writable mounts are exactly `/work`, `/tmp`, `/dev/shm`, `/dev/mqueue` and the socket folder;
8. `/proc/sysvipc/*` are empty.

The render role runs items 1-4 and 7, and reports failures in `/v1/health.checks.selfCheck` without refusing to start.
On a system without `/proc` (macOS), neither role starts: exit 2 with `start-refused`, saying it needs Linux.

**Per job:**
1. Take the single slot within `queueMs`, else 503 `busy`.
2. Write `/work/main.py` and `/work/in/<name>` for each file:
   - the basename is sanitised to `[\w.\- ]` and kept unique;
   - files are 0444 and the folder 0555.

   Create `/work/out/` and `/work/tmp/`.
3. Spawn `python -m clinicle_app.documents.sandbox_exec <limits-json>` with `start_new_session=True` and cwd `/work`.
   The env is exactly `{PATH=/usr/local/bin:/usr/bin:/bin, HOME=/work, TMPDIR=/work/tmp, LANG=C.UTF-8,
   MPLCONFIGDIR=/work/tmp, OPENBLAS_NUM_THREADS=1, OMP_NUM_THREADS=1, MALLOC_ARENA_MAX=2}`.
4. Read the tails. The wall clock is `timeoutMs`. On a timeout, a client disconnect or a cancel: `killpg(SIGKILL)`.
5. Classify how the job ended:
   - normal exit: the exit code;
   - `timedOut` → `sandbox.timeout`;
   - SIGXCPU → `sandbox.cpu`;
   - a SIGKILL not sent by us, or `MemoryError` → `sandbox.memory`.
6. Call `outputs()` with the types, size and count from limits.
7. **Sweep** (S-6.2/3):
   - `kill(-1, SIGKILL)` until only pid 1 is left;
   - reap;
   - empty `/work`, `/tmp`, `/dev/shm` and `/dev/mqueue`;
   - remove the SysV IPC objects;
   - run the socket-inode check.

   Any failure: log `sweep-failed` and `os._exit(70)`, after sending the response when that is possible.
8. Release the slot.

What code can use: the image's Python libraries (the `[documents]` extra) and `clinicle_app.documents.rtl`. There are
no installs.

**Render-role isolation** (model HTML, user templates, code-made files):
- The same container flags, plus a `/tmp` tmpfs and `init: true`.
- Jobs are in `/tmp/jobs/<128-bit random>/`, with `/tmp/jobs` at mode `0o300`.
- Chromium's route allow-list is this job's folder plus the icons.
- Each job runs in a child worker (`python -I -m clinicle_app.documents job <dir>`), which is killed on a timeout or a
  disconnect.
- S-7 applies.

#### A-3.7 Image (`devops/deploy/documents/Dockerfile`, context = repo root)
- `FROM python:3.12-slim-bookworm` (pinned by digest) AS `runtime`.
- apt packages as ref `docs-engine/Dockerfile:4-9`.
- The font `ADD --checksum` lines and the `variable-statics.py` cut, copied verbatim (`:11-53`). The script moves to
  `be/app/scripts/variable_statics.py`.
- `COPY --from=ghcr.io/astral-sh/uv:0.13.4` (`devops/deploy/Dockerfile:144`), then
  `uv sync --frozen --no-dev --extra documents --no-editable` into `/opt/venv`.
- `playwright install --with-deps --only-shell chromium` with `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`.
- The IS-Net model with `ADD --checksum` to `/opt/models` (`:72-75`).
- `useradd -u 10001`, `USER 10001`, `WORKDIR /app`.
- `ENV HOME=/tmp XDG_CACHE_HOME=/tmp PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1`.
- The default `CMD` serves the render role.
- Stage `test` (FROM runtime) adds `be/app/tests` and the dev group.

#### A-3.8 Compose (`compose.yaml` only; the podman variant is left out)

**[changed in build]** The services are in the local stack `compose.yaml` only. `docker-compose.yml` (the HTTPS stack) must
match what `install.sh` writes (`server-installer.test.ts`), and `install.sh` uses published images, which do not exist yet for
documents and speech. Adding them to `docker-compose.yml` and `install.sh` is follow-up work, with the published images (F-12).
On Compose v5, `--scale stt=0` is refused when services are named: start `documents sandbox speech` by name with
`--no-deps` instead (§1.3).
- **`documents`:**
  - `build`, `image: ${CLINICLE_DOCUMENTS_IMAGE:-clinicle-documents:local}`, `restart: unless-stopped`;
  - the A-3.6 flags with `init: true`;
  - `tmpfs: /tmp:size=${DOCUMENTS_TMP_SIZE:-2g}` and `shm_size: 512m`;
  - `volumes: [documents-socket:/run/clinicle-documents]`;
  - an `exec` healthcheck (`health --socket`): interval 15s, timeout 5s, start_period 20s, retries 5.
- **`sandbox`:**
  - the same image, with `command: [... "serve","--role","sandbox","--socket","/run/clinicle-sandbox/sandbox.sock"]`;
  - the A-3.6 flags;
  - the volume `sandbox-socket:/run/clinicle-sandbox`;
  - `healthcheck: {test: ["NONE"]}` (S-6.2).
- **`omb`:**
  - mounts both socket volumes;
  - `group_add: ["10001"]`;
  - env `OMB_DOCUMENTS_SOCKET=/run/clinicle-documents/documents.sock` and
    `OMB_DOCUMENTS_SANDBOX_SOCKET=/run/clinicle-sandbox/sandbox.sock`;
  - **no `depends_on`**.
- The `documents-socket` and `sandbox-socket` volumes are tmpfs `mode=1777,size=1m`, like `edge`
  (`compose.yaml:111-115`).

### A-4. Tests (`u` = unit, no system deps; `l` = Linux real subprocess; `d` = `-m documents` in the image; `c` = compose e2e)
Ported:
1. u: deckplan, all 10 tests of `backend/tests/test_deckplan.py`, with `Coverage` passed explicitly.
2. u: outputs (from `test_run_python.py:181,208`): only allowed regular files within the limits; a symlinked `out`
   gives nothing.
3. d: `docs-engine/tests/*` (103 tests after dropping `test_read.py`), run through `worker.py`. The `cli` fixture
   becomes `job`.
4. d: a real render, design and check each make the file and its preview. The design uses an uploaded image given as an
   asset.

New, unit:

5. `api.py` refuses missing limits and out-of-range values (400).
6. A body over `DOCUMENTS_MAX_REQUEST_BYTES` gives 413 before it is parsed.
7. A spec error gives 422 `invalid_spec` with `plain()` paths, and no file.
8. An override theme is usable by name. An unknown theme's error lists the merged names.
9. A message override replaces a problem's text. A broken template falls back to the default.
10. An `upload:<id>` that is not among the assets is a problem, not a file read. A bad asset id or mime gives 415.
11. Review sheets: for n = 1, 4, 5, 17 and 20 with k = 4, every page appears in exactly one of at most 4 images.
12. The worker is killed and 504 returned at `timeoutMs`. A client disconnect kills the worker.
13. A slot wait past `queueMs` gives 503 `busy`.
14. A point with no countable words ("CT") is missing unless its text is on the slides.
15. Self-check: each of items 1-8 failing (fake `/proc`, statvfs, mountinfo, sysvipc) refuses sandbox start-up. The
    render role only reports.
16. Sweep: it calls `kill(-1, SIGKILL)` until the fake `/proc` lists only pid 1, empties the four folders and removes
    the IPC ids. A failure leads to `_exit(70)`.
17. **[new]** Socket-inode check: a replaced socket path leads to `_exit(70)` after the response, in both roles.
18. **[new]** `Problem` params are cut to `paramChars` and the list to `maxProblems` (S-3).
19. **[new]** The LibreOffice profile written per run has macros off and links never updated (S-7).

New, Linux (`l`):

20. `sandbox_exec` applies the CPU, AS and FSIZE limits, and each maps to its problem code.
21. A wall timeout kills the whole process group, including a `setsid` grandchild, once the sweep runs.
22. The output tails keep the last `outputChars` of a program that prints without end.

Compose (`c`):

23. Inside the sandbox:
    - there is no network (a connect to 1.1.1.1 fails);
    - a write outside `/work`, `/tmp` and `/dev/shm` fails;
    - a 2 GiB write to `/work` hits ENOSPC, and more than `nr_inodes` files hit ENOSPC;
    - a fork bomb stops at the pids limit while the service stays up and the next job succeeds.
24. Code cannot see `/run/clinicle-documents` or `/data`. `/proc/1/environ` and `/proc/1/mem` are unreadable.
25. **[new]** Cross-job leftovers: job 1 writes `/tmp/x`, `/dev/shm/x`, a POSIX mqueue and a SysV shm segment, and
    starts a `setsid` sleeper. Job 2 finds none of them.
26. **[new]** Socket hijack: job 1 unlinks the socket and binds its own. The container restarts, and the next call from
    Node reaches the real server.
27. With `documents` and `sandbox` stopped, `omb` is healthy and chat works (part b's `serviceFailed` text).
28. A 20-slide designed deck end to end, with every slide in the review images.

---

## B. Part b: documents in Node and the UI

### B-1. Reference rules worth keeping
| Rule | Reference | Kept as |
|---|---|---|
| Kinds `document`, `pdf`, `workbook`, `presentation`; templates only for docx/xlsx/pptx | `tools.py:24-25,448-460` | same enum; template refused for `pdf` |
| An invalid spec makes no file and uses up no render | `tools.py:249-251,297-299` | same |
| At most 2 renders per file per reply; then "the last file stands" | `tools.py:26,235-241` | `maxRendersPerFile` 2 |
| Repair hint, then final hint "Tell the user what is still wrong." | `tools.py:27,33,259` | `repairHint` / `finalHint` |
| Plan first: the first design without a plan is refused once and uses up nothing | `tools.py:86-87,279-281` | `outline: "required"` |
| At most 3 designs per reply | `tools.py:41,282-288` | `maxDesignsPerTurn` 3 |
| Coverage after each design | `deckplan.py:15-17,102-110` | in the service; Node formats `missingPoint` |
| At most 4 review images, PNG only, each ≤10 MiB, magic bytes checked | `tools.py:55,463-476`, `uploads.py:27,29` | `maxReviewImages` 4 (= service `reviewImages`) |
| run_python: at most 3 runs, one repair hint; files in `/work/out`; only Office/PDF reach the person | `tools.py:35-40,333-364` | `maxCodeRunsPerTurn` 3 |
| "Only say a file was made when a tool result gave its file_id…", "Do not repeat its content" | `main.py:23-39` | the skills and the `attached` message |
| The skills' working rules | `skills/*/SKILL.md` | bundled skills (B-3.8) |

### B-2. Reference flaws, and flaws in PLAN
1. **One file per kind per reply** (`tools.py:79-82`). **Instead:** files are keyed on a **slot**, the kind plus the
   normalised file name.
2. **The model reads skill files with a tool** (`tools.py:92-109`). Our loader reads only `SKILL.md`
   (`skill-library.ts:68-76`). **Instead:** the skills carry the field reference inline, and the example deck comes back
   in the `plan_presentation` result.
3. **Hard-coded wording and limits.** **Instead:** each limit is a setting, and each model-visible sentence is a
   message key or skill text.
4. **A PDF preview in an iframe.** **Instead:** pdf.js, already a dependency (`KnowledgePdfPage.tsx:41-48`), fetched
   through the message-scoped file route.
5. **Review images as data URLs.** **Instead:** MCP `content[]` through `passthrough` (`agents-mcp.ts:62`), and only to
   engines that take images.
6. **A problems note appended by the server.** It is not ported: the final hint asks the model to say what is still
   wrong.
7. **A per-conversation folder.** **Instead:** files go only into the attachments store, parked until the turn
   settles.

PLAN flaws (verified):
- **Bridge mode.** A tool that is not listed cannot be called by name ("The requested tool was not advertised for this
  turn", `chat-mcp-tools.ts:724`). So `plan_presentation` is hot too.
- **"An imported skill can override."** False: `mergeSkills` keeps the bundled skill (`skill-library.ts:108-114`). The
  only override is an `OMB_SKILLS_DIR` copy. Model wording that has to be overridable therefore lives in
  `documents.messages`/`documents.toolText` (config.json). The skills are the bundled default text.
- **`outline: off`** is dropped. The values are `required | offered`.

### B-3. Design

#### B-3.1 Files
New:
- `be/ai/shared/documents.ts`: pure code shared with the FE. `DOCUMENT_KINDS`, `DOCUMENTS_DEFAULTS`,
  `DOCUMENT_MESSAGES`, `formatMessage`.
- `be/ai/server/documents/config.ts`: the zod schema, `documentsSettings(cfg, policy)`, `documentsReady`,
  `documentsSandboxReady`, `documentMessage`, `documentsToolTextEnv`, and `serviceLimits(settings)`, which builds
  `RenderLimits`/`DesignLimits`/`SandboxLimits`/`Overrides`.
- `be/ai/server/documents/client.ts` **[fix]**: `createDocumentsClient({ socket, sandboxSocket, request = http.request })`
  with `render`, `design`, `check`, `run` and `health`:
  - it uses `node:http` with `socketPath`;
  - the read is bounded to `ceil(maxFileBytes × (1 + max(sandboxMaxOutputs, 1)) × 4/3) + 1 MiB + reviewImages ×
    reviewImageMaxBytes × 4/3`, and anything over it is a 502;
  - the total wait is `timeoutMs + queueMs + 5000`;
  - **there is one sandbox call in flight** (S-6.1);
  - errors map from A-3.4.
- `be/ai/server/documents/turn.ts`: `DocumentTurnState`, `reserve`/`release`, `slotOf`, `planText`.
- `be/ai/server/documents/retention.ts`: `recordRestricted` and `sweepRestrictedDocuments`.
- `be/ai/server/routes/documents-tools.ts`: `createDocumentToolRoutes(deps)` with `.internal(ctx)` and `.health(ctx)`.
- `be/ai/server/drivers/agents-documents-tools.ts`: the definitions, `DOCUMENT_TOOL_NAMES`, `SANDBOX_TOOL_NAMES`,
  `callDocumentTool` and `withToolText`. It has no server imports, because it is bundled into the proxy, as
  `agents-image-tools.ts` is.
- `be/ai/skills/{documents,spreadsheets,presentations,code-documents}/{manifest.json,SKILL.md}`, plus
  `presentations/example-{ltr,rtl}.json`.
- `fe/desktop/src/components/PdfFilePreview.tsx` and `DocumentsSettings.tsx`.

Edited:
- server and drivers: `agents-catalog.ts`, `agents-catalog-profile.ts`, `agents-call.ts`, `agents-turn.ts`,
  `agents-mcp-env.ts`, `bot-box/env.ts` (+ `env.test.ts`), `agents-bridge.ts`, `activity.ts`, `index.ts`, `config.ts`,
  `data-protection/policy.ts` (commit 1c), `data/clinic-data.ts`, `routes/threads.ts`, `routes/bot-patch.ts`,
  `shared/wire.ts`, `drivers/openai-chat.ts`, `drivers/chat-images.ts`;
- the FE files listed in B-3.12, plus `PlacePages.tsx`, `AccessSection.tsx` and the en/ar locales.

#### B-3.2 Host flags (six places plus the type)
| # | Where | Change |
|---|---|---|
| 1 | `index.ts:2019-2028` (`host` in `agentsIntegration`) | `documents: documentsReady(cfg) && bot?.documents !== false`, `documentsSandbox: documentsSandboxReady(cfg, dataProtectionPolicy()) && bot?.documents !== false`, `documentsToolText: documentsToolTextEnv(settings)` |
| 1b | `agents-turn.ts:20` | type fields |
| 2 | `agents-turn.ts:52` | `OMB_DOCUMENTS`, `OMB_DOCUMENTS_SANDBOX`, and `OMB_DOCUMENTS_TOOL_TEXT` only when there are overrides |
| 3 | `agents-mcp-env.ts:5-7` | add the three names |
| 4 | `bot-box/env.ts:20-23` | add the three names. `OMB_DOCUMENTS_SOCKET`, `OMB_DOCUMENTS_SANDBOX_SOCKET` and `OMB_SPEECH_TOKEN` stay server-only, and `env.test.ts` lists them as such |
| 5 | `agents-catalog-profile.ts:30,61` | `documents`, `documentsSandbox`, `toolText` (bad JSON means no overrides) |
| 6 | `agents-catalog.ts:992` | filter by both name sets; `withToolText` replaces `description` only |

- `run_python` needs both flags.
- `agents-call.ts:250`: route the four names to `callDocumentTool`.
- `agents-bridge.ts:35`: add `create_file`, `plan_presentation` and `design_presentation` to `BRIDGE_HOT_TOOL_NAMES`.
- `activity.ts:85-96`: add the four labels.
- The fences need no change. The Bot API (`bot-api-fence.ts:14-25`), outside-driven (`host/outside-fence.ts:79`) and
  read-and-draft (`read-and-draft.ts:162`) route lists are allow-lists. The new paths are not on them, so those turns
  cannot make files or run code. Test B-25 pins this.
- No approval card on any engine: `ask:false` (`chat-mcp-tools.ts:733`) and the pre-allowed `mcp__agents`
  (`claude.ts:1088`).
- An HTTP agents mount may carry `OMB_DOCUMENTS*` (`agents-mcp-env.ts:4`). That is harmless, because every internal
  route checks readiness, the sandbox policy and the per-bot switch itself (B-3.4). Only `toolText` (the bot's own tool
  descriptions) is taken as given.

#### B-3.3 Tool definitions
The tool definitions are exactly those in design b 3.3: four flat schemas with no `oneOf` or `const`, and the default
descriptions verbatim. One edit to the `run_python` description: "Save the files for the person in /work/out; only
.docx, .xlsx, .pptx and .pdf reach them … use /work/tmp (or TMPDIR) for scratch files."

`callDocumentTool`:
- a non-2xx answer → `{text: body.error, isError: true}`;
- a 200 with `body.content` → `passthrough`;
- otherwise → `{text: body.text}`.

`documents.toolText` (each entry 1-2000 characters) replaces a description and reaches the proxy as
`OMB_DOCUMENTS_TOOL_TEXT`.

#### B-3.4 Internal routes and per-turn state
- The routes are all `POST`. Their caller is the agents capability of a live turn.
- They are mounted in the internal chain after `const callSignal = turnCallSignals.signal(internalCapability, res)`
  (`index.ts:13626`).
- The bearer, sender and thread checks are the existing ones.

| Path | Body | Success |
|---|---|---|
| `/api/internal/documents/create-file` | `{kind, spec, template?}` | 200 `{text}` |
| `/api/internal/documents/plan` | `{title, slides}` | 200 `{text}` |
| `/api/internal/documents/design` | `{title, direction?, css?, slides}` | 200 `{content: […]}` or `{text}` |
| `/api/internal/documents/run` | `{code, purpose, inputs?}` | 200 `{text}` |

Errors are `{error: <sentence the model reads>, code}`.

| Status | code | When |
|---|---|---|
| 400 | `bad_input` | zod failure; over `maxSlides`/`maxSlideChars`/`maxDeckChars`/`maxCodeChars`/`maxInputFiles` |
| 401 | — | turn ended (`TURN_ENDED_REFUSAL`) |
| 403 | `not_owner` | `connectorThread(sender.id, threadId)` is null (as `index.ts:13885-13886`) |
| 404 | `not_in_thread` | `template`, an `inputs` entry or an `upload:` ref is not a file of this thread |
| 409 | `not_ready` / `sandbox_off` / `no_turn` | readiness false, or no live turn |
| 413 | `too_large` | over `maxFileBytes`, or the service answered 413 |
| 429 | `cap` / `sandbox_busy` | `maxFilesPerTurn` or `maxCodeRunsPerTurn` reached; or the Node sandbox queue waited past `queueMs` **[fix]**. The render and design caps are 200 `ok:false` instead |
| 502 | `service_failed` | unreachable, 5xx, 400/404/415 from the service (logged as a Node bug), or a malformed answer |
| 504 | `timeout` | the service answered 504, or the client deadline passed |
| 507 | `store_full` | `saveFile` throws 507 (`attachments.ts:35-37`) |

**Turn state** lives on the capability (`InternalCapability.documents?: DocumentTurnState`), as design b 3.4.1:
- `renders`, `designs`, `codeRuns`, `codeRepaired`, `askedForPlan`, `plan`, `parked`;
- reserve before the first `await`, and release on failure or on an invalid spec (`bot-attachment.ts:122-158`);
- slot = `${kind}:${normalisedName}`, or `presentation:${name}` for a design, or `code:${outputName}`.

**Publishing**, as design b 3.4.2:
- `saveFile` with `expectedBytes`, and the PDF rendition saved as `<stem>.pdf` when the kind is not pdf;
- a repair replaces the parked slot (its old file and preview are deleted);
- park under `turnAttachmentKey(threadId, liveTurn)`;
- retention recording (B-3.10);
- `preview` paths handled in `purgeTurnAttachmentsForThread`, `retireProviderTurn` (`index.ts:2496-2522`) and
  `keptAttachments` (`index.ts:12541`).

**Thread file refs**, as design b 3.4.3: a user message's `<attached-file|image path=…>` grant, or a bot message's
`attachments[].path`/`.preview` (the rules of `routes/threads.ts:227-238`). The file is opened with
`openMessageFile(ref, [ATTACHMENTS_DIR], maxFileBytes)`. At most `maxInputFiles` refs per call **[fix]: a bound on the
request size**.

**Handlers:**
- create-file, plan and design behave as design b 3.4.4. Node sends `serviceLimits(settings)` and the overrides with
  every call. A 422 from the service → 200 `{ok:false, errors, hint: invalidHint}`, and the reservation is released.
- **run:**
  1. Check `documentsSandboxReady` and the cap.
  2. Resolve `inputs`.
  3. Call `client.run` (serialised).
  4. For each output of a type in `deliveredTypes`, `client.check` it (problems and preview), then publish it under
     slot `code:<name>`.
  5. Report each `skipped` entry as `{name, size, note: notDelivered | problem.text}`.

  The result and its hints follow design b.
- **[fix]** Design a's sandbox `outputTypes` (6 types) and design b's delivered list (4 types) are one setting,
  `sandboxOutputTypes`, default `[docx,xlsx,pptx,pdf]`. Anything else comes back in `skipped`, with its reason.

**Admin health route:** `GET /api/documents/health` is admin only (not in `CLIENT_ALLOW`). It returns
`{reachable, sandboxReachable, version?, ceilings?, themes?, fonts?, selfCheck?, reason?}` within `healthTimeoutMs`.

#### B-3.5 Model-facing messages
The keys and default texts are exactly those in design b 3.5, plus `sandboxBusy`: "Another code run is in progress on
this server; try again in a moment, or use create_file." `{x}` marks a parameter, and the schema refuses an override
that uses a parameter its default lacks.

#### B-3.6 Review images and the text-only fallback
As design b 3.6:
- `imagesGoBack` = `maxReviewImages > 0` && the service returned images && the engine adapter reports
  `nativeImageInput === true` (`index.ts:7870`). Chat drivers set that only with `computerUse`
  (`openai-chat.ts:969-971`).
- Node checks the PNG magic bytes and `IMAGE_MAX_BYTES`.
- The **required change** in `openai-chat.ts:863-870`: it drops the images (adding `TEXT_ONLY_SCREENSHOT_NOTE`) when
  `!imageTransportAllowed(options.apiUrl)`, instead of throwing `ChatToolSessionError`. Export `imageTransportAllowed`
  from `chat-images.ts` as the boolean form of `assertImageTransport` (`:22-27`).
  - This was verified. The turn-start assertion (`openai-chat.ts:531`) runs only when the turn has images, a local
    computer or a browser. So a `computerUse` bot on a remote plain-HTTP endpoint, with neither in this turn, would
    otherwise have its turn fail at the first review image.
- Budget: `maxDesignsPerTurn × maxReviewImages × reviewImageMaxBytes × 4/3` must be below `CHAT_IMAGE_BUDGET` (32 MiB,
  `chat-images.ts:9`). The schema refuses a combination over budget (test B-19).

#### B-3.7 The `documents` config section (merged a + b; flat keys, because the merge is shallow, `config.ts:933-942`)
| Key | Type / range | Default | Reaches |
|---|---|---|---|
| enabled | boolean | true | Node |
| socket | path ≤ 512 | env `OMB_DOCUMENTS_SOCKET` ?? "" | Node |
| sandboxSocket | path ≤ 512 | env `OMB_DOCUMENTS_SANDBOX_SOCKET` ?? "" | Node |
| renderTimeoutMs | int 5 000-540 000 | 120 000 | `RenderLimits.timeoutMs` (render, check) |
| designTimeoutMs | int 5 000-540 000 | 180 000 | `DesignLimits.timeoutMs` |
| convertTimeoutMs | int 5 000-540 000, ≤ renderTimeoutMs | 120 000 **[fix: the ref's 180 s exceeded its own 120 s render limit]** | `*.convertTimeoutMs` |
| slideTimeoutMs / deckLayoutTimeoutMs | int 1 000-120 000 / 5 000-540 000, ≤ designTimeoutMs | 20 000 / 120 000 | `DesignLimits` |
| queueMs | int 0-120 000 | 30 000 | `*.queueMs` and Node's sandbox queue |
| healthTimeoutMs | int 500-30 000 | 5 000 | Node |
| maxFileBytes | int 1 MiB-`FILE_MAX_BYTES` | 50 MiB | all |
| maxFilesPerTurn | int 1-20 | 10 | Node |
| maxRendersPerFile | int 1-5 | 2 | Node |
| maxDesignsPerTurn | int 1-10 | 3 | Node |
| maxCodeRunsPerTurn | int 1-10 | 3 | Node |
| maxInputFiles | int 0-20 | 10 | Node |
| maxSlides | int 1-60 | 20 | Node + `DesignLimits` |
| maxSlideChars | int 1 000-60 000 | 15 000 | Node + `DesignLimits` |
| maxDeckChars | int 10 000-1 000 000 | 200 000 | Node + `DesignLimits` |
| maxCodeChars | int 1 000-200 000 | 60 000 | Node |
| maxReviewImages | int 0-8 | 4 | Node + `reviewImages` |
| reviewImageMaxBytes | int 256 KiB-`IMAGE_MAX_BYTES` | 1 572 864 | `DesignLimits` |
| boxOverlapPx | int 0-100 | 8 | `DesignLimits` (how far a deck box may overlap another or cross the slide edge) |
| maxProblems / problemParamChars | int 5-200 / 40-2 000 | 40 / 200 | `*.maxProblems`/`paramChars` |
| factCheckChars | int 0-200 000 | 20 000 | Node: `userText` of render and design (A-3.4), the person's text messages in the thread, newest first, then tool results and the bot's earlier replies, cut to this many characters; 0 = off. None is sent when a person's message attaches a file or picture, whose figures the service does not see |
| factSmallCount / factYearWindow | int 0-1 000 / 0-200 | 10 / 10 | `RenderLimits.factSmallCount` / `factYearWindow` (the fact check leaves whole numbers up to this unchecked, and years this near one the person gave) |
| outline | "required" \| "offered" | "required" | Node |
| exampleInPlan | boolean | true | Node |
| coverageWordsNeeded / coverageWordsWithNumbers / coverageMinWord | 0-1 / 0-1 / int 1-10 | 0.5 / 1/3 / 3 | `DesignLimits.coverage` |
| defaultTheme | string ≤ 64 | "clinic" | `overrides.defaultTheme` |
| themes | record name → Theme object | {} | `overrides.themes` |
| fonts | string[] ≤ 32 | [] (= all known installed) | `overrides.fonts` |
| coverageLists | `{numberWords?, filler?, prefixes?, monthWords?, pmWords?}` | {} (= reference lists) | `overrides.coverage` |
| words | record lang → record key → string | {} (= reference words) | `overrides.words` |
| problemTexts | record problem code → string ≤ 2 000 | {} | `overrides.messages` |
| messages | record of B-3.5 keys → string ≤ 2 000 | {} | Node |
| toolText | record of the 4 tool names → string ≤ 2 000 | {} | proxy |
| retentionDays | int 1-3650 | `RESTRICTED_DATA_DAYS` (7, `shared/clinic-data.ts:11`) | Node |
| sandboxEnabled | boolean | true | Node |
| sandboxTimeoutMs | int 5 000-540 000 | 90 000 | `SandboxLimits.timeoutMs` |
| sandboxCpuSeconds | int 1-3 600 | 60 | `.cpuSeconds` |
| sandboxMemoryMb | int 128-8 192 | 1 024 | `.memoryMb` (Settings warns above `ceilings.memoryBytes`) |
| sandboxMaxOutputs | int 1-20 | 10 | `.maxOutputs` |
| sandboxOutputTypes | subset of [docx,xlsx,pptx,pdf] | all four | `.outputTypes` |
| sandboxOutputChars | int 500-50 000 | 4 000 | `.outputChars` |

**[fix]** This replaces the two designs' separate tables. Each design was missing the other's keys. Design b's
`sandboxCpus` is dropped, because a CPU count is a container ceiling (`DOCUMENTS_SANDBOX_CPUS`), not something rlimit
can set. The 290 s cap that design b justified by undici is dropped too (A-3.1). The bound is now 540 s, under the
10-minute MCP call default (`chat-mcp-tools.ts:86`).

Lists and wording live as config.json records, not as data-folder files. `config.json` is itself in the data folder
(`config.ts:733`), so a separate override file would add a mechanism without adding protection. The bundled skills hold
the long-form guidance.

- **Readiness:**
  - `documentsReady(cfg)` = `enabled && socket !== ""`. It does not probe.
  - `documentsSandboxReady(cfg, policy)` = `documentsReady && sandboxEnabled && sandboxSocket !== "" &&
    policy.documents?.sandbox !== false && !policy.unreadable && !policy.untrusted`.
  - **[fix]** Design a said Node polls health and hides the tools while health fails. Design b said no probe. The
    choice is no probe, which is simpler: a stopped service shows as `serviceFailed`.
- **Admin tightening (commit 1c):** the v2 admin file gets an optional
  `documents: { retentionDays?: int 1-3650, sandbox?: false }` (strict). `documentsSettings` uses
  `min(config, admin)` for `retentionDays`. Because the schema is `.strict()`, an older server reading a file with
  `documents` treats the file as unreadable and every purpose becomes local-only (fail closed).
- **`/api/config`:** `configStatus()` (`index.ts:12031`) adds
  `documents: {...settings, ready, sandboxReady, adminRetentionDays?, adminSandboxOff?}`. `configForAccess` gives a
  client `documents: {ready}` only.
- **Settings panel** (`DocumentsSettings.tsx`, `<AdvancedSection anchor="documents">` in `PlacePages.tsx:143` inside
  `AdminOnly`), as design b 3.7, plus a read-only line for the ceilings and self-check results from the health route.
  `themes`, `fonts`, `coverageLists`, `words`, `problemTexts`, `messages` and `toolText` are config.json-only. The
  panel lists which ones are overridden.
- **Per-bot switch:** `Bot.documents?: boolean` (`shared/wire.ts:335` region), patched in `routes/bot-patch.ts:300`
  (admin only), with a `DocumentsCard` in `AccessSection.tsx` (`:480-510` pattern, `AccessPart` `:667`, render
  `:835`).

#### B-3.8 Bundled skills
- Four skills, as design b 3.8: documents, spreadsheets, presentations, code-documents.
- Their manifests, trigger terms and capabilities are listed there.
- They are passed at both selection sites (`index.ts:8171-8177` and `:10101-10111`).
- The code-documents skill says "use /work/tmp for scratch".
- Known limit: a follow-up turn without a trigger term gets no skill. The tool descriptions and result hints carry the
  essentials.

#### B-3.9 Service contract
See A-3.4, which replaces design b 3.9.

#### B-3.10 Retention job (D4)
As design b 3.10:
- At publish time, `clinicMarkersOf(botsDir, botId, threadId)` reads the conversation sheet and the bot sheet, the same
  two that `data/clinic-data.ts:76-87` reads.
- If `restrictedSince` is set, the attachment and its preview are recorded in `<data>/documents/retention.json`.
- `sweepRestrictedDocuments` runs on the hourly timer after `conversationData.sweep()` (`index.ts:2616`). It deletes
  each entry with `since ≤ now − retentionDays`, and drops entries whose file is gone.
- The file is written atomically, and Node is its only writer.

**[fix]** Every publish path records, including `run_python` outputs and PDF renditions. Review PNGs are never stored.

#### B-3.15 get_file_spec (added after the first review)
- For each file made by `create_file` or `design_presentation`, the model's input as sent is kept in
  `<data>/documents/sources/<attachment basename>.json` (0600, folder 0700). `run_python` outputs keep none.
- `get_file_spec({name})` returns the input of the newest file of that name among this thread's bot attachments and
  this turn's parked files (a repair counts as newest), or `noSpec`. It never reads a path the model gives.
- A stored input is removed wherever its file goes: `deleteAttachment`, `clearAttachments`, a slot's replaced file, the
  restricted sweep (also when the file was already gone), and an hourly sweep of inputs whose file is missing
  (`sweepOrphanSources`). It holds the document's text, so it follows the file's retention.

#### B-3.11 Events
None.

#### B-3.12 Chat PDF preview
As design b 3.12, verbatim:
- `FileAttachment.preview?`;
- the message-file route matches `preview`, with the download name `<stem>.pdf`;
- FE changes in `composer-attachments.ts:475`, `AttachmentGallery.tsx:88-89`, `useHtmlPreview`
  (`HtmlFilePreview.tsx:51-73`) and `AttachedFileChip` (`AttachmentPreview.tsx:896-904`);
- `PdfFilePreview`: `requestMessageFile`, `PREVIEW_MAX_BYTES`, pdf.js loaded as `KnowledgePdfPage.tsx:41-48`, one
  page at a time, and Save offered when it fails.

#### B-3.13 Locale strings
These are the strings in design b 3.13 (en and ar). `settings.documents.*` gains `ceilings` and `selfCheck`. Run
`i18n:check`.

#### B-3.14 Goldens and budgets
- `agents-catalog-wire.test.ts:56-71` gets the profiles `default+documents`, `default+documents+sandbox` and
  `default+documents+toolText`.
- Regenerate, review the diff, and move `BUDGET_BASELINE` by hand.
- The 4 tools count toward `CHAT_TOOL_LIMIT` 128 (`shared/tool-budget.ts:2`).
- Re-run `tool-schema-profile.test.ts`.
- Golden changes go in their own commit, so the diff can be reviewed.

### B-4. Tests (Vitest, beside the code)
Design b's tests 1-36 are kept verbatim (design b §4), with these changes:
- **6, 11:** the client is `node:http` over a socket. Tests use a stub server on a socket under `os.tmpdir()`. A stopped
  turn aborts the request.
- **17:** add that the 2nd concurrent `run` (from another thread) waits until the 1st returns, and gets `sandbox_busy`
  after `queueMs` (S-6.1). Outputs of other types are `skipped`.
- **19:** also covers `reviewImageMaxBytes`.
- **21:** the bounds are those of B-3.7 (540 000, not 290 000), plus `convertTimeoutMs ≤ renderTimeoutMs` and the
  admin `retentionDays` min.

New tests:
- **37.** `serviceLimits(settings)` carries every per-call key in B-3.7 to the right request field. A changed setting
  shows up in the next request (no restart).
- **38.** `maxInputFiles` + 1 refs gives 400. A service 413 maps to `tooLarge`.
- **39.** Every publish path (create-file, design, run output, PDF rendition) records retention when `restrictedSince`
  is set.
- **40.** `env.test.ts`: `OMB_DOCUMENTS_SOCKET`, `OMB_DOCUMENTS_SANDBOX_SOCKET` and `OMB_SPEECH_TOKEN` never reach a
  box.
- **41.** The admin file with `documents.sandbox:false` hides `run_python` and gives 409 on the route, even when
  config.json says enabled.

---

## C. Part c: the speech pipeline (Python, `be/app/src/clinicle_app/speech`)

Everything in design c §1-§4 stands, with the merged contract below. In summary:
- the reference rules and constants (design c §1 table);
- the eleven flaw fixes (design c §2: raw WAV body with no multipart; WAV only; options per request; models baked
  in and checked; bearer auth; TaskGroup and one timeout; distinct error codes; a closed httpx client; malformed list
  lines logged; the list override out of `/data`; no `maxBytes`);
- the package layout (design c 3.1), the image (3.7) and the tests (§4).

### C-3.2 Service environment
Design c's table stands. `OMB_SPEECH_TOKEN` is required (S-2).

### C-3.3 Routes (the contract part d calls) [merged]
| Method, path | Auth | Request | Response |
|---|---|---|---|
| `GET /health` | none | – | `{ok, service: "clinicle-speech", version, supportedLanguages: ["ar","en"]}` **[fix: Settings needs the list to explain a refusal]** |
| `POST /v1/transcribe` | `Authorization: Bearer $OMB_SPEECH_TOKEN` | raw WAV (16 kHz, mono, PCM16), `content-type: audio/wav`; header `x-clinicle-speech-options` (C-3.4); optional `x-clinicle-stt-key` | `{text, languages: [str], seconds, chunks}` |

The errors (`{error, code, errorParams?}`) and their order are design c 3.3's:
- 401 `speech.unauthorized`;
- 400 `speech.bad-options`;
- 415 `speech.unsupported-audio`;
- 413 `speech.too-long`;
- 400 `speech.bad-audio`;
- 503 `speech.stt-unavailable`;
- 502 `speech.stt-failed`;
- 504 `speech.timeout`.

**[fix]** The language goes in the options JSON only. Design d's `?language=` query is dropped, so there is one place
for it.

### C-3.4 Options JSON [merged with design d's settings]
```json
{"language":"auto","languages":["ar","en"],"maxSeconds":300,"timeoutMs":60000,
 "stt":{"url":"http://stt:8000/v1","model":"cohere-transcribe-arabic"},
 "chunkSeconds":30,"tokensPerSecond":12,"tokensExtra":10,
 "vad":{"threshold":0.5,"endThreshold":0.35,"minGapSeconds":0.3,"minSpeechSeconds":0.25,"padSeconds":0.1},
 "lid":{"minSeconds":2,"shortSeconds":1,"sureMargin":6,"maxSeconds":10},
 "repeats":{"charMax":5,"wordMax":3},"phraseFilter":true}
```
- **[fix]** `lid.fallbackLanguage` is dropped. The fallback for an unclear stretch is `languages[0]`, as design d had it.
  The default stays `"ar"`, and there is one setting fewer.
- Validation is design c 3.4's, minus `fallbackLanguage`:
  - `languages` must be a non-empty subset of `SUPPORTED_LANGUAGES`;
  - `0 < chunkSeconds ≤ 32`;
  - unknown keys are refused.

### C-3.5 Settings mapping
See D-3.2, the merged `stt` table.

### C-3.6/3.7/3.8 Packaging, image and compose
As design c, with these changes:
- **[fix]** The extra is `speech = ["numpy>=2.3", "onnxruntime>=1.31"]`, to agree with `[documents]`.
- The image base is `python:3.12-slim-bookworm` (`requires-python >=3.12`, `target-version py312`), the same as
  documents.
- Compose `omb` env:
  - `OMB_SPEECH_URL: http://speech:8000`;
  - `OMB_STT_URL: http://stt:8000/v1`;
  - `OMB_SPEECH_TOKEN: ${OMB_SPEECH_TOKEN:-}`.
- **[fix]** Design d set `OMB_STT_URL` to the speech service. It is the *engine* URL, and the service URL is
  `OMB_SPEECH_URL`.
- `stt`:
  - pass `--api-key ${OMB_STT_KEY}` only when it is set (an entrypoint conditional in `gpu-check.sh`);
  - **[to verify in step 5]** that vLLM 0.32 logs no request bodies or outputs at its default log level. Pass its
    log-requests-off flag if one exists, and test C-31 checks this.
- Both services sit behind `profiles: [speech]`. On this box, **never start `stt`** (§1.3).

### C-4. Tests
Design c's tests 1-30 stand, with these changes:
- **7:** drop the `fallbackLanguage` case and assert that the fallback is `languages[0]`. Add a run with
  `languages: ["en","ar"]` that falls back to `en`.
- **12:** drop the `fallbackLanguage` row.
- **27:** parity with Node's `stt` defaults, using the D-3.2 names.

New:
- **31.** Live, in step 7: after the 28 live clips, `docker logs speech` and the Node log contain none of the transcript
  texts.
- **32.** `/health` lists `supportedLanguages`. A request with `languages: ["fr"]` gives 400 `bad-options` with
  `field: languages`.

---

## D. Part d: speech in Node, the composer and data protection

Everything in design d stands, with these changes.

### D-3.1 Route
`POST /api/speech/transcribe` replaces `/api/tts/transcribe`, which is removed with no alias (design d 3.1).

### D-3.2 The `stt` config section [merged c + d]
The file is `be/ai/server/stt-config.ts`, modelled on `image-generation-config.ts`. Each object is `.strict()`.
`sttSettings(cfg)` fills the defaults field by field, nested objects included. The Settings panel always sends whole
nested objects, because the config merge is shallow (`config.ts:937-942`).

| Key | Type / bounds | Default | Maps to |
|---|---|---|---|
| provider | `"local" \| "fish" \| "off"` | `"local"` | Node |
| serviceUrl | http(s) URL, no userinfo, ≤ 2048 | env `OMB_SPEECH_URL` ?? "" | Node → speech |
| engineUrl | http(s) URL, no userinfo, ≤ 2048 | env `OMB_STT_URL` ?? "" | `stt.url` (S-1) |
| model | string 1-200, ASCII, no control chars | `"cohere-transcribe-arabic"` | `stt.model` |
| languages | 1-20 tags `^[a-z]{2,3}(-[a-z0-9]{2,8})*$` | `["ar","en"]` | `languages` (the service refuses unsupported tags) |
| defaultLanguage | `"auto"` or one of `languages` | `"auto"` | the UI's starting `language` |
| maxClipSeconds | int 1-3600 | 300 | `maxSeconds`; Node's byte cap `44 + s × 32 000 + 4096` |
| timeoutMs | int 1 000-290 000 | 60 000 | `timeoutMs`. Node aborts at `timeoutMs + 2000` (Node uses `fetch`, so undici's 300 s limit applies here) |
| chunkSeconds | number (0, 32] | 30 | same |
| tokensPerSecond / tokensExtra | number 1-100 / int 0-1000 | 12 / 10 | same |
| vad.{threshold, endThreshold, minGapSeconds, minSpeechSeconds, padSeconds} | 0-1, 0-1, 0-10 ×3, `endThreshold ≤ threshold` | 0.5, 0.35, 0.3, 0.25, 0.1 | same |
| lid.{minSeconds, shortSeconds, sureMargin, maxSeconds} | 0-60, 0-60, 0-100, 1-60 | 2, 1, 6, 10 | same |
| repeats.{charMax, wordMax} | int 1-50 | 5, 3 | same |
| phraseFilter | boolean | true | same |

- Env-only, never in config.json or the Settings UI:
  - `OMB_SPEECH_TOKEN`, sent as the bearer;
  - `OMB_STT_KEY`, sent as the optional `x-clinicle-stt-key` header.
  - Readiness reason `not-configured` covers "local and (no `serviceUrl` or no token)".
- **[fix]** Design d's names (`pipeline.vad.minGapS` and so on) are replaced by design c's, so the options JSON is
  `{...sttSettings}` with no renaming.
- Dropped: `stt.maxBytes` (derived), `stt.key` as a config key, and `lid.fallbackLanguage`.
- `config.ts` wiring as design d 3.2, with both env overrides in `loadConfig`.

### D-3.3 Readiness
As design d 3.3. `describeStt` calls `decide` for **every hop** (S-1), so a missing pin shows
`reason: "data-protection"` with the hop's name.

### D-3.4 The route [merged]
Design d's step table stands, with two changes:
- **[fix]** Step 4's language comes from the query `?language=` that the browser sends. Node puts it into the options
  JSON (the browser → Node API keeps the query; only Node → service changed).
- Step 8 is `authorizeSpeech({provider, serviceUrl, engineUrl})` (S-1), the only place an audit row is written.

**The local send:**
```ts
request(`${serviceUrl}/v1/transcribe`, {
  method: "POST",
  body: audio,
  redirect: "error",
  signal: AbortSignal.any([closeSignal, AbortSignal.timeout(timeoutMs + 2000)]),
  headers: {
    "content-type": "audio/wav",
    authorization: `Bearer ${token}`,
    "x-clinicle-speech-options": JSON.stringify(optionsJson),
    ...(sttKey ? { "x-clinicle-stt-key": sttKey } : {}),
  },
})
```

Service status → Node:
| Service | Node |
|---|---|
| 200 | 200 `{text}` trimmed |
| 413 | 413 `serverError.speech.tooLong` |
| 415, 400 `bad-audio` | 400 `serverError.speech.badAudio` |
| 400 `bad-options`, 401 | 502 `serverError.speech.failed`, and a log line with the code only (a configuration bug) |
| 502, 503, 504, a network error, a timeout | 502 `serverError.speech.failed` |

- The Fish send is design d's (`fish.transcribe(audio, mime, key, signal)`).
- Audio lives only in the request's `Buffer`. It is never logged, and no error message includes it.
- `POST /api/speech/test` (admin):
  - local: `GET ${serviceUrl}/health` with `redirect: "error"`, which returns `{ok, version, supportedLanguages}`, plus
    the per-hop data-protection verdicts from `decide` (no row written);
  - fish and off as in design d.

### D-3.5 Data protection
Design d 3.5, with these changes:
- S-1: `authorizeSpeech` takes `{provider, serviceUrl, engineUrl}` and checks two hops for `local`.
- S-4: the `record()` split.
- `speechEntry` gives `driver: "speech-local"` for both local hops.

This is commit 1a. It touches only `be/ai/server/data-protection/*`, `tts/fish.ts` (`export fishApiBase`), their tests
and `devops/docs/agent-app/data-protection.md`, which shows the two-pin example.

### D-3.6 Settings UI
As design d 3.6, with these changes:
- the rows are `serviceUrl` and `engineUrl`;
- the status line names the refused hop;
- Test shows `supportedLanguages`.

### D-3.7 Frontend
Design d 3.7 stands:
- the rename `fish-speech.ts` → `server-speech.ts`;
- `serverListening` / `speechBridge` / `listensHere` / `speechStartOptions`;
- the OS mapping replaced;
- the `"fish-audio"` engine removed from `types/ogb.d.ts:49`, `lib/desktop.ts:36-42` and
  `be/ai/shared/host/capabilities.cjs:140-147`;
- `call-capability.ts`, `call-mode.ts`;
- the language button;
- the locale changes.

Additions:
- **[fix]** Every caller of `fishListeningReady` and `fish-audio` must move. A grep finds `lib/speech.ts:12-21`,
  `lib/call-mode.ts:34`, `lib/call-capability.ts:47`, `lib/desktop.ts:39`, `components/CallView.tsx:30,105`,
  `components/ComposerPlusMenu.tsx:14`, and the tests `speech.test.ts`, `desktop.test.ts:77-78` and
  `use-composer-dictation.fish.test.ts`. `components/VoiceSettings.tsx:345` uses a *different* key, `voice.macOnly`,
  and must keep it.
- `uploadTimeoutMs = timeoutMs + 10 000` (design d), which keeps the browser above Node's `timeoutMs + 2000`.

### D-3.8 Tables, events, jobs, prompts
None. The only persistent record is the audit row.

### D-3.9 Docs and compose
As design d 3.9, corrected:
- `OMB_SPEECH_URL` and `OMB_STT_URL` as in C-3.8;
- the commented admin-file example has **both** pins (S-1).

### D-4. Tests
Design d's tests 1-29 stand, with these changes:
- **4:** add the `speech:engine` hop. A pinned service with an unpinned engine is refused `not-pinned`, with
  `instanceId: "speech:engine"`.
- **6:** the exact row bytes for a local sent row, a refused engine-hop row and a refused Fish row. It also pins that
  the existing `authorizeHelper`/`authorizeKnowledge` rows are byte-identical after the `record()` split.
- **12:** the request carries `authorization`, `x-clinicle-speech-options` (with `language` inside, and keys named as in
  D-3.2) and `redirect: "error"`. There is no `?language=` on the upstream URL.
- **13:** add the service-status → Node mapping table, row by row.
- **28/29:** in compose, with two pins. With only the `speech:local` pin, the route answers 403 with a refused
  `speech:engine` row.

New:
- **30.** `describeStt` with a missing token gives `not-configured`.
- **31.** The audio buffer is not reachable from any log call: the route test spies on `console.*` and the logger, and
  asserts that no call argument contains the WAV bytes or the transcript.

---

## E. Over-engineering cut in review
- Design a's `GET /v1/catalog` is folded into `/v1/health`.
- Design a's health-polling readiness is dropped, in favour of no probe (B-3.7).
- Design a's listed-pid sweep and its healthcheck tolerance are replaced by `kill(-1)` with the server as pid 1.
- Design b's `sandboxCpus` is dropped, along with its separate delivered-types list.
- Design c's `lid.fallbackLanguage` and design d's `?language=` upstream query are dropped.
- Design d's separate "engine URL in the service env" path is dropped (one setting, S-1).

Kept, though they could be cut (see the list below): the JSON `presentation` kind and the background-cutout model.

---

## F. Decisions the user may revisit
1. **Compose dictation needs a root-owned admin file with two pins** (`speech:local` and `speech:engine`). Without it,
   compose installs get no dictation, which is D3's local-only default. Fish dictation on Windows/Linux desktops stops
   by default too: it needs `speech.allow: "approved"` plus a Fish pin.
2. **Render concurrency defaults to 1** (S-7), so concurrent deck renders queue for up to `queueMs` (30 s) and then
   get `busy`. Raising `DOCUMENTS_RENDER_CONCURRENCY` trades that for a small cross-job risk if LibreOffice or
   Chromium is exploited.
3. **Sandbox concurrency is fixed at 1**, and Node serialises code runs server-wide. That is a security invariant, not a
   setting.
4. **A third service, `sandbox`.** D1 names only `documents` and `speech`.
5. **Unix sockets, with no TCP mode.** A desktop Node outside compose gets document tools only with a bind-mounted
   socket folder.
6. **Wording overrides live in config.json** (`messages`, `problemTexts`, `toolText`, `words`, `coverageLists`), not in
   an imported skill, because `mergeSkills` keeps bundled skills (`skill-library.ts:108-114`). Letting a data-folder
   skill shadow the bundled ones is an option, at the cost of that pinned test.
7. **Problem wording becomes ~60 message codes** in the ported engine, so that it is configurable.
8. **The optional features kept:** the JSON pptx kind (~2.9k lines) and the background-cutout model (used by
   `data-cutout` in the presentations skill).
9. **Not ported:**
   - the server's problems note after a reply;
   - an "expired" mark on swept files.
10. **The phrase-list override is a host folder mounted read-only into `speech`**, not `<data>/speech/`.
11. **WAV only, and `languages` limited to what the models support** (ar and en, enforced by the service).
12. **Not covered:** the install.sh compose and published images for documents and speech, and the podman variant.
13. **`--kv-cache-memory-bytes` on vLLM 0.32 under WSL** still needs a live start. That is not possible on this box
    while the live Gemma stack is running (§1.3).
14. **The audit row has no `botId` and `characters: 0`.** Speech readiness refreshes on the next config fetch, with no
    background probe.
15. **The documents image is built by a plain `docker compose up`** (no profile), so every compose install pulls
    LibreOffice and Chromium. A `documents` profile would make it opt-in.
