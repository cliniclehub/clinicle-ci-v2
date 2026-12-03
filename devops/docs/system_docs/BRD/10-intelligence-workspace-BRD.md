# Intelligence Workspace — Business Requirements Document

Status: full feature-parity migration in progress (Python FastAPI + Next.js only)  
Last updated: 2026-12-03  
Design: [`10-intelligence-workspace-SDD.md`](../SDD/10-intelligence-workspace-SDD.md)  
UI system tests: [`10-intelligence-workspace-ST-UI.md`](../ST-UI/10-intelligence-workspace-ST-UI.md)  
API system tests: [`knowledge_base-ST-API.md`](../ST-API/knowledge_base-ST-API.md), [`intelligence-ST-API.md`](../ST-API/intelligence-ST-API.md)  
Parity matrix: [`.cursor/plans/intelligence-parity-matrix.md`](../../../../.cursor/plans/intelligence-parity-matrix.md)

## Purpose

Clinicle Intelligence on the two-process platform with **full functional parity** to the legacy desktop/Node product behavior:

- FastAPI (Python) owns PostgreSQL, tenant auth, **and** the agent runtime (turns, tools, streaming, approvals, workflows).
- Next.js owns all product UI (information architecture ported from the legacy desktop app).
- Legacy `__clinicle-intelligence-old` Node AI server and Vite desktop are **reference only** — not shipped.

## Scope

### In scope

- Agent configuration at Bot Settings depth (identity, soul, model, approvals, access/tools, skills, memory, knowledge, routines, voice, visibility)
- Python agent turn runtime with SSE streaming, tool dispatch, approval cards
- Knowledge bases, documents, search, ask-with-citations
- Data-protection policy, de-identification, audit, preview
- Automation schedules + runs; workflows with Python execution
- Insights analytics, usage, traces, alerts
- Conversations (agent/KB binding, streaming); group/room chat
- Memory, teams/members, org graph, meetings, task board, review queue, pending edits, worktrees
- Bot Builder and intelligence app settings (providers, desktops/browser, vault, roles surfaces as applicable)
- Computer/browser automation and MCP/connectors as Python services
- Channels / companion endpoints as FastAPI + Next surfaces (staff `/companion` + hosted device setup `/companion/setup`)
- Hosted `/system` health/status

### Out of scope (non-goals)

- Shipping or depending on the legacy Node AI server or Vite/Electron shells in production
- Full local OS computer-use (Electron + cua-driver); hosted mode provides session control + evidence only
- PHI-certified de-identification (best-effort remains until separately certified)
- Bit-for-bit copy of Vite styling (shadcn/Next with field/IA parity)

## Actors

- Organization owners and admins (full `org.*` catalog)
- Custom org roles granted specific intelligence permissions

## Business rules

1. Tenant isolation by `organization_id` on every intelligence table.
2. Secrets for hosted models stay server-side (`INTELLIGENCE_MODEL_*` / `OPENAI_API_KEY`).
3. Data-protection audit rows never store content.
4. `super_admin` remains platform-only; org features use `org.*` permissions.
5. Ask/chat use stub provider when no API key is configured.
6. Agent runtime executes only inside FastAPI (Python) — no Node sidecar.

## User stories

### INT-01 — Authenticated user can open intelligence workspace pages
### INT-02 — Pages call only Python FastAPI APIs
### INT-03 — KB read/search/ask
### INT-04 — KB write
### INT-05 — Tenant isolation
### INT-06 — Data-protection policy + audit + preview
### INT-07 — Agents full settings CRUD (Python runtime, no CLI spawn)
### INT-08 — Automation schedules + cron runs + runs UI
### INT-09 — Insights analytics/alerts/traces
### INT-10 — Conversations with streaming + agent/KB binding
### INT-10b — Multi-agent rooms (participants, turn routing/queue), pins/find, rich chat UX
### INT-11 — Collaboration surfaces at product depth (memory, teams, graph, meetings, tasks, review, edits, worktrees)
### INT-12 — Python turn engine (tools, approvals, SSE)
### INT-13 — Bot Builder + intelligence settings
### INT-14 — Computer/browser/MCP/channels (Slack/webhook outbound via vault secret refs)

## Analytics impact

Usage events and traces are written for ask/conversation/runtime paths and exposed under `/insights`.

## Business sign-off boundary

Parity is complete when the living matrix marks each domain `done` against the legacy inventory, with ST-UI/ST-API coverage for critical paths.
