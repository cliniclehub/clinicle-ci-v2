# be/app: the Python application server

This is the Python (FastAPI) server that takes over the Node server's routes one slice at a time. The plan, its
slices and their acceptance criteria are in
[`devops/docs/system_docs/python-backend-migration-analysis.md`](../../devops/docs/system_docs/python-backend-migration-analysis.md).

**Status: Slices 0 to 4b2a are merged** (4b2a changed only the Node server). It serves its own diagnostic route,
`GET /api/python/health`, and can serve `/api/announcements` (the `announcements` group), the decision log and admin
activity reports (the `records` group), the usage report and its CSV (the `usage` group), the usage traces (the
`traces` group), the Knowledge Base's read routes (the `knowledge-read` group) and, beside them, its writes (the
`knowledge-write` group: the app is then the Knowledge Base's only writer), the automation reads: the routine
list, the wake hold and the webhook list (the `automation-read` group) and, built in Slice 5d, the agent
platform's reads (the `platform-read`, `access-map-read` and `sqlserver-read` groups). It also checks the
server's de-identification, redaction, chief-router decisions, Knowledge Base chunking, ranking and whole answers, routine schedules (cron included) and due dates, the agent platform's analytics and grants, and the data-protection policy's reads and decisions in shadow (`OMB_PYTHON_SHADOW`): compared, never used. **The Node server never starts this app unless
`OMB_PYTHON_APP=1`, and forwards a route group only while its name is in `OMB_PYTHON_ROUTES`.** With both unset
nothing has moved.

## How it runs

The Node server stays the front door. It authenticates every request and runs the visibility and access gates, then
forwards the routes this app owns over a Unix socket:

```
client ─► Node :8799 ─ auth ─ gates ─ python-app/forward.ts ─► Unix socket ─► clinicle_app (this package)
                                     │ signs x-clinicle-principal (HMAC, key new each launch, sent on stdin)
                                     └ JSON replies go back through Node's json(), so member narrowing still applies
```

- **Lifecycle:** `be/ai/server/python-app/sidecar.ts` launches `python -m clinicle_app` and restarts it with backoff.
  The child exits when its stdin closes, so it cannot outlive the server. The protocol is described in
  `src/clinicle_app/sidecar.py`.
- **Trust:** this app grants none of its own. Every request needs a principal the server signed for that method and
  path, within 30 s, and each request id is accepted once (`src/clinicle_app/core/principal.py`). It listens on no TCP
  port.
- **Ownership:** a store moves to it whole, in its own slice, and never has two writers. It writes its own
  announcements cache, `providers/announcements/announcements-py.json`, beside the Node server's `announcements.json`:
  while this app is down the route falls back to Node, which keeps writing its own file. With `knowledge-write` and
  `knowledge-read` both on it is the Knowledge Base's writer (`knowledge-base/`), under an flock lease and one lock per
  agent (`knowledgebase/write_routes.py`); its writes answer 503 while it is down, never Node's.
- **Asking the server:** what a reader may see, the scrub of secrets the server holds by value, the usage report's
  prices, budget and currency, the traces' live turns and titles, the Knowledge Base's rights, the store read of any file
  the app cannot read itself, readiness and vector preparation, and the routines, runs and webhooks in memory stay the
  server's. The app asks them on the server's host socket
  (`core/host.py`, `be/ai/server/python-app/host.ts`), signed and tied to the request being answered. Before it
  forwards a usage request the server flushes its pending ledger writes, as its own handler does. For the agent
  platform (no group serves its writes yet) SQL Server, connection checks, task tools' webhooks, the Vault and a write's body
  stay the server's too (`agentplatform/host_questions.py`), and the server hands the app the platform writes it makes
  itself and its background work as ticks (`agentplatform/write_routes.py`, refused unless the launch line names the
  app the platform's writer).
- **Handing back:** a platform read the app cannot answer exactly as the server would (a refusal, a missing item, a
  stored value it will not read, any failure of its own) it returns with `x-clinicle-defer`, and the server's own
  handler answers it. It reads `agent-platform.db` read only; the server stays its only writer, and of a stored
  credential tells the app only whether it is there. These answers may carry clinic data.
- **Fidelity:** ported code reproduces the Node code's exact behaviour, using `core/jscompat.py` (JSON.stringify and
  JSON.parse, UTF-16 lengths, JavaScript whitespace and numbers), `core/jsvalues.py` (`+`, `Number()`, `Math.max`,
  Set equality and the URI codecs on whatever a file holds), `core/jssort.py` (V8's own sort, for comparators that
  contradict themselves), `core/zodlike.py` (zod 4.6.7's parsing and first issue), ada for WHATWG URLs (the parser
  Node runs), and `core/outbound.py` (Node's proxy choice, and an HTTP reply read as Node's fetch reads it, with the
  divergences h11 leaves listed there).
  `tests/crosslang` runs Node's own code over the same inputs and compares the bytes.

