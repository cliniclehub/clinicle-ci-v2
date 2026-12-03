# Intelligence Workspace — UI System Test Plan

Status: active (parity migration)  
Last updated: 2026-12-03  
Business requirements: [`10-intelligence-workspace-BRD.md`](../BRD/10-intelligence-workspace-BRD.md)  
Design: [`10-intelligence-workspace-SDD.md`](../SDD/10-intelligence-workspace-SDD.md)

## Requirement traceability

| BRD ID | UI cases | API evidence |
|---|---|---|
| INT-01 | INT-ST-001 | — |
| INT-03 / INT-04 / ask | INT-ST-002 | [`knowledge_base-ST-API.md`](../ST-API/knowledge_base-ST-API.md) |
| INT-06 | INT-ST-003 | [`intelligence-ST-API.md`](../ST-API/intelligence-ST-API.md) |
| INT-07 | INT-ST-005 | [`intelligence-ST-API.md`](../ST-API/intelligence-ST-API.md) |
| INT-08…INT-11 | INT-ST-004 | [`intelligence-ST-API.md`](../ST-API/intelligence-ST-API.md) |
| INT-12 | INT-ST-006 | runtime turns |
| INT-13 / INT-14 | INT-ST-007 | bot-builder / computer / settings |

### INT-ST-001 — Open intelligence workspace pages

- Priority: Medium
- Steps: open `/chat`, `/agents`, `/scheduled`, `/analytics`, `/system`, `/bot-builder`, `/computer`
- Expected: pages load data via server actions (no placeholder-only copy)

### INT-ST-002 — Knowledge base list, document, search, ask

- Priority: High
- Preconditions: org_admin; migrations applied; permissions synced
- Steps: create KB → add document (incl. PDF/extracted) → search with hybrid mode → Ask → optional Data Room sync
- Expected: answer + citations; unauthorized redirected

### INT-ST-003 — Data protection settings + preview

- Open `/data-protection`, update KB/conversations/**speech** allowances, toggle refuse-unmasked, set approved instances, edit **PHI matrix** + **admin overlay**, run de-id preview, confirm audit list loads

### INT-ST-004 — Collaboration and automation records

- Create/edit/delete on `/scheduled` (cron fields + **Run now** + action types `agent_turn`/`workflow_run`/`record_run`), `/alerts` (**Evaluate now** + firings), `/analytics` (grouped usage + traces), `/memory` (tree + team kind + tidy), `/task-board` (**DnD reorder**), `/review-queue` (approve/reject + **Sync approvals**), `/pending-edits` (**Apply** executes typed targets), `/worktrees` (hosted checkpoint/archive; no git), `/meetings` (join/transcribe/live cards), `/teams` (add/remove members), `/org-graph` (canvas + **Apply auth**), `/skills` (builtins + URL import + review flags)

### INT-ST-005 — Agent settings depth

- Create agent on `/agents` → open `/agents/{id}`
- Edit identity, soul, model, approval, browser, **embedded Memory/Knowledge/Data Room/Voice**, visibility
- Save and reload; values persist; Data Room Sync / Memory Tidy / KB Search work from settings

### INT-ST-006 — Chat with agent + KB binding

- New chat with agent + KB selected
- Send message; assistant reply appears (markdown rendered); citations shown when KB linked
- Manual-only agent yields approval-gated message
- Pin a message; toggle Pins filter; Find in chat returns matches

### INT-ST-006b — Multi-agent room + channel outbound

- New room with ≥2 agents and routing mode
- Send `@AgentName …`; only that agent replies; queue strip updates for multi-responder turns
- Optional “Deliver … Slack/channel hook” checkbox when a hook is linked

### INT-ST-007 — Bot builder, settings, computer

- `/bot-builder` typed engines (prefer these over Legacy artifacts):
  - Bots: Configure an agent → toggle capabilities, Save draft, Validate (issues listed), Publish; versions list with Restore; policy-`review` capabilities show "Admin publishes"
  - SQL: create connector (vault credential ref only), create mapping set with columns + optional row filter, approve/retire as org admin
  - Catalog: create snapshot from pasted objects → pending proposals → accept into new or existing mapping set
  - Meaning: create metric/entity/term/value definition bound to an approved mapping set; approve/retire
  - Tools: register follow-up / public webhook tool; private hosts rejected
  - Teams / runs / audit: lists load from engine APIs
  - Templates + Policy: org admin save capability modes (revision concurrency)
  - Legacy artifacts tab still creates free-form JSON blocks
- `/intelligence-settings`: add provider + vault secret reference + engine; set bot defaults (approval mode, limits), a desktop profile (allowed domains, viewport, headless, record steps, max actions) and usage hooks; Save; reload and values persist. No JSON textareas; Transfer tab exports a document without secret values.
- `/companion`: Pair a device → one-time code dialog; device appears `pending`; re-pair/revoke/remove
- `/companion/setup` (public): enter pairing code (+ optional name/platform) → success or failure; staff page links here
- `/computer`: create browser/computer session; Start/Stop; select session → live status (engine, feature flag, URL, steps remaining) and evidence artifact list refresh

### INT-ST-008 — Browser feature flag gating (manual / staging)

- Priority: High when enabling Playwright
- Preconditions: Chromium installed; Desktops enabled with allow-listed profile; `INTELLIGENCE_BROWSER_ENABLED=true`
- Steps: Start a browser session with flag off → expect clear error; enable flag + profile → Start succeeds (or unavailable if Chromium missing); navigate/screenshot via agent tools only when agent browser is enabled
- Expected: private hosts blocked unless `INTELLIGENCE_BROWSER_ALLOW_PRIVATE`; action budget enforced

### P7/P9/P10 live-run notes

- Cases INT-ST-006b / INT-ST-007 / INT-ST-008 need local Postgres with migrations through `013_ui_domain_depth.sql` **and** `050_ui_domain_parity_depth.sql`, FE+BE running, and an org-admin session.
- If Docker Desktop is down or ST credentials are unset, skip live ST and rely on offline unit suites + this inventory; do not record a green live ST result.
- Electron-only leftovers (do not fake done): live meetbot guest join, local git worktree harness, ConeShare binary fetch.
- Semantic KB search: with `INTELLIGENCE_VECTORS=1` + Milvus + embedding API, search `mode=semantic` uses vectors; otherwise hybrid fallback (still report mode=semantic).
