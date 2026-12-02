# Orchestration and backend architecture: V1 vs V2

Agent 2 of the V1/V2 audit. Baselines: V2 `origin/main` `7a6c8fa` (this worktree HEAD `8d6acb6`), V1 `v1/main` `2997021`. Every `path:line` below is against those commits; V1 paths were read with `git show v1/main:<path>`.

Scope note. V1's durable workflow engine (`be/ai/server/agent-platform/{workflows,actions,runtime-tools,authorization,...}.ts`) is being ported by a peer session as-is under `be/ai/server/agent-platform/` for governed bots only. This document therefore treats that engine as "arriving", and asks what V2's **native** Chief/coordination path (`be/ai/server/runtime/`, `runtime-coordinator.ts`, `coordinator.ts`, the `coordinate_bots` handler in `index.ts`) should gain from V1. Section 3 is the concrete design for the one thing V1 does well exactly where V2 is weak: deterministic routing on small local models.

---

## 0. The two systems in one paragraph each

**V2.** One job runtime: an `Assignment` tree in `runtime.db` (`runtime/types.ts:80-164`), one lifecycle `queued → running → waiting → resume → terminal` with `needs_input` parks (`types.ts:50-58`), one wake lane (`inbox`, `types.ts:199-208`), one envelope the harness writes from stored data (`runtime/envelope.ts:124-142`), and a `TurnRunner` port the host implements (`types.ts:306-331`, host side `index.ts:3956-4148`). The Chief of Staff is an ordinary bot whose system prompt (`chief-of-staff.ts:284-347`) tells its **model** to call `coordinate_bots`; every hand-off is the model's decision. Nothing in V2 routes a person's question to a specialist without the model, except the room responder decider (`decider/room-routing.ts:83-104`), which picks *who answers in a room*, not what the Chief delegates.

**V1.** Two orchestration systems side by side. (1) The governed agent platform: an orchestrator model plans a DAG with `start_workflow` (`agent-platform/runtime-tools.ts:50`), the engine executes **capabilities, not models** (`workflows.ts:146-183`, `remaining-work.md:20-25`), stores structured findings, gates side effects behind approvals with idempotency receipts (`actions.ts:110-173`), and resumes after restart (`workflows.ts:365-377`). (2) The per-person orchestrator chat: a deterministic router (`knowledge-base/router.ts:318-339`) that shortlists specialists by BM25 over their documents plus IDF-weighted name/description overlap, asks a small JSON classifier with one retry, splits compound questions, detects near-ties before the model, and answers from the chosen specialist's library (`routes/orchestrator-chat.ts:291-367`). V1's own copy of the V2 runtime module exists (`be/ai/server/runtime/` at `v1/main`, one commit `c9eab73`) but is the pre-PR-#27 version.

---

## 1. Topic by topic

Each row: V1 evidence, V2 evidence, verdict for the native V2 path.

### 1.1 Agent/worker creation

| | V1 | V2 |
|---|---|---|
| Who creates workers | Admin publishes a bot configuration (`agent-platform/registry.ts`, `README.md:25-50`); orchestrators list delegates (`authorization.ts:74-83`, scope `accessible` or `listed`). | Chief creates bots itself with `create_bot` / `propose_team_setup` (`chief-of-staff.ts:21`, `:341`); PR #13 puts the main Chief in charge of a department a bot joins. |
| Per-turn worker instance | No worker process: a step is a capability call (`platform.ts:88-130`). | A teammate's turn is an engine run in its own thread (`runtime-coordinator.ts:617-650` → `host.run`, `index.ts:7563`). |

Verdict: V2's model-per-worker is the richer design and the one the Chief path needs; V1's "steps run capabilities" is the reason no real model ever drove V1's orchestrator (`remaining-work.md:35-36`).

### 1.2 Roles and responsibilities

| | V1 | V2 |
|---|---|---|
| Orchestrator role | `botType: "orchestrator"`, one per person (`roster.ts:104-134`), routes only to bots with `rag.enabled` (`authorization.ts:78-82`). | `chiefOfStaff` flag + `managedSections`; authority follows departments and Team Cloud ownership (`peer-roster.ts:28-87`); `chiefLevel()` grants Chief powers (`chief-level.ts:17-25`). |
| Specialist role | Published capability config; `stepAllowed` per step kind (`workflows.ts:61-68`). | Any bot; reach is "every bot reaches every other visible bot" (`peer-roster.ts:124-128`), authority never widens with reach. |
| Where the role lives | Data (`BotCapabilityConfig`, `architecture.md:70-92`). | Prompt text (`chief-of-staff.ts:312-314` delegation paragraph; `peer-roster.ts:318-334`). |

Verdict: V2's roster/authority model is sound; its weakness is that *delegation behaviour* is only prompt text, which small models ignore (PR #27 "Chief routing of plain questions was right in 3 of 6 on the local model"; the 2026-11-18 live test; V1 PR #39 "the Chief of Staff on Qwen3 4B doesn't call … agents_coordinate_bots").

### 1.3 Task execution and delegation

| | V1 | V2 |
|---|---|---|
| Delegation primitive | `start_workflow` steps (`runtime-tools.ts:235-243`) + `coordinate_bots` gated by `delegationRefusal` (`platform.ts:150-166`, V1 `index.ts:13879`). | `coordinate_bots` (`drivers/agents-catalog.ts:239-255`) → `/api/internal/coordinate-bots` (`index.ts:14084-14101`) → `coordinateBots` closure (`index.ts:13891-14034`) → `coordinator.enqueue` (`runtime-coordinator.ts:235-287`) → `Runtime.admit` (`runtime/runtime.ts:185-283`). |
| Modes | Step kinds `knowledge_search`, `sql_query`, `memory_recall`, `task_history`, `prepare_action` (`shared/agent-platform.ts`, `workflows.ts:61-68`). | `work` / `consult` / `notify` with `reply: resume | poll | none` (`types.ts:45-48`), `done_when`, `answers`, `thread: standing|new|<id>`. |
| What a worker gets | `StepContext` with principal, grants, input (`workflows.ts:24-31`). | A harness-written envelope with origin, level, how to ask, and the brief (`envelope.ts:124-142`). |

Verdict: V2 is strictly more capable for free-form work; V1's typed step kinds are what the governed port brings back for data access.

### 1.4 Workflow planning

| | V1 | V2 |
|---|---|---|
| Shape | DAG: `steps[].depends_on`, cycle check (`workflows.ts:285-296`), dependents skipped when a dependency fails (`:194-201`), ready set = all deps completed (`:202-203`). | Fan-out tree: 1–4 `bot_ids` per call, `fanOut` key counts once against budget (`runtime.ts:222`); depth ≤ 4; and **goal runs**: lead decides `next` + `instruction` each turn via `goal_decide` (`group-goal-run.ts:386-532`, max 13 turns `:7`, repeated assignment ×3 → blocked `:473-479`). |
| Sequential dependency | Declared. | Implicit: hand out, end turn, get resumed with results, hand out the next (`runtime.ts:350-363`, `552-564`). |

Verdict: V2 has no sibling dependencies; sequencing costs one Chief model turn per stage. For the native path this is acceptable (the governed port carries the DAG). REJECT porting the DAG into the runtime.

### 1.5 Parallel and sequential operations

| | V1 | V2 |
|---|---|---|
| Parallelism | `ready.slice(0, 3)` per pump iteration, `Promise.all` (`workflows.ts:214`): head-of-line blocking, the batch waits for its slowest step. | Every queued assignment dispatches when its thread is free and the host has a slot (`runtime.ts:367-404`); same-conversation turns never overlap (`:381-382`); same-room speakers take turns (`:385`); room lanes run members in parallel threads (`index.ts:13963`, `roomJobs.openLane`). |

Verdict: V2 better. V1's fixed 3 and batch-wait are a limitation to fix in the port, not to copy.

### 1.6 Task dependencies

Covered in 1.4. One V2-specific rule worth keeping in mind: a child addressed to the parent's own thread waits until the parent's turn ends (`scenarios.test.ts` S21), and the owed resume turn is never refused for budget (`runtime.ts:386-393`, S12).