## Settings (environment, server-only)

| Variable | Meaning |
|---|---|
| `OMB_PYTHON_APP=1` | Start this app beside the server. Unset: nothing starts and nothing is forwarded |
| `OMB_PYTHON_BIN` | Interpreter to run. Default: `be/app/.venv/bin/python` when it exists, else `python3` |
| `OMB_PYTHON_APP_DIR` | Folder to run it from. Default: this folder |
| `OMB_PYTHON_ROUTES` | Comma-separated route groups to forward (`be/ai/server/python-app/groups.ts`): `announcements` (Slice 1), `records` (Slice 2a), `usage` (Slice 2b), `traces` (Slice 2c), `knowledge-read` (Slice 4a: the Knowledge Base's GET routes), `knowledge-ask` (Slice 4b2b: Ask; the app runs the answer's pipeline on the server's session, and the server answers the asker itself), `knowledge-write` (Slice 4c2: its writes; only with `knowledge-read`, alone it is refused at start; the app is then the store's only writer, Node's PDF upload and agent deletion go through it, and taking the name out and restarting makes Node the writer again), `automation-read` (Slice 7c: `GET /api/routines`, `/api/routines/wake` and `/api/webhooks`, from Node's in-memory state; Node stays the only writer, and webhook secrets, the webhook key and the broker token stay in it), `platform-read`, `access-map-read` and `sqlserver-read` (Slice 5d: the agent platform's GETs outside the semantic layer, the Access Map's view and the SQL Server connection list; Node stays the only writer; answers may carry clinic data), `automation-waits` (Slice 7d: this app is the only writer of `waits.json`; no route is forwarded. The server keeps the timer, the checks, the posts, cards and follow-ups and sends each change to `/internal/auto-wait/<op>`; while the app is down, new waits, cancels and the wait list answer 503 and no wait is checked), `automation-webhooks` (Slice 7e: this app is the only writer of `webhooks.json`; no route is forwarded. The server keeps the 8800 receiver, every webhook secret and `webhook-key`, the prompts, posts and runs, and sends each change and delivery to `/internal/auto-hook/<op>`; while the app is down, deliveries and the webhook routes answer 503), `automation-app-events` (Slice 7f: this app is the only writer of `app-triggers.json`; no route is forwarded. The server keeps the connected-apps service, its token, the poll, reconciliation, the prompts and runs, and sends each change and each polled batch to `/internal/auto-app/<op>`; while the app is down, the app-trigger routes answer 503 and nothing is polled), and `feature-notes` (the starter of the features written here: each person's own notes, in `features/notes.db`; each new one is a `feature-<name>` group: [FEATURES.md](FEATURES.md)). `python-health` is always on |
| `OMB_PYTHON_SHADOW` | Comma-separated libraries the server checks against this app's ports (`be/ai/server/python-app/shadow.ts`): `deidentify`, `redact`, `route`, `chunk`, `rank`, `schedule`, `due`, `answer`, `tick`, `analytics`, `sql`, `grants`, `policy`, `admit`. The server always uses its own answer and logs a mismatch, and the counts of comparisons it could not make, without content. `route` sends each routed question with the candidates, their documents, the model calls the server's router made and their replies, and the decision; the port decides from the same replies and never asks a model. `chunk` sends a file's name, text and passages, or a PDF's page texts, passages and pages, once per file. `rank` sends a teammate brief, a Data Room search, or an answer's retrieval stage with what the model and the embeddings returned. `schedule` sends a schedule function's input, the zone and Date's own offset (none for cron, which runs in its own timezone), and its answer, cron schedules and the server's cron previews included; `due` sends the due functions' projected routines and runs (never a prompt). `analytics` sends an analytics question's planning calls and replies, the compiled query and the rendered answer with its rows (clinic data: demo workspace only). `tick` sends a scheduler decision (recovery, startup or a tick) with the routine and run rows it read and what it decided, no prompt or name. `admit` sends a webhook delivery's admission (its trigger's switches, event types, payload filter and limit, the delivery ids and rate times it read, the answers of the routine manager's lookups and what it decided), an app-event batch (its automations' switches, apps and filters, the events and the callbacks' answers) or a wait check's settling (each wait's kind and times, the probes' verdicts, what it posted); every id is a small number, and no secret, name, prompt, label or notice is sent. Of a webhook payload only what its payload filter's paths read is sent, of an app event's data only the fields its filters' keys name (all of it for a `text` filter); either may be a patient's. An input holding `whsec_`, the delivery's own secret with or without that mark (or a text of 12 or more characters of it), a held secret (as it is or lower-cased), a run of 32 or more base64url characters or an endpoint, webhook or delivery id is skipped; one past 256 KiB is dropped, as is one whose projection spends more than that in units (one for each node and path it reads, and each character it keeps), where it stops. `policy` sends each read of the data-protection policy (the policy files' text, their trust and the enforcing code's protection as Node found them) and each guard decision (the policy, the purpose and instance, and only the engine entry's driver, display name and its URL's scheme and host; a URL holding `@`, or a name, model or instance with a credential's shape, is skipped) and each recording the guard authorizes (the policy and every hop the audio takes, each as such an entry; one hop held back skips the recording), with what Node answered; the guard stays in Node and always uses its own. `answer` sends a whole Knowledge Base answer: the question, the documents, every model prompt and reply, and every ranking call in order with what it returned; the port replays them and never asks a model. `sql` sends each statement the SQL guard judged, the policy it read (views, columns, row filters, row limit, bound parameters) and its decision. `grants` sends an agent-platform authorizer decision (`evaluate`, `invokable`) or the Access Map's view with every read it made (projected: never a SQL connection's host or login, a task tool's URL or a knowledge space's sources), a configuration for configHash or a discovery's structure for its fingerprint; the port recomputes them and reads no store. An input that could give the port a held secret, even once folded or where Node's masking hid it, is skipped. For the demo workspace and synthetic data only: the texts compared may be a patient's |
| `OMB_PYTHON_VECTORS=1` | Slice 4d2 (DECISIONS 95 to 98), off by default: the app embeds on the agent's loopback Ollama and reads and writes the Knowledge Base's Milvus collections itself. With `knowledge-ask` on, an Ask the app answers is ranked there, the server permitting it and checking each batch for held values before it is sent and before it is stored; while the app writes the Knowledge Base (`knowledge-write` and `knowledge-read`), each preparation of the vectors runs there, the server giving it one batch at a time. The app is given the origin of `OMB_MILVUS_URL` only, on its launch line, and never a token: while `OMB_MILVUS_TOKEN` is set, or the server's fetch takes its proxy from the environment (`NODE_USE_ENV_PROXY=1` or `--use-env-proxy`), or the address holds a user name or password or is not http(s), or neither use is on, the switch is off and the server says why once at start. Conversations' rankings, readiness and the warm-up stay in the server, as do the preparations of a library a held value could be rebuilt from, so both runtimes write `knowledge_*`. The proxy rule does not look at the proxy variables, `NO_PROXY` or the addresses, so the switch is also off where no proxy would have been used: the app sends nothing through a proxy |

