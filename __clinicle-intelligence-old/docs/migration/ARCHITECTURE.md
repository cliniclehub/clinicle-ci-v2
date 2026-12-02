# Migration architecture

This file describes how the Node server and the Python app work together today, and where the plan wants them to end up. Read it to find the main files on each side. The full analysis is in [the migration plan](../../devops/docs/system_docs/python-backend-migration-analysis.md).

Last updated: 2026-11-29

## Current architecture (verified in the repo)

Node 24 stays the front door on port 8799. Python (FastAPI, `be/app`) is a child process that answers only the route groups an operator names.

```
client -> Node :8799 -> auth -> visibility/access gates -> python-app/forward.ts
                                                              | signed principal (HMAC)
                                                              v
                                         Unix socket (0600) -> clinicle_app (Python)
                                                              |
        host socket (Unix, 0600) <---- signed questions ------+
        (Node answers: who may see what, held-secret scrub, usage facts, live traces)
```

Parts, in the order a request meets them:

1. **Auth and gates stay in Node.** `request-auth.ts`, the visibility and access gates, and the data-folder lease are not changed by the migration (the fix-all batch 2, PR #85, changes how the sign-in lockout believes a proxy: DECISIONS 133). A request Node refuses never reaches Python. See plan [section 2.2](../../devops/docs/system_docs/python-backend-migration-analysis.md#22-authentication-authorization-modes).
2. **Forwarding.** `be/ai/server/python-app/forward.ts` runs after the gates. It forwards a request only if its route group is named in `OMB_PYTHON_ROUTES` (empty by default) and the app is running. The groups are defined in `be/ai/server/python-app/groups.ts`. Today they are `python-health` (always on), `announcements`, `records`, `usage`, `traces`, `knowledge-read`, `knowledge-write` (Slice 4c2, turned on only beside `knowledge-read`, which makes the app the Knowledge Base's writer), `knowledge-ask`, `automation-read`, `platform-read`, `access-map-read`, `sqlserver-read`, `automation-waits`, `automation-webhooks`, `automation-app-events` (the last three forward no request: the app owns a file) and `feature-notes`. A group that has a TypeScript handler falls back to it while the app is down, except `knowledge-write`, which answers 503; a feature group has none, refuses a request holding a held secret (since batch 1 also most splits across its parts) and has held values masked in its reply.
3. **Signed principal.** `be/ai/server/python-app/principal.ts` signs, `be/app/src/clinicle_app/core/principal.py` verifies. HMAC-SHA256, a new 32-byte key at each launch sent on stdin, bound to method and path, 30 s skew, each request id used once. Python grants no trust of its own and listens on no TCP port.
4. **Child process.** `python-app/sidecar.ts` starts `python -m clinicle_app`, restarts it with backoff, and passes a small environment with no credentials. The child exits when its stdin closes. Python side: `clinicle_app/sidecar.py`, `__main__.py`, `app.py`, `settings.py`.
5. **Host socket.** `python-app/host.ts` (Node) and `clinicle_app/core/host.py` (Python). A second owner-only Unix socket where Python asks Node questions while it answers a forwarded request. Each question is signed, tied to a request Node is still answering, and single use. Current questions: `/v1/visibility`, `/v1/scrub-held`, `/v1/usage-facts`, `/v1/threads-shown`, `/v1/trace-live`, `/v1/trace-titles`; for `knowledge-read` (4a) `/v1/kb-facts`, `/v1/kb-bots`, `/v1/kb-store`, `/v1/kb-readiness`, `/v1/kb-prepare-vectors`; and for `knowledge-ask` (4b2a, 4b2b) `/v1/kb-ask-begin`, `-generate`, `-rank`, `-finish` and, since batch 2, `/v1/kb-ask-cached`; for `knowledge-write` (4c) `/v1/kb-rights`, `/v1/kb-name-keys`, `/v1/kb-store` (by the digest of the bytes read), `/v1/kb-readiness`, `/v1/kb-prepare-vectors`, and `/v1/kb-commit` before each rename or removal, answered only while the request is in flight. Under `OMB_PYTHON_VECTORS` (4d2), `/v1/kb-ask-rank-permit` and `/v1/kb-ask-rank-check` (the app ranks; `/v1/kb-ask-rank` is then refused) and, during a preparation Node runs in the app (`/internal/kb-vectors`), `/v1/kb-vector-job`, `-texts` and `-store`. Later groups have their own: `/v1/body` and `/v1/platform-secret` (a body read only when the app asks, its secrets kept by Node), `/v1/platform-facts` (5d), `/v1/auto-*` (7c to 7f). Held secrets never leave Node.
6. **Server wiring.** A few lines in `be/ai/server/index.ts`: import `createPythonApp`; build it with its group contexts, prepare steps, preludes and host answers (visibility, held scrub, usage facts, traces, the Knowledge Base), where `usageFactSources` and `traceSources` are shared with the TypeScript routes; `ROUTES.unshift(pythonApp.routes)`; and a shutdown step. With `OMB_PYTHON_APP` unset, nothing starts and nothing is forwarded.
7. **Shadow.** `be/ai/server/shadow-hook.ts` (the seam), `python-app/shadow.ts` (client), `clinicle_app/shadow.py` (comparison). When `OMB_PYTHON_SHADOW` names a library (`deidentify`, `redact`, `route`, `chunk`, `rank`, `schedule`, `due`, `answer`, `tick`, `analytics`, `sql`, `grants`, `policy`, `admit`), Node posts its input and answer to `POST /internal/shadow/<library>` on the app socket. Python recomputes and reports a match or a difference. Node always uses its own answer. A mismatch is logged without content. Inputs holding a held secret are scrubbed or skipped; since batch 1 most comparisons that may hold a respelled or split one are also skipped, not all ([BLOCKERS, Open items](BLOCKERS.md#open-items-after-the-fix-all-batches-2026-11-29)).
8. **Settings** (server-only): `OMB_PYTHON_APP`, `OMB_PYTHON_BIN`, `OMB_PYTHON_APP_DIR`, `OMB_PYTHON_ROUTES`, `OMB_PYTHON_SHADOW`, `OMB_PYTHON_VECTORS` (4d2: the app asks the Knowledge Base's embeddings and Milvus itself; with it, both runtimes write the `knowledge_*` collections, DECISIONS 95). Described in [be/app/README.md](../../be/app/README.md).

### What the Node side does not trust

The app is treated as possibly faulty or compromised (coexistence hardening, DECISIONS 34-38):

- Every reply header is checked before Node writes the response; only a status-200 CSV is piped raw; anything else
  Node refuses is a whole 502.
- Host questions are bound to the request's group and reader, and bounded; Node-only endpoints need an internal
  principal a forwarded request cannot mint.
- An app that puts a held text in an Ask prompt or query is distrusted until Node restarts; Node answers every Ask.
- The app is pinged every 10 s and restarted after 4 misses; reports are built in threads so a busy app still answers.
- An orphaned app exits 1 s after its stdin closes; Node will not launch over a live earlier app of the same folder.
- What remains open is in BLOCKERS Q14: the app runs as Node's OS user, and one records request can still test guesses
  against held secrets up to the decision log's size.

### Main files

| Side | Files |
|---|---|
| Node bridge | `be/ai/server/python-app/` (`index.ts`, `forward.ts`, `groups.ts`, `principal.ts`, `sidecar.ts`, `host.ts`, `shadow.ts`, with `*.test.ts` beside them), `be/ai/server/shadow-hook.ts`, `be/ai/server/testing/fake-python-app.mjs` |
| Python app | `be/app/src/clinicle_app/`: `app.py`, `sidecar.py`, `shadow.py`, `settings.py` |
| Python route packages | `announcements/`, `records/`, `usage/`, `traces/` (served); `knowledgebase/` (read routes served, the rest shadowed); `dataprotection/`, `chiefrouter/`, `routines/` (shadow only) |
| Python fidelity helpers | `core/`: `jscompat.py`, `jsvalues.py`, `jssort.py`, `jsregex.py`, `jsunicode.py`, `jsmath.py`, `jstime.py`, `jszones.py`, `zodlike.py`, `cjk.py`, `redact.py`, `outbound.py`, `urlencoded.py`, `js_response.py`, `errors.py`, `host.py`, `principal.py` |
| Tests | `be/app/tests/{unit,crosslang,contract,fixtures}`; CI file `.github/workflows/python-app.yml` |

### State ownership today

Python writes its own announcements cache, `providers/announcements/announcements-py.json`, and, only while `knowledge-write` and `knowledge-read` are both on, the Knowledge Base (`knowledge-base/`): then Node's store renames and writes nothing, its PDF upload and agent deletion go through the writer RPC, and a backup or a move holds the app's writes still first (DECISIONS 30, 43, 44); and, only while the group `automation-waits` is on (off by default, Slice 7d), `waits.json`, as its only writer; likewise `webhooks.json` while the group `automation-webhooks` is on (Slice 7e) and `app-triggers.json` while `automation-app-events` is on (Slice 7f). Each feature that is on writes its own `features/<name>.db`. Everything else it reads is written only by Node. A store has exactly one writer at a time. See plan [section 7, design decisions](../../devops/docs/system_docs/python-backend-migration-analysis.md#design-decisions).

## Target architecture

Plan [section 7](../../devops/docs/system_docs/python-backend-migration-analysis.md#7-target-python-architecture) and open question Q1 recommend: a **Python application server plus a permanent Node host runtime**. This is a recommendation. The user has not confirmed it (see BLOCKERS.md).

| Stays in Node (host runtime) | Moves to Python |
|---|---|
| Engine drivers and process lifecycle (29 drivers, spawned CLIs) | HTTP API and routing |
| The spawned stdio and MCP proxies (they run with `process.execPath`) | Business logic, data access, stores |
| Electron `parentPort` IPC | AI orchestration, prompts, approvals (Slice 10) |
| Browser, computer and phone device code, `meetbot`, `jsx-compile` | Knowledge Base, data protection, analytics |
| Companion, relay, connector, Cloudflare Workers | Automation, identity, registry, messages, events |

Two phases:

- **Phase A (now to Slice 7).** Node is the front door. Python is a child on a Unix socket. Routes move group by group.
- **Phase B (Slice 8).** Python becomes the front door and proxies the rest to Node. It happens only after auth, people and sessions have moved. It has its own slice and rollback plan.

Planned Python layout (plan section 7) is `be/app/clinicle/...`. The code uses `be/app/src/clinicle_app/...` with packages named by feature. See DECISIONS.md, entry 3, and the notes at the end of STATUS.md.

Other target rules from the plan:

- Python reads Node-owned state through Node internal endpoints, not by opening the files. The exception is append-only logs after a flush handshake.
- Python sends events through `POST /api/internal/py/broadcast` on Node, so SSE order and narrowing stay in one place. Not built yet.
- Engine calls from Python (`generateText`) go through Node, so the data-protection guard still applies (Slice 4).
- Ownership of a store moves in one release step, guarded by `data-format.ts`.
