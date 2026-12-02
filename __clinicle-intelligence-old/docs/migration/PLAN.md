# Migration plan: slices

This is the slice list in order, with what each slice depends on. The approved plan is [python-backend-migration-analysis.md](../../devops/docs/system_docs/python-backend-migration-analysis.md); its [section 8](../../devops/docs/system_docs/python-backend-migration-analysis.md#8-phased-migration-roadmap) has the acceptance criteria. Current state of each slice is in STATUS.md.

Last updated: 2026-11-29

Rules for every slice (plan section 8): one branch per slice; characterisation tests against TypeScript first; Python second; differential tests green before any traffic; a flag-gated rollout; the TypeScript handler stays until two releases after the slice reaches 100%.

## Slices

| Slice | Scope (one line) | Plan section |
|---|---|---|
| 0 | Foundations: FastAPI skeleton, `jscompat`, signed principal, child process, forwarding with an empty allow-list, contract harness, CI job | [Slice 0](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-0-foundations-no-user-visible-change) |
| 1 | Tracer bullet: `GET /api/announcements` served by Python | [Slice 1](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-1-tracer-bullet-get-apiannouncements) |
| 2a | Decision log and admin activity reports (JSON and CSV), plus the host socket | [Slice 2](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-2-read-only-reports) |
| 2b | Usage report and CSV, plus the flush handshake and usage facts | [Slice 2b](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-2b-status-merged-pr-4-in-ahmad-zaid-abudalhoumclinicle-intelligence-pr49-09c3b2a1) |
| 2c | Usage traces (`/api/usage/traces[/:id]`) | [Slice 2c](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-2c-status-merged-pr-5-in-ahmad-zaid-abudalhoumclinicle-intelligence-pr49-407cc97b) |
| 3a | Shadow mechanism; de-identification and redaction checked in shadow | [Slice 3](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-3-shadow-libraries-no-traffic) |
| 3b | Chief-router decisions and prompts checked in shadow | [Slice 3b](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-3b-status-merged-pr-7-review-fixes-pr-8) |
| 3c-1 | Knowledge Base chunking (`chunk`: files and PDFs), in shadow | [Slice 3c-1](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-3c-1-status-merged-pr-9-in-main-by-pr-17), [spec](specs/slice-3c1-kb-chunking.md) |
| 3c-2 | Knowledge Base ranking in shadow (`rank`): briefs and Data Room search (3c-2a), the answer's retrieval stage with model and embedding results recorded (3c-2b) | [Slice 3c-2](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-3c-2-status-merged-pr-11-in-main-by-pr-17), [specs](specs/slice-3c2-kb-ranking.md), [3c-2b](specs/slice-3c2b-answer-trace.md) |
| 3d-1 | Time zones (Node-written zone rules) and local-time routine schedules, due dates (`schedule`, `due`), in shadow | [Slice 3d-1](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-3d-1-status-merged-pr-12-in-main-by-pr-17), [spec](specs/slice-3d-schedules.md) |
| 3d-2 | Cron: a line-for-line port of croner 10.0.1, in shadow | [Slice 3d-2](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-3d-2-status-merged-pr-15-in-main-by-pr-17), [spec](specs/slice-3d-schedules.md) |
| 4 | Knowledge Base subsystem in steps (a) read routes, (b1) Ask in shadow, (b2) Ask through a Node bridge (4b2a the Node side, 4b2b the `knowledge-ask` group), (c) the writer (4c1, 4c2), (d) embeddings and Milvus (4d1, 4d2) ([spec](specs/slice-4-knowledge-base.md)): routes, `knowledge-base/*.json`, PDFs and Milvus move to Python; engine calls go through Node | [Slice 4](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-4-knowledge-base-subsystem); status: [4a](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-4a-status-merged-pr-13-in-main-by-pr-17), [4b1](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-4b1-status-merged-pr-14-in-main-by-pr-17), [4b2a](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-4b2a-status-merged-pr-16-in-main-by-pr-17); specs: [4b2](specs/slice-4b2-ask-bridge.md), [4c](specs/slice-4c-knowledge-write.md), [4d](specs/slice-4d-embeddings-milvus.md) |
| 5 | Agent platform, semantic layer and Live SQL: `agent-platform.db` moves; LangGraph port; SQL guard port | [Slice 5](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-5-agent-platform-semantic-layer-and-live-sql), [spec](specs/slice-5-agent-platform.md) |
| 6 | Data protection policy and audit writer: one writer for the hash chain (DECISIONS 31: the audit chain stays in Node) | [Slice 6](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-6-data-protection-policy-and-audit-writer), [spec](specs/slice-6-data-protection-audit.md) |
| 7 | Automation: routines, webhooks, app triggers, waits and the 8800 listener (DECISIONS 31: the 8800 listener stays in Node; `routines.json` moves in Slice 10) | [Slice 7](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-7-automation-routines-webhooks-app-triggers-waits), [spec](specs/slice-7-automation.md) |
| 8 | Identity, people and auth; Python becomes the front door (Phase B) | [Slice 8](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-8-identity-people-and-auth-then-the-phase-b-inversion) |
| 9 | Registry, messages and threads, then event bus and SSE | [Slice 9](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-9-registry-messages-and-threads-then-event-bus-and-sse) |
| 10 | Turn runtime, prompts and approvals in Python over the Node host runtime | [Slice 10](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-10-turn-runtime-prompts-and-approvals-python-over-the-node-host-runtime) |

Not planned for Python: engine drivers, spawned proxies, device code, `meetbot`, `jsx-compile`, companion, relay, connector, Cloudflare Workers ([plan](../../devops/docs/system_docs/python-backend-migration-analysis.md#not-planned-for-python-r)).

## Dependency graph

```mermaid
flowchart TD
  S0[0 Foundations] --> S1[1 Announcements]
  S0 --> S2a[2a Decisions and admin activity]
  S1 --> S2a
  S2a --> S2b[2b Usage]
  S2b --> S2c[2c Traces]
  S2a --> S3a[3a Shadow mechanism, deidentify, redact]
  S3a --> S3b[3b Chief router]
  S3a --> S3c1[3c-1 KB chunking]
  S3b -->|privacy and CJK ports| S3c1
  S3c1 -->|table helpers| S3c2a[3c-2a KB ranking: briefs, search]
  S3c2a --> S3c2b[3c-2b KB answer retrieval trace]
  S3a --> S3d1[3d-1 Zones and local schedules]
  S3d1 --> S3d2[3d-2 Cron]
  S3c2b --> S4[4 Knowledge Base]
  S4 --> S5[5 Agent platform and Live SQL]
  S5 --> S6[6 Data protection and audit writer]
  S6 --> S7[7 Automation]
  S3d2 --> S7
  S2c --> S8
  S7 --> S8[8 Identity and front-door inversion]
  S8 -->|0-7 stable for one release| S9[9 Registry, messages, events]
  S9 --> S10[10 Turn runtime]
```

What is stated in the plan and what is inferred here:

- Stated in the plan: 3a is the shadow mechanism that 3b, 3c and 3d use; Slice 8 runs only after Slices 0-7 have been stable for at least one release; 9 comes after 8, 10 after 9 (section 8 order).
- Since 2026-11-27 the stable-release wait (above, and the label in the graph) no longer applies: the owner dropped it (DECISIONS 113; [CONTINUE.md](CONTINUE.md), row "8 to 10"). The order 8, 9, 10 stays.
- Since 2026-11-28 **Slices 8 to 10 and 5g are paused** by the owner (DECISIONS 119). The fix-all batches of 2026-11-28 and 29 are not slices: they fix open bugs and turn nothing on ([CONTINUE.md](CONTINUE.md#the-fix-all-batches-2026-11-28-and-29)).
- Stated in the Slice 3b status: 3b ported the token, privacy and CJK helpers that 3c reuses, so 3c depends on 3b.
- Slice 4 depends on 3c (the Knowledge Base ranking it moves is shadowed first). The plan's module dependency order is in [section 5.2](../../devops/docs/system_docs/python-backend-migration-analysis.md#52-dependency-order-simplified).
- The edges 2a to 2b to 2c follow the plan's "Slice 2 plan of work". The edges from 3d and 2c to later slices, and 4 to 5 to 6 to 7, follow the plan's numbering and the section 5.2 order, not an explicit dependency statement. Treat them as ordering, not hard blockers. The plan's go/no-go criteria are in [section 9](../../devops/docs/system_docs/python-backend-migration-analysis.md#9-production-cutover-and-rollback).