The server hands the app a small environment of its own (`childEnvironment` in `sidecar.ts`): the data folder
(`OMB_DATA_DIR`), the switches its ported routes read (`OMB_ENABLE_ANNOUNCEMENTS_FETCH`, `OMB_DISABLE_ANNOUNCEMENTS`),
and, only while the server's own
fetch uses them (`NODE_USE_ENV_PROXY=1`), the proxy settings. No credential or token of the server reaches it.

**Rollback** of a slice: take its group out of `OMB_PYTHON_ROUTES` and restart; the TypeScript handler answers again.

macOS and Linux only for now: it serves a Unix socket.

## Development

```bash
cd be/app
uv sync                 # Python 3.13 venv in be/app/.venv, from uv.lock
uv run pytest           # unit tests, cross-language checks, and the contract suite
uv run ruff check .
uv run pyright
```

- **Contract tests** (`tests/contract`) launch the real Node server, so they need Node 24 and `pnpm install` at the
  repo root. Point them at Node 24 with `OMB_CONTRACT_NODE=/path/to/node` if `node` on `PATH` is older; without
  Node 24 they are skipped and say why. Re-record their goldens from the TypeScript server with
  `uv run pytest tests/contract --record`, then review the diff: a changed golden is a changed API.
- **Documents tests** (`tests/documents`, marker `documents`) need LibreOffice, Chromium and the fonts of the documents image, so
  a plain `pytest` skips them; they run in the image's test stage with `pytest -m documents`. The `[documents]` extra
  (`uv sync --all-extras`) holds their Python libraries.
  The documents service itself runs on Linux only: without `/proc` (macOS) both roles refuse to start, and the
  unit tests that need a job's processes or the sandbox's memory limit are skipped there.
