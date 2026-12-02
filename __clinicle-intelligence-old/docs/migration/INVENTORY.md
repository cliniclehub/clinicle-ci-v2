# Backend inventory and migration state

This is a short version of the plan's backend inventory, with one extra column: how far each part has moved. The counts and file names come from the plan ([section 2](../../devops/docs/system_docs/python-backend-migration-analysis.md#2-backend-inventory), [section 3](../../devops/docs/system_docs/python-backend-migration-analysis.md#3-ai-functionality-inventory), [section 5.1](../../devops/docs/system_docs/python-backend-migration-analysis.md#51-module-inventory)). Read the plan for evidence and detail.

Last updated: 2026-11-25

Migration states: **not started**, **shadowed** (Python recomputes, Node answers), **served by Python** (behind an `OMB_PYTHON_ROUTES` group, off by default), **not planned for Python**. Every slice named in a row is merged in `main` (STATUS.md).

## Size of the system (plan section 0, section 2)

| Fact | Value | Plan label |
|---|---|---|
| Server code | about 282k lines of TypeScript, 1,488 files under `be/ai/server` | verified |
| HTTP endpoints | estimate 600 +/- 100 method and path pairs on port 8799; also 8800 (webhooks, Bot API) | verified / inferred |
| Other surfaces | 1 SSE stream (`/api/events`), 4 WebSocket paths, about 35 `/api/internal/*` routes | verified |
| Engine drivers | 29, most spawn agent CLIs | verified |
| Data folder | 6 SQLite DBs plus JSON and NDJSON files, one owner at a time (lease) | verified |
| Tests | 1,681 server test files, about 18,900 cases; about 85% of cases white-box | verified / inferred |

## Module inventory (plan section 5.1)

C = complexity, R = risk (L, M, H, X = extreme). "Python target" is the plan's proposed package; the code uses different names where noted.

| # | Module | State touched | C / R | Migration state |
|---|---|---|---|---|
| 1 | Announcements, update check, model manifest | cache file | L / L | **Served by Python**: `/api/announcements` (Slice 1, group `announcements`). Update check and model manifest: not started |
| 2 | Usage, decisions and admin-activity reports | append-only JSONL (read) | M / L | **Served by Python**: `/api/decisions[.csv]`, `/api/admin-activity[.csv]` (group `records`, 2a); `/api/usage[.csv]` (`usage`, 2b); `/api/usage/traces[/:id]` (`traces`, 2c) |
| 3 | Data protection (`data-protection/*`) | policy files, `audit/ai-outbound.jsonl` | M / X | **Shadowed**: `deidentify` and `redact` (3a). Policy, guard, destination and audit writer: not started (Slice 6, [spec](specs/slice-6-data-protection-audit.md)) |
| 4 | Knowledge Base | `knowledge-base/*.json`, PDFs, Milvus | H / H | **Served in part**: the read routes (`knowledge-read`, 4a; Node stays the writer). **Shadowed**: chunking (`chunk`, 3c-1), ranking and retrieval (`rank`, 3c-2), the whole answer (`answer`, 4b1). The Node side of the Ask bridge is merged (4b2a, not reachable). Serving Ask ([4b2](specs/slice-4b2-ask-bridge.md)), the writer ([4c](specs/slice-4c-knowledge-write.md)), PDFs, embeddings and Milvus ([4d](specs/slice-4d-embeddings-milvus.md)) are the rest of Slice 4 |
| 5 | Agent platform, semantic, analytics, Live SQL | `agent-platform.db`, Milvus | X / H | Not started (Slice 5, [spec](specs/slice-5-agent-platform.md)) |
| 6 | Data engine, DuckDB | `bots/*/data.duckdb` | H / H | Not started (no slice assigned beyond Slice 5 context) |
| 7 | Routines, webhooks, app triggers, waits | `routines.json` etc. | H / H | **Shadowed in part**: schedules and due dates (`schedule`, `due`, 3d-1), cron (3d-2: a port of croner 10.0.1); the rest is Slice 7 ([spec](specs/slice-7-automation.md)) |
| 8 | People, roles, visibility | `people.db`, `team-roles.json` | H / X | Not started (Slice 8). Node answers visibility questions for Python over the host socket |
| 9 | Auth and sessions | `sessions.json` | H / X | Not started (Slice 8). Node keeps auth for every forwarded route |
| 10 | Bot, room and config registry | `bots.json`, `groups.json`, `config.json` | H / H | Not started (Slice 9) |
| 11 | Messages, threads, search | `messages.db` | X / X | Not started (Slice 9). `cjk-search` bigrams ported as `core/cjk.py`, used only by 3b's router and 3c-2's ranking |
| 12 | Event bus and SSE | `events/*.ndjson` | H / X | Not started (Slice 9) |
| 13 | Turn runtime, prompts, approvals | many | X / X | Not started (Slice 10) |
| 14 | Delegation and coordination (`runtime/*`, `burst/*`, `chief-router/*`, `decider/*`) | `runtime.db`, `bursts.db` | X / H | **Shadowed in part**: `chief-router/router.ts` scoring and decisions (3b); `passages.ts`'s `passagesForBrief` (`rank`, 3c-2). `chief-routing.ts`, `candidates.ts` and the rest: not started |
| 15 | Engine drivers and registry | `native/*.ndjson`, engine homes | X / H | **Not planned for Python** (Node host runtime) |
| 16 | Agent tools, MCP and proxies | none | H / H | MCP server in Python is not started; the **proxies are not planned for Python** |
| 17 | Devices: browser, computer use, phones, viewers | evidence files | X / M | **Not planned for Python** (Node host runtime) |
| 18 | Integrations: email, TTS, image, Composio, Postiz, Data Room | per-feature JSON | M / M | Not started (no slice assigned) |
| 19 | Secrets and vault | `*.enc`, key files | M / X | Not started (no slice assigned). Held secrets never leave Node |
| 20 | Backup, restore, data format, lease | whole folder | H / X | Not started (no slice assigned) |
| 21 | Cloud, Team and hosted modes, enterprise | cloud JSON files | H / H | Not started. Licence question Q7 is open |
| 22 | Static SPA serving | none | L / M | Not started (no slice assigned) |

