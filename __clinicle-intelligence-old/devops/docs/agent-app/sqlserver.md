# SQL Server and Azure SQL: one governed connection list

The server keeps **one list** of Microsoft SQL Server and Azure SQL connections: the agent platform's connector registry
(`sql_connectors` in `<data dir>/agent-platform.db`). **Settings → Databases** manages it, and **Settings → Bot Builder**
(mapping sets, "Live SQL queries", the Data catalog) uses the same rows. A bot reaches a connection in two ways, and
both are governed by the same grant:

- the platform's own tools (`sql_query`, `data_ask`), live, through the T-SQL guard;
- `data_load source: sqlserver://NAME`, which copies approved data into the bot's own Data database (DuckDB).

A password goes in once, into the **Vault**, and never comes back out: not to a page, a chat, a prompt or a model.

## Save a connection (an admin)

**Settings → Databases** (Advanced mode, the owner or an admin) → **Add connection**:

| Field | Notes |
|---|---|
| Name agents use | `sqlserver://<name>`: 1-48 lowercase letters, digits, `-` or `_`. Fixed once saved. |
| Display name | Optional; what Settings → Bot Builder shows. Defaults to the name. |
| Server, port, database | A host name or IP address (no login, no `host\instance`, no `host,port`); port 1433 by default. |
| User name, password | A read-only login made for the app (see below). The password is kept in the Vault. |
| Row limit | Default 500, 1-5000: the most rows any agent reads from one view at a time. |
| Timeout | Default 30 s, 1-120 s. |
| Encrypt the connection | On by default. Off sends the password and data unencrypted: only for an old server on a private network you control. |
| Trust a self-signed certificate | Off by default. Only for a server on a private network you control, such as a local test server. |

**Save and test** saves, then runs the connection checks. Each connection row also has:

- **Test**: the eight checks below, each in its own read-only session, shown in plain words with the server's reason.
- **Read the schema**: the views and tables this login can see, with their columns (metadata only, never rows).
- **Edit**: keeps the saved password unless a new one is typed.
- **Turn off / Turn on**: off, no bot or agent can load or query it; bots keep their settings, so turning it on restores
  them.
- **Remove**: only for a connection nothing uses. A connection that a mapping set, a schema snapshot or a bot's draft
  or published configuration refers to can be turned off, not removed (V1 has no delete: those records point at it).

The connection checks (V1's `mssql-driver.ts` `validate`):

| Check | Passes when |
|---|---|
| The server answers | A TCP connection to host:port opens. |
| Sign-in | The login is accepted. |
| Encryption | Encrypted with a verified certificate. A warning when the certificate is trusted without verification, or when encryption is off. |
| The right database | `DB_NAME()` is the configured database. |
| Can see tables and views | The login sees at least one. |
| Read-only login | No sysadmin, db_owner, db_datawriter or db_ddladmin role, and no INSERT, UPDATE, DELETE, ALTER or EXECUTE on the database or on a schema (owning a schema counts). |
| Can read the approved views | The login can SELECT every view an approved mapping set names (skipped before any is approved). |
| Runs a read-only query | `SELECT 1` runs. |

The "Read-only login" question is also asked before every query and schema read: a login that holds one of those roles
or permissions reads nothing, whether or not the checks were run, and so does one SQL Server gives no answer about.
Grants on single tables, views or procedures are not asked about.

Use a login made for the app, read-only: `SELECT` on the views agents need, never a person's own login, for example

```sql
CREATE LOGIN clinicle_reader WITH PASSWORD = '<set by your DBA>';
USE Reporting;
CREATE USER clinicle_reader FOR LOGIN clinicle_reader;
ALTER ROLE db_denydatawriter ADD MEMBER clinicle_reader;
GRANT SELECT ON dbo.ci_visits TO clinicle_reader;
```

Azure SQL reads `name@domain` as `name@server`, so a login with an `@` in it signs in as `name@domain@<server name>`
(saved that way from Settings → Databases and the terminal, and applied at sign-in to a connection saved in Bot
Builder). Azure SQL's firewall must allow this server's public IP address (Azure Portal → the SQL server → Security →
Networking).

### From a terminal

```sh
openmausbot sqlserver add clinic --server 127.0.0.1 --port 51433 --database ClinicDemo --user clinic_reader --trust-server-certificate
openmausbot sqlserver add allure --server allure.database.windows.net --database Demo --user app.reader --max-rows 1000 --timeout 60
openmausbot sqlserver test clinic     # the eight checks, then the schema
openmausbot sqlserver list            # names, logins, servers and limits; never passwords
openmausbot sqlserver off clinic      # and: on clinic
openmausbot sqlserver remove clinic   # only a connection nothing uses
```

- The password is asked for with the input hidden, or read from the first line of stdin; never an argument, so it stays
  out of shell history and process lists. `add` on a saved name changes it; an empty password keeps the saved one.
- A running server holds the data folder and the Vault, so while it runs, `add`, `off`, `on`, `remove` and `test` (it
  writes an audit record) refuse and say to use Settings → Databases; `list` still works and only reads.

## Grant it to a bot (an admin)

In **Settings → Bot Builder**: approve a mapping set on the connection (its views, their columns, and optional row
filters by workspace or by the person asking), then on the bot turn on **Live SQL queries** with the connection, the
mapping sets, the allowed views, a row limit and a timeout, and publish. Nothing else grants SQL Server access.

## Load it (a bot, or a person asking a bot)

`data_load` with `source: sqlserver://NAME` is allowed only when the bot's published configuration, pinned for the turn,
grants that connection to the person the turn is for (the same decision as `sql_query`). It then copies:

- only the views the grant allows, and only their approved columns;
- with each mapping set's row filter applied (`workspace`, or the asking person's email);
- at most min(the bot's row limit, the connection's row limit) rows per view; a cut view says so.

