# Database and data layer: V1 versus V2

Agent 3 (memory and integration, data layer). Baselines: V1 `v1/main` = `2997021` (worktree
`clinicle-intelligence-V1/.claude/worktrees/v1-v2-compare`, same tree; the files cited were diffed and are identical),
V2 `origin/main` = `7a6c8fa` (this worktree). `path:line` is V2 unless the path exists only in V1
(`be/ai/server/agent-platform/…`, `devops/docs/agent-app/agent-platform/…`, `…/data-context-engine/…`).

## 1. What each tree has

| Store / driver | V1 (`2997021`) | V2 (`7a6c8fa`) |
|---|---|---|
| SQL Server client | `tedious@20.3.8` (direct TDS, `package.json`), used only by `agent-platform/mssql-driver.ts` | `mssql@11.0.1` + `@types/mssql@9.1.7` (`package.json`; `mssql` wraps tedious), used only by `data/sqlserver.ts`; `tedious` is not a direct dependency |
| DuckDB | `@duckdb/node-api@1.5.6-r.1`, `be/ai/server/data/` (base) | same package; `data/` extended (+1,529 / −77 lines vs V1: `engine.ts` +165, `tools.ts` +247, new `sqlserver.ts`, `paths.ts`) |
| Postgres / MySQL / SQLite as *sources* | `data_load` through DuckDB extensions (base) | same, now staged outside the bot's lock (`tools.ts:718-728`, PR #23) |
| `node:sqlite` stores | `messages.db`, `runtime.db`, `agent-platform.db` (`agent-platform/db.ts`), `private-knowledge-chats/conversations.db` | `messages.db`, `runtime.db` (identical files except one schema field, `runtime/store.ts:76`) |
| Secrets | Vault `logins.json.enc` / `member-secrets.json.enc` sealed under a 0600 key (`vault-store.ts:1,17-21`), `refOnly` secrets granted to no bot (`:56`); SQL passwords stored there (`host/agent-platform-host.ts:96-99`) | same Vault (identical file); SQL Server passwords **not** in the Vault but in `<data dir>/sqlserver-connections.json` (0600, atomic; `data/sqlserver.ts:13,44-54`) |
| Governed catalog, mapping sets, audit | `sql_connectors`, `sql_mapping_sets`, `sql_mapping_approvals`, `schema_snapshots`, `column_profiles`, `catalog_proposals`, `analytics_queries`, `audit_events` (`db.ts:158-206,337-420`) | none |

## 2. Comparison