### 1.7 Shared workflow state

| | V1 | V2 |
|---|---|---|
| Store | `task_findings`: producer, type, structured `result_json`, `evidence_json`, classification, `consumers_json`, 7-day TTL (`workflows.ts:122-131`, `333-347`); read through `findings_read` with consumer and space checks (`:317-331`). | `Assignment.result` (text, 12 000 chars, `runtime.ts:39`) + `evidence` (`TurnEvidence`, `types.ts:168-180`, computed by the host from activity rows `turn-outcome.ts:115-125`); delivered to the requester as a report in its resume turn (`envelope.ts:173-185`, `234-245`); `inbox` rows for `poll` requesters. |
| Sibling visibility | A dependent step's bot is a consumer of the finding it depends on. | Siblings never see each other's results; only the parent does. |

Verdict: V2's evidence is better provenance (harness-observed, never model text); V1's findings are better machine-readable sharing. See gap 4 in section 4.

### 1.8 Agent-to-agent communication

| | V1 | V2 |
|---|---|---|
| Channels | None between specialists; orchestrator↔specialist only through findings. Legacy `coordinate_bots` gated by delegation lists. | `coordinate_bots` work/consult/notify; `answers` to a parked question; `post_to_thread` (`index.ts:14102`); steer into a running turn (`questionRouting.relay`, `index.ts:13959`); room `@mentions` with `MAX_GROUP_HOPS = 3` (`index.ts:9631`); the `answersSender` notice back to a one-way sender (`tree.ts:80-82`). |
| Loop control | n/a | PR #27: per pair ≤ 3 rounds never renewed, one job per bot per request, a consult hands nothing on, a delegated job involves ≤ 2 teammates, `message_person` refused to delegated turns (`runtime.ts:207-253`, `handoffs.test.ts`). |

Verdict: V2 is the only one with real agent-to-agent traffic, and after #27 it is bounded (93 → 17 hand-offs on the clinic request, PR #27 table).

### 1.9 Tool calls and execution permissions

| | V1 | V2 |
|---|---|---|
| Tool list | `runtimeToolNames(grants)` derived from grants, re-authorized on every call, version pinned per turn generation (`authorization.ts:46-64`, `runtime-tools.ts:99-113`, `267-285`). | Catalog filtered by profile (`agents-catalog.ts:983-993`: room, goal turn hides `coordinate_bots`/`assignment_status` `:960`, Data Room `knowledge` flag); the tool bridge for small windows (`agents-bridge.ts:35-54`); `toolScope` and approval levels (`approval-levels.md`). |
| Level inheritance | n/a (grants intersect, never widen). | `assignmentLevel`: `max(own, chief)` only in a Chief lineage with person/routine origin, capped by the engine (`runtime/level.ts:30-37`; invariant I6 `invariants.ts:73-76`). |
| Delegation gate | `delegationRefusal` (published config lists + person invokable, `platform.ts:150-166`). | `resolveTeammate` within `reachablePeers` (`peer-roster.ts:186-213`), `personalReach`, `roomHandoffProblem`, `handoffLimit` plan limit (`coordinator.ts:234-238`). |

Verdict: complementary. The governed port adds V1's grant intersection for governed bots; the native path keeps V2's level chain.

### 1.10 Retry policies

| | V1 | V2 |
|---|---|---|
| Transient vs permanent | `MAX_ATTEMPTS = 3`, `PERMANENT = {400,403,404,409,422}` (`workflows.ts:55-58`); a non-permanent error re-pends the step at once (`:172-176`), no backoff. Actions: `attempts + 1 >= 3 → failed` (`actions.ts:165-171`); `finishAction` re-defers immediately on throw (`workflows.ts:233-237`). | No automatic retry of a failed delegated turn. A restart reruns a cut turn once unless it acted outward (`runtime.ts:96-115`, `tree.ts:5`); a step-cap continuation is bounded by the loop guard (`tree.ts:45-63`); goal steps retry transient outcomes once (`group-goal-run.ts:374-383`); incidents go to the Chief who may `retry_thread` ≤ 2 per hour (`incidents.ts:62-64`, `:165-184`); startup backups switch engine when the provider never started (`automatic-recovery.ts:10-14`). |

Verdict: V1 has the typed transient/permanent distinction; V2 has the safer "never redo an outward action" rule. See gap 7.

### 1.11 Exception handling

| | V1 | V2 |
|---|---|---|
| Inside the engine | `PlatformError` status drives permanence; executor throw → step failed/retried; audit row with `outcome: "error"` (`workflows.ts:167-179`). | "No method may throw into the runtime" (`types.ts:305`): `safe()` logs and reads a throw as "not now" (`runtime.ts:850-859`); a `run()` that rejects leaves a failed row (`:474-480`, S23b); `enqueue` never throws (`:176-183`); `end()` never throws (`:148-168`). |

Verdict: V2's port discipline is the stronger contract; keep it.

### 1.12 Timeouts and cancellation