| `sheet` | Loads |
|---|---|
| (none) | every approved view |
| `dbo.ci_visits` | that view |
| `ci_visits, ci_clinics` | a comma list |
| `dbo.ci_%` | a `LIKE` pattern |

Otherwise the load is refused with the reason and what an admin must do, for example "This bot is not granted SQL Server
data (Turned off in this bot's configuration). An admin grants it in Settings → Bot Builder: …", or "The SQL Server
connection clinic is turned off." A `sqlserver://` source with a host, user or password in it is refused. At most 60
views load at once.

## How it reads

`be/ai/server/agent-platform/sql-connectors.ts` `copyApproved`, called by `be/ai/server/data/sqlserver.ts` behind the
gate in `agent-platform/sql-snapshot-gate.ts`:

1. One metadata query reads the column types of the chosen views (`sys.columns`), so DuckDB keeps `decimal(p,s)`, dates
   and timestamps.
2. Each view is read with `SELECT TOP (limit + 1) [approved columns] FROM [schema].[view]`, fenced by the same guard as a
   bot's own query (`sql-guard.ts`), which rewrites the view into `(SELECT * FROM … WHERE [filter column] = @rf_…)` for a
   row filter. The extra row only tells that the view was cut; the driver keeps `limit` rows.
3. The driver (`mssql-driver.ts`, tedious) connects with ApplicationIntent=ReadOnly, reads inside a transaction that is
   always rolled back, and gives up after the timeout.
4. Rows go into newline-delimited JSON in a private temp folder (0700, files 0600) that DuckDB reads and that is removed
   straight after. Each view is audited as `sql.snapshot` with counts and a hash of the statement, never rows; a refusal
   is audited as denied.

## Moving from the old connections file

Before this, connections lived in `<data dir>/sqlserver-connections.json` with the password in plain text. At start the
server moves each one into the registry (name kept, password into the Vault, encryption on, row limit 500, timeout
30 s) and renames the file `sqlserver-connections.json.migrated` (0600). **That file still holds the old passwords:
delete it once the connections work.** A name the registry already has is left alone. If a connection cannot move (for
example a server name the registry refuses), the file stays, Settings → Databases names it, and the next start tries
again.

## Backups and the audit

- A workspace backup reads `agent-platform.db` through SQLite's online backup, like `messages.db` and `runtime.db`, so
  connections, mapping sets, schema snapshots and profiles, bot versions, access groups, governed memory and the audit
  come along, and its `-wal`/`-shm` files never do.
- **Passwords do not:** the Vault never leaves the computer it is on. After restoring on another computer a connection
  shows "No password saved"; **Edit** it in Settings → Databases and type the password again.
- A restored copy does not resume the platform's work: running workflows and approved or waiting actions end as failed
  ("Not resumed after workspace restore."), because the original server may still be running and an action can reach
  an outside system.
- A Team Cloud's export leaves out what governed bots remember for one person (memory with scope `user`) and every
  workflow finding, as it leaves out members' private chats.
- The platform's audit (`audit_events`: one row per governed query, memory search or decision) keeps the decision log's
  window: `decisions.retentionDays` in `config.json` or `OMB_DECISION_RETENTION_DAYS`, 180 days by default, pruned
  every 6 hours.

## Testing against a real server

- `OMB_TEST_MSSQL_READER='{"host":"127.0.0.1","port":51433,"database":"ClinicDemo","readerUser":"clinic_reader","readerPassword":"…"}'`
  runs the read-only suite in `be/ai/server/agent-platform/mssql-driver.integration.test.ts` against the local
  ClinicDemo (`demo/sql-agent/setup-sqlserver.sh`): version, schema, the eight checks, a governed `sqlserver://` copy
  with a row filter and a row cap, a governed query, the login's own denials and the timeout. It never writes.
- `OMB_TEST_MSSQL` runs V1's suite, which needs `sa` on a disposable server with V1's `Reporting` database
  (`devops/docs/agent-app/agent-platform/deployment.md`): it checks that a login that can write is refused, so never
  point it at a shared server.

## Limits

- A copy, not a live link: load again to see new rows. For live answers, use the platform's `sql_query` and `data_ask`.
- Data protection (`data-protection.md`) governs AI engines. Rows loaded here reach whichever engine the bot uses when
  it reads results, so use synthetic data, or a local engine, until a hosted provider is approved.
