# Compatibility contracts and the tests that hold them

For each finished slice this file says what the Python code promises to do the same as Node, and which tests check it. Numbers are the ones the plan's "How parity was checked" tables give. Read those tables for the full corpora. The harness design is in plan [section 6](../../devops/docs/system_docs/python-backend-migration-analysis.md#6-compatibility-test-plan).

Last updated: 2026-11-29

After Slice 2a, all checks ran on macOS, but for partial Linux runs by hand in Docker: two on 2026-11-28 ([first](BLOCKERS.md#first-linux-run-2026-11-28), [second](BLOCKERS.md#second-linux-run-2026-11-28)) and two on 2026-11-29 ([third](BLOCKERS.md#third-linux-run-2026-11-29), on `5a49aec1`; [fourth](BLOCKERS.md#fourth-linux-run-2026-11-29), on `121c4418`: one test failed, fixed in `9ed89377`). GitHub Actions refused the jobs for billing from Slice 2b on (see BLOCKERS.md), so there is no CI Linux result after Slice 2a.

Since the [fix-all batches](CONTINUE.md#the-fix-all-batches-2026-11-28-and-29) some contracts changed; the sections below say so under **Since**. Both are on `main`: batch 1 (PR #84) and batch 2 (PR #85, `b74efbc6`). The counts in a section's table are the slice's own and were not recounted.

- Every shadow: while a value is held, most comparisons whose input holds it respelled, split, or as a one-time code beside a digit are skipped (batch 1; some respelled values are still sent: [BLOCKERS, Open items](BLOCKERS.md#open-items-after-the-fix-all-batches-2026-11-29)), so less is compared (34 of the 400 SQL parity corpus statements).
- Python's concept keys now match Node's for characters newer than Python's Unicode tables (batch 1, `test_concept_key.py`).

## Harness (plan section 6.2, built in Slice 0)

| Layer | Where | What it does |
|---|---|---|
| Unit | `be/app/tests/unit/` | Python-only tests: `jscompat`, `jsmath`, `jsregex`, `jstime`, principal, sidecar, host client, announcements, router tokens, the Knowledge Base, croner and routines, shadow |
| Cross-language (`crosslang`) | `be/app/tests/crosslang/` | Runs Node's own code (`*_driver.ts` files) and the Python port over the same inputs and compares bytes |
| Contract | `be/app/tests/contract/` (`launcher.py`, `normalize.py`, `sse.py`, `conftest.py`) | Launches the real Node server with the fake Claude CLI, once with Python off and once with the group on, normalises ids and times, compares status, headers and body bytes. `--record` rewrites goldens from the TypeScript server |
| Goldens from Node | `be/app/tests/fixtures/gen-jscompat-goldens.mjs`, `gen-jsunicode.mjs`, `gen-jszones.mjs` | Node writes the expected values the Python helpers must equal |
| Node side | `be/ai/server/python-app/*.test.ts`, `be/ai/server/bot-box/env.test.ts` | Forwarding, principal, host socket, shadow client, sidecar |
| CI | `.github/workflows/python-app.yml` | ruff, pyright strict, pytest, and the server-side vitest files. Blocked by billing |

The plan lists differential and fuzz modes (section 6.2) beyond this. The crosslang corpora play that role for the slices done so far.

## Slice 0: foundations

| Contract | Held by |
|---|---|
| Nothing changes with `OMB_PYTHON_APP` unset (`/api/python/health` is `404 no route`) | `tests/contract/test_core_contract.py` goldens (7 scenarios, recorded with Python off) |
| Child starts and stops with Node, no orphans; crashed child restarts with a new key | `tests/contract/test_python_forwarding.py` |
| Node gates run before Python; a direct socket request without a principal gets 401 | `tests/contract/test_python_forwarding.py`, `tests/unit/test_principal.py` |
| Node-signed principals verify in Python, incl. non-ASCII; `jscompat` equals Node output (101 cases) | `tests/crosslang/test_principal_node.py`, `tests/unit/test_jscompat.py`, `tests/fixtures/jscompat-goldens.json` |
| Server side | `be/ai/server/python-app/principal.test.ts`, `forward.test.ts`, `sidecar.test.ts`, `be/ai/server/bot-box/env.test.ts` |

## Slice 1: `GET /api/announcements`

| Contract | Held by |
|---|---|
| Feed parsing identical to Node (22,994 feeds; URLs, dates, text helpers) | `tests/crosslang/test_announcements_parity.py`, `announcements_corpus.py` |
| Store behaviour identical (35 scripted scenarios: cache bytes, log lines, back-off, 14 failure kinds) | `tests/crosslang/test_announcements_parity.py`, `tests/unit/test_announcements_store.py`, `test_announcements_transport.py` |
| Route: GET `{cards, disabled?}`, other methods 405 `{"error":"Use GET."}` | `tests/unit/test_announcements_route.py` |
| Black-box: 6 scenarios identical status, headers and bytes, incl. Python down | `tests/contract/test_announcements_contract.py` |
| Latency at most +5 ms p95 (measured +0.19 and +0.45 ms) | `be/app/scripts/bench_announcements.py` |
| TypeScript's own cases ported | `be/ai/server/announcements/feed.test.ts` (its 7 store cases; the file also has the route's case and the suite's network switch) |

## Slice 2a: decisions and admin activity

| Contract | Held by |
|---|---|
| Redaction, dates, queries, ranges, CSV cells, log reading and 72 reader views identical to Node | `tests/crosslang/test_records_parity.py` |
| 30 requests identical (CSV chunking, 400s, gate refusals, a Node 500); same 3 audit rows | `tests/contract/test_records_contract.py` |
| Host socket signature, request binding, replay, skew; host facts read as `private-records.ts` reads them | `be/ai/server/python-app/host.test.ts`, `forward.test.ts`, `be/ai/server/host/private-records.test.ts` |

## Slice 2b: usage

| Contract | Held by |
|---|---|
| Ledger reading, month spans, triggers, prices, 406 groupings and CSVs, 112 reader views identical | `tests/crosslang/test_usage_parity.py` (five deliberate bugs each fail it) |
| 29 requests identical in two setups (plain; enterprise stand-in with budget); same 3 audit rows | `tests/contract/test_usage_contract.py` |
| Flush before forwarding; host answers routines and odd thread ids as Node does; GET on two paths only | `be/ai/server/python-app/forward.test.ts`, `host.test.ts`, `principal.test.ts` |
| Existing usage tests still pass (ledger, API, spend, attribution) | `be/ai/server/usage-ledger.test.ts`, `usage-ledger-api.test.ts` and the usage e2e files named in the plan |

## Slice 2c: traces

| Contract | Held by |
|---|---|
| V8 sort order for 210 arrays | `tests/crosslang/test_jssort_parity.py` |
| Tool names, URI codecs, titles, ledger cache reads, 28 list and detail requests per reader, errors (URIError, TypeError, EISDIR) | `tests/crosslang/test_traces_parity.py` |
| 37 requests identical, 7 kept by Node in both modes | `tests/contract/test_traces_contract.py` |
| Host trace questions; group paths match the route's own `TRACE` pattern | `be/ai/server/python-app/host.test.ts`, `principal.test.ts`; existing `be/ai/server/usage-trace/*.test.ts` |

## Slice 3a: de-identification and redaction in shadow

| Contract | Held by |
|---|---|
| Zero differences over `PHI_MATRIX`, `KEEP_MATRIX`, `NOT_REMOVED` (45 texts), 100,000 seeded fuzz cases, 2,012 held-secret cases | `tests/crosslang/test_deidentify_parity.py`; `be/ai/server/data-protection/deidentify-matrix.ts` |
| `core/jsunicode.py` equals what Node writes | `tests/crosslang/test_jsunicode.py` |
| Translator refusals, folding, boundaries; comparison logic | `tests/unit/test_jsregex.py`, `tests/unit/test_shadow.py` |
| With and without shadow, Knowledge Base answers identical; app compared every call, differed on none; no content in log | `tests/contract/test_shadow_contract.py` |
| Answer unchanged when the hook throws; held secret never sent; drops beyond 8 in flight | `be/ai/server/python-app/shadow.test.ts` |

## Slice 3b: chief router in shadow

| Contract | Held by |
|---|---|
| Zero differences in decisions, prompts, token budgets and hand-off plans over 4,130 routed questions | `tests/crosslang/test_router_parity.py`, `router_corpus.py` |
| Zero differences over 2,264 texts through the token, CJK and privacy functions; 2,154 `Math.log` values identical | `tests/crosslang/test_router_parity.py`, `tests/unit/test_jsmath.py` |
| 15 of 15 deliberate bugs caught | `tests/crosslang/test_router_parity.py` |
| End to end: 528 questions compared, none differ; held-secret question not sent; 314 of 528 differ when a bug is planted | `tests/contract/test_route_shadow_contract.py` |
| Same decision with the shadow on; hook sees request, calls, decision; nothing on abort | `be/ai/server/chief-router/router.test.ts` |
| Route data scrubbed per string; held secret means skipped; 8 MB cap | `be/ai/server/python-app/shadow.test.ts` |
| Handshake carries the server's `Math.log` probes | `be/ai/server/python-app/sidecar.test.ts` |

Independent review (2026-11-24): 8 findings, all fixed (`b08c302b`), with regressions: routing terms filtered before stemming (`test_router_tokens.py`, a 361-word vocabulary and pinned routes in the corpus), bounded replays (503 busy, disconnect check), the held-secret contract check, `shadowCounts()`, the summary log line, the empty-botId compound path, a streamed body limit and a server-only principal.

## Slice 4b2a: the Ask session and the bridge (Node only, not reachable)

| Contract | Held by |
|---|---|
| The route and `chat.ask` on one session: the same statuses, bodies, prompts, options, audit and lock; the prelude before the body; the test time limit's gate | `be/ai/server/routes/bot-knowledge.session.test.ts`, the existing `routes/bot-knowledge*.test.ts` and chat tests |
| The forward hooks: the prelude's order and fallback, the bridge entry, `respond` once | `be/ai/server/python-app/forward-bridge.test.ts` |
| The host questions' binding, order, cap, failures, time limit, lock; what the app may send, rank and finish with; every TS prompt passing the bridge's checks unchanged | `be/ai/server/python-app/host-ask.test.ts` |
| TS mode in the real server | `be/app/tests/contract/test_knowledge_contract.py`, `test_answer_shadow_contract.py`, `test_rank_shadow_contract.py` |
| TS mode identical before and after (117 scenarios; 37 real-server requests with their audit and usage rows) | Not in the repo: the differential harness and the before-and-after run are recorded only in the plan's Slice 4b2a status |

## Slice 7a: the scheduler's tick decisions in shadow

| Contract | Held by |
|---|---|
| The port decides every recorded tick as Node did, compared type-strictly (25,112 decisions) | `tests/crosslang/test_tick_parity.py`, `tick_states.ts`, `tick_driver.ts`, `tests/unit/test_tick_scheduler.py` |
| The scheduler behaves the same with the shadow on, off, or when recording fails | `be/ai/server/routine-tick-shadow.test.ts`, the parity suite's identity check |
| A real server's ticks, its restart recovery and a crash-restart are compared, none differ | `tests/contract/test_tick_shadow_contract.py` |
| Comparisons made while the app starts are held, sent once ready, or counted dropped | `be/ai/server/python-app/shadow.test.ts` |

## Slice 3d-2: cron schedules in shadow

| Contract | Held by |
|---|---|
| croner 10.0.1 and Node's cron schedule functions against the port over 124,704 cases in 52 zones, each at the same search depth; every skip backed by an instrumented Node run | `tests/crosslang/test_cron_parity.py`, `cron_corpus.py`, `cron_driver.ts` |
| croner's quirks, the folds and gaps, searches thousands of calls deep, nearest weekdays | `tests/unit/test_croner.py` |
| The real server and app with `schedule,due`: cron compared alike, none dropped; under a TZ Intl does not resolve too; nothing logged | `tests/contract/test_schedule_shadow_contract.py`, `schedule_shadow_driver.ts` |
| Node's wrappers answer and throw as the plain functions; cron shows no local time | `be/ai/server/routine-shadow.test.ts` |
| Cron off the event loop, two slots; the overflow skip; latestIntervalOccurrence of a cron schedule | `tests/unit/test_shadow.py` |

**Since** batch 1: Node searches in a loop (`shared/routine-schedule.ts`) to the year 3000 and answers a schedule with no run as the port does, so the parity test has no "depth" skip: the same 126,515 cases, 124,757 compared, skipped 660 "domain" and 1,098 "date"; both search the same number of steps. The shadow still skips as "depth" an answer saying Node ran out of stack. The test's Node drivers force a collection as they go (C35); the Linux run on `5a49aec1` passed it.

## Slice 4b1: the whole Knowledge Base answer in shadow

| Contract | Held by |
|---|---|
| Node's own answerFromKnowledge against the port over 9,400 whole answers: the same calls, every prompt byte for byte, every ranking input, the answer; identical with the shadow off | `tests/crosslang/test_kb_ask_parity.py`, `kb_ask_corpus.py`, `kb_answer_driver.ts` |
| Each piece of the model path against Node's, over seeded edge inputs | `tests/crosslang/test_kb_ask_functions_parity.py`, `kb_ask_functions_driver.ts` |
| The real server and app with `rank,answer`: every answer compared alike; held values (raw, folded, in a passage or reply, hidden by masking) skipped, never sent; nothing logged | `tests/contract/test_answer_shadow_contract.py`, `answer_shadow_driver.ts` |
| Node's recording changes nothing (sync throws, the same error, `this`, `cached` only when present); the held-secret gate | `be/ai/server/knowledge-base/answer-shadow.test.ts`, `chief-router/passages-shadow.test.ts`, `data-room/sync.test.ts` |
| One slot, a document prepared once for comparisons at the same time | `tests/unit/test_shadow.py`, `tests/unit/test_kb_ranking.py` |

## Slice 5e: the agent platform's groundwork (Node only, no behaviour change)

| Contract | Held by |
|---|---|
| Nothing changes while no platform write group exists: routes, store, runs, audit rows, SQL sent and webhooks identical before and after, app off and on with every platform group named (Slice 5d's read GETs then answered by the app, alike) | `tests/contract/test_agent_platform_contract.py` (golden `agent-platform-routes`); the in-process differential harness (Slice 5e status) |
| The store's "app" mode writes nothing (no DDL, mode or workspace id); the platform is never started and audits through the writer | `be/ai/server/agent-platform/db-app-mode.test.ts`, `host/agent-platform-host-app-mode.test.ts` |
| The writer RPC's and ticks' framing and caps equal on both sides; only Node's internal principal reaches them; the app refuses unless it is the writer | `tests/crosslang/test_platform_rpc.py` (driver `platform_driver.ts`), `tests/unit/test_platform_write_routes.py`, `be/ai/server/python-app/platform-writer.test.ts` |
| Host questions bound to group, path and caller, capped; a Vault entry kept, bound again or removed only for an administrator, let go when its request ends unheld; a webhook only for the action as approved (its request, its requester in both columns and its tool unchanged: stricter than TypeScript mode, which sends to the tool as it is then), never twice by a running server, nothing answered from a lost record; no password, signing secret or Vault value in an answer; the guard runs again in Node | `be/ai/server/python-app/host-platform.test.ts`, `host/agent-platform-host-app-mode.test.ts`, `host/agent-platform-host-app-mode-verified.test.ts`, `tests/crosslang/test_platform_rpc.py`, `tests/unit/test_platform_host_questions.py` |
| A lazy body is read only when asked, once, through readBody, its secrets stand-ins that every route reads as it reads the value | `be/ai/server/python-app/forward-lazy.test.ts`, `held-body.test.ts` |
| The old connections file moves through the writer with only Vault references | `be/ai/server/data/sqlserver-writer.test.ts` |

## Slice 5e2: the internal MCP route's forward hook (no behaviour change)

| Contract | Held by |
|---|---|
| A turn's tool calls answer the same with the app off and on with every platform group named, and as before the hook | `tests/contract/test_agent_platform_mcp_contract.py` (golden `agent-platform-mcp`) |
| While the app writes the store, Node's checks come first and its runtime is never asked; the department rule is asked before and told only of a success; while Node writes it the app is never asked | `be/ai/server/host/agent-platform-host-mcp.test.ts` |
| Identity only in the signed claims, no credential or held secret sent, the caps, only an MCP result over the platform's tools passed on | `be/ai/server/python-app/platform-mcp.test.ts` |
| Only Node's internal principal reaches the app's route, only on a writer; claims, body and framing equal on both sides | `tests/crosslang/test_platform_mcp.py` (driver `platform_mcp_driver.ts`), `tests/unit/test_platform_mcp_route.py` |

**Since** batch 1: while the app writes the store, a workflow start that Node refuses is answered by Node as a tool error, audited as denied and not forwarded (also under a lost record), and a start the app did not run is forgotten (`agent-platform-host-mcp.test.ts`).

## Slice 4c2: the Knowledge Base's writes served by Python (`knowledge-write`)

| Contract | Held by |
|---|---|
| Every write route TypeScript vs the app as the writer on the real server: answers byte for byte, the folder after each step, the audit and usage rows, the stub's embeddings; seeded sequences on an agent apiece; nothing moves with no app, `knowledge-read` alone or `knowledge-write` alone; rollback app, TypeScript, app, TypeScript | `tests/contract/test_knowledge_write_contract.py`, `kb_write_harness.py` |
| Writes at once (one lock per agent, TypeScript replaying the app's order), a backup and a move during writes, the app killed mid-write, a write past 30 s, the server gone, the lease lost | `tests/contract/test_knowledge_write_faults.py` |
| The write routes' order of questions, the body read only where the route reads one, the commit asked before each rename, the writer held still, reads under the lock | `tests/unit/test_kb_write_api.py`, `test_kb_write_routes.py` |
| The group, the pairing rule, the commit and the read group's store question in app mode; the forward's extra timeout for a committing write and bodiless DELETEs; the PDF slot and the RPC's answers; quiesce; a move's hold | `be/ai/server/python-app/host-write.test.ts`, `forward.test.ts`, `knowledge-writer.test.ts`, `routes/bot-knowledge.pdf-writer.test.ts`, `routes/move-freeze.knowledge-writer.test.ts`, `workspace-backup.test.ts` |

**Since** batch 2, in both runtimes: temporary files a crash left are removed by the writer and left out of backups; a damaged file that says the Knowledge Base was switched off stays off, and the app that writes sets it aside and answers 409.

## Slice 4c1: the Knowledge Base writer's groundwork (no behaviour change)

| Contract | Held by |
|---|---|
| Python's writer does what Node's store does, write for write (3,128 sequences, 13,250 steps, and more) | `tests/crosslang/test_kb_write_parity.py`, corpus `kb_write_corpus.py`, driver `kb_write_driver.ts` |
| The RPC's caps and framing equal Node's; only Node's internal principal reaches the writer | `tests/crosslang/test_kb_write_rpc.py`, `tests/unit/test_kb_write_routes.py`, `be/ai/server/python-app/knowledge-writer*.test.ts`, `host-write.test.ts` |
| The lease, the locks and set-aside under cancellation and a gone parent | `tests/unit/test_kb_writer.py`, `test_kb_write_routes.py` |
| Nothing changes while `knowledge-write` is not a group | `be/ai/server/knowledge-base/store-app-mode.test.ts`, `routes/bot-knowledge.write-prelude.test.ts`, `routes/move-freeze.knowledge-writer.test.ts`, the Knowledge Base contract test |

## Slice 4a: Knowledge Base read routes served by Python

| Contract | Held by |
|---|---|
| The store reader equals Node's over 2,128 generated folders; 5 routes x 2,128 answers byte for byte through the real host socket | `tests/crosslang/test_kb_store_parity.py`, `kb_store_corpus.py`, `kb_store_driver.ts` |
| TS mode vs Python mode on the real server: 67 steps, a Team Cloud member, a reader who leaves, a crash, the host socket gone | `tests/contract/test_knowledge_contract.py` |
| Host questions bound to the request's group and agent; visibility; thrown messages | `be/ai/server/python-app/host.test.ts`, `routes/bot-knowledge.unit.test.ts` |
| Forwarding: oversized and early-closed replies, runsToEnd, noStore | `be/ai/server/python-app/forward.test.ts` |
| Python routes: exact statuses, bodies, key order, no-store | `tests/unit/test_kb_routes.py` |

## Slice 5a: the SQL guard in shadow

| Contract | Held by |
|---|---|
| The port accepts, rewrites and refuses every statement as Node's guard does, with the same messages | `tests/crosslang/test_sql_guard_parity.py`, corpus `sql_guard_corpus.py`, `tests/unit/test_sql_guard.py` |
| No held secret, in any escape, fold or derived name, reaches the port | `be/ai/server/agent-platform/sql-guard-shadow.test.ts`, `tests/contract/test_sql_shadow_contract.py` |
| Bursts are compared up to the in-flight budget, the rest counted | `tests/contract/test_sql_shadow_contract.py`, `tests/unit/test_sql_guard.py` |

**Since** batch 1: a statement with `UNION`, `EXCEPT` or `INTERSECT` is limited as a whole in both guards, and a `TOP` on one of its parts is refused. The reviewer compared 6,576 generated queries, 0 differences. Not verified on a SQL Server.

## Slice 5d: the agent platform's reads served

| Contract | Held by |
|---|---|
| Every GET the three groups name answers with Node's status, headers and body bytes for every reader (this computer's owner, paired admin and client, revoked session, bad bearer, service-trust local caller; a clinic's owner, admin, staff and support; a Team Cloud's owner, admin and member), and the database ends the same, audit rows included but for their times | `tests/contract/test_platform_read_contract.py` |
| Every 200 the port gives over seeded databases is the TypeScript handler's own bytes (30,667 answers), and it hands back nothing Node answers 200; rows no platform writes are handed back; it writes and creates nothing | `tests/crosslang/test_platform_reads_parity.py`, `platform_reads_driver.ts`, `platform_reads_corpus.py` |
| Deliberate bugs in the port are caught | `tests/crosslang/platform_reads_mutants.py` |
| Only an administrator's request reaches an administrator's route or fact; a stored credential and its Vault id never cross on the host socket; only the platform read groups ask `/v1/platform-facts` | `be/ai/server/python-app/platform-read.test.ts`, `tests/unit/test_platform_reads.py` |
| Only exact GET paths are forwarded, off unless named; only a group that says so, and only a bodiless read, can be handed back | `be/ai/server/python-app/platform-read.test.ts` |

**Since** batch 1: neither side shows a memory record's `alsoBy` list; a stored mapping definition's time zone is judged by the names Node wrote (`core/jszones.py`), not by this machine's tzdata (C34).

## Slice 5c: the agent platform's grants in shadow

| Contract | Held by |
|---|---|
| The port decides, hashes, maps and fingerprints as Node does (126,352 computations, 10,000 canonical texts; 26 deliberate bugs caught) | `tests/crosslang/test_grants_parity.py`, `grants_driver.ts`, `grants_mutants.py` |
| Strings order as Node's `localeCompare` orders them, or the comparison is skipped: exactly Node's ICU version, a locale ICU has, every probe signed alike | `tests/crosslang/test_collation_parity.py`, `collation_driver.ts`, `tests/unit/test_jscollate.py`, `tests/unit/test_sidecar.py` |
| Only what the computation reads crosses, each source's projection pinned; no held secret, nor what the port's folds would rebuild one from, leaves Node | `be/ai/server/agent-platform/grants-shadow.test.ts`, `tests/contract/test_grants_shadow_contract.py` |
| A large comparison never holds the small slots, and the held checks take at most 50 ms of Node's loop a second | `tests/unit/test_grants_shadow.py`, `be/ai/server/agent-platform/grants-shadow.test.ts` |
| Node's answers are unchanged with the shadow on, through the real server | `tests/contract/test_grants_shadow_contract.py`, the suites under `be/ai/server/agent-platform` |

**Since** 2026-11-29: `test_grants_shadow_contract.py` is flaky around its floor of 60 comparisons on this Mac, on `main` too (**open**; the test was not edited).

## Slice 6b: the data-protection policy in shadow

| Contract | Held by |
|---|---|
| The port parses, tightens, reads, decides (recordings over their hops included), resolves destinations and checks trust as Node does | `tests/crosslang/test_policy_parity.py`, `policy_driver.ts`, `policy_mutants.py` |
| Only an entry's driver, display name and URL scheme and host cross, a recording's hops likewise; no held secret as written, nor a URL holding `@`, leaves Node, and while a value is held neither does an administrator file's text or a pinned origin | `be/ai/server/data-protection/policy-shadow.test.ts`, `tests/contract/test_policy_shadow_contract.py` |
| Node's decisions, answers and audit rows are unchanged with the shadow on, through the real server | `tests/contract/test_policy_shadow_contract.py`, `be/ai/server/data-protection` |

**Since** batch 1: while a value is held, a host already in lower case or punycode, and most respelled free text, are skipped (some respelled values are still sent: [BLOCKERS, Open items](BLOCKERS.md#open-items-after-the-fix-all-batches-2026-11-29)).

## Slice 5b: the analytics pipeline in shadow, and one gate for every comparison

| Contract | Held by |
|---|---|
| The port plans, compiles and renders as Node does (14,170 comparisons) | `tests/crosslang/` analytics parity files, `tests/contract/` analytics shadow test |
| No held secret, nor anything the port could rebuild one from, leaves Node: folds, numbers, labels, queued comparisons, the router's own tokens | `be/ai/server/agent-platform/analytics/analytics-shadow.test.ts`, `python-app/shadow.test.ts`, `chief-router/router.test.ts`, `knowledge-base/answer-shadow.test.ts`, `secret-vault.test.ts` |
| Every comparison is counted once | `python-app/shadow.test.ts`, the shadow contract tests |
| Node's answers are unchanged with the shadow on | the analytics suites under `be/ai/server/agent-platform` |

## Slice 3d-1: routine schedules and due dates in shadow

| Contract | Held by |
|---|---|
| The zone rules are what this Node writes; every change, 3,198 names, 200,000 Intl samples, 1,136,040 Date answers under 473 TZ values agree | `tests/crosslang/test_tz_parity.py`, `tests/fixtures/gen-jszones.mjs` |
| 108,000 schedule and 21,750 due cases agree, error messages byte for byte | `tests/crosslang/test_schedule_parity.py`, `schedule_corpus.py`, `schedule_driver.ts` |
| JS Date and the ports on small cases, values from Node (incl. skipped calendar days) | `tests/unit/test_jstime.py`, `tests/unit/test_routines.py` |
| Today's TypeScript pinned (gaps, repeats, coercions, stored intervals) | `be/ai/server/routine-schedule-characterization.test.ts` |
| Same answers with the shadow on; projections hold no prompt; skip answers recorded; JSON-unsafe input skipped | `be/ai/server/routine-shadow.test.ts` |
| Comparisons, skips (zone, canary, versions, domain, depth, input; cron until 3d-2) | `tests/unit/test_shadow.py`, `tests/unit/test_sidecar.py` |
| End to end over 52 zones, none differ; mismatched TZ values skipped | `tests/contract/test_schedule_shadow_contract.py` |

**Since** batch 1: the zone generator also probes `localtime`, which Node's Intl refuses, as Python's check does (C34); the Linux run on `5a49aec1` passed it.

## Slice 3c-2: Knowledge Base ranking in shadow

| Contract | Held by |
|---|---|
| Zero differences over 10,144 questions in both maskings (terms, scores, editions, retrieve, briefs, searches); 24 of 24 deliberate bugs | `tests/crosslang/test_kb_rank_parity.py`, `kb_rank_corpus.py`, `kb_rank_driver.ts` |
| Zero differences over 5,918 traced answers; each identical with the shadow off (answer and every call); 6 of 6 deliberate bugs | `tests/crosslang/test_kb_answer_parity.py`, `kb_answer_corpus.py`, `kb_answer_driver.ts` |
| Today's TypeScript pinned (NaN editions, sum order, lone surrogate in a brief, gaps, the 0.49 gate) | `be/ai/server/knowledge-base/ranking-characterization.test.ts` |
| Same brief, hits and answer with the shadow on; held-secret, unsafe-row and odd-limit skips counted; a faulting check changes nothing | `chief-router/passages-shadow.test.ts`, `data-room/sync.test.ts`, `knowledge-base/answer-shadow.test.ts`, `python-app/shadow.test.ts` |
| Boundaries (the 2,400 budget, odd limits), the prepared cache | `tests/unit/test_kb_ranking.py`, `tests/unit/test_kb_retrieval.py`, `tests/unit/test_shadow.py` |
| End to end: 558 compared, none differ; identical with the shadow off; held secrets skipped | `tests/contract/test_rank_shadow_contract.py` |
| A held secret is never rebuilt by whitespace collapsing (PR #10) | `be/ai/server/knowledge-base/privacy.test.ts` |

## Slice 3c-1: Knowledge Base chunking in shadow

| Contract | Held by |
|---|---|
| Zero differences over 21,300 chunked texts (prose, CSV, Markdown tables, balanced pages, edge cases, Node's own inputs), 2,005 PDFs and about 20,000 inputs to the table helpers and `extname` | `tests/crosslang/test_kb_chunk_parity.py`, `kb_chunk_corpus.py`, `kb_chunk_driver.ts` |
| 8 of 8 deliberate bugs caught | `tests/crosslang/test_kb_chunk_parity.py`, `tests/unit/test_kb_chunks.py` |
| Today's TypeScript pinned on the edge cases (58 cases) | `be/ai/server/knowledge-base/chunk-characterization.test.ts` |
| Same passages with the shadow on; a file shown once, a PDF once | `be/ai/server/knowledge-base/chunk-shadow.test.ts` |
| Each library its own budget; held secret means skipped; 8 MB cap | `be/ai/server/python-app/shadow.test.ts` |
| Comparison parts, malformed bodies, a port fault, busy and abandoned calls | `tests/unit/test_shadow.py` |
| Black-box: a note, two Markdown files, a CSV and a PDF; identical answers; 5 chunkings compared, none differ | `tests/contract/test_shadow_contract.py` |

**Since** batch 2, in both runtimes: a table whose header is over 4,400 characters, or has a column name over 550, is left out of the Knowledge Base (`TABLE_HEADER_MAX`, DECISIONS 125).

## Slice 4d1: the embeddings and Milvus client (used only by 4d2)

| Contract | Held by |
|---|---|
| Every request byte, reply reading, error and result equals Node's client (1,673 cases, 12,759 requests) | `tests/crosslang/test_kb_vectors_parity.py`, corpus `kb_vectors_corpus.py`, stub `kb_vectors_stub.py`, driver `kb_vectors_driver.ts` |
| No cookie kept or sent; a request Node would proxy refused before a byte is sent; `NO_PROXY` as undici reads it | `tests/unit/test_kb_vectors.py`, `tests/unit/test_announcements_transport.py` |
| Replies read as undici reads them (null-body statuses, gzip members and padding, refused heads; the listed divergences excepted); a failed reply never read to its end | `tests/unit/test_kb_vectors.py`, `tests/unit/raw_replies.py`, parity `head_cases` and `framing_cases` |
| The announcements download reads replies and proxies the same way (Slice 1 still identical) | `tests/unit/test_announcements_transport.py`, `tests/contract/test_announcements_contract.py` |
| Node's live tests touch only a collection they made and checked was new | `be/ai/server/knowledge-base/vector-store.test.ts`, `semantic-eval.integration.test.ts` (run with `OMB_TEST_MILVUS_URL`) |
| Live Milvus and Ollama | `tests/crosslang/test_kb_vectors_live.py` (needs both; skipped without Ollama) |

**Since** batch 2, in both runtimes: a passage repeated in a ranking pool is scored at every position; Milvus calls are cut when the asker leaves; the address is read at each call; a Milvus error makes the collection be checked again.

## Slice 4d2: embeddings and Milvus from the app (`OMB_PYTHON_VECTORS`, off by default)

| Contract | Held by |
|---|---|
| With the switch off, the launch line, the host socket's answers and the server's ranking and preparation are as before | `python-app/vectors.test.ts`, `python-app/host-ask.test.ts` (and every earlier test unchanged) |
| Off while a Milvus token is set, or the server's fetch takes its proxy from the environment, or the address holds a credential or is not http(s); the app gets the origin only, and no Milvus setting in its environment | `python-app/vectors.test.ts`, `tests/unit/test_kb_served_vectors.py`, `tests/contract/test_knowledge_ask_contract.py` (token) |
| Every Ask answers alike with the app ranking: status, headers, bytes, model calls, embedding requests, ids searched, vectors upserted, audit and usage rows, the time limit and a caller leaving included | `tests/contract/test_knowledge_ask_contract.py` |
| Every write answers and writes alike with the app preparing; the same embeddings and upserts; after switching either way nothing is embedded again | `tests/contract/test_knowledge_write_contract.py` |
| Values held mid-ranking and mid-preparation: the same sends and answers as TypeScript where nothing parts them; stricter for a value cut across passages mid-ranking and a folded one mid-preparation; no held text reaches a stub or the app once held | `tests/contract/test_knowledge_vectors_contract.py` (`vectors_driver.ts`) |
| The permit and checks: the server's own queries and passages only, distrust as `rank`, a held ranking not permitted again, capped | `python-app/host-ask.test.ts` |
| A preparation's steps are `prepareKnowledgeVectors`' own (150 seeded libraries with values held as batches embed) and are asked in turn | `python-app/vectors.test.ts` |
| The app sends nothing more once the server says held, stops or ends the request; the asker leaving backs nothing off | `tests/unit/test_kb_served_vectors.py` |
| Requests to Ollama and Milvus are Node's byte for byte (Slice 4d1, unchanged) | `tests/crosslang/test_kb_vectors_parity.py` |

**Since** batch 2, in both runtimes: Ask asks which passages already have a vector (host question `/v1/kb-ask-cached`); a large ranking names passages by hash (the `ids` form of rank and rank-permit); a lookup over a value held since the answer began answers 503. The off rule above catches the environment-proxy flag in every spelling.

## Slice 6a: the audit writer port and the chain verifier (nothing served)

| Contract | Held by |
|---|---|
| Every row byte, `seq`, `prev`, rotation and anchor equals Node's writer (521 cases, 44,230 rows); an integer past the double range writes `null` | `tests/crosslang/test_audit_parity.py`, corpus `audit_corpus.py`, driver `audit_driver.ts`, `tests/unit/test_jscompat.py` |
| TS, the port and TS again write one chain | `tests/crosslang/test_audit_roundtrip.py` |
| The verifier says intact only when everything was checked; broken only on a contradiction; 3 otherwise; exit codes 0/1/3/2 | `tests/unit/test_audit_verifier.py` (93 planted verifier bugs, 4 command bugs), `tests/unit/test_audit_chain.py` |
| Node's own states are never called broken, with other folders' anchors mixed in too | `tests/crosslang/test_audit_verifier_node.py` |

**Since** batch 2 (the audit rows 15 to 20, 29 and 30), Node's writer and the port and verifier changed together: a torn last line no longer restarts the chain; the chain continues from `.1`; 20 rotated logs are kept; each row is synced to disk before the model call goes on; anchors name their folder (`folder=`) and `--other-folder` names another. Corpus cases and planted bugs were added or retargeted. On Linux no case caught one planted bug (`chain-advanced-before-the-write`) until `9ed89377` added a case. The verifier can still call two of the writer's own states broken (`audit.py`, `verify_chain`'s docstring).

## Cross-slice commands the plan reports

`uv run pytest` (unit, crosslang, contract), `uv run ruff check .`, `uv run pyright`, `tsc -p be/ai/tsconfig.server.json`, oxlint, CI's 27 source-guard test files, `pnpm test:packaged-server`, and `be/ai/server/index.test.ts` with `announcements/feed.test.ts` (349 of 349 in the Slice 1 to 3a entries). The full `pnpm test` has not been run (plan, Slice 0 entry: hours with one worker).

**Since** the fix-all batches their gates on macOS are the vitest suite without the end-to-end files, and pytest; end-to-end files run separately. Batch 1, on `5a49aec1`: vitest 38,413 passed, 0 failed, 116 skipped; pytest 3,191 passed, 0 failed, 516 skipped; the packaged server check passed. Batch 2, on `121c4418`: vitest 38,706 passed, 1 failed, 116 skipped, 3 todo; pytest 3,319 passed, 0 failed, 516 skipped; the packaged server check passed. The failure (a new test file missing from CI's locale-tests list) was fixed in `fe67fccf`; the full suites were not rerun after it or after `9ed89377`. End to end, on `fe67fccf` (fake engines, Docker made unreachable): 354 files, 341 passed, 13 skipped, 0 failed; 1,748 tests passed, 120 skipped.

## Not yet covered (plan section 6.3)

The matrix areas with no Python test yet: authentication matrix, role by endpoint matrix (black-box), validation fuzzing, crash injection, pagination and search corpora, scheduler clock scenarios, SSE grammar, tool-list and prompt golden bytes, audit-chain handover, crypto round trips, performance and memory.

## Slice 7f: the Python app owns `app-triggers.json` (group `automation-app-events`, off by default)

| Contract | Held by |
|---|---|
| With the group off, the server builds its own manager and writes the file as before | `python-app/app-triggers-owner.test.ts`, `app-triggers.test.ts`, the app-events e2e tests, `tests/contract/test_app_events_owner_contract.py` (TypeScript mode) |
| File bytes, lists, answers, frames, cursor and every call to the service, the routines and the bots equal TypeScript's, in order | `tests/crosslang/test_app_events_parity.py` |
| Route statuses and bodies, runs and prompts, chat cards and Undo, and the service's copies equal TypeScript's; the cursor and one run per event hold across a rollback and back | `tests/contract/test_app_events_owner_contract.py` |
| One writer: refused unless launched as owner, the lease, nothing renamed once the server is gone | `tests/unit/test_app_events_owner.py` |
| No token, event data, new held value or new definition holding a webhook secret (plain or percent-encoded) reaches the app; it asks only what the batch in flight does | `be/ai/server/python-app/app-triggers-owner.test.ts` |
| A removal the server gave up on reaches the file at the next load (decision 106) | `tests/unit/test_app_events_owner.py` |

**Since** batch 1, with the group on: a pause, or a move switching an automation off, also cancels a run that a batch in flight queues for it; a move is refused with 503 while the app is down, or when switching off webhooks, app events or waits answers 503 for another reason (other switch-off failures are still only logged); "sync" refuses (503) while the list is unreadable, in Node's manager too; a text still holding a held value percent-encoded is masked whole before it goes to the app, and a new Gmail automation whose composed search holds one is refused (400).

## Slice 7e: the Python app owns `webhooks.json` (group `automation-webhooks`, off by default)

| Contract | Held by |
|---|---|
| With the group off, the server builds its own manager, changes answer at once and the file is written as before | `python-app/webhooks-owner.test.ts`, the webhook tests, `tests/contract/test_webhooks_owner_contract.py` (TypeScript mode) |
| File bytes, lists, answers, frames and every callback (a run enqueued before its receipt is saved) equal TypeScript's | `tests/crosslang/test_webhooks_parity.py` |
| The receiver's statuses and bodies, chat and room posts, runs and their prompts, the chat tool and Undo equal TypeScript's; addresses, secrets and receipts hold across a rollback and back | `tests/contract/test_webhooks_owner_contract.py` |
| One writer: refused unless launched as owner, the lease, nothing renamed once the server is gone, `webhook-key` never read | `tests/unit/test_webhooks_owner.py` |
| No secret, payload or new held value reaches the app; it asks only what the operation in flight does | `be/ai/server/python-app/webhooks-owner.test.ts` |
| The person's changes are never refused or delayed by waiting deliveries; callers get the server's copy of a webhook and a result's own fields only; a chat message is posted once though the app lost its record | `be/ai/server/python-app/webhooks-owner.test.ts` |
| A delete, a gone bot's webhooks or a pause the server got no answer to reaches the file at the next load; a gone bot's webhook has its runs cancelled though another bot's record shares its id (decision 106) | `tests/unit/test_webhooks_owner.py`, `be/ai/server/python-app/webhooks-owner.test.ts` |
| Only a missing `webhook-key` makes a key, with the group on or off (decision 106) | `be/ai/server/webhooks.test.ts` |

**Since** batch 1: a webhook refusal thrown inside `receive` is recorded once; Node refuses a reply that puts a secret hash on another webhook or address than it came with (after the first load).

## Slice 7d: the Python app owns `waits.json` (group `automation-waits`, off by default)

| Contract | Held by |
|---|---|
| With the group off, the server builds its own manager and writes the file as before | `python-app/waits-owner.test.ts`, the wait tests, `tests/contract/test_waits_owner_contract.py` (TypeScript mode) |
| File bytes, records, answers and the order of save, post, removal, follow-up and card equal TypeScript's | `tests/crosslang/test_waits_parity.py` |
| Nothing posted or followed up twice across a cut, a restart or a rollback | `tests/crosslang/waits_crash_driver.ts`, `tests/contract/test_waits_owner_contract.py` |
| One writer: refused unless launched as owner, the lease, nothing renamed once the server is gone | `tests/unit/test_waits_owner.py` |
| The app asks only what the operation in flight does | `be/ai/server/python-app/waits-owner.test.ts` |

**Since** batch 1: a damaged or unreadable `waits.json` is kept and never written over (create, list and cancel answer 503), and a wait's follow-up is asked for before the wait is removed, in Node, the Python owner and the `admit` port.