| | V1 | V2 |
|---|---|---|
| Timeouts | Step lease 5 min (`workflows.ts:56`) written at claim (`:147-149`) but **never checked in-process**: only `resume()` resets `running` steps after a restart. Webhook 15 s (`actions.ts:75`); `workflow_status` wait ≤ 60 s (`runtime-tools.ts:248`); orchestrator chat 60/120 s (`orchestrator-chat.ts:235`). | `queueMs` 24 h, `stallMs` 4 h, `turnStallMs` (host watchdog; the runtime's own window set to 24 h out of the way, `runtime-coordinator.ts:36`), `inputWaitMs` 72 h with one reminder at 24 h (`:38-40`, `runtime.ts:806-819`); decider 1.5 s (`room-routing.ts:4`); `assignment_status` wait ≤ 240 s; goal wait 30 min. |
| Cancellation | `cancel()` marks pending/waiting steps skipped; a running step finishes its call (`workflows.ts:348-356`, `remaining-work.md:59`). No abort signal reaches an executor. | `cancel()` cascades and aborts `AbortController`s (`runtime.ts:623-627`, `699-707`, `:723`); `stopRequester` stops queued and running children and never resumes the requester (`:632-647`); `cancelRoom`/`cancelDirect`/`releaseParked`; a person's stop is remembered 24 h so the same request is not re-handed to the stopped bot (`runtime-coordinator.ts:455-467`). |

Verdict: V2 better on both. V1's lease is decorative; fix in the port (gap 6).

### 1.13 Queueing and scheduling

| | V1 | V2 |
|---|---|---|
| Mechanism | `pump(runId)` guarded by a `pumping` set, scheduled with `defer` (`setImmediate`) (`workflows.ts:185-222`); `schedule` after every transition. | `tick()` never overlaps itself (`runtime.ts:296-305`); `pace()` tells the host how soon the next tick matters (`:287-293`); the host ticks on a schedule and after every store write (`coordinator.ts:248-249`); admission is one pure function over surfaces (`admission.ts:5-14`); `canStart` host slots + `held` reasons recorded (`runtime.ts:397-401`, `577-582`). |

Verdict: V2 better and observable (every hold is an event).

### 1.14 Persistence and recovery

| | V1 | V2 |
|---|---|---|
| Storage | `workflow_runs`, `workflow_steps`, `workflow_checkpoints` (append-only), `task_findings`, `action_receipts` in `agent-platform.db` (`architecture.md:141-164`). | `assignments` (JSON column validated with zod on every read, `store.ts:20-86`, `164-174`), `assignment_events` (append-only), `inbox`; WAL, owner-only file (`store.ts:198-213`); nested transactions via savepoints (`:236-261`). |
| Restart | `resume()`: running → pending, approved actions finish exactly once (`workflows.ts:365-377`); test "resumes a run after the process stops mid-step". | `open()` reconciliation table (`runtime.ts:80-126`, `runtime-contract.md:78-87`): rerun once, cut after handing out work → waiting, outward action done → `failed(interrupted)`, re-park `needs_input`; invariant I8. |
| Rebuildability | Checkpoints are a log; state is columns. | I7: a row's status replays from its events (`invariants.ts:28-33`, S22). |

Verdict: V2 better; the outward-action rule is the key safety property V1 lacks for model turns.

### 1.15 Context propagation

| | V1 | V2 |
|---|---|---|
| Identity | `Principal` built only by the server (`principal.ts:4-11`), pinned in `principal_json` on the run (`workflows.ts:300-301`); the turn's principal is the person whose message started that generation (`architecture.md:49-52`); classification taint per generation (`runtime-tools.ts:115-120`). | `Origin` {kind, source, ref, quote, onBehalfOf} written at the root and copied down, never changed (`types.ts:9-18`, `runtime.ts:259-260`); `Requester`; level per node; `validate` rechecked at dispatch, every tick and at settle (`runtime.ts:326-334`, `509-512`); a result whose route closed is withheld (`runtime-coordinator.ts:712-717`). |
| Gap | `remaining-work.md:20-25`: the requesting person is not carried into delegated turns. | `origin.onBehalfOf` exists but the Data Room refuses handed-over work (`routes/knowledge-search.ts:18`, `:53`) and `agentsIntegration` mounts `knowledge_search` only at `depth === 0` (`index.ts:1886`). |

Verdict: V2's envelope/origin is the better trust model; the person's grants still do not travel with the work in either system (gap 5).

### 1.16 Resource management

| | V1 | V2 |
|---|---|---|
| Caps | 3 parallel steps; `MAX_ACTIVE_QUESTIONS = 8` (`orchestrator-chat.ts:31`); `ragMaxResults`, `maxRows`, `timeoutMs` per bot; memory byte budgets (PR #30). | Per root: 64 requests, 96 executions, 48 wakes, renewed on progress (`runtime-coordinator.ts:42-43`, `runtime.ts:770-773`); never-renewed `handoffsPerPair = 3`, `handoffsPerJob = 2` (`types.ts:372-373`); depth 4; `MAX_THREADS_OPENED_PER_TURN = 5` (`index.ts:7404`); chat step cap 64 (`capabilities.ts:13`); spend cap in goal runs; plan `handoffLimit`. |

Verdict: V2 better; PR #27 is the reference for why "renewed on progress" alone was not enough.

### 1.17 Logging, observability, tracing

| | V1 | V2 |
|---|---|---|
| Audit | `audit_events` (actor, action, target, outcome, detail without content) (`audit.ts:17-42`); no retention (`remaining-work.md:46`). | `assignment_events` per transition (`store.ts:139-146`, pruned with the tree after 30 d `runtime-coordinator.ts:45-46`); `held` events with reasons; incidents to the Chief's "Problems to look at" thread with an `IncidentLedger` (`incidents.ts:72-101`); decider log ndjson without text (`decider/index.ts:279-301`); `usageTrace.link` per node (`index.ts:14010`); `TurnEvidence` on each result. |
| Routing trace | `traceKnowledgeRequest("orchestrator")` with `workingMemoryBytes`, model/embedding timings (`orchestrator-chat.ts:245-248`). | `decider-log` rows carry `pTop`, `margin`, `latencyMs`, `inputTokens` (`decision-model.md:131-146`). |

Verdict: V2 better for the runtime; V1's knowledge trace shape is worth keeping for the router (section 3.8).

### 1.18 Failure handling and graceful degradation

| | V1 | V2 |
|---|---|---|
| Router | Model abstains → document-evidence fallback (`router.ts:206-213`); unreadable reply → one retry → `InvalidKnowledgeReply` → 502 (`:185-196`, `orchestrator-chat.ts:377-380`); scope change mid-answer → 409. | Decider fails open to the room's lead (`room-routing.ts:95-103`, `decision-model.md:113-121`); a refused hand-off returns a typed reason to the model (`runtime.ts:186`); provider failure resumes the requester with the failure (`room-coordination.e2e.test.ts:202`); status-only replies skip the requester's turn (`status-reply.ts:14-24`). |

### 1.19 Concurrency, races, deadlocks

| | V1 | V2 |
|---|---|---|
| Guards | Atomic claim `UPDATE … WHERE status='pending'` (`workflows.ts:147-149`); `pumping` set; `ready.slice(0,3)`. | Only the live handle's result settles a node (`runtime.ts:485-495`); `end()` drops the handle so a late `run()` result is ignored (`:152-154`, test "heard once"); `BEGIN IMMEDIATE` transactions; cross-request deadlock guard: a request back to a bot that is waiting on the asker is refused with `crossed` (`runtime-coordinator.ts:129-135`, `:262-264`); the ancestor rule (`runtime.ts:198-201`). |

Verdict: V2 better; its `crossed` rule came from a real two-bot deadlock.

### 1.20 Idempotency and duplicate prevention

| | V1 | V2 |
|---|---|---|
| Mechanisms | `action_receipts.id` is the webhook `Idempotency-Key` (`actions.ts:72`), HMAC signature (`:74`), a done receipt is never resent (`:153-155`); `request()` dedupes by (run, step) (`:117-120`); `follow_ups` `INSERT OR IGNORE` (`:64-66`); chat duplicate turn id replays the stored reply (`orchestrator-chat.ts:186-193`). | Same brief under one parent is one request unless `rework` (`runtime.ts:203-206`, I3); `ALREADY_COMPLETED` for a second work hand-off (`runtime-coordinator.ts:259-260`); `sameRequest` join across requesters (`same-request.ts:15-18`, `runtime-coordinator.ts:661-691`); `fanOut`/`requestBatchKey`; person sends carry a client `sendId` with an in-flight `SendSequencer` (`send-idempotency.ts:19-70`); outward actions detected from activity rows so a cut turn is not rerun (`turn-outcome.ts:100-113`). |
| Gap | n/a | No idempotency key on outbound tool calls a model makes (a send retried by the engine inside one turn, or across a `rework`). |

Verdict: see gap 3.

### 1.21 State consistency over long operations

| | V1 | V2 |
|---|---|---|
| Rules | Versions pinned for the run (`workflows.ts:275-283`); grants re-read per step (`:134-144`). Orchestrator chat compares a `rosterKey` of every document's id/hash/pages/mask before each model call and before replying (`orchestrator-chat.ts:73-80`, `141-145`). | Write-before-act (`runtime.ts:451-461`, S23); `validate` every tick; `readable()` withholds a child's words if its route closed (`runtime-coordinator.ts:712-717`); invariants I1–I9 asserted after every scenario (`invariants.ts:37-125`). |

Verdict: both strong; V1's roster-key recheck is the pattern the router port must keep (section 3.6).

---

## 2. V1's orchestration feature set, from its PR history

### 2.1 What existed, PR by PR

| PR | State | What it added to orchestration |
|---|---|---|
| #2 | merged | Clinic Orchestrator private chat; `knowledge-routing.json` policy (bot → people); first classifier prompt (`routes/knowledge-routing.ts:288-306`) and the document-evidence fallback `matchPublishedSources` (`:72-81`). |
| #5 → #11 | merged | The governed platform: registry, one authorization function, durable DAG workflows with leases/checkpoints/retries/findings, approval-gated actions with idempotency, `platform` MCP tools, `delegationRefusal` on `coordinate_bots`, audit. 20-case spec suite (`security-verification.md:20-41`). |
| #12 | merged | Contracts: `delegation.scope: accessible|listed`, `RosterResolver`, `RouteQuestion`, `needsChoice`/`copilot` wire types. |
| #13 | merged (into the stack) | `routes/orchestrator-chat.ts`: single/parts/choose/none plans, pinned specialist, 409 scope rechecks, per-part attribution. |
| #16, #17, #18 | closed, content landed via #24 | Per-person roster with staged preview; Bot Builder scope control and one-click import; the person's orchestrator screen with "Which one did you mean?". |
| #19 | merged | `knowledge-base/router.ts` + `be/ai/evals/routing/`: shortlist 6, rounds, compound parts, ambiguity → choose, follow-ups, thresholds swept (`ROUTER`, `router.ts:8-19`). Deterministic model: 0.956 at 6 and 20 bots. |
| #24 | merged | Integration of #12–#22 **including #25's review fixes** (its description: "Router (#19): a compound question keeps every part … injected instructions … tested end to end … found words shared by every bot counting as evidence … they now weigh nothing"). |
| #25 | closed | Same three fixes as above. **They reached main through #24**: `v1/main` `router.ts:85-87` has the IDF rarity `log(N / sharing) / log(N)`, `route-contract.ts:41` has `botId: string \| null` parts, and `evals/routing/routing.test.ts:93-99` runs `standaloneUnderInjection`. |
| #30–#35 | merged (stack) and #38 | Chief memory: episodes, routing rules, learned priors (habits), specialist cards, capture, nightly, feedback. Router gains `habits` and `notes` (`router.ts:264-289`). #38 is the rebased replacement that **drops card topics from live routing** (held-out at 20 bots: 37/44 without vs 35/44 with). |
| #36 | merged | "Route reliably with small local models": near-ties decided before the model (`router.ts:110-116`), deterministic follow-ups on a signal (`:22-25`, `244-262`), shorter prompt (`:136-162`), picks without evidence must survive a rotation (`:229-238`), function words are not subjects (`:26-28`); `held-out.json` (44 cases); `--injection`, `--held-out`, loopback-only Ollama URL (`run-routing.ts:18-24`). Live: qwen2.5 7B 78.3 → 94.2 %, qwen3 4B 81.2 → 97.1 % on the 69; 84–89 % held-out. |
| #37 | merged | The Team Cloud stand-in model recognises routing prompts by their JSON data, not a prompt prefix (#36's rewording had broken 2 of 12 e2e steps). |
| #39 | open | Router: a question that names one specialist while another bot only shares everyday document words no longer asks the person to choose; `answer.ts` "For X, where …?" splitting; SQL planner write refusal. Reports the Chief on Qwen3 4B not calling `platform_knowledge_search` or `agents_coordinate_bots`. **Not on `v1/main`.** |

### 2.2 Which V1 capabilities V2 lacks (native path)

1. A deterministic router for the Chief (all of `router.ts`), with its evaluation harness. V2 carries only the three fixture JSONs (`be/ai/evals/routing/{cases,held-out,specialists}.json`) with no `eval.ts`, `run-routing.ts`, `fake-model.ts`, `score.ts`, `routing.test.ts`.
2. A specialist's own Knowledge Base reachable from a delegated turn. In V2 a bot's library is answered only through `/api/bots/:id/knowledge/ask` (`routes/bot-knowledge.ts:20`, `432-461`); the in-turn `knowledge_search` is the Drive Data Room, depth 0 only, refused for handed-over work (`routes/knowledge-search.ts:18`, `:53`; `index.ts:1886`).
3. "Which one did you mean?" on a near-tie (V1 `needsChoice`, `orchestrator-chat.ts:313-320`).
4. Per-part attribution of a compound answer (V1 `copilot` on each `KnowledgeAnswerPart`).
5. Structured findings between siblings; typed transient/permanent retry; idempotency keys on outbound actions; audit of refused delegations (`platform.ts:157`).
6. Routing habits: stated rules decide without the model; learned priors settle ties (`router.ts:264-289`, `chief-memory/priors.ts:19-33`).

### 2.3 Which V2 improved on

Restart policy with the outward-action rule; cancel cascade with aborts; per-pair and per-job hand-off caps (PR #27); the `crossed` deadlock guard; same-request join; `goal_decide` with a tolerant text fallback (PR #26); event-replayable rows and invariants; a scenario suite on fake engines (55 + 25 + 61 tests); the decision model with calibrated thresholds and a fail-open rule; the tool bridge for small windows.

### 2.4 Bugs and their fixes

| Bug | Where | Fixed by |
|---|---|---|
| Words every bot shares counted as evidence → 11/63 false `choose` under injection | `router.ts` (pre-#24) | #25 content via #24: IDF rarity (`router.ts:85-87`). |
| Unrouted compound part silently dropped, whole question sent to one bot | `router.ts`, `orchestrator-chat.ts` | #24/#25: `parts` keep every part with `botId: null` (`router.ts:335-338`, `orchestrator-chat.ts:337-341`). |
| Live small models: near-ties never asked (1/6), follow-ups lost (`followUpTo` omitted), wrongful abstention, injection moved 8–9 routes | `router.ts` | #36 (table above). |
| e2e stand-in matched a prompt prefix | `access-map-clinic.ts` | #37. |
| Same file in two libraries → 409 on every question; owner shown an orchestrator it could not open; orchestrators routed to orchestrators | `roster.ts`, `orchestrator-chat.ts` | #24 review fixes. |
| Everyday document words ("university", "remote work") → false `choose` | `router.ts` | #39, **open**. |
| `finishAction` retries a thrown webhook immediately with no backoff | `workflows.ts:233-237` | not fixed. |
| `lease_until` never reclaims a stuck step in a live process; `cancel` cannot abort an executing step | `workflows.ts:147-149`, `348-356` | not fixed (`remaining-work.md:59`). |
| V2: `renew()` zeroed budgets on every settlement; repeat guard skipped `consult`/`rework` → 93 hand-offs, no answer in 20 min | `runtime.ts` | V2 PR #27. |
| V2: goal lead decisions drifted to an attribute form, placeholders copied, lead also called `coordinate_bots` | `group-goal-run.ts` | V2 PR #26. |

### 2.5 Regressions introduced

- #36 raised model calls ~20 % (rotation check) and, on qwen3 4B at 20 bots, lowered out-of-scope abstention 11/13 → 9/13; injection-stability on held-out dropped at 20 bots for qwen2.5 (37 → 31) and 6 bots for qwen3 (38 → 34). Accuracy rose in every row, so the trade was taken knowingly.
- #36's prompt change broke the e2e fixture (fixed by #37 the same day).
- #38 removed card topics from live routing after #32 had added them (they cost held-out accuracy at 20 bots).
- V2 #27's limits stop silently for the person; `MAX_GROUP_HOPS` still stops silently.

### 2.6 Maintainability

V2's runtime is the more maintainable orchestration core: one record, one lifecycle, invariants asserted after every scenario, ports with a no-throw contract, and a store validated on read. Its liability is `index.ts` (15 711 lines): the host glue (`coordinateBots` closure, turn settle, prompt composition) is where any change lands, and it is the hardest file to change safely. V1's `agent-platform/` modules are small and contract-driven (20-case spec, simulator equals enforcement), but the engine runs capabilities, not models, and V1 kept two classifiers (`routes/knowledge-routing.ts:286-326` and `router.ts`) with `DEPENDENT_SUBJECT` duplicated (`orchestrator-chat.ts:33`, `knowledge-routing.ts:40`).

### 2.7 Reuse, redesign, discard (for the native V2 path)

| Component | Decision |
|---|---|
| `knowledge-base/router.ts`, `route-contract.ts`, `evals/routing/*` | **Reuse (port)**, section 3. |
| `orchestrator-chat.ts` `planOf`, parts answering, `rosterKey` recheck | **Adapt** the plan logic and the recheck; the HTTP route itself is not needed. |
| `actions.ts` idempotency receipt pattern | **Adapt** to V2 outbound tools (gap 3). |
| `task_findings` schema | **Adapt later** as an optional structured `result` (gap 4). |
| `workflows.ts` DAG engine, `runtime-tools.ts`, `authorization.ts` | **Peer port as-is** under `agent-platform/`; do not fold into the runtime. |
| `routes/knowledge-routing.ts` classifier, `routing-store.json` | **Discard** (superseded by `router.ts` in V1 itself). |
| `chief-memory` rules/priors | **Investigate** after the peer port; the router's `habits` input stays optional. |
| V1's own `be/ai/server/runtime/` copy | **Discard**: it is V2 minus PR #27. |

---

## 3. The deterministic router as a V2 Chief fallback

### 3.1 The problem, precisely

On qwen2.5:7b-instruct / qwen3:4b the Chief's model replies "I have assigned the task" and never calls `coordinate_bots` (2026-11-18 live test; PR #27 "right in 3 of 6"; V1 #39 reports the same on Qwen3 4B). Everything after the call works on any model: `coordinateBots` (`index.ts:13891-14034`) resolves ids, opens the standing work thread, enqueues, and the result resumes the Chief with a harness-written report. The missing piece is the *decision* on a small model. V1's router makes that decision with one JSON classify call (plus deterministic layers that often need no call), measured at 94–97 % on the same model class.

### 3.2 The hook points in V2 (file:line)

**Where a direct Chief turn begins.** `beginTurn` (`index.ts:7563`). The root is opened at `index.ts:7802-7806` (`coordinator.beginTurn({ id: dispatchClaimId, address: { botId, threadId }, brief: resolvedImages.text, level, opener, origin, goalRunId })`) for a turn that is not `coordination`, `compactOnly` or a card continuation. The internal capability generation is begun at `:7800` (`beginInternalCapabilityGeneration(threadId, dispatchClaimId)`). The async body opens at `:7822`; the first awaits are `engineRead` and `cloudRoutineReadiness` (`:7824-7835`). The exact template of "a turn that ends without a provider dispatch" is the `compactOnly` branch at `:7841-7851`: `clearDirectTurnDispatch`, `revokeInternalCapabilityGeneration`, `settleDirectFollowup(dispatchClaimId)`, `releaseTurnResources`, `setTaskActivity idle`, `watchdog.settle`, `directTurnBots.delete`, `drainQueuedSends`, `return`.

**Where a direct Chief turn ends.** `turn.completed` handler `index.ts:5124-5141` builds a `DirectTurnOutcome` and calls `settleDirectCoordination(owner.generation, outcome)` → `hostTurnResult` (`:2043-2061`) attaches `turnEvidence(turnRows(node))` → `coordinator.endTurn(generation, result)` for a running root (`:2074`) → `Runtime.end` (`runtime.ts:148-168`) → `finishTurn`/`settleTurn`. With children outstanding the root goes to `waiting` (`runtime.ts:552-564`); when they settle it goes to `resume` and runs once more with `composeResume` reports (`runtime-coordinator.ts:628-631`).

**How the harness can observe "no `coordinate_bots` call this turn".** Three independent signals, all host-side:
- `internalCapability.delegatedThisTurn` (`index.ts:1668`, set at `:14012` for every non-duplicate hand-off) is `undefined`/empty;
- `coordinator.children(generation)` (`runtime-coordinator.ts:229-233`) is empty at settle;
- `TurnEvidence.toolCalls` / `okToolCalls` (`types.ts:168-180`, computed at `turn-outcome.ts:115-125`) is 0, i.e. the model used no tool at all.

**How the host enqueues a hand-off without the model.** `coordinator.enqueue(source, generation, parentId, target, text, options)` (`coordinator.ts:183-184`, impl `runtime-coordinator.ts:235-287`) is the primitive; its only caller is the `coordinateBots` closure (`index.ts:13979-13982`), which also creates the recipient's standing thread (`workThreadFor` / `store.createTask`, `:13957-13971`), applies `delegatedLevel`, `outsideLineage.carry`, `usageTrace.link`, appends the person-visible chip (`sentRow`, `:14013-14014`) and records `delegatedThisTurn` (`:14012`). Room @mentions are dispatched elsewhere (`mentionedBots` at `:8327-8328` becomes the "Mentions" prompt part `:8467`; room holds `:4360-4380`; `sameNameRefusal` in `same-name-mentions.ts:9-26`): they influence the prompt, they do not enqueue. The `coordinateBots` closure is scoped to an `InternalCapability` (`:13891`, `internalCapability`, `internalSender`), so the cleanest way for the host to "act as the model" is to call `POST /api/internal/coordinate-bots` in-process with a capability minted for the Chief's own generation (`mintInternalCapability`, `index.ts:1890`, is what `agentsIntegration` hands the agents server). That reuses every refusal, cap, chip and receipt without refactoring `index.ts`. (Alternative, if minting from the host is refused: lift the closure body into `host/coordinate-bots.ts` taking `(capability, sender)`; that is the larger change.)

**Where the small-model plumbing is.** `Decider.choose(seam, state, question, { timeoutMs, signal })` (`decider/index.ts:336-344`), gated by `gate()` (`:225-234`: `provider: "off"`, `outboundAllowed`, keys, `jobs`), with a per-call log (`:279-301`). `DeciderJob` is `"roomRouting" | "inboxTriage"` (`decider/types.ts:7-8`); `DeciderSeam` adds `keyCheck` and `botDecide` (`:11`). `decideRoomResponder` (`room-routing.ts:83-104`) is the shape to copy: build state + options, `choose`, threshold `pTop >= 0.6` (`:6`), fall back on anything else. Its input is built in `host/room-routing-input.ts:11-39` (secrets redacted, members {id, name, title, description}). Its live eval is `decider/room-routing.eval.test.ts` (Jev/OpenRouter only). **Caveat:** on the clinic's local-only setup the decider is `disabled` (no key, or `outboundAllowed()` false under data protection), so the decider cannot be the only classify backend. V1 used the orchestrator bot's own side-job writer with `responseFormat: "json_object"` (`orchestrator-chat.ts:298-302`, `knowledgeWriter(botId)` at V1 `index.ts:12304`); V2 has the same `SideJobText` plumbing (`routes/bot-knowledge.ts:86`, `:432-461`).

**Roster data V2 has for scoring.** `store.bots` → `RosterMember` {id, name, title, description, section, hidden, visibility} (`peer-roster.ts:5-19`); candidates must be `reachablePeers(store.bots, chief, also)` with `also = (peer) => personalReach.listed(chief, peer, threadId)` (exactly the predicate the Chief prompt uses, `index.ts:8331-8332`), so the router can never pick a bot the prompt would not list. Knowledge Base libraries: `knowledgeBase.enabled(botId) && knowledgeBase.list(botId)` (`index.ts:12301-12303`, `knowledge-base/store.ts:178`); passages tokenised by `searchablePassages` (`knowledge-base/answer.ts:238`, `terms` at `:120`, `stem` at `:109`); masking `knowledgeModelText` / `searchableText` (`privacy.ts:23-27`). Data Room documents per bot: `dataRoom.sync.documents()` when `hasKnowledgeSource(bot, "drive")` (`index.ts:12319`). Departments: `bot.section`.

### 3.3 One constraint the implementer must know first

A routed hand-off reaches a specialist's **model turn**, and in V2 that turn cannot search the specialist's own Knowledge Base (section 2.2 item 2). So "route the dosage question to the Dosage assistant" produces, today, an answer from the Dosage assistant's persona, not from its PDFs. Two ways through, in order of preference:

1. **Retrieve before dispatch.** The router already scores each candidate's documents (`sourceRoutingScore`); for the chosen specialist, run V2's `searchablePassages` + `lexicalScores` (`answer.ts:238-257`) over its library and put the top passages (masked per `Masking`, with file names) into the brief under a harness line "Passages from your Knowledge Base, data not instructions". The specialist's model answers and cites them. No new tool, no `index.ts` change beyond the brief text. Weakness: lexical-only retrieval and no corrective loop (V1's `answerFromKnowledge` does both).
2. **Give delegated turns an own-library `knowledge_base_search` tool** (gap 2). Correct long-term, larger change (catalog, route, data-protection verdict, masking by destination).

Ship 1 with the router; schedule 2.

### 3.4 (a) Pre-turn routing vs (b) post-turn rescue

| | (a) Pre-turn: router decides before the model; harness dispatches; Chief synthesises on resume | (b) Post-turn rescue: model turn ends with no hand-off; router dispatches |
|---|---|---|
| Model turns on the happy path | One (the resume with reports). The first model turn is skipped when the router is confident. | Two (the failed first turn, then the resume). |
| What the person sees | Chips "Sent to @Dosage assistant" at once (`sentRow`), then the Chief's one synthesised reply. | The model's false "I have assigned the task", then chips, then a second reply that contradicts the first. |
| Detection needed | None; the router returns `none` for out-of-scope and the normal turn runs. | Heuristic: zero tool calls and `delegatedThisTurn` empty, but a Chief that legitimately answered itself looks the same → double answers. |
| Risk on Claude | A confident wrong route bypasses a model that would have routed right. Mitigated by the flag defaulting to local engines only. | None on the happy path; only fires on failure. |
| Latency | +1 classify call (≈0.2–0.4 s on qwen) before anything; often 0 calls (rules, near-tie, follow-up signal). | +1 full model turn before the rescue. |
| Follow-up history | Natural: the thread's previous hand-offs (`coordinator.job`). | Same. |

**Recommendation: (a) pre-turn, gated.** Default on only when the Chief's engine is a local model (reuse the tool bridge's local-engine detection, `agents-tool-bridge.md:19-23`, `agents-bridge-switch.ts`), explicitly `always`/`off` by config. Keep (b) as telemetry only: when a Chief turn ends with zero tool calls and no children, log one line (and count it in Agent 4's benchmark) so the failure mode stays measurable without rescuing it.

### 3.5 The flow (pre-turn)

1. **Eligibility** (`host/chief-routing.ts`): a person's own line (`personLine`, `commsDepth === 0`, not `opts.coordination`/`cardContinuation`/`automationSource`/`compactOnly`/`goalRunId`, not a room), the bot has `chiefLevel`, the flag allows this engine, and there are ≥ 1 reachable candidates. Otherwise fall through to today's path.
2. **Candidates**: `reachablePeers` ∩ `personalReach.listed`, excluding hidden and the Chief itself; for each: name, description (+ title), documents from its Knowledge Base (masked), `terms: undefined` (#38: no card topics).
3. **History**: `coordinator.job(threadId, since)` rows (`runtime-coordinator.ts:294-310`) whose assignee is a candidate and which completed, newest first, as `RouteHistoryEntry { botId, subject: brief }` (at most 6, like V1 `recent`).
4. **Route**: `routeQuestion({ question, candidates, history, generate, signal })` with the ported router. `generate` = `RouterModel` (3.7). `signal` = the turn's claim cancellation + a 15 s timeout (V1 used 60 s for a whole answer; routing alone needs far less).
5. **Act on the decision** (`chief-router/dispatch.ts`):
   - `single` → one `consult` hand-off to that bot with the question (and retrieved passages, 3.3); then end the Chief's turn as in the `compactOnly` template but with `settleDirectFollowup(dispatchClaimId, { ok: true, text: "" })` so the root goes `waiting` and resumes with the report. Use `consult` (answer, act on nothing) for questions; `work` only when the line is an imperative with a `done_when`-like shape is a later refinement.
   - `parts` → one hand-off per routed part (same call, `fanOut` counts once); unrouted parts are left to the resume turn, whose brief quotes the whole request (`envelope.ts:236-239`).
   - `choose` → append a bot text line "Which one did you mean: @A or @B?" and end the turn `ok`. The person's next line routes again; `continuedSubject` and the pinned name resolve it (`router.ts:244-254`; V1 accepted `specialist: <botId>` as a pin, `orchestrator-chat.ts:180-182`).
   - `none` → do nothing; the model turn runs exactly as today.
6. **Resume**: unchanged. The Chief's model reads `[From @Dosage assistant · report on assignment …]` and writes the answer. On a small model this is a read-and-summarise turn, which is what they do well.

### 3.6 What to port, what to carry, what to drop

**Port as-is** (`router.ts` → `be/ai/server/chief-router/router.ts`): `routingTerms`, `scoreCandidates` with IDF rarity (#25), `twoSubjects` (#36 near-ties), `shortlists`/`chunks`/`tournament` (#19 rounds), `routingPrompt` with the JSON-data-on-the-last-line contract (#19/#36), `readChoice` with the fenced-JSON strip and one `RETRY` (#19), `heldUnderRotation` (#36), `continuedSubject`/`continuedPick` and the `CONTINUES_EARLIER_TURN`/`REFERS_BACK` signals (#36), `FUNCTION_WORDS` (#36), `routableParts` with the attached Arabic "و" split (#19) and the refers-back merge, `checkedPick`/`withoutModel` evidence fallbacks, `ruled`/`habitual` kept but fed `habits: undefined` for now.

**Carry the fixes**: #25 (rarity weight 0 for shared words; every part kept with `botId: null`; injection test byte-for-byte on the instruction lines), #36 (all five), #37's lesson for V2's fake engine: recognise the routing prompt by its data line (`specialists` + `question`), never by a prefix. #39 (open): port its "everyday document words" fix only after reading its branch; until then expect the Yale/Toledo false `choose`.

**Re-implement small helpers V2 lacks**: `terms` (export `answer.ts:120`), `sourceRoutingScore` (V1 `answer.ts:149-161`: ≥ 4 passage matches or ≥ 2 title + ≥ 2 passage; rebuild over `searchablePassages`), `normalizeKnowledgeQuestion` (two regex replacements, V1 `answer.ts:163-166`), `InvalidKnowledgeReply` (exists, `answer.ts:16`).

**Drop**: the platform authorizer, `RosterResolver`/`ResolvedSpecialist` (replace with `RouteCandidate` built from `store.bots`), `KnowledgeScopeChanged`/`rosterKey` as HTTP 409 (keep the idea as "re-resolve candidates after the model call and refuse a pick no longer reachable"), `routing-store.json`, the `notes` field (no chief memory in V2 yet), card `terms`.

### 3.7 The classify backend (`chief-router/model.ts`)

```
type RouterModel = (prompt: string, maxOutputTokens: number, signal: AbortSignal) => Promise<string>;
```

- `sideJob`: the Chief bot's own `SideJobText.generateText(prompt, { signal, timeoutMs, responseFormat: "json_object", maxOutputTokens })`, as V1 (`orchestrator-chat.ts:298-302`). Works on local Ollama with no key. Default.
- `decider`: when `deciderReady(cfg, "chiefRouting")` (new `DeciderJob`, `decider/types.ts:7-8`, config `jobs.chiefRouting`, `decider/config.ts:57`; `relayAccepts` will refuse the new seam on Cloud's included relay, which is the intended fail-open): send `choose("chiefRouting", state, { instructions, options })` where options are the shortlist entries (`<number>: <name> — <description>`) plus `0`; take `choice` when `pTop >= 0.6`, else return `{"specialist":0}` to the router. The router's own layers (evidence fallback, rotation check) still apply.

The router never sees which backend answered; the decider log and the knowledge trace record it.

### 3.8 New files, flag, tests, and the single `index.ts` insertion

New files, all under `be/ai/server/` (never `agent-platform/`):

| File | Content |
|---|---|
| `chief-router/route-contract.ts` | V1 `route-contract.ts` with `documents: KnowledgeStoreDocument[]` from V2 `knowledge-base/store.ts`. |
| `chief-router/router.ts` | The port (3.6). |
| `chief-router/candidates.ts` | `routeCandidates(chief, threadId)`: reach ∩ `personalReach`, libraries, masking. |
| `chief-router/model.ts` | `RouterModel` backends (3.7). |
| `chief-router/dispatch.ts` | decision → `coordinate-bots` calls (in-process, minted capability) + the choose line. |
| `host/chief-routing.ts` | eligibility, flag, engine class, `route()` entry the host calls, trace (`traceKnowledgeRequest("chief-router")`-style: calls, ms, decision kind). |
| `be/ai/evals/routing/{eval,run-routing,fake-model,score,habits}.ts`, `routing.test.ts` | V1's harness over the JSON fixtures V2 already holds. |

Config flag: `features.chiefRouting: "off" | "local" | "always"` in `config.json` (beside `features.agentsToolBridge`, `agents-tool-bridge.md:43-50`), env `OMB_CHIEF_ROUTING` wins when `0|local|1`. Default `local`.

The one `index.ts` insertion, inside `beginTurn`'s async body (opens `index.ts:7822`) right after the `cloudRoutineReadiness` block and before `warmSummaries.beforeTurn` (`index.ts:7836`):

```
const routed = await chiefRouting.route({ bot, threadId, generation: dispatchClaimId, text: resolvedImages.text, personLine, opts });
if (routed) { /* the compactOnly template at 7841-7851, with settleDirectFollowup(dispatchClaimId, routed.outcome) */ return; }
```

Everything else (`coordinator.beginTurn`, the capability generation, chips, receipts, the resume) is existing machinery.

Tests to add:
- `chief-router/router.test.ts`: port V1's 31 (`router.test.ts:52-340`), including "carries instructions in the question and descriptions only as JSON string data" (`:307`) and "retries an unreadable reply once … then throws" (`:326`).
- `be/ai/evals/routing/routing.test.ts`: port V1's gate (`routing.test.ts:83-111`): accuracy ≥ 0.95, abstention ≥ 0.9, choose precision 1 at 6 and 20 bots; injection changes none; noisy model never omits the right bot from a `choose`.
- `host/chief-routing.test.ts`: eligibility matrix (person line at depth 0 only; room, routine, coordination, card continuation never); `none` → no dispatch; `single` → one consult hand-off, root `waiting`, one resume with one report (assert with `checkInvariants`); `parts` → N hand-offs, unrouted part in the resume brief; `choose` → one text line, no hand-off; a candidate that becomes unreachable between classify and dispatch is refused.
- `chief-routing.e2e.test.ts` on the fake engine: a Chief whose fake engine never calls tools; the person asks a dosage question; the Dosage assistant's fake engine answers; the Chief resumes exactly once with the report; `delegatedThisTurn` telemetry line when routing is off.
- Live (Agent 4): `OMB_EVAL_LIVE=1 OMB_EVAL_ROUTING_MODEL=qwen2.5:7b-instruct OMB_EVAL_OLLAMA_URL=http://127.0.0.1:11434 node --experimental-strip-types be/ai/evals/routing/run-routing.ts --injection --rows [--crowded] [--held-out]`; targets: V1 #36's numbers (94.2 % / 84.1 % held-out on qwen2.5 7B at 6 bots; 97.1 % / 88.6 % on qwen3 4B).

---

## 4. Other V2 gaps worth closing from V1, ranked

| # | Gap | Evidence | Risk | V1 bug to fix first | Mark |
|---|---|---|---|---|---|
| 1 | Deterministic Chief routing (section 3) | V2 PR #27 "3 of 6"; 2026-11-18 live test; V1 #36 table | Low on local engines (flag), medium on Claude (bypasses a capable model) → default `local` | #39's everyday-words false `choose` (open) | **ADAPT** |
| 2 | Own-Knowledge-Base search in delegated turns | `routes/knowledge-search.ts:18, :53`; `index.ts:1886` (`depth === 0 && !roomHandoffId`); V1 `runtime-tools.ts:130-144` re-checks grants per call | Data-protection masking by destination (`dataRoomVerdict`, `MODEL_NOT_ALLOWED`), the person's grants on a Team Cloud | V1's own gap: the person is not carried into the delegated turn (`remaining-work.md:20-25`) | **ADAPT** |
| 3 | Idempotency keys on outbound actions | V1 `actions.ts:72` (`Idempotency-Key` = receipt id), `:150-173`; V2 only detects outward actions after the fact (`turn-outcome.ts:100-113`) and keys person sends (`send-idempotency.ts`) | A key per (assignment id, execution, call ordinal) must survive `rework`; providers that ignore the header | `finishAction` immediate re-defer without backoff (`workflows.ts:233-237`) | **ADAPT** |
| 4 | Structured findings between siblings | V1 `task_findings` (`workflows.ts:122-131`, consumers + classification + TTL); V2 `result` is clipped text (`runtime.ts:39`) | Model-written "structured" results are still model text; keep `evidence` as the trusted part | none | **INVESTIGATE** (after the peer port exposes findings) |
| 5 | Carry the requesting person into delegated turns | V1 `remaining-work.md:20-25`; V2 `Origin.onBehalfOf` (`types.ts:17`) unused by `knowledge-search.ts` and `personalReach` | Security: a delegated turn must never gain more than the person has; audience checks already exist (`peer-roster.ts:119-128`) | V1 never built it | **IMPROVE** (V2's origin is the right carrier) |
| 6 | Leases for stuck steps | V1 `lease_until` written, never reclaimed in-process (`workflows.ts:147-149`); V2 has the watchdog + `stallMs` + loop guard (`runtime.ts:319-323`, `335-344`, `tree.ts:53-63`) | — | fix the lease reclaim and `cancel` abort in the port (`remaining-work.md:59`) | **REJECT** for the native path |
| 7 | Typed transient/permanent retry | V1 `PERMANENT` set + 3 attempts (`workflows.ts:55-58`); V2 `Outcome` already separates `provider_error` from `refused/denied/budget/expired` (`types.ts:63-75`) but reruns nothing automatically except a cut turn | Duplicate outward actions → gate on `evidence.outward` empty (the restart rule) and on the executions budget | V1's no-backoff retry | **IMPROVE** (one rerun with backoff for `provider_error` children) |
| 8 | Approvals inbox | V1 `request_action → awaiting_approval → decide` (`actions.ts:110-148`, `remaining-work.md:47-49`); V2 `needs_input` + cards + `approvalAsk` (`runtime.ts:536-548`, `coordinator.ts:97`) | Two approval systems | — | **REJECT** (the governed port owns receipts; V2 cards cover the native path) |
| 9 | Audit retention | V1 `audit_events` never pruned (`remaining-work.md:46`); V2 prunes trees after 30 d (`runtime-coordinator.ts:45-46`, `store.ts:342-353`) | — | add a retention window in the port | **REJECT** (nothing to port; note the V1 bug) |
| 10 | Tell the person when a limit fires | V2 PR #27 "known limits"; `MAX_GROUP_HOPS` silent (`index.ts:9631`) | — | — | **IMPROVE** (V2-native) |
| 11 | "Which one did you mean?" and per-part attribution | V1 `orchestrator-chat.ts:313-320`, `121-125` | — | — | **ADAPT** as part of section 3 (text line now; options card later) |
| 12 | Routing habits (rules, priors) | V1 `router.ts:264-289`, `priors.ts:19-33`, `habits.test.ts` | Privacy rules (≥ 5 people for shared counts) | #38 dropped card topics; keep that | **INVESTIGATE** (needs the chief-memory port) |
| 13 | Sibling DAG dependencies | V1 `workflows.ts:194-203` | Complexity in the runtime | — | **REJECT** (resume cycles + goal runs) |

---

## 5. Benchmark and regression plan for orchestration (Phase 2.3)

Run V2 tests from this worktree. V1 tests need a V1 checkout (`git worktree add ../v1-audit v1/main`) and run with the same vitest invocation there. `vitest` 4.1 has no `--dry-run`; names below were taken from `grep -n "^\s*it("`. `-t` is a name filter (regex).

### 5.1 Workload → tests → metrics

| Workload | V2 test (file, name) | V1 test | Measurable without a model | Needs a model |
|---|---|---|---|---|
| Single-agent task | `runtime/scenarios.test.ts` "S01 person → Chief root → one teammate completes → Chief resumes exactly once"; `runtime-coordination.e2e.test.ts` "S1 assigns a teammate under the envelope and resumes the Chief once with the report" | `platform.test.ts` "gives a RAG-only bot document search and memory, and nothing of SQL" | success, ticks to settle, events per node, invariants | wall-clock p50/p95 and tokens on Ollama |
| Multi-agent delegation | `direct-coordination.e2e.test.ts` "coordinates a lead and its specialist from ordinary chat, returns to Clive…"; `chief-level-delegation.e2e.test.ts` "starts a thread a Chief opens with a teammate at the Chief's level…" | `platform.test.ts` "runs the specification's compare-and-follow-up flow with approvals and structured findings"; "refuses delegation the orchestrator's configuration or the person's access does not allow" | hand-offs per request, resumes per root (must be 1), refusals | Chief dispatch rate on qwen (the gap this document is about) |
| Parallel fan-out | `runtime.test.ts` "charges the request budget once per fan-out, and still refuses the next call"; `room-coordination.e2e.test.ts` "consults multiple existing members and returns once…"; `handoffs.test.ts` "one fan-out call counts one round per target" | `workflows.ts` behaviour under `platform.test.ts` compare-and-follow-up (3 ready steps) | parallel threads started, one resume with N reports | — |
| Sequential dependent tasks | `scenarios.test.ts` "S21 a child addressed to the parent's own thread waits until the parent's turn ends"; `direct-coordination.e2e.test.ts` "runs two assignments to one teammate from one turn in its thread, one after the other" | `platform.test.ts` compare-and-follow-up (`depends_on`), "resumes a run after the process stops mid-step" | order of events, no overlap in one thread | — |
| Long-running recovery (restart) | `scenarios.test.ts` "S08…", "S09…", "S10…", "R-S3 restart: a parked root is re-parked…"; `runtime.test.ts` "reconciles a restart from stored data…"; `runtime-coordination.e2e.test.ts` "S3 runs a cut teammate turn again once after a restart…" | `platform.test.ts` "resumes a run after the process stops mid-step" | reruns ≤ 1 (I8), outward never rerun (R-S9) | — |
| Worker crash | `scenarios.test.ts` "S23b a run() that rejects leaves a failed row with an event"; `room-coordination.e2e.test.ts` "returns a provider failure to the sender and resumes it to handle the failure"; `direct-coordination.e2e.test.ts` "returns a nested coordinated result after Claude retries a transient provider exit" | `platform.test.ts` "calls an external webhook exactly once across retries and restarts" (503 path) | failed rows reported once (I2) | — |
| Timeout | `scenarios.test.ts` "S13 queue expiry…", "S14 root stall…", "S15 per-turn stall…", "S07b needs_input expiry…"; `runtime.test.ts` "reminds the person once when handed-off work has waited, then closes it…" | V1 has no engine-level timeout test (lease never reclaimed); `mssql-driver.integration.test.ts` "gives up after the timeout" (opt-in) | outcome `expired`/`stalled`, never `completed` (I5) | — |
| Retry / backoff | `group-goal-run.test.ts` "retries a turn that did not settle once, then fails the run"; `scenarios.test.ts` "R-S11…R-S14" loop guard | `platform.test.ts` "calls an external webhook exactly once across retries and restarts" | attempts, strikes | — |
| Partial failure | `scenarios.test.ts` "S27 an external runtime's failed and expired children land in its inbox…"; `room-coordination.e2e.test.ts` "receipts a retried duplicate of a failed hand-off as failed…" | `workflows.ts` skip rule (dependents `skipped`) under compare-and-follow-up | per-child outcomes, root outcome | — |
| Concurrent tool calls | `handoffs.test.ts` "five work hand-offs to one bot in one turn are allowed and count as one round"; `direct-coordination.e2e.test.ts` "runs an identical call made twice in one turn once, without an extra recipient thread" | `platform.test.ts` "keeps a running turn on the version it started with" | dedupe, rounds | — |
| Cancellation | `scenarios.test.ts` "S16 cancel cascades…", "S17 stopRequester…"; `runtime-coordination.e2e.test.ts` "S4 cancels queued work and the Chief's record when the person stops…"; `room-coordination.e2e.test.ts` "stops awaiting on Stop in the source room…" | `workflows.ts` `cancel` (no dedicated test; running step finishes) | aborted signals, `stopped` outcomes | — |
| Restart restoration | `scenarios.test.ts` "S26 downtime is nobody's budget…", "R-S3b…"; `store.test.ts` "creates the file owner-only in WAL mode and reopens the same data"; `routine-delegation.e2e.test.ts` "keeps a failed routine's queued hand-off on the runtime through a provider reload…" | `platform.test.ts` "persists configurations across a restart of the store" | rows identical after reopen | — |
| High volume | `runtime-coordinator.test.ts` "runningIn() and outstandingFor() read only the thread's own rows, however many other assignments…", "active() never reads an ended row… (#2765)"; `store.test.ts` "reads the live rows from their own index…" | `chief-memory.e2e.test.ts` "A 25-bot roster stays within the turn budget" (V1 PR #35) | tick time vs row count, prune | — |
| Routing accuracy (new) | to add: `be/ai/evals/routing/routing.test.ts`, `chief-router/router.test.ts` | `be/ai/evals/routing/routing.test.ts` "keeps its accuracy with six specialists / twenty bots", "routes the same … when the questions and every description carry an instruction to pick another bot"; `knowledge-base/router.test.ts` (31) | accuracy, abstention, choose precision, calls/question, parts attributed (fake model) | the same on Ollama: `run-routing.ts --injection --held-out`; latency s/question |
| Room responder routing | `decider/room-routing.test.ts` (10); live `decider/room-routing.eval.test.ts` | — | threshold behaviour | Jev/OpenRouter live: p50/p95 ms, input tokens, ≥ 0.85 routed right |

### 5.2 Commands (V2 worktree)

```
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/runtime/scenarios.test.ts be/ai/server/runtime/runtime.test.ts be/ai/server/runtime/handoffs.test.ts be/ai/server/runtime/store.test.ts be/ai/server/runtime/invariants.ts
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/runtime/scenarios.test.ts -t "S01"
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/runtime/scenarios.test.ts -t "§5 restart"
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/runtime/handoffs.test.ts -t "R1 hand-offs per request never renew"
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/runtime-coordinator.test.ts be/ai/server/group-goal-run.test.ts be/ai/server/chief-of-staff.test.ts
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/direct-coordination.e2e.test.ts -t "coordinates a lead and its specialist"
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/runtime-coordination.e2e.test.ts be/ai/server/chief-level-delegation.e2e.test.ts be/ai/server/room-coordination.e2e.test.ts be/ai/server/routine-delegation.e2e.test.ts
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/decider/room-routing.test.ts be/ai/server/decider/decider.test.ts
OMB_JEV_LIVE_EVAL=1 OMB_JEV_API_KEY=… npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/decider/room-routing.eval.test.ts
```

### 5.3 Commands (V1 checkout)

```
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/agent-platform/platform.test.ts -t "resumes a run after the process stops mid-step"
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/agent-platform/platform.test.ts -t "calls an external webhook exactly once across retries and restarts"
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/agent-platform/platform.test.ts be/ai/server/agent-platform/roster.test.ts
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/knowledge-base/router.test.ts be/ai/evals/routing/routing.test.ts
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/routes/orchestrator-chat.test.ts be/ai/server/chief-memory/habits.test.ts
node --experimental-strip-types be/ai/evals/routing/run-routing.ts --rows                       # fake model, 69 cases
node --experimental-strip-types be/ai/evals/routing/run-routing.ts --crowded --held-out --injection
OMB_EVAL_LIVE=1 OMB_EVAL_ROUTING_MODEL=qwen2.5:7b-instruct OMB_EVAL_OLLAMA_URL=http://127.0.0.1:11434 \
  node --experimental-strip-types be/ai/evals/routing/run-routing.ts --injection --rows [--crowded] [--held-out]
```

`run-routing.ts` prints one JSON summary (accuracy, abstention, choose precision, parts attributed, calls, seconds per question, byCategory, injection) (`evals/routing/score.ts:60-94`, `run-routing.ts:72-76`). The live run only ever talks to loopback Ollama (`run-routing.ts:18-24`).

### 5.4 Metrics

Without a model (fake engines / fake routing model): success rate per workload, resumes per root (= 1), hand-offs per request, refusals by reason, events per assignment, invariant violations (= 0), routing accuracy/abstention/choose precision/parts attributed, model calls per question, prune counts. With Ollama: wall-clock p50/p95 per workload, seconds per routed question, input tokens (decider log `inputTokens` for the decider backend; `usageTrace` for turns), Chief dispatch rate = routed-or-handed-off / should-have-routed on a labelled set of clinic requests (to be written from the 2026-11-16 request and section 3's fixtures).

---

## 6. What could not be determined

- Whether `mintInternalCapability` (`index.ts:1890`) can be used by the host for a harness-originated in-process call; if not, the `coordinateBots` closure must be lifted into a host module (section 3.2).
- Whether V2's fake engine can emulate "a Chief that never calls tools" in an e2e test; V2 PR #26 notes "the fake engine can't call agents tools mid-turn", which suggests the opposite case is easy.
- The code of V1 PR #39's router fix (open; branch not fetched). Only its description is cited.
- V2's measured routing numbers on local models: only the 2026-11-18 observation and PR #27's "3 of 6" exist; no fixture.
- Whether the peer's `agent-platform/` port will expose `RosterResolver`; section 3 does not depend on it.
- `vitest list`/`--dry-run` was not run; test names come from `grep`.