- **The `semantic` extra** (`uv sync --all-extras`) holds LangGraph for Slice 5f's workflows, which nothing serves
  yet; without it their tests are skipped. No image installs it. The app drops every `LANGSMITH_*` and
  `LANGCHAIN_*` variable as it starts, so nothing is traced to LangSmith.
- **The semantic layer's replay** (`tests/crosslang/test_semantic_replay.py`, needs Node 24 and `pnpm install`) has
  vitest record Node's own semantic tests and a seeded fuzz (`semantic.vitest.config.ts`, `semantic_recorder.ts`),
  then makes the Python port do each operation again and compares every call, answer, row and checkpoint.
- **jscompat goldens** come from Node: `node tests/fixtures/gen-jscompat-goldens.mjs --write`.
- **Which Node the app follows:** Node 24 with Unicode 18.0 and ICU 79.1 (Homebrew's, on the Mac this was written
  on) or Unicode 17.0 and ICU 78.3 (the official Node 24.22.3). The server names the Unicode version to the app in
  `CLINICLE_NODE_UNICODE`, and `core/nodetables.py` picks that table set as it is imported (18.0 without it: tests and
  tools; the tests take the Node under test's, `tests/conftest.py`). Beside any other Node, another major included, the
  server forwards only `python-health` and `feature-*` routes, shadows nothing, stays the writer and owner of every
  store, and says so once in its log (`appKnowsThisNode`, `be/ai/server/python-app/sidecar.ts`). The app also refuses to
  start if it is given any other route group under an ICU that is not its tables'.
- **Node's character classes:** `node tests/fixtures/gen-jsunicode.mjs --write` rewrites that Node's own set,
  `core/jsunicode.py` (18.0) or `core/jsunicode17.py` (17.0), from its Unicode tables: run it with each Node.
  `tests/crosslang/test_jsunicode.py` fails for a Node whose set differs.
- **Node's case and normalisation:** `node tests/fixtures/gen-jscase.mjs --write` and `node tests/fixtures/gen-jsnormal.mjs
  --write` rewrite `core/jscasetable.py` and `core/jsnormaltable.py` (`...17.py` under 17.0) from Node's own
  `toLowerCase`, `toUpperCase` and `normalize`; `tests/crosslang/test_jscase.py` and `test_jsnormal.py` check them.
- **Parity tests** (`tests/crosslang`) run the Node server's own code (`announcements_driver.ts`, `records_driver.ts`,
  `usage_driver.ts`, `traces_driver.ts`, `jssort_driver.ts`, `deidentify_driver.ts`, `router_driver.ts`, `kb_chunk_driver.ts`, `kb_rank_driver.ts`, `kb_answer_driver.ts`, `kb_ask_functions_driver.ts`, `kb_store_driver.ts`, `tz_driver.ts`, `schedule_driver.ts`, `cron_driver.ts`, `sql_guard_driver.ts`, `grants_driver.ts`, `collation_driver.ts`, `policy_driver.ts`, `semantic_driver.ts`, `semantic_pure_driver.ts`) over the same inputs as the
  Python port and compare every answer. The router's corpus is `tests/crosslang/router_corpus.py`, with a scripted model
  (`scripted_model.ts` and its Python twin) so both runtimes get the same replies.
- **Node's zone rules:** `node tests/fixtures/gen-jszones.mjs --write` rewrites `core/jszones.py` from Node's own Intl
  (no tzdata download). One file serves both sets: ICU 78.3 and 79.1 write it alike (`ICU_VERSIONS`), and
  `tests/crosslang/test_tz_parity.py` fails under a Node that writes it otherwise.
- **How to add a Node:**
  - A new ICU with the same Unicode: change that pair's ICU in `SUPPORTED` (`core/nodetables.py`) and `NODE_TABLES`
    (`python-app/sidecar.ts`); add it to `ICU_VERSIONS` in `gen-jszones.mjs`; rerun the four generators under that Node
    (`gen-jsunicode`, `gen-jscase`, `gen-jsnormal`, `gen-jszones`, each with `--write`); update the `ICU_VERSIONS` tuple
    in `tests/crosslang/test_tz_parity.py` and the pairs in `python-app/node-tables.test.ts`. One `jszones.py` serves
    every listed ICU: if more than its ICU list changes, these steps are not enough.
  - A new Unicode gets a new table set: `core/nodetables.py` (`SUPPORTED` and the imports), `tests/conftest.py`,
    `NODE_TABLES`, the file names in `gen-jsunicode.mjs`, `gen-jscase.mjs` and `gen-jsnormal.mjs`, ruff's
    `extend-exclude` in `pyproject.toml`, and `ICU_VERSIONS` with the two tests above; rerun the generators and the
    cross-language tests.
  - When the images' Node changes: `ARG NODE_IMAGE` in `devops/deploy/Dockerfile` and
    `devops/deploy/python-test/Dockerfile` (one digest); the `version=`, `unicode=` and `sha256=` lines in
    `devops/deploy/build-icu.sh`; the `"17.0"` literals in `tests/unit/test_node_pin.py` if its Unicode changes; and in
    `.github/workflows/python-app.yml`, `node-version` and, for another ICU major, the macOS step's `icu4c@78`.
  - Another Node major also needs the cross-language tests rerun and the major in `appKnowsThisNode` and
    `test_jsunicode.py` changed.
- **Node's collation (`localeCompare`):** `core/jscollate.py` calls ICU's C API in the ICU library of exactly the
  version the server's handshake names (`libicui18n.<major>`: on macOS Homebrew's `icu4c@<major>`, the very library a
  Homebrew Node links; on Linux the system's `libicui18n.so.<major>`), with the server's locale and normalization on,
  as V8 opens it, and only once it signs the handshake's probes as the server did (`collation`); else an order that
  needs it is skipped ("collation"). No package is installed for it. `tests/crosslang/test_collation_parity.py` checks
  it against Node over every code point and every contraction and expansion ICU lists. Official Node keeps its ICU
  inside its binary, so the server image and the Linux test image build the library from ICU's source release
  (`devops/deploy/build-icu.sh`). Shown on linux/arm64 only (2026-11-28): both images built, the collation parity tests
  passed and the server image logged collation as matching; amd64 was not built
  ([run](../../docs/migration/BLOCKERS.md#second-linux-run-2026-11-28)).
- **`Math.log`:** `core/jsmath.py` is V8's fdlibm logarithm in the two ways a compiler builds it (with and without fused
  multiply-adds); the server sends its own values of a few probes in the handshake (`mathLog`) and the app uses the
  build that reproduces them, since the router's thresholds compare logarithms.
- **Audit chain:** `uv run python scripts/verify_audit_chain.py <data dir>/audit [--anchors <file>]` checks Node's `ai-outbound.jsonl` chain, the live log and up to 20 rotated ones, read-only (give the folder as the server names it; `--other-folder <id>` names another server's anchors, without which they leave the chain unverified): exit 0 intact, 1 broken, 3 cannot be fully verified, 2 usage. Export the anchors with `log show` (default style) or `journalctl`; `--help` says what anchors cannot show.
- **Forwarding latency:** `uv run python scripts/bench_announcements.py` times `/api/announcements` in both modes;
  `scripts/bench_automation.py` times the automation reads in both modes, interleaved, with each mode's memory.

## Reading PDFs (Knowledge Base)

`knowledgebase/pdf_text.py`'s `read_pdf_pages` gives a PDF's text page by page with pypdf, in a child process
(`pdf_text_process.py`: `python -I`, no environment, sockets and programs refused) that is killed past the time limit
(60 s) or past 1 GiB resident memory, both watched from inside the child and from the app. It answers the page texts
or a refusal: `too-many-pages` (checked before any text is read), `too-much-text` (16 M characters), `unreadable`
(damaged, or encrypted without an empty password; AES needs `cryptography`, which is not installed) or `stopped`.
Lines holding Arabic presentation forms are put in ordinary letters (NFKC); pypdf already gives them in reading order,
so `arabic_pdf.py`, a byte-for-byte port of the Node reader's reordering, is not applied to its output.

The Node server asks for it at `POST /internal/kb-pdf?maxPages=<n>` with the PDF as the body (its own principal,
signed for the path without the query): always 200 with `{"texts": [...]}` or `{"refused": ...}`, 400 for a bad
`maxPages`, 413 past 64 MiB. Its Node reader stays the fallback. Tests: `tests/unit/test_kb_pdf_text.py`,
`tests/unit/test_kb_pdf_endpoint.py`, and `tests/crosslang/test_kb_arabic_pdf_parity.py` (Node 24).

## Reading documents with Docling (Knowledge Base, optional)

When an admin picks the `python` document engine, the Node server sends each Knowledge Base file to
`POST /internal/kb-docling?kind=<pdf|docx|xlsx|pptx|html|image>&maxPages=<n>&memoryBytes=<n>&timeoutMs=<n>` with its
bytes as the body (its own principal; `maxPages` defaults to and never passes 200; `memoryBytes` and `timeoutMs` are
optional and only ever lower the read's own limits below). It answers 200 with
`{"sections": [{"page", "label"?, "text"}], "ocr", "partial"?: true}` or `{"refused": "too-many-pages" | "too-much-text"
| "unreadable" | "stopped" | "unsupported"}`; `partial` means the read ran out of time and the sections are the pages it
finished until then (a read out of time with no text yet is `stopped`). 400 for a bad query, 413 past the kind's size (`KNOWLEDGE_DOCUMENT_LIMITS`: 30 MiB, HTML
5 MiB, images 20 MiB), 429 while another read runs (one at a time). On `unsupported`, `unreadable`, any other status or
no answer, the Node server reads the file with its own TypeScript engine (`be/ai/server/python-app/document.ts`); a
PDF goes to `/internal/kb-pdf` (pypdf) first, unless that finds no text layer. `GET` or `POST
/internal/kb-docling/status` answers `{"docling": bool}`: whether Docling and its models are installed, which Settings
shows (the Node server asks at most once a minute). A caller that goes away (closes the connection) ends the read at
once: the child's process group is killed and the slot freed; `/internal/kb-pdf` does the same.

`knowledgebase/docling_read.py` runs Docling in a child (`docling_process.py`: `python -I`, an environment of its own
with `HF_HUB_OFFLINE=1` and telemetry off, sockets refused from the start and programs once the models are loaded).
Pages, slides and sheets are counted before Docling loads. A PDF is read page by page (`page_range`), with EasyOCR
(Arabic and English) only on a page that has no text layer; an image frame by frame, always with OCR; a workbook sheet
by sheet (`label` is the sheet's name); a deck slide by slide; Word and HTML as one section (HTML never fetches
anything). Tables come out as Markdown `|` rows. Office files are refused past 10,000 zip entries or 512 MiB unpacked,
images past 64 megapixels a frame.

The child writes one JSON record a line: the page count once it is known, then each section as soon as it is read, so
the pages finished before the time runs out are kept (`partial`); running out of memory keeps nothing (`stopped`).

Limits: 120 s plus 20 s a page (the child's clock grows once it has counted the pages; the app's is the most a read of
`maxPages` pages may take, or `timeoutMs` when lower), resident memory of 6 GiB or 60% of the machine's (the container's
limit when it has one, read from cgroup v2 or v1), whichever is less, or `memoryBytes` when lower, and 16 M characters.
On a small machine a scan or photo may then be `stopped` where a larger one reads it; the Node server then reads it
itself. Docling's
cold start is 2-3 s for Office and HTML and 12-15 s once the layout and OCR models load. Seen on a 15-core arm64 Mac,
partly under load: Word, Excel, PowerPoint and HTML 2-3.5 s and 0.35 GB; a 5-page text PDF 14 s and 0.9 GB; a 1-page
text table 6 s and 1.4 GB; a 1-page scanned Arabic table 14-47 s and 1.7-2.1 GB; a 5-page English scan 49 s and
2.6 GB; a photo of 2.4 megapixels 33-39 s and 2.8-4.7 GB. With the machine's load near 20, a one-page scan took over
70 s.

Installing it (not in the default install):

```sh
uv sync --extra docling                      # about 1.5 GB; Linux takes torch from PyTorch's CPU index
.venv/bin/docling-tools models download -o docling-models layout tableformer easyocr \
  --easyocr-lang ar --easyocr-lang en        # about 820 MB, once, with network
```

The models are found at `DOCLING_ARTIFACTS_PATH`, else `be/app/docling-models`, else `/opt/docling-models`; without
them PDFs and images are `unsupported`, and without the extra every kind is. The server image takes both with
`--build-arg DOCLING=1` (`DOCLING=1` for `devops/deploy/production/build.sh`).

Licences in this extra only, for the owner to accept before shipping it: `opencv-python-headless` bundles FFmpeg
(LGPL-2.1+), `python-bidi` 0.6.12 (through EasyOCR) is LGPL-3.0, `certifi` and `tqdm` are MPL-2.0. The models: the
layout model (docling-layout-heron) is Apache-2.0, TableFormer (docling-models) CDLA-Permissive-2.0, EasyOCR's
Apache-2.0.

Tests: `tests/unit/test_kb_docling.py` needs no Docling. `tests/unit/test_kb_docling_real.py` reads one small file of
each kind (`tests/fixtures/documents/`, made by its `make_documents.py`) and is skipped unless the child's interpreter
has Docling: this one, or `CLINICLE_TEST_DOCLING_PYTHON`; PDFs and images also need the models.

## PostgreSQL (server installs, not used yet)

The app's own records move to PostgreSQL as Python takes each store over (`docs/migration/DECISIONS.md` 145 and 146).
Today nothing reads or writes it. Desktop installs do not use it. Customer databases stay external and read-only; vector
search stays in Milvus.

- `clinicle_app/kernel/database.py`: the settings (`OMB_DB_*`), the engine and `transaction()`.
- `clinicle_app/kernel/migrate.py`: `python -m clinicle_app.kernel.migrate status|apply`, run as the owner role. SQL
  files go in `kernel/migrations/`, numbered, never edited once applied.
- `devops/deploy/compose.yaml`, profile `postgres`: set `OMB_DB_ADMIN_PASSWORD`, `OMB_DB_OWNER_PASSWORD` and
  `OMB_DB_APP_PASSWORD` in `.env`, then `docker compose --profile postgres up -d --build`; `db-migrate` applies the files
  and exits. A first start that failed needs its
  `postgres` volume removed. Installs made by `install.sh` do not have this service.
- Tests against a server: see the top of `tests/unit/test_kernel_migrate_live.py`.

The driver is in the `postgres` dependency group (`uv sync --extra postgres`) and in the `db-migrate` image, not in the
server image. `psycopg2` is LGPL-3.0 with exceptions.

Still missing: backup and restore. No real record goes in before that.
