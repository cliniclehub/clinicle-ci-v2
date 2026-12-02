# Slice 5: the agent platform, semantic layer and Live SQL move to Python

Read-only discovery of 2026-11-25 at commit 928d4af5 (= `main`). `S` = `be/ai/server`, `A` = `S/agent-platform`,
`P` = `be/app/src/clinicle_app`, Plan = `devops/docs/system_docs/python-backend-migration-analysis.md`. Step 5a (the SQL
guard in shadow) is being built separately and is taken as given. **[R]** marks a proposal, **[U]** a decision that is
the user's. Nothing below is decided until it is in DECISIONS.md.

## Size and starting point

- A: 52 source files, 12,450 lines (testkits excluded), 28 test files. Routes: `routes/agent-platform.ts` (381),
  `-semantic.ts` (173), `-internal.ts` (40), `access-map.ts` (58), `sqlserver-connections.ts` (195),
  `group-managers.ts` (83); `host/agent-platform-host.ts` (217). Node deps: `@langchain/core` 1.4.2,
  `@langchain/langgraph` 1.7.5, `@langchain/langgraph-checkpoint` 1.2.3, `tedious` 20.3.8 (`package.json:87-89,130`);
  `mssql` 11.0.1 is declared (:112) and never imported.
- Python: nothing. No `P/platform`, no test in `be/app/tests` or `be/ai/evals` touches the area; `pyproject.toml` has
  no langgraph, pyodbc or ICU binding.
- The plan's "`platform_*`" tools (Plan:288) are 18 unprefixed tools on the MCP server `platform`
  (A/runtime-tools.ts:34-51). No tool-list golden holds them; the exact lists are asserted in `platform.test.ts:56,70,85,166`
  and `clinic-hooks.test.ts:27,33,51`.

## Routes and their behaviour

**Gate order (all four route modules).** `CLIENT_ALLOW` (request-auth.ts:510-531; every other platform path is
admin-scope only) → platform-role refusal (host/people-host.ts:399-404) → visibility: these paths name no subject
(bot-visibility.ts:388-402), so no 404-as-hidden → access gate (index.ts:13338) → member narrowing `onJsonBody` on
every answer except the Access Map's (index.ts:13341) → admin and always-on audit (:13342) → maintenance count
(:13350) → `dispatchRoutes` (:13355). The Python forward is first in `ROUTES` (`ROUTES.unshift`, index.ts:9807); then
Access Map, group managers, platform, sqlserver-connections in that order (index.ts:12683-12688). The first three are
wrapped in `restampAfter`, which re-reads the clinic audience stamp after any non-GET (index.ts:12681-12682); a
forwarded request is not.

**`/api/agent-platform/*`** (routes/agent-platform.ts:354-380). Order: `Cache-Control: private, no-store` on every
prefix match (:356) → `principalOf(auth)` and `isAdmin = ownerOrAdmin(auth) && (auth.kind !== "session" ||
actor.admin)` (:357-360) → the body is read **lazily**, only by the handler that needs it (:361) → `member()`
(:276-352) → not claimed and not admin: audit `api.refused` denied, then 403 "Only a workspace administrator can manage
bots and their capabilities." (:365-367) → `admin()` (:115-260), unknown → 404 "No such agent platform route." (:259).
Errors (:371-378): `DataDepartmentRefusal` 409 `{...userError("serverError.data.department"), code}`; `PlatformError`
→ its status `{error, ...userErrorFields(error), issues?}`; `ZodError` 400 "The request body is not in the expected
shape." with ≤10 issues; any error with a numeric `status` (readBody's 413 "body too large", 400 "invalid JSON body",
harness/http.ts:54,66) → that status; else log `agent_platform_route_error` and 500. So a non-admin's bad body on an
admin path gets 403 and an audit row, never 400: forwarding a JSON body first would change that.