Modules 6, 18, 19, 20, 21 and 22 appear in plan section 5.1 but are not mentioned in any Slice 0-10 entry in section 8. That is a gap in the plan (see STATUS.md, open notes).

## Cross-cutting parts (plan section 2)

| Part | Where | Migration state |
|---|---|---|
| HTTP routing, about 66 factories, about 110 inline guards (`index.ts`) | Node | Front door stays Node until Slice 8 |
| Auth, scopes, loopback trust, CSRF (`request-auth.ts`) | Node | Not started (Slice 8). Python verifies a signed principal only |
| SQLite stores (6) | Node | Python opens none of them. Its one write is `announcements-py.json` |
| DuckDB, SQL Server, Milvus clients | Node | Not started (Slices 4 and 5) |
| Scheduler, due timer, webhooks | Node | Not started (Slice 7) |
| Companion, relay, connector, Cloudflare Workers | Node, workerd | Not planned for Python |
| Meetings (`meetbot`), `jsx-compile`, chart rendering | Node | Not planned for Python (charts: keep as Node helper or evaluate) |
| Payments | none in this repo (external Cloud Admin) | Out of scope, Q11 to confirm |

## Where Python will change behaviour unless handled (plan section 3.1)

The plan lists ten risks. Ones already handled in code:

| Risk | Handled by |
|---|---|
| Regex semantics (`\d`, `\w`, `\b`, `$`, `\p{..}`) | `core/jsregex.py` and `core/jsunicode.py` (3a) |
| UTF-16 string length | `js_len`, `js_slice` in `core/jscompat.py` |
| JSON bytes | `js_json_dumps` in `core/jscompat.py` |
| `Math.round`, ISO time | `js_round`, `iso_ms` in `core/jscompat.py` |
| `Math.log` rounding | `core/jsmath.py` with handshake calibration (3b) |
| Sort order | `core/jssort.py` (V8 TimSort) |

Not yet handled because no slice reaches them: async event ordering, timeouts (`Promise.race`), stream line limits, Float32 vectors, `localeCompare` sorting, SQLite FTS5 and JSON1 assertion, scrypt `maxmem`.
