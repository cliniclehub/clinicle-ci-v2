# Where an install keeps its data, and how to back it up

Written for `main` at `6b131d51`. "In-app backup" is what Settings → Import & export carries, taken from
`omittedFromWorkspaceBackup` (`be/ai/server/workspace-backup.ts`) run on each path below.

**The in-app backup is not a disaster recovery backup.** It leaves out accounts and roles. For recovery, copy the whole
data folder with the server stopped.

## The data folder

`~/.openmausbot` for a server run directly, `/data` in the Compose setups, `/opt/openmausbot/data` with the installer.

### Databases (SQLite)

| File | Holds | In-app backup |
|---|---|---|
| `people.db` | accounts, password hashes, departments, roles, permissions, support log | **no** |
| `messages.db` | conversations, search index | yes |
| `runtime.db` | queued and running work | yes |
| `agent-platform.db` | SQL connectors, mapping sets, semantic layer, workflows, audit | yes |
| `bursts.db` | burst runs | yes |
| `features/<name>.db` | one per Python feature | yes |
| `sync/index.db` | cloud sync state | no |
| `bots/**/data.duckdb` | loaded data sets, reloadable from their sources | no |

**Never copy a `.db` file on its own.** The databases use write-ahead logging, and a clean stop (SIGTERM) leaves
`people.db-wal`, `runtime.db-wal` and `bursts.db-wal` behind with data not yet in the `.db` file. In the rehearsal below,
`people.db` copied alone was missing the account added just before the stop. Copy the whole folder, or use
`sqlite3 FILE ".backup 'COPY'"`.

### Keys and secrets

| Path | Holds | In-app backup |
|---|---|---|
| `config.json` | settings, provider API keys and tokens | portable settings only; keys are not carried |
| `logins.json.enc`, `member-secrets.json.enc`, `logins-key` | saved website logins and their key | no |
| `webhook-key` | seals webhook secrets | no |
| `sessions.json`, `signin-password.json` | signed-in devices, server password | no |
| `mcp-oauth.json`, `command-allowlist.json`, `browser-engine-key` | connection tokens, allowed commands | no |
| `providers/`, `proxy/secret`, `caddy/`, `workspace-credentials.json`, `external-runtimes.json` | engine sign-ins, TLS state | no |
| `workspaces/**/.openmausbot-secrets/` | secrets given to a bot | no |
| `email.json.enc` **and** `email-key` | mailbox passwords and the key that opens them | **yes (see below)** |
| `phone-relay-key.json` | the server's private key for the phone relay | **yes (see below)** |
| `sqlserver-connections.json`, `.migrated` | database passwords from before the Vault | **yes (see below)** |

### Content

All carried by the in-app backup. All may hold patient or business data.

`bots.json`, `groups.json`, `bots/`, `workspaces/`, `task-workspaces/`, `attachments/`, `checkpoints/`, `events/`,
`native/`, `knowledge-base/`, `knowledge-vectors.json`, `data-room/`, `documents/`, `app-docs/`, `meetings/`,
`memory-journal/`, `people/`, `skills*/`, `imported-skills/`, `skill-state/`, `org-library/presets.json`,
`decisions*`, `usage/`, `admin-activity/`, `audit/ai-outbound.jsonl`, `logs/`, `routines.json`, `webhooks.json`,
`bot-api.json`, `app-triggers.json`, `calendar-calls.json`, `published-pages.json`, `team-*.json`,
`data-protection.json`, `brand.json`, `vm-home*/`, `ssh/` (contents of `ssh/` not checked).

Also left out of the in-app backup because they are rebuilt or belong to this machine: `browser/`,
`agent-browser-profiles/`, `tools/`, `cache/`, `evidence/`, `engine-homes/`, `people-connections/`, `environment-id`,
`data-format.json`, `agent-platform-node.json`.

## Outside the data folder

| Store | Needed for recovery | Notes |
|---|---|---|
| Compose volume `milvus` (or `OMB_MILVUS_URL`) | no, if you accept re-embedding | not in the installer's backup command. Rebuild not tested |
| Compose volumes `caddy_data`, `caddy_config` | optional | certificates are issued again |
| `.env` beside the Compose file | **yes** | holds secrets |
| `/etc/clinicle-intelligence/data-protection.json` | **yes**, if present | administrator's policy |
| Engine sign-ins, browser state, external workspaces (direct installs) | yes, if used | see `devops/docs/agent-app/deploy-vps.md` |
| Customer SQL Server | not ours | external, read-only |

## Backup and restore

Use the commands in `devops/docs/agent-app/deploy-vps.md`, "Back up": stop the project, archive the whole volume or
folder (and `.env`), start it again. Keep the archive `600`: it holds every chat, key and session. Restore into an empty
folder or volume, never over a newer one, with the same or a newer server version.

After a restore, check: the server starts; an existing account signs in; the people list and bots are as before; every
database answers `PRAGMA integrity_check` with `ok`.

## Rehearsal record

2026-11-30, macOS, a throwaway server with demo accounts, no real data:

1. Seeded 5 demo accounts, started the server, signed in as owner, added one account and one bot, stopped it.
2. Archived the folder with `tar`, moved the original aside, restored into an empty folder at the same path.
3. 49 entries identical by hash and mode; all 5 databases passed `integrity_check`.
4. The restored server accepted the same password and the earlier session, with the same accounts and bots.

**Not rehearsed:** the Docker volume commands, the installer layout, Linux, Milvus, a restore to a different path or a
newer version, and any real install.

## Found while writing this: the in-app backup carries some secrets

The backup's own notes say saved credentials are not transferred. Made from a throwaway folder with dummy files and
opened in another, it carried `email.json.enc` with `email-key`, `phone-relay-key.json`, `sqlserver-connections.json`
and `sqlserver-connections.json.migrated`. Provider keys in `config.json` were not carried. The archive is encrypted
with the backup password, so anyone who has both can read the mailbox passwords and the relay key. The team export's
file list also names all of these except the `.migrated` file (`be/ai/server/workspace-backup-team-files.ts`); that
path was read, not run.

Until this is fixed, treat every exported backup as holding credentials.