| Member paths (handler checks rights) | Lines | Behaviour / writes |
|---|---|---|
| GET `me/sql-agents`, `me/memory`, `me/actions`, `me/runs`, `me/follow-ups`, `me/access/<id>` | :279-301 | reads; follow-ups filtered under ownOnly (:299); access = `authorizer.simulate` |
| DELETE `me/memory/<id>` | :289-294 | 404 "No memory of yours has that id."; delete + audit (memory-gateway.ts:188) |
| POST `analytics/ask` | :303-320 | zod (`question` trim 1-1000) → department 409 → no SQL grant: audit + 403 → `semantic.ask` (the graph, SQL, audit, `analytics_queries`) → **after the await**: session ended, grants version or SQL grant changed, or semantic version moved → 403 "Data access changed while this question was running." → `present()` (:264-274; non-admins never see SQL or planner) |
| `semantic/*` | :323-332 | `semanticRoute`; under ownOnly every `askedQuestions` is stripped (:39-43, :331) |
| POST `actions/<id>/approve\|reject` | :333-341 | ownOnly and not the asker: audit + 403 `serverError.platform.notYourAction`; else `decideAction` (may call the tool's webhook, platform.ts:219-224) |
| GET `audit` (admin) | :342-350 | `before`/`limit` via `Number(x) \|\| undefined` |

Admin paths (:115-258): builder-policy GET/PUT, builder-templates PUT (401 if the session ended, :124), capability-types,
overview, `bots/<id>` (GET, draft PUT/DELETE, from-current, validate, publish, rollback, state, versions, published,
simulate), knowledge-spaces (GET; POST/PUT 501, :164; DELETE), libraries, `sql/connectors/*` (test, discover, check,
snapshots: SQL Server), `sql/snapshots/<id>` (profile: SQL Server; propose: Ollama), proposals accept/reject,
mapping-sets (approve starts a background index build when a model is set, :214; index GET/POST; retire), tools, teams
(DELETE archives everywhere, access-map.ts:103-108), people, analytics settings/history/alias-suggestions, runs (list
100; view with workflow checkpoints unless masked, :250; cancel), actions. CLIENT_ALLOW admits `me/orchestrator`
(request-auth.ts:515), which no handler serves: a member gets the 403 and audit row, an admin the 404.

**Semantic** (routes/agent-platform-semantic.ts:37-173): every call acts as the principal; `privileged()` audits
`semantic.read` denied and answers 403 (:41-45); roles GET needs `manage` (:55); runs GET is 404 unless the asker's or
privileged (:158-165); resume (:167-170) runs `resumeAsk` with the department rule first (agent-platform.ts:325-329). A
path it does not answer falls back to the platform route's 403/404.

**Access Map** (routes/access-map.ts:28-57): only the three exact paths (:19); 403 + audit before the method check
(:34-37); wrong method 405 with `Allow` (:38-41); GET `view()`; POST `apply` in one `BEGIN IMMEDIATE` (access-map.ts:303),
stale revision 409 with the current view (:178), a bad change 400 with its `index`; PUT layout (:316-324). The revision
is a sha256 over bots, teams, people and orchestrator order (access-map.ts:93-101), so it depends on Node's bot list and
people directory and on `teams.list()` order (teams.ts:162, `localeCompare`).

**sqlserver-connections** (routes/sqlserver-connections.ts:93-177): no-store → 403 unless owner/admin (:97) and, for a
session, a live admin principal (:99); no audit on refusal. GET lists sorted by `localeCompare` (:118) with
`notMigrated`; POST: zod 400 with a field message → 409 name taken → 400 no password → 201; `/<name>`: the name is
`decodeURIComponent`d outside the `try` (:134) → 404 → PUT/DELETE/405 → disable/enable → 409 when off → checks
(200 `{ok, checks}`) / schema (a 502 becomes 200 `{ok:false, error}`, :167). `timeoutSeconds` uses `Math.round` (:73).

**Group managers** (routes/group-managers.ts:29-80) and **the internal MCP route** `/api/internal/platform/mcp`
(routes/agent-platform-internal.ts:20-39): the latter is not in `ROUTES`; it runs inside the per-turn capability block
(index.ts:13574, :13626): kind `platform`; 405 unless POST; 400 unless tools/list or tools/call; `requireActive()`; the
clinic data rule refuses as a tool error (200 `isError`) before the call and is told of a success after
(index.ts:12642-12646); `runtime.handle` keeps per-turn version pins and taint in memory (runtime-tools.ts:90-125).

## The store and who touches it

- **Opener** A/db.ts:363-412: file 0600, `WAL`, `synchronous=FULL`, `foreign_keys=ON`, `busy_timeout=5000`,
  `BEGIN IMMEDIATE` with a nesting counter (:388-405). 38 tables: 24 in db.ts:10-345, 11 in semantic/schema.ts:5-216,
  `access_team_managers` (group-managers.ts:5-12), `catalog_vectors` and `alias_suggestions` (value-index.ts:29-55).
  Schema is created or altered **at every start by constructors** (db.ts:378-380; sql-connectors.ts:111-130, 176-192
  writes slugs; answers.ts:44-45; value-index.ts:206-209). The workspace id is minted on first open (db.ts:385-387) and
  keys the Milvus rows (vector-store.ts:90-91). No `user_version`; `DATA_FORMAT` (data-format.ts:13) is folder-wide.
- **Node writers outside the routes**: `platform.start()` (index.ts:12655 → platform.ts:208-217: workflow `resume()`
  resets every running step regardless of its lease, workflows.ts:365-376; `semantic.start()` rebuilds the index and
  syncs Milvus, service.ts:334-347; sweep; re-executes every approved or executing action, actions.ts:175-177); bot
  deletion `forgetBot` (index.ts:9428, registry.ts:275-282); SQL-agent draft at bot creation (index.ts:12563,
  agent-platform-host.ts:175-184); leavers (index.ts:12679, teams.ts:177-185); hourly `memory.sweep` (index.ts:12680);
  `audit.prune` at boot and every 6 h (index.ts:15993); `delegationRefusal` audit (index.ts:14391, platform.ts:189-205);
  `sqlserver://` loads (`copyApproved` audit, sql-connectors.ts:504-571, via data/sqlserver.ts:124-170) and the legacy
  connections-file migration at boot (data/sqlserver.ts:227-263, index.ts:12687); semantic timers (200 ms sync, 60 s
  tick, 6 h sweep, service.ts:133-137, :337-343).
- **Node readers on hot paths** (synchronous): `liveSqlGranted` and `runtime.mounts` (index.ts:2648-2650),
  `recentMessageLimit` (:8076), locked tiers (:12653-12654), the clinic audience stamp and `admits` (:12658-12673, raw
  SQL on `bot_publications` and `access_teams`).
- **Other processes**: `openmausbot sqlserver` opens the file read-write, and without the lease (a server running) still
  runs DDL, slug updates and `test`'s audit rows (cli-sqlserver.ts:72-81); `pnpm demo connect-sql` spawns it; the demo
  grant uses HTTP only.
- **Backup** (workspace-backup.ts:329-341): a Worker opens it read-only (5 s timeout) and uses SQLite's online backup;
  `-wal`/`-shm` excluded. Maintenance pause and flush do not quiesce the platform (index.ts:12489-12496). Team-private
  copies delete `scope='user'` memory and all findings (workspace-backup-team-private.ts:185-190). **Restore**
  (workspace-backup.ts:873-897) fails running workflow runs and open action receipts on the copy, but **keeps semantic
  runs and LangGraph checkpoints**; the swap happens at boot before the platform opens (index.ts:709-713,
  workspace-backup.ts:932-986).
- **Not in this file**: Milvus `semantic_glossary_<model>` (retrieval.ts:49, :254-297) and `semantic_catalog_<model>`
  (value-index.ts:115, :304-332), REST v2, `OMB_MILVUS_URL`/`OMB_MILVUS_TOKEN` (vector-store.ts:243-245); copies of the
  vectors in `semantic_index` and `catalog_vectors`. No DuckDB is the platform's.

**Ownership [R].** One writer at a time (DECISIONS 6). Steps 5a-5f: Node is the only writer; Python may hold a
read-only connection from 5c (QP1). From 5g: Python is the only writer, chosen at launch (both `platform-read` and
`platform-write` named, as DECISIONS 30 chose for the KB), and Node opens the file read-only in an "app mode" that
runs no DDL, no `start()`, no timers, and sends every write above through the writer RPC. Rollback hands it back after
the drain below. The CLI must refuse writes while the lease is held (a product change, QP4).

## LangGraph and its checkpoint store

- Graphs: `analytics-graph.ts:484-517` (17 nodes; interrupt at :456; `durability: "exit"`, `recursionLimit` 60, :524;
  compact on wait :531; `deleteThread` on any end :538, :554; resume only by the asker, with today's grants, the run
  taken before any await, :576-600) and `onboarding-graph.ts:209,213` (clarification and approval interrupts;
  `durability: "sync"`, limit 200, :273; one drive per run at a time, :262-268; a failure **keeps** the last
  checkpoint for `retry`, :284-291, :318-325; cancel deletes it, :326-336).
- Saver: `PlatformCheckpointSaver` (checkpointer.ts:29-133) on the platform connection, typed BLOBs from the JS serde
  (:45, :49-50, :93), workspace-namespaced; tables schema.ts:134-160. Index of runs: `semantic_runs` (schema.ts:112-132);
  waits kept 7 d (analytics) and 90 d (onboarding), runs.ts:17-19; the sweep expires them and deletes their threads
  (runs.ts:73-80, service.ts:321-329).
- **Not portable** (Plan:291; Q10). Rows that a port cannot resume: `semantic_runs` with status `needs_clarification`
  or `pending_approval` (both kinds), and onboarding runs `failed` with a checkpoint (retryable). Find them with
  `SELECT id, kind, status, expires_at FROM semantic_runs WHERE status IN ('needs_clarification','pending_approval',
  'failed')` joined to `SELECT DISTINCT thread_id FROM graph_checkpoints`. A `running` analytics run with no checkpoint
  and no expiry after a crash: what happens to it is not determined.
- **Portable** (plain rows): the workflow engine (`workflow_checkpoints`, JSON; lease 5 min, workflows.ts:55) and
  actions' exactly-once receipts (actions.ts:149). They must still never run in two processes.
- Why LangGraph cannot be last: the graphs read and write the same store as everything else (registry, clarifications,
  runs, mapping sets via `sql.saveMappingSet`, semantic/registry.ts:285-291). With one writer, the graphs move **with** the
  ownership (5g), so their port (5f) comes first. Splitting the file into two stores was considered and rejected: it
  breaks cross-table transactions and the backup format.

## SQL Server and credentials

- `sql_connectors` (db.ts:82-100) holds only `credential_ref`; the password is in the Vault (`logins`, index.ts:12621;
  reference-only, granted to no bot, agent-platform-host.ts:122-126, sql-connectors.ts:48), read at each connect
  (sql-connectors.ts:200-213); even `hasCredential` reads it (:195). Task tools' signing secrets are the same
  (actions.ts:47, :72-73, :92). The Python child gets no credential (sidecar.ts:123-124).
- Driver (mssql-driver.ts): `readOnlyIntent` (:29); every statement in a READ_COMMITTED transaction that is always rolled
  back (:72-87); cells: Date → ISO, bigint → string, Buffer → `[n bytes]`, safe 8-byte ints → number (:16-21, :55,
  :64-65); cancel past `maxRows` (:60-62); discovery's 20,000-row cap is an error (:118-122). `validate()` (:159-219) is
  the eight connection checks; a write-capable login is a failed `read_only` check, and **nothing refuses its later
  queries** (contrary to Plan §2.3). The guard runs at sql-connectors.ts:410 (templates), :550 (copies), :579
  (`checkCompiled`), :625 (`run`); `readTrusted` (:493-497) runs server-built profiling SQL unguarded.
- **[R] until QS1 is decided:** SQL keeps running in Node behind a rid-bound host question. Node re-reads the connector,
  re-runs `guardSqlQuery` with the policy it computes itself, and builds the trusted statements (profiling, discovery,
  validate, column metadata) from typed parameters; it never runs SQL text from Python unguarded.

## Node-only facts the Python side needs (host socket, bound to the request's rid and group)

| Fact | Node source | Needed by |
|---|---|---|
| principal (incl. `platformOwner`, `organizationOwner`), `isAdmin`, `ownOnly` | agent-platform-host.ts:149-164; agent-platform.ts:360; index.ts:12630 | every route: signed `ctx`, never recomputed |
| `sessionLive(id)` at the moment asked | index.ts:12624 | builder-templates (:124); analytics ask re-check after the answer (:315) |
| bot list and `bot(id)` (name, hidden, defaultBot, access, visibility) | store; agent-platform-host.ts:118, 196-211 | overview, detail, authorizer sources (platform.ts:106-121), currentAudience, Access Map |
| people directory, `mapPeople`, `verifiedPeople` | agent-platform-host.ts:65-112 | overview, people, simulate (:95-100), Access Map, group managers |
| department rule, `usable`, `misplaced`, `secondApprover`, `restrictedMemory`, `leftTeam` | index.ts:12629-12650 | ask/resume, authorizer, validation, mapping approval, memory writes, teams |
| `recentMessages`, turn principal, `requireActive`, the data rule | agent-platform-host.ts:131-133, 166-170; index.ts:13626 | the MCP tools |
| Vault: credential present; SQL run; tool webhook | sql-connectors.ts:195, 203; actions.ts:72-73 | connector views, SQL, actions: answers only, never the value |
| index runtime state (`unavailableUntil`, `lastProblem`) | value-index.ts:345-355; retrieval.ts:351-362 | alias-suggestions, mapping-set index, semantic index/overview: stay in Node until 5g/5i |
| audit row while Node owns the store | audit.ts | refusals on GETs (agent-platform.ts:366; semantic :43; access-map :35) in 5d |
| the body, read when the handler reads it | forward.ts:68-69 reads it first today | every body-carrying route (see 5e) |

Background work has no request: workflow steps run after `start_workflow` answers (runtime-tools.ts:248), index builds
after approval (routes/agent-platform.ts:214), timers. **[R]** Node drives it (its timers call a Python RPC that registers its own rid), so the
host socket's binding to a live request (Slice 2a) is kept. An unbound host capability would weaken it **[U]**.

## Steps (each its own branch `migration/slice-5x-<name>` and PR, off by default, rollback by flag)

Order 5a → 5b → 5c → 5d → 5e → 5f → 5g → (5h, 5i).

- **(a) `sql-guard` shadow** (in progress elsewhere): `guardSqlQuery`, `sqlObjectKey` ported verbatim; differential
  corpus of a few thousand statements. 5e, 5g and 5h use it as Python's own pre-check.
- **(b) `analytics` shadow**: `planWithSimilarity` (similarity.ts:65), `planQuestion` (planner.ts:291), `compilePlan`
  (compiler.ts:146) and `render` (answers.ts) replayed in Python with the recorded `JsonModel` calls (prompt, `format`
  schema, reply; ollama.ts:133-189, incl. the one retry) and recorded value-index results. Compared: plan outcome,
  compiled SQL and parameters in order, rendered answer, prompts byte for byte. Needs: jscompat for `Intl.NumberFormat`
  en-US, `Date.UTC` overflow, Intl wall-clock (time.ts:46-66, with 3d-1's Node-written zones), zod v4 `toJSONSchema`
  bytes, ASCII `\d\w\b` and `\p{L}\p{N}\p{M}` (jsregex), JS object-key order and prototype lookups (resolver.ts:341,
  :345, :399). Shadow inputs hold catalog values and questions: demo and synthetic data only (DECISIONS 13).
- **(c) `grants` shadow**: `authorizer.grantsFor`/`simulate`, `configHash`/`canonical` (registry.ts:27-32), the Access
  Map revision, `fingerprint` (discovery.ts:12-32). Python recomputes from a **read-only** connection (QP1) plus the
  facts in the shadow input. Needs Node's collation (QP2): `localeCompare` orders hash inputs at discovery.ts:12-14 and
  registry.ts:29; here Node 24.22.3 (en-US) sorts `a_x, a-x, a0, A1, ab` where code units give `A1, a-x, a0, a_x, ab`.
- **(d) reads served**: groups `platform-read`, `access-map-read`, `sqlserver-read`: GET only, no body, `fallback: true`,
  `noStore`, excluding the group-manager paths (`/api/agent-platform/me/managed-groups*`, `/group-managers/*`), the
  Access Map's non-GET paths and every GET that reads Node memory (above). Host: facts, audit-row writes for refusals,
  credential presence, `notMigrated`. Node stays the only writer. Needs QP1, QP2.
- **(e) Node only, nothing reachable** (as 4b2a and 4c1): Node's platform "app mode" (read-only, no DDL/start/timers,
  writes refused); the writer RPC for every Node writer listed above; a lazy-body host question so Python reads the
  body exactly where the TS handler does (keeps 403-before-400 and the refusal audit order) **[R]**, replacing
  per-route preludes; SQL-run and action-webhook host questions (Node re-guards, keeps credentials); Node-driven ticks;
  `restampAfter` applied to forwarded non-GETs; the internal MCP route's forward hook inside the capability block. TS
  mode identical; no group defined.
- **(f) semantic layer and graphs in Python**: Python `langgraph` graphs with the same nodes, edges, interrupts,
  durability and limits, its own saver over its **own** tables (`graph_checkpoints_py`/`graph_writes_py` **[R]**, so
  neither runtime ever reads the other's BLOBs), plus registry, clarifications, interpret, readiness, retrieval
  (keyword path), runs. Checked by replaying recorded TS runs on a scratch database, never the live one. Not served.
- **(g) `platform-write` cutover**: all write routes, the internal MCP route, the semantic routes; Python the only
  writer; workflow engine, actions, sweeps and the semantic queue run in Python driven by Node's ticks. **Blocked on
  Q10** (drain at turn-on and at rollback), **QP3** (format bump and what rollback loses) and, unless the [R] above is
  accepted, **QS1/QS2**.
- **(h) SQL Server from Python** (pyodbc + msodbcsql18, `ApplicationIntent=ReadOnly`, autocommit off, rollback always;
  `validate()` verbatim): **blocked on QS1 and QS3**. Live tests on the local container (DECISIONS 20).
- **(i) embeddings and Milvus in Python** for `semantic_glossary_*`/`semantic_catalog_*`: follow the 4d spec's
  decisions (specs/slice-4d-embeddings-milvus.md); unique, dropped collections in tests.

## Test plan per step (deliberate bugs, each applied alone, must be caught)

- **(b)** ≥5,000 questions, EN and AR, over the clinic catalogs (analytics/clinic.testkit.ts) and analytics.test /
  fixes fixtures, through Node's own planner with a scripted model and index; identical with the shadow off. Bugs:
  Unicode `\d` (Arabic-Indic digits), half-even rounding in the number format, `date()` raising where `Date.UTC`
  rolls over, `set()` instead of insertion order (planner.ts:223-226), `COUNT_WORDS["constructor"]` missing, compiler
  parameter order, NFKD dropped, `str.upper()` of `ß`, a code-point slice at 1000, `strip()` keeping U+FEFF, zod text in
  the retry turn.
- **(c)** ≥2,000 generated DB states × principals (owner, admin, member, team member, clinic head, system, another
  workspace) × bots (draft, published, disabled, archived, pinned, misplaced, unusable) × audiences; configHash over
  configs with keys `a_x`, `a-x`, `10`, `2`; fingerprints over a 20,000-column discovery. Bugs: code-point sort,
  integer-like keys not first, `ensure_ascii`, `5.0`, team order, email case.
- **(d)** Contract TS vs Python: every GET above × owner, admin, member, platform-role session, loopback service, ended
  session; access-map.e2e's scenarios (Team Cloud fixture, as 4a built one); identical status, headers, body bytes and
  `audit_events` rows (state oracle). Bugs: no audit on a refusal, `isAdmin` from scopes alone, ownOnly masking dropped,
  no-store missing on the 404, `hasCredential` from `credential_ref` alone, connections sorted by code point.
- **(e)** A differential harness of ≥100 TS-mode scenarios before and after (statuses, bodies, audit rows, SQL sent,
  outbound calls); nothing reachable. Bugs: the SQL RPC running unguarded text, a host question without a rid, app mode
  still calling `start()`, a non-GET forward without restamp, the body read before the rights check.
- **(f)** Replays of every semantic.* suite scenario (onboarding, analytics, latch, recovery, governance, contracts):
  node order, interrupt payloads, `semantic_runs`, clarification and audit rows, final answers; no PII in checkpoints
  (as semantic.onboarding.test.ts:237-254). Bugs: `sync` for `exit`, limit 60 → 200, resume by another principal,
  double resume, compact skipped, waits 7/90 d swapped, no `deleteThread` on finish, failure dropping the checkpoint.
- **(g)** State oracle (rows equal but ids and times) after agent-platform.e2e (publication, MCP tools through the harness
  proxy), access-map.e2e, clinic-data-access and clinic-data-handback e2e, department-walls :281, a new analytics
  contract test (ask, clarify, resume) on the local SQL Server with stub Ollama; random operation sequences; kill
  mid-transaction; rollback round trips with drained runs; a backup made under each owner restored under the other
  (restored JS checkpoints must be failed, not resumed). Bugs: Node `start()` alive, a second writer (CLI) not
  refused, steps reset despite a live lease, an action executed twice, restamp missing.
- **(h)** mssql-driver.integration and analytics.integration scenarios through Python; `validate()` statuses and
  details identical for reader, datawriter, ddladmin and sysadmin logins. Bugs: `Decimal` text (`12.50`), `True`,
  ApplicationIntent missing, autocommit on, no rollback, truncation not cancelled.

## Hazards and what is not safe

- Two writers: Node's constructors write at every start (DDL, slugs, workspace id), `start()` resets leased steps and
  re-executes approved actions (outside systems), and the CLI writes without the lease. Any step that lets Python
  write before Node's app mode exists loses data or doubles webhooks.
- Moving ownership without the graphs; running the TS and Python graphs on one checkpoint table; resuming a JS
  checkpoint in Python or the reverse; a restored backup bringing back JS checkpoints.
- Forwarding a body-carrying route with forward.ts reading the body first (changes 403 into 400 and skips the refusal
  audit); recomputing the principal or `isAdmin` in Python; a forwarded write without restamp (clinic audiences stale
  up to the stamp's poll).
- SQL credentials or tool signing secrets in the Python child without QS1/QS2; Python-built SQL run unguarded by Node.
- ICU collation, JS key order, UTF-16 slices, float formatting and `Math.round` feed stored hashes (configHash,
  fingerprints, `text_hash`, `content_hash`, `evidenceHash`, `question_hash`): a drift orphans or duplicates rows.
- Driver values: pyodbc's `Decimal`, `bool` and datetime differ from tedious' numbers, booleans and ISO strings, and
  they become catalog values, prompts and filter parameters.
- Shadow inputs (questions, catalog values, profiles) are clinic data: demo and synthetic only.

## Problems found in the existing code (not migration work)

1. The CLI writes the live store while a server runs (cli-sqlserver.ts:72-81).
2. Restore keeps waiting semantic runs and their checkpoints (workspace-backup.ts:873-897), unlike workflow runs.
3. `gracefulShutdown` never calls `platform.close()` (index.ts:16112-16158; platform.ts:225-230).
4. A write-capable SQL login only fails a check (mssql-driver.ts:194-201); Plan §2.3 says it is refused.
5. Bot deletion leaves memory, runs, findings and analytics rows (registry.ts:275-282).
6. `me/orchestrator` and `access-map/preview` are allowed or tested but unserved (request-auth.ts:515; access-map.e2e).
7. A malformed `%` in a connection name throws outside the handler's `try` (sqlserver-connections.ts:134); the
   status the server answers was not determined.
8. No server e2e covers the analytics ask beyond a refusal (clinic-data-access.e2e); the plan's "analytics e2e
   scenarios" must be written before they can match.

## Open questions

| # | Question | Recommendation | Whose |
|---|---|---|---|
| Q10 | Drain or fail waiting runs (incl. failed onboarding runs with checkpoints) at 5g and at rollback | Drain with notice; fail what remains with "Ask it again"; record the count | **[U]** |
| QS1 | May the Python child hold SQL Server passwords (pyodbc), or does SQL stay in Node behind the host? | Stay in Node until 5h is wanted | **[U]** |
| QS2 | Task-tool signing secrets and outbound webhooks: Python or Node | Node behind the host | **[U]** |
| QS3 | pyodbc + msodbcsql18 (Microsoft driver, system install) or pymssql | pyodbc, per the plan; packaging is Q3 | **[U]** |
| QP1 | Python opens `agent-platform.db` read-only before it owns it (departs from Plan §7, as QK1 did for the KB) | Yes, `mode=ro`, `query_only` | **[U]**, record in DECISIONS |
| QP2 | Collation: PyICU pinned to Node's ICU 79 with a locale/probe handshake (as `Math.log`'s), or ordering asked of Node | PyICU with the handshake; skip on mismatch | session; new native dependency |
| QP3 | Data-format bump at 5g, and what a rollback loses (Python-made waits) | Bump `writes`; drain both ways | **[U]** (Plan §9) |
| QP4 | Make the CLI refuse writes while the lease is held | Yes, before 5g | owner (product change) |
| QP5 | An unbound host capability for background work, instead of Node-driven ticks | No: Node-driven ticks | **[U]** only if chosen |
| Q13 | A named reviewer for slices whose answers carry clinic rows | Name one before 5d serves | **[U]** |