| Dimension | V1 | V2 | Evidence |
|---|---|---|---|
| **Supported databases** | SQL Server / Azure SQL (SQL logins only; no Windows/Entra, `remaining-work.md:31-32`); DuckDB per bot; postgres/mysql/sqlite via `data_load`; SQLite stores | SQL Server / Azure SQL as a **snapshot source** (`sqlserver://NAME`, views by default, `sheet` selects objects, LIKE patterns, ≤60 objects, ≤1,000,000 rows each); DuckDB per bot; postgres/mysql/sqlite/xlsx/URLs/Google Sheets via `data_load`; SQLite stores | V1 `mssql-driver.ts:99-192`; V2 `data/sqlserver.ts:16-19,134-146`, `tools.ts:53-59`, `devops/docs/agent-app/sqlserver.md:27-39` |
| **Connection creation and lifecycle** | One tedious `Connection` **per query**: open, `BEGIN TRAN` READ COMMITTED, run, `ROLLBACK`, close (`mssql-driver.ts:71-87`); `readOnlyIntent: true`, `abortTransactionOnError` (`:23-32`); `reachable()` TCP probe before login in `validate` (`:89-97,133`) | One `mssql.ConnectionPool` **per load or per `objects()` call**, `pool.connect()` then `pool.close()` in `finally` (`sqlserver.ts:158-173,184-188,229-231`); DuckDB: one `DuckDBInstance` per bot with two connections (bot, panel), opened lazily, idle-closed, reopened on use (`engine.ts:307-358,474-480`) | lines cited |
| **Environment-based configuration** | Connector rows in SQLite (host, port, database, username, encrypt, trustServerCertificate, maxRows 1–5,000 default 500, timeoutMs 1,000–120,000 default 30,000) via admin UI/API (`schemas.ts:77-89`); `OMB_TEST_MSSQL` for the integration test (`deployment.md:58-82`); Ollama loopback URL in `platform_settings` (`analytics/ollama.ts:8,18`) | CLI `openmausbot sqlserver add NAME --server --database --user [--port] [--trust-server-certificate]`, password hidden or on stdin (`sqlserver.md:9-17`); demo uses `DEMO_SQL_SERVER/DATABASE/USER/CONNECTION` env and `DEMO_DATA_DIR` (`devops/scripts/agent-app/demo-workspace.ts:24-30,174-188`); DuckDB `OMB_DUCKDB_DIR`, `OMB_DUCKDB_MEMORY_LIMIT`, `OMB_DUCKDB_MAX_TEMP_SIZE` (`engine.ts:62,85,87`) | lines cited |
| **Authentication and secret handling** | Password write-only through the API, saved as a `refOnly` Vault secret, referenced by `credential_ref` (`sql-connectors.ts:133-138`, `host/agent-platform-host.ts:96-99`); connector views expose `hasCredential` only (`sql-connectors.ts:75-78`); driver errors scrub `password=` (`:356-360`); UI never returns it (`deployment.md:55-56`) | Password in `sqlserver-connections.json` (plain JSON inside a 0600 file, refused if group/world readable, `sqlserver.ts:72-76,153`); `list()` strips it (`:56`); a `sqlserver://` source carrying `@`, `:`, `password`, `pwd=` or `user id=` is refused before any network (`:85-88`, `tools.ts:532-534`); Azure `user@domain` gets `@<server>` appended (PR #22); the demo saves `sqlserver://allure` by running the same CLI with `--data-dir ~/.clinicle-demo` (`demo-workspace.ts:184-188`), so the password lives in `~/.clinicle-demo/sqlserver-connections.json`. No value is reproduced here. | lines cited |
| **Pooling** | None (connection per query); `CONNECT_TIMEOUT_MS` 15,000 (`mssql-driver.ts:13`) | `pool: { max: 2, min: 0 }` per load, discarded after the load (`sqlserver.ts:167`); DuckDB: two fixed connections per bot, each a serial `Lane` queue (`engine.ts:2,213-224`) | lines cited |
| **Timeouts** | `requestTimeout` = policy/connector `timeoutMs` (min of both, `sql-connectors.ts:328-329`), `cancelTimeout` 5 s, hard deadline `timeoutMs + 1 s` cancels the connection (`mssql-driver.ts:29,75`); Ollama planner 120 s (`analytics/ollama.ts:8`) | `connectionTimeout` 20 s, `requestTimeout` 120 s, fixed (`sqlserver.ts:168-169`); DuckDB statement `DATA_LIMITS.sqlTimeoutMs` 60,000 → `interrupt()` with re-delivery until the deadline, mapped to `timeout` + `retryable: true` (`engine.ts:226-266`, `shared/data-surface.ts:28-29`, `tools.ts:393`); extension install 5 min on its own budget (`engine.ts:42,538-543`); close drain 10 s (`:275`) | lines cited |
| **Retry / reconnect** | None (each query is a fresh connection; a failure is a 502 with a scrubbed reason, `sql-connectors.ts:335-337`) | None for SQL Server (a failed snapshot cleans its temp folder and rethrows, `sqlserver.ts:226-229`); DuckDB reopens after idle or explicit close (`engine.ts:319-333`, test `engine.test.ts:639`), `rm` with 20 retries for staged files (`:449,469`) | lines cited |
| **Query execution and parameterization** | Server-bound `@params` typed BigInt / Float / NVarChar (`mssql-driver.ts:47-50`); only guard-approved parameter names (`sql-guard.ts:162`); row-filter values bound by the server from the principal (`sql-connectors.ts:316-325`); compiled plans are parameterized T-SQL (`analytics/compiler.ts:20`, DCE `progress.md:112-115`) | Snapshot SQL is server-generated: `sys.columns` lookup with a bound `@object` (`sqlserver.ts:198-203`) and `SELECT TOP (n+1) * FROM [schema].[name]` with bracket-quoted identifiers (`:220,246-248`); **bot SQL never reaches SQL Server** — it runs on DuckDB over the snapshot, gated by `gateSql` (`tools.ts:328-341`) | lines cited |
| **Transactions** | Every read inside a READ COMMITTED transaction that is **always rolled back**, verified against SQL Server 2022 (an `sa` INSERT through the driver vanished, `security-verification.md:80`) | SQL Server: autocommit reads, no transaction (rows are only read; the login should be read-only, `sqlserver.md:20-21`); DuckDB: statements on one lane run in order, so `BEGIN`/`ROLLBACK` works (benchmark, section 6) | `mssql-driver.ts:77-82`; `sqlserver.ts:208-221` |
| **Schema compatibility** | Discovery via `INFORMATION_SCHEMA` + `sys.extended_properties` descriptions (`mssql-driver.ts:106-127`); snapshots with fingerprint and diff, drift impact (`analytics/discovery.ts:17-22`); mapping sets pin `schema_hash` (`db.ts:188`) | Objects via `sys.objects` + `HAS_PERMS_BY_NAME(…, 'SELECT')` (`sqlserver.ts:175-181`); types mapped to DuckDB (`decimal(p,s)`, `money` → `DECIMAL(19,4)`, `datetime2` → `TIMESTAMP`, `datetimeoffset` → `TIMESTAMPTZ`, `uniqueidentifier` → `UUID`, unknown → `VARCHAR`; `:91-114`); no fingerprint, no drift detection (a snapshot is "not a live link", `sqlserver.md:51`) | lines cited |
| **Migrations and rollback** | `agent-platform.db` schema is `CREATE TABLE IF NOT EXISTS` on open plus `addMissingColumns` (`db.ts:433-455`); chief tables added to an older file keeping rows (`chief-memory-contract.test.ts:77-98`); PR #5 says "new file only, data format unchanged" | Same `DATA_FORMAT = { writes: 1, reads: 1 }` rule in both trees (`data-format.ts:13`, released `0.1.155` in `data-format-released.json`): a change the previous release cannot read takes two releases; `checkDataFormat` refuses newer data before touching a file (`:63-66`); CONTRIBUTING.md:187-211 lists the rule's limits (no `PRAGMA user_version`, nothing ties a store's version to the marker, backups carry no marker). `sqlserver-connections.json` has `version: 1` (`sqlserver.ts:32`). | lines cited |
| **ORM / abstraction** | None: `PlatformDb` is `all/get/run/transaction` over `node:sqlite` (`db.ts:423-431`); `SqlDriver` interface with a recording driver for tests (`sql-connectors.ts:29-36`, `platform.testkit.ts:15-31`) | None: `DataEngine`/`BotDatabase` interfaces (`data/types.ts:76-109`), `SqlServerSource` with an injectable `driver` (`sqlserver.ts:127-132,150-151`), fake driver in tests (`sqlserver.test.ts:126-165`) | lines cited |
| **Connection leaks** | `connection.close()` in `finally` after rollback (`mssql-driver.ts:83-86`); `validate` closes in `finally` (`:184-186`) | `pool.close()` in `finally`, errors swallowed (`sqlserver.ts:187,230`); request `cancel()` at `maxRows` and on abort (`:211-215`); DuckDB `closeAll` on shutdown (`index.ts:15666`), `deleteBot` removes the file, WAL and spill dir (`engine.test.ts:665`) | lines cited |
| **Concurrent access** | One SQLite `DatabaseSync` per process, `busy_timeout` 5 s, `BEGIN IMMEDIATE` (`db.ts:452,467-481`); SQL Server connections independent per query | DuckDB: one instance per bot per process ("the file admits one instance per process", `engine.ts:321`), bot lane serialised, panel lane independent so a person's grid is not stuck behind a bot statement (`engine.test.ts:319,624`); `inFlight` counter defers idle close and working-folder reopen (`engine.ts:483-498`); SQL Server pool max 2 | lines cited |
| **Error handling and observability** | `audit_events` row for every connector save/test/discover/check, every query (allowed with `sqlHash`, `rows`, `truncated`, `ms`; denied with reason; error with scrubbed message) (`sql-connectors.ts:150,163-166,277,331-336`); `analytics_queries` keeps plan, mapping-set and semantic versions, `question_hash` not the words (`db.ts:378-397`); **no audit retention** (`remaining-work.md:47`) | `DataFailure` codes `timeout`/`cancelled`/`sql_error`/`write_refused`/`invalid_input`/`table_not_found` with DuckDB's own text, line and a hint; missing columns/tables named, SQLite/SQL Server date functions mapped to DuckDB's (PR #32; `tools.ts:378-396,1121-1128`); the runtime's decision log with `decisions.retentionDays` (`config.ts:407`); no per-query audit table; saved-state output byte-bounded and credential-free (`tools.test.ts:584`) | lines cited |
| **Security boundaries, least privilege** | `guardSqlQuery` (`sql-guard.ts:140-444`): one SELECT (CTEs allowed), no comments/variables/`@@`/hex/temp tables/`sp_ xp_ fn_`, T-SQL reserved words outside the SELECT grammar refused, `offset/next/apply/throw/go/…` and lock hints refused (`:28-48`), listed functions only (`:52-61`), approved objects and columns only, `database.schema.object` and system views refused (`:296-304`), `*` refused (`:333-341`), `TOP (n)` ≤ `maxRows` and injected when absent (`:267-275,431-434`), row filter `(SELECT * FROM v WHERE [col] = @rf_…) AS alias` injected around every reference (`:420-425`); templates guarded at save (`sql-connectors.ts:197-199`); read-only login documented with `db_denydatawriter` (`deployment.md:38-56`); `validate` reports write roles (`mssql-driver.ts:163-170`); 14 unit tests + 9 real-server tests | `gateSql` (`tools.ts:249-250,328-341`): SELECT/WITH/FROM/PIVOT/UNPIVOT/VALUES/SUMMARIZE/DESCRIBE/EXPLAIN/SHOW, `CREATE [OR REPLACE] TABLE|VIEW … AS` only through `data_sql`, every other verb `write_refused`; no object/column allowlist, no row filters, no TOP cap (rows to the model capped at 50/500 and 32 KiB, `data-surface.ts:12-15`) because the data is the bot's own DuckDB copy. The real boundary is **folder lockdown** (PR #23): `SET allowed_directories`, `enable_external_access = false`, `lock_configuration = true` before any bot SQL (`engine.ts:104-109`), server loads staged on a helper DuckDB (`engine.ts:383-470`), symlink/`..`/FIFO refusals (`paths.ts:17-39`), `data.e2e`/`engine.test.ts:696-930`. SQL Server side: whatever the saved login may `SELECT`; views by default as "the curated layer" (`sqlserver.ts:134-137`). | lines cited |
| **Data integrity** | Results never stored as memory (`runtime-tools.ts:157`); numbers only from SQL Server, the model never recomputes (DCE `target-state.md:52-54`); profiling never copies rows but reads across tenants unless the tenant column is marked (`progress.md:121-123`) | Snapshot rows land in DuckDB with typed columns; a cut table is reported (`sqlserver.ts:214-223`); dates as ISO text, binaries as hex (`:236-244`); data reaches whichever engine the bot uses (`sqlserver.md:52-53`) | lines cited |
| **Compatibility with orchestration and memory** | `sql_schema`, `sql_query`, `data_ask` are platform MCP tools gated by the pinned published configuration and the person's grants (`runtime-tools.ts:57`, `authorization.ts`); workflow steps can run `sql_query` (`runtime-tools.ts:50`); `analytics_queries` keyed by `conversation_key` for follow-ups (`db.ts:383`) | Data tools are the harness's internal MCP (`data/rpc.ts:6`), capability checked before and after each call (`rpc.ts:21,28,32`); one `BotDatabase` per bot per turn with the thread's working folder (`index.ts:13344-13353`); results are "cards" on a sheet (≤200, `data-surface.ts:30-31`), charts (Vega-Lite) and exports; no link to memory except that a bot may note what it learned in `MEMORY.md` | lines cited |

### 2.1 V1 functionality V2 lacks

1. Governed live SQL: connectors with Vault credentials, approved mapping sets with versions and approval history,
   `sql-guard.ts`, row filters by workspace or person email, TOP caps, per-query audit, read-only transactions
   (`sql-connectors.ts`, `sql-guard.ts`, `mssql-driver.ts`, `db.ts:158-206,408-420`).
2. Connection diagnosis: network, login, TLS, database, metadata, read-only roles, approved views, query
   (`mssql-driver.ts:128-188`).
3. The Data Context Engine: schema snapshots and diff, bounded profiling, Ollama metadata proposals, semantic catalog
   (metrics, grain, time semantics, canonical values with aliases), resolver, typed planner, deterministic compiler,
   `data_ask`, the Data catalog tab (`analytics/*`, PR #8), and the write-verb refusal in the planner (PR #39, unmerged).
4. Audit of every data access with `sqlHash`, rows and duration (`sql-connectors.ts:331-333`).

### 2.2 V2 functionality V1 lacks

1. SQL Server / Azure SQL as a `data_load` source with typed snapshots into DuckDB, joins across views, charts and
   exports over the result (`data/sqlserver.ts`, PR #22), and the `alsoAvailable` hint listing the other views (PR #32).
2. Folder lockdown of every bot's DuckDB and staged loads (`engine.ts:104-109`, PR #23) — V1's `data/engine.ts` has
   no `allowed_directories` lock (`git diff v1/main origin/main -- be/ai/server/data/engine.ts`: +165 lines).
3. The one-command demo workspace (`pnpm demo setup | connect-sql | start | sync | reset`,
   `devops/docs/agent-app/demo-workspace.md`).
4. Error hints that name the real columns and tables and map foreign date functions (PR #32).
5. `mssql` (pooled, promise API) instead of raw `tedious`.

## 3. The peer session's port, and what remains

Per `CHECKPOINT.md` ("Coordination with other sessions"), the session on branch
`claude/database-sql-agent-config-80687b` owns the port of V1's agent platform into V2. **Reported by that peer,
unverified here** (its tree is uncommitted and not visible from this worktree): it brings the connectors (tedious),
`sql-guard.ts`, mapping sets with row filters, `sql_schema` / `sql_query` / `data_ask`, and the Data Context Engine with
bug fixes; and `data/sqlserver.ts` loads now go through a `sql-snapshot-gate.ts` plus `copyApproved` with
`guardSqlQuery`, so a snapshot only copies approved objects and columns. Everything in section 2.1 is therefore
expected to arrive through that port; the list below is what is **still open for V2 after it**.

| # | Item | Verdict | Risk if left | Notes |
|---|---|---|---|---|
| 1 | Pooling and reconnect in `data/sqlserver.ts`: a pool per load, `max: 2`, closed after each load; no reuse across turns, no reconnect on a dropped socket mid-stream | IMPROVE | Medium: each load pays a TLS handshake and login; a long snapshot that loses its socket fails whole and the bot retries from scratch | Keep a pool per saved connection with an idle close (mirror `engine.ts:474-480`); resume is not possible with `TOP (n) *`, so at least make the failure `retryable` |
| 2 | Fixed SQL Server timeouts (`connectionTimeout` 20 s, `requestTimeout` 120 s, `sqlserver.ts:168-169`) and no per-connection `maxRows`/`timeoutMs` as V1's connector rows have (`schemas.ts:87-88`) | ADAPT | Medium: a 1M-row view on a slow link hits the 120 s request timeout with no owner-side knob | Add `timeoutMs`/`maxRows` to the saved connection (version 2 of `sqlserver-connections.json`, `reads` first then `writes` per the DATA_FORMAT rule) |
| 3 | Password at rest: plain JSON in a 0600 file vs V1's sealed Vault `refOnly` secret | ADAPT | Medium: the file is inside `DATA_DIR`; nothing in `workspace-backup.ts:32-40` or `workspace-backup-policy.ts` excludes `sqlserver-connections.json`, so it may travel inside (encrypted) workspace backups | INVESTIGATE first: confirm whether backups carry it; then store the password through `VaultStore.saveSecret({refOnly: true})` as V1 does (`host/agent-platform-host.ts:96-99`) and keep only the id in the file |
| 4 | `agent-platform.db` not in the online snapshot list (`workspace-backup.ts:106` has only `messages.db` and `runtime.db`); V1 `remaining-work.md:44-46` (#10) | PORT the fix, not the gap | High after the port: connectors, mapping sets, audit and governed memory records would be missing from backups, and personal memory records would not be stripped from team-private backups | Add it to `SNAPSHOT_DATABASES` with the same WAL-sidecar exclusion, and extend `stripTeamPrivate` |
| 5 | `audit_events` grows without pruning (V1 `remaining-work.md:47`, #11) | IMPROVE | Medium: every `memory_recall` and `sql_query` adds a row (the memory benchmark produced 264 rows for 264 searches) | Retention window keyed like `decisions.retentionDays` (`config.ts:407`) |
| 6 | `runtime.db` retention: `prune(before)` exists (`runtime/store.ts:106,342-349`); the 30-day policy the V1 audit cites (`audit.md:85`) is the runtime's, unchanged | INVESTIGATE | Low | Confirm the caller and the window once the orchestration agent's changes land |
| 7 | Live SQL Server versus snapshot: after the port V2 has **two** SQL Server paths (governed `sql_query` through tedious; `data_load sqlserver://` snapshot through `mssql`) and two driver packages | INVESTIGATE then ADAPT | Medium: two TLS/auth code paths, two places to fix a driver bug, two dependency trees to bundle (`pnpm build:server`) | Decide one wire library; `mssql` can serve both since it wraps tedious and exposes `request.cancel()` and streaming |
| 8 | No connection diagnosis for a saved `sqlserver://` connection beyond `openmausbot sqlserver test` listing objects (`sqlserver.md:11`) | ADAPT from V1 `validate` (`mssql-driver.ts:128-188`) | Low–Medium: a write-capable login can be saved unnoticed (the DCE gap-analysis called this High) | Reuse the read-only role check once the driver is unified |
| 9 | No snapshot fingerprint or drift detection for loaded views (V1 has `fingerprint`/`diffSnapshots`, `analytics/discovery.ts:17-22`) | ADAPT later | Low: a snapshot is reloaded per question | Only matters if snapshots are cached across turns |
| 10 | Rows loaded from SQL Server reach the bot's engine (`sqlserver.md:52-53`); V1's planned path keeps rows away from the model (`target-state.md:52-54`) | REJECT as a change to the snapshot path; the governed `data_ask` covers the strict case | Accepted product trade-off, documented | Data protection rules (`data-protection.md`) decide which engines may see rows |
| 11 | DuckDB memory: `memory_limit` = min(¼ RAM, 2 GiB), threads ≤4, per bot instance (`engine.ts:81-97`); with many bots open at once there is no global cap | INVESTIGATE | Medium on a Cloud home | Measured RSS of one bench process reached 840–989 MiB (section 6); `engine-memory.ts` budgets engines, not DuckDB |
| 12 | Backups skip `bots/<id>/data.duckdb` by design (`workspace-backup-policy.ts:62-65`) | keep (REJECT change) | Low: reloadable from sources | Documented |

## 4. Benchmark design

Synthetic data only; nothing written to any shared server.

| Part | What it measures | Runnable now | How |
|---|---|---|---|
| A. DuckDB (V2 `data/engine.ts`) | cold open (instance + lock + schema), warm query p50/p95 for point / aggregate / join over 300,000 synthetic rows, N=30 after 3 warm-ups; concurrency 1/4/8 on the serialised bot lane and spread over bot + panel lanes; "pool exhaustion" = queue wait on the two fixed lanes; dropped-connection recovery = explicit `close()` and the engine's idle close (`idleMs`) then reuse; transaction correctness = `BEGIN`/`INSERT`/`ROLLBACK`; timeout = a cross join of 10⁸×10⁸ with `timeoutMs: 250`; resources = db file, WAL, process RSS | **yes** (run, section 6) | scratchpad `dbbench/bench-duckdb.ts`: `createDataEngine({botFolder, dataDir, env})` → `forBot("bench")` → `run(sql, {connection, maxRows, timeoutMs})` |
| B. SQL Server, V1 governed path (`mssql-driver.ts` + `sql-guard.ts`) | connection establishment (new connection per query), query latency with the injected row filter and TOP, concurrency 1/4/8 (independent connections), dropped-connection recovery (kill the socket mid-query, expect a scrubbed 502 and the next query to succeed), always-rollback (an INSERT through the driver as a privileged login must vanish), timeout (`WAITFOR DELAY` past `timeoutMs`, expect cancel within `timeoutMs + 1 s`), audit rows per query | **BLOCKED**: needs a SQL Server with a documented synthetic login. The repo documents only a disposable container `omb-mssql-test` on `127.0.0.1:14330` seeded by hand (`deployment.md:58-82`). The running containers on this machine (`clinicle-sqlserver-demo` 51433, `clinicle-v1-sql-demo` 14331, `clinicle-sql-demo` Postgres 55432, and two more) belong to other sessions and neither repository documents a login for them, so no query was sent to any of them | `OMB_TEST_MSSQL='{…}' npx vitest run … mssql-driver.integration.test.ts` is the existing harness (9 tests: row filter, bound parameter, caps, refusals, rollback, ungranted table, timeout) |
| C. SQL Server, V2 snapshot path (`data/sqlserver.ts`) | time to first row and total time to snapshot a 1M-row view (the `SQLSERVER_ROWS_MAX` cut), pool open/close per load, cancel at `maxRows`, cleanup of the temp folder on abort, DuckDB load time of the ndjson, end-to-end `data_load sqlserver://name` wall time | **BLOCKED** for the same reason; the fake-driver tests (`sqlserver.test.ts:126-165`) cover behaviour, not timing | `createSqlServerSource({connections, connectionsFile})` → `objects()` / `snapshot()` |
| D. Azure demo database (`AllureClinicalDemo`) | B and C against a real cloud endpoint (TLS, latency, firewall) | **BLOCKED** for this session: the login is personal (`CHECKPOINT.md`, "password never written anywhere"); never typed here | — |
| E. Postgres/MySQL sources through DuckDB extensions | staged load time, lock behaviour | not run: needs the extension download (`EXTENSION_INSTALL_TIMEOUT_MS`) and a Postgres with a documented login; `clinicle-sql-demo` is another session's | opt-in `OMB_TEST_DUCKDB_EXTENSIONS=1` suite exists (PR #23) |

## 5. Test runs (serial, one vitest at a time)

| Tree | Command (`npx vitest run --config fe/desktop/vite.config.ts --root . …`) | Files | Tests | Wall |
|---|---|---|---|---|
| V2 | `be/ai/server/data/engine.test.ts be/ai/server/data/sqlserver.test.ts be/ai/server/data/tools.test.ts be/ai/server/data/rpc.test.ts` | 4 passed | **210 passed**, 0 failed | 10.20 s vitest, 11.17 s real |
| V1 | `be/ai/server/agent-platform/sql-guard.test.ts be/ai/server/agent-platform/mssql-driver.integration.test.ts` | 1 passed, **1 skipped** | **14 passed, 9 skipped** (the integration file skips without `OMB_TEST_MSSQL`, `mssql-driver.integration.test.ts:2,11`) | 1.24 s vitest, 1.78 s real |

No failures. Logs: scratchpad `logs/v2-data-tests.log`, `logs/v1-sql-guard.log`. The V2 engine tests load the real
DuckDB binding from `node_modules/@duckdb` (copied out of tree, `engine.test.ts:19-26`), so the native module is
present on this machine for V2.

## 6. DuckDB benchmark results (part A, measured)

Two runs of `dbbench/bench-duckdb.ts` (2026-11-19 local, shared machine near swap; the second run was slower across
the board, so both are shown; N=30 warm queries after 3 warm-ups, 5 rounds per concurrency level, 5 cold opens).

| Metric | Run 1 | Run 2 |
|---|---|---|
| Cold open: fresh engine, `forBot` + `SELECT 1` (n=5) | p50 6.9 ms, mean 17.1, p95 58.1 (first open includes binding load) | p50 13.5 ms, mean 27.9, p95 89.1 |
| Load 300,000 synthetic rows (`CREATE TABLE … FROM range`) | 72.7 ms | 109.5 ms |
| Point lookup, wall (n=30) | p50 0.39 ms, p95 0.87, sd 0.15 | p50 0.82 ms, p95 1.08, sd 0.16 |
| Group-by aggregate over 300k rows (n=30) | p50 2.46 ms, p95 2.76, sd 0.26 (engine `elapsedMs` p50 2) | p50 3.82 ms, p95 4.14, sd 0.21 |
| Join + filter + group (n=30) | p50 1.77 ms, p95 2.29, sd 0.22 | p50 2.48 ms, p95 2.97, sd 0.25 |
| Concurrency 1, bot lane (5 rounds) | 399 q/s | 266 q/s |
| Concurrency 4, bot lane only / spread over both lanes | 354 q/s, per-query p95 12.8 ms / **617 q/s**, p95 6.6 ms | 259 / 429 q/s |
| Concurrency 8, bot lane only / both lanes | 316 q/s, per-query p95 25.4 ms / **594 q/s**, p95 13.7 ms | 218 / 247 q/s |
| Queue behaviour ("pool exhaustion") | per-query wall grows linearly with k on one lane (p95 2.9 → 12.8 → 25.4 ms for k = 1/4/8): statements queue, none fails; two lanes roughly halve it | same shape |
| Transaction correctness | 300,000 → 300,010 inside `BEGIN`; **300,000 after `ROLLBACK`** | same |
| Timeout handling (`timeoutMs: 250` on a 10⁸×10⁸ cross join) | `DataFailure` code **`timeout`**, `retryable: true`, raised after 257 ms; next statement on the same lane 1.3 ms | 258 ms; next statement 0.6 ms |
| Dropped-connection recovery | explicit `close()` 5.9 ms; reopen + count 13.2 ms, 300,000 rows intact; idle close (`idleMs` 300) then query 8.9 ms | 15.1 / 25.6 / 16.2 ms |
| Resources | `data.duckdb` 2,371,584 bytes, WAL 0; process RSS 988.7 MiB, external 11.9 MiB (after the interrupted cross join) | RSS 839.7 MiB |

Raw output: scratchpad `dbbench/duckdb-run{1,2}.json`. Parts B–E: **NOT TESTED** (blocked as stated in section 4).

## 7. Risks

1. **Two SQL Server stacks after the port** (item 7): choose one wire library before the second one ships in a release.
2. **Password at rest and in backups** (item 3): verify, then move to the Vault.
3. **`agent-platform.db` outside backups** (item 4) is the highest-impact gap once the governed tables hold real
   connectors and memory.
4. **Resource ceilings on a Cloud home** (item 11): per-bot DuckDB instances up to 2 GiB each, RSS near 1 GiB in a
   single-bot benchmark.
5. **Unverified claims**: everything attributed to the peer's port, and every V1 "verified against SQL Server 2022"
   claim (`security-verification.md:65-84`), were not rerun here; parts B–D of the benchmark remain to be run by whoever
   holds a documented synthetic login.
