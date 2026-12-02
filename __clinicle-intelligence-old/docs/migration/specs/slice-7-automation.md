# Slice 7: automation (routines, webhooks, app triggers, waits) moves to Python

Read-only discovery of 2026-11-25 at commit 928d4af5 (= main); `S` = `be/ai/server` (paths without a folder are in
it), `P` = `be/app/src/clinicle_app`. Parents: the plan's "Slice 7" (python-backend-migration-analysis.md:1244-1250),
sections 2.4, 7 and 9; [3d](slice-3d-schedules.md) (leaves catch-up and missed-run state here); the single-writer
pattern of [4c](slice-4c-knowledge-write.md). Nothing was run. What the code does not settle is marked **unknown**.

## 1. The TS behaviour (the oracle)

### 1.1 RoutineManager (S/routines.ts), one instance (index.ts:9055-9161), no `file` or `now` passed

- **File** `DATA_DIR/routines.json` through `OwnedFile` mode 0600 (:329), compact `JSON.stringify`, keys in this order
  (:1542-1552): `version, frozenResultsCleared?, routines (loaded + unloadedRoutines), runs, routineRequestReceipts,
  webhookRunReceipts, startupLaunchId?, ownerNotices?, holds?`. Object key order inside rows is insertion order through
  `Object.assign`/`delete`; keys set to `undefined` (e.g. `attention: undefined`, :1356) keep their place in memory but
  are dropped by JSON. `OwnedFile.write` skips text equal to the last written or loaded (atomic.ts:130-131);
  `writeFileAtomic` = tmp `${path}.${pid}.${uuid}.tmp` opened with the mode, fsync, close, rename with retry (atomic.ts:51-75).
- **Load** (:332-362): JSON object with list-typed keys or the whole file is **unreadable**: start empty, refuse every
  save (:1530) and mutation (503, :1504-1506), log without content. A routine whose schedule fails to load is kept
  verbatim in `unloadedRoutines` and written back (:338-345, :1545). Receipts are rebuilt from recent runs
  (routine-event-receipts.ts:16-34). Retention: `MAX_RUNS` 2,000, evicting terminal runs only (:285, :1532-1540);
  receipts 7 days, at most 20,000, a full list answers 429 rather than evict (routine-event-receipts.ts:12-13; :779-781).
- **Restart recovery, in the constructor** (:363-381): every `running`/`waiting` run: `settleAsk`; a pending hand-off
  makes it wait; else `requeueOnce(run, "restarted")` (queued, `retried`, `retryAt = now + 15 s`, routine-recovery.ts:53,
  :146-157) or, if it already had its retry or is not a bot run, `failed` with ROUTINE_RESTARTED. Then `onRunCut`
  (index.ts:9143, cancels the coordinator's work in that thread) and `onRunFailed`. Runs before any timer starts.
- **Commit discipline.** `commitMutation` mutates, saves synchronously, and restores the cloned lists on a failed save
  (:1509-1526). `saveLater` writes now, or once at the end of a `batchSaves` pass (:1528; save-batch.ts:8-22; entered
  by `startTurn` index.ts:7758 and harness/bus.ts:286). Run progress (reply text, a question asked) is saved at most
  once per 5 s (routine-progress-save.ts:9, :26-37); `stop()` flushes it, `close()` saves as it happens (:938-947).
  **State is durable before it is published**: the tick's batch commits, then emits (:1055-1061).
- **Timer** (S/due-timer.ts): `startDueTimer` fires once at start (:95), arms a `setTimeout` only for work due within
  `DUE_CLOCK_MS` 60 s (:21, :72, :90), and one shared 60 s `setInterval` re-reads the wall clock because macOS sleep
  stops Node's timers (:18-37); overdue work after a pass is retried every `retryMs` (10 s default, :45, :89); `poke()`
  after every emit (routines.ts:1454, :1458). `next()` = `schedulerDueOf` (routine-due.ts:81-106: enabled routines'
  `nextRunAt`, checks' `wakeAt` no earlier than boot + 2 min (routine-check-pacing.ts:7), queued runs' `retryAt ?? now`,
  started runs' time limits; routines whose target is missing skipped). `tick()` is also entered without the timer
  (`tickInBackground` after runNow, an event, a cancel, a turn's end: :727, :795, :835, :1279, :1305, :1337).
- **`tick()` order** (:986-1174), re-entry refused by `ticking` (:987-988), `now` read once (:990):
  1. Running/waiting runs past `timeoutMinutes` of active time (`activeMs`, excludes time waiting on the person) are
     stopped as `limit-reached` (:991-995).
  2. Due = enabled, target not missing, and `nextRunAt <= now` (with checks: also `wakeAt`, and only after boot + 2 min)
     (:996-998). For due non-check, repeating routines at most 12 h late, waiting runs `supersededBy` the occurrence
     (waiting since >= 30 min before it, no live hand-off; routine-execution.ts:137-145) are cancelled (:1000-1004).
  3. One `commitMutation` over all due routines (:1010-1053): checks routines never miss (one check reads everything
     since the last; :1012-1018). Otherwise `late = now - nextRunAt`; an interval at most 12 h late takes
     `latestIntervalOccurrence` as `scheduledFor` (:1021-1023). No active run of the routine, or `overlap: "queue"`
     and no queued scheduled run -> a new run; **more than 12 h late (`CATCH_UP_MS`, :281) it is created `missed`**
     ("offline for more than 12 hours"), except `limit_reset` (:1029-1037). Otherwise skipped: `skippedRuns`,
     `lastSkippedAt`, and once per wait a `missed` receipt (ROUTINE_SKIPPED_WHILE_WAITING; `skipNeedsNotice`,
     routine-execution.ts:147-151) (:1038-1050). Then `advancePastOccurrence` (:1363-1375): `nextRunAt =
     nextOccurrence(schedule, max(now, occurrence))`, a run-once schedule (`once`, `limit_reset` not every_reset:
     shared/limit-reset.ts:67-69) is switched off, an interval with no next run is switched off.
  4. Publish; `missed` runs reach `onRunFailed` (notification, report); checks start (:1056-1061).
  5. Dispatch, runs oldest first by array order, each `queued` with `retryAt <= now` (:1063-1170): intervals re-checked
     against weekdays/window (:1074-1091); checked routines hand over to their checks (:1092-1096); a same-routine run
     working, or the bot busy -> `deferredAt`, and after 30 min one `onRunDeferred` notice (:1097-1113); target missing or
     bot paused -> failed; `joinConversation` or `createTask` (title with `toLocaleString`, :1118) -> **saved `running`
     with `threadId` before** `await startTurn(...)` (:1134-1166; index.ts:9115-9117 -> `startTurn`, which first calls
     `workspaceMaintenance.assertAvailable()` and `moveFreeze.assertTurns()`, index.ts:7803). A throw -> `failThread`.
- **Startup runs** (:949-984), once per `start()` life: enabled `runOnStartup` repeating routines not due within the
  catch-up window and with no active run; skipped when `launchId` (desktop's `OMB_DESKTOP_LAUNCH_ID`, index.ts:9058)
  equals the saved `startupLaunchId`, or on a Cloud home woken from sleep (`skipStartupRuns`, index.ts:9060).
- **Run lifecycle from the turn runtime.** `handleRuntimeEvent` (:1229-1281), called synchronously from the bus
  listener (index.ts:6610), sets running/waiting/completed/failed, output (2,000 units), cost, denials, and its result is
  used synchronously at index.ts:6844, 6869-6875, 6965, 6974. Failures go through `recoverRun` (routine-recovery.ts:
  172-210: busy -> recheck every 30 s up to 1 h; retry once after 15 s or 60 s; usage limit -> start again at reset +
  60 s if within 12 h; owner notices once). `failRun` may switch a routine off after repeated no-start failures
  (routine-outcomes.ts:25-31).
- **Limit-reset routines**: `schedule.at = resetAt + 60 s` (`AFTER_RESET_MS`, routine-schedules.ts:244-248), re-timed on
  `LimitResetClock` changes (index.ts:9042, routines.ts:884-896); never `missed`; join the source conversation
  (index.ts:9093-9097). **Holds** (Cloud only): `holdFor` pauses/resumes and stores `holds` (:900-908, routine-holds.ts).
- **Coupling** (grep of `(routines|manager)(())?[!?]?.<method>` over non-test files, approximate): 41 files import it;
  about 120 synchronous reads (`listRoutines` 68, `listRuns` 22, `runForThread` 13, `activeRunForBot` 10, ...) and
  about 60 writes (`update` 15, `create` 9, `remove` 9, `cancelRun` 7, ...). Every option it is built with
  (`botState`, `createTask`, `joinConversation`, `startTurn`, `interruptTurn`, `onRunChanged`, `onRunCut`, ...) is a
  synchronous call into Node state (index.ts:9055-9161). Boot steps read and write it synchronously before the server
  listens (index.ts:9162-9233), and the Python child is spawned later (`createPythonApp`, index.ts:9807).

### 1.2 Webhooks and the 8800 listener

- **Listener** (webhook-ingress.ts:189-229, index.ts:9813-9831): same process, `127.0.0.1` only, port
  `OMB_WEBHOOK_PORT` or PORT + 1 (index.ts:687-689), optional Unix socket `OMB_WEBHOOK_SOCKET` for Caddy; a listen
  failure is logged and `/api/webhooks` reports `ingress.available: false`; closed at shutdown (index.ts:16138).
- **Routes, in order** (:98-157): bad URL 400; `GET /health` 200; the Bot API door (bot-api-host.ts:192-273, stays out
  of scope: its own 401/403/415/429/409/502 and 250 ms polling); not `^/hooks/(wh_[A-Za-z0-9_-]+)(?:/([^/]+))?$` 404;
  not POST 405; **claim before auth** (`cloudPower.arrived`, `moveFreeze.assertTurns()` 409 `moved`,
  `workspaceMaintenance.request()` 503; index.ts:9818); secret = path segment, else `Authorization: Bearer`, else
  `x-openmaus-secret`, compared as sha256 with `timingSafeEqual` (webhooks.ts:202-211, :618-625), 401 recorded; body
  read only after auth, 256 KiB (413) (:9); JSON/form/raw parse; 202 `{accepted, runId?, threadId?, deliveryId,
  duplicate, captured?, ignored?}`; errors `{error}` with status; uncaught 500.
- **`admit`** (webhooks.ts:675-725): paused 409 -> bot missing 410 -> `eventTypes` (ignored, 202, saved) ->
  `payloadFilter` -> dedupe (RoutineManager receipt or active run first, then `deliveries` key
  `endpointId:deliveryId`; 202 duplicate) -> room post in flight 409 -> unfinished runs >= `maxPendingRuns` (default 3)
  429 -> 10 per 60 s per endpoint, **in memory** (:99-100), 429. Delivery id from `idempotency-key`, `x-webhook-id`,
  `x-github-delivery`, `webhook-id` (webhook-ingress.ts:77-84), else a random UUID (no dedupe).
- **Turn start**: `routines.enqueueWebhook` (index.ts:9787; routines.ts:741-761): receipt + queued run committed to
  routines.json **first**, then webhooks.json (`webhook-restart.e2e.test.ts` kills the process between the two: the
  retry answers `duplicate` with the same run, one run).
- **webhooks.json** `{version:1, webhooks, deliveries (2,000), attempts (2,000), deleted (7 days)}`, 2-space JSON, mode
  0600, whole-file `writeFileAtomic` (:927-935); unreadable -> no saves, mutations 503 (:394-413); `secretHash` plus
  `sealedSecret` under the AES key file `webhook-key` (:213-214, :420-453). CRUD on 8799: routes/webhooks.ts:21-55.

### 1.3 App triggers (app-triggers.ts, app-trigger-broker.ts, app-trigger-host.ts)

Composio events long-polled from the connected-apps broker with a bearer token (app-trigger-broker.ts:102-103,
`GET /v1/events` :151). `receive` handles a batch, then saves with the cursor in a `finally` (:459-483: the cursor is the ack; 5 failures
of one event, counted in memory, reject it). `handle` (:485-536): paused skip, bot gone, filter, receipt dedupe through
RoutineManager, merge into a queued run (<= 20 events), else enqueue unless 3 runs pending. File `{version, pollerId,
cursor, triggers, attempts, deleted}`, 2-space, 0600 (:791-797), unreadable guard (:220-233). Loop held by
`moveFreeze.hold` (index.ts:16055); reconcile every 15/60 min.

### 1.4 Waits (waits.ts, wait-host.ts, routes/waits.ts)

Bot-made "wait until a page/file/process/bot is X, then post, optionally follow up". `{version:1, waits}`, 2-space,
0600 (:442-445); **a damaged file loads as `[]` silently and the next save overwrites it** (:163-172). 10 per bot, 50 in
all (:24). Its own `startDueTimer` (5 s checks; pages 60 s x 2^errors up to 15 min; :289-297). `settle` (:334-375): met
wins over expiry; the ending is saved before `post` (:360); `post` returns false while the chat is busy and skips a
notice already in the thread (wait-host.ts:61-73); then removed (:368), then the follow-up `enqueueWebhook({webhookId: "wait:<id>",
deliveryId: wait.id, eventSource: "wait"})` (wait-host.ts:74-86). Probes: `ps`/`tasklist`, file stats, and an
SSRF-guarded page fetch (wait-probes.ts:66-82, :248-270). Not in backups (workspace-backup.ts:31).

### 1.5 moveFreeze, maintenance, deletion

- `moveFreeze` (move-freeze.ts:74-148): `moved.json` marks this computer's copy after the bots moved to another home.
  `hold(start, stop)` starts now unless frozen (:104-107); `freeze` writes the marker, then calls every stop (:120-127);
  `unfreeze` removes it, then calls every start (:138-147); `assertTurns` 409 `moved` (:108-111). Held: routines +
  waits + proactive (index.ts:16068), app triggers (:16055), calls (:15977). Routes unshifted first (index.ts:9808):
  `POST /api/move/freeze` is loopback only, 409 "A bot is still working." while `move-waits` sees work, else freezes
  synchronously (routes/move-freeze.ts:49-58); `DELETE` with `{automations:"off"}` runs `switchAutomationsOff`
  (move-freeze.ts:58-72: routines, calls, webhooks, app events off; waits cancelled) before thawing (:59-68).
  `GET /api/routines/wake` answers `{hold:false}` while frozen (index.ts:15272-15273). routines.ts has no freeze check
  of its own: while frozen, a `tickInBackground` may still dispatch, and `startTurn` refuses it (index.ts:7803).
- Backup gate (index.ts:12485-12494): idle needs `!routines.isTicking`, `!botWaits.isTicking`, no active run; pause =
  `routines.stop()` (flushes progress) + `botWaits.stop()`; resume only if not frozen. Webhook deliveries get 503 from
  the claim; app triggers are not paused.
- Bot deletion removes routines, webhooks, app triggers and waits of the bot (bot-automations.ts:21-40, index.ts:9805).

### 1.6 Every reader and writer of the four files

| Who | Where | Kind | While up |
|---|---|---|---|
| The four managers | routines.ts:329-362/1529; webhooks.ts:392/927; app-triggers.ts:218/791; waits.ts:155/442 | whole file | yes |
| Backup snapshot | workspace-backup.ts:311+, secrets stripped :406-415, team-private routines :410; waits excluded :31 | raw copy | yes, gated |
| Restore prepare | workspace-backup.ts:742, :770-806 (routines off, runs failed; webhooks off reading the **live** webhooks.json :787; triggers off) | staging copy | yes |
| Restore swap-in | index.ts:706-713 | whole folder | boot, before managers and the child |
| Moved-paths repair | moved-paths-repair.ts:75, :117 (index.ts:746) | routines.json | boot, before managers |
| Cloud send, bot moves, team move-in, team routines, package import/export, org library, holds, phones | cloud-send-kinds.ts:309-357, bot-moves, team-move-in.ts:156-163, host/team-routines.ts, package-import.ts:441, org-library.ts:246/588 | manager API | yes |

Also read by devops/scripts/agent-app/verify-routines.ts:108-109; nothing else names them (data-format.ts, cloud-sync*,
be/app, devops/demo). Same-flow files the plan does not list stay in Node (proposal): `routine-checks.json`
(Gmail/Calendar reads), `routine-holds.json`, `limit-holds.json`, `calendar-calls.json`, `moved.json`, the Bot API's.

### 1.7 Clock and test hooks

Injectable `now` in routines.ts:330 (also `bootedAt`), due-timer.ts:44, webhooks.ts:393, app-triggers.ts:219,
waits.ts:156; production passes none. Sealed-test hooks loaded by `--import` (devops/scripts/agent-app/control-omb.ts:
269-271): `OMB_TEST_LIMIT_CLOCK` patches **the literal source text** `startDueTimer({ run: () => this.tick(),` to
`retryMs: 250` and `AFTER_RESET_MS` to 1 s (testing/limit-clock-hooks.mjs:11-12; a changed line throws), and
`OMB_TEST_RESUME_CLOCK` moves `Date.now` by `<data>/resume-clock-ms` (testing/resume-clock-hooks.mjs: `new Date()` is
not moved). e2e tests otherwise use real time and **edit routines.json while the server is stopped** (e.g.
routine-unanswered-wait.e2e.test.ts:73-79, automation-reports.e2e.test.ts:397-402); fake timers appear in unit tests only.

## 2. Design: one owner across the TS -> Python restart [R]

**Pull model: Node keeps the clock primitive and every side effect; the owner keeps the state and every decision.**
- The owner of each store is fixed at launch from `OMB_PYTHON_ROUTES` (an owner group), passed to the child on its
  launch line (sidecar.ts:192; the child sees no environment, as 4c proposes), never switched while running. Node's
  manager is built in an "app" mode that loads nothing, writes nothing and never ticks; its methods send RPCs.
- **Python never initiates.** Host questions are bound to a request Node has in flight (host.ts:11, :245-247). Node
  keeps `startDueTimer`, armed at the `next` the owner returned in its last reply; each firing is a Node-initiated
  `POST /internal/automation/tick` on the app socket, signed as shadow.ts:124-128, with an inflight entry so the owner
  may ask host questions. `isTicking` = a tick RPC outstanding (Node knows). `tickInBackground` becomes `tick: true`
  in a reply, and Node sends the next tick (a round trip later than TS's microtask: a known difference).
- **One FIFO lane per store** in Node: every RPC for a store (tick, manager call, runtime event, webhook) is sent in
  Node's event order and the next waits for the reply, so the owner sees TS's total order. Each reply carries the
  frames TS would emit (`routine`, `routine.run`, ...), which Node broadcasts and applies to a **read mirror** for its
  synchronous readers. Node reads after a reply see the owner's state; between send and reply they see the previous
  state (TS: the new one, synchronously): the inherent difference, measured per call site before (g).
- **Turn starts call Node** inside the tick's rid, one at a time, exactly where TS awaits: `/v1/auto-target`
  (botState/goalState/pausedText answers), `/v1/auto-create-task` (createTask or joinConversation; returns threadId) ->
  the owner commits `running` -> `/v1/auto-start-turn {runId, botId, threadId, runOn, triggerSource, parts}` (Node
  composes the prompt with `composeExecutionPrompt`, so prompt bytes stay in one implementation until Slice 10; Node
  refuses a start whose thread this rid did not create or join). A later `onDispatchError` (index.ts:7814-7816, 8334,
  8809; timing **unknown**) is a Node-initiated `fail-thread` RPC.
- **Handover = a restart**, in either direction. The old process: `close()` (progress saved, a run cut stays `running`
  on disk), waits and app triggers stopped (cursor saved). The new owner loads the same files and runs **TS's own boot
  rules**: restart recovery (requeue once / fail), `startupLaunchId`, catch-up up to 12 h, `missed` beyond. That gives
  no double fire because (1) `nextRunAt` is advanced in the same durable commit that creates the run, before it is
  published; (2) a run is durable as `running` with its thread before its turn starts; (3) a run is requeued at most
  once (`retried`); (4) event receipts last 7 days in routines.json; (5) the launch id. No missed fire: the occurrence
  stays in `nextRunAt` until a commit advances it. Two owners at once are prevented by the data-folder lease (Node),
  the child exiting with its stdin (sidecar.ts:3, :19), the owner refusing owner RPCs unless launched as owner, and no
  commit after stdin closed.
- **The child dying while Node lives is not a restart.** Turns are still running in Node, so the relaunched owner must
  **not** run restart recovery: Node sends `bootOfServer: false`, buffers the store's RPCs (runtime events included) in
  its lane while the child is down, and replays them in order when it is ready. Routes and deliveries of an owned store
  answer 503 `PYTHON_APP_UNAVAILABLE` (`fallback: false`): no TS fallback may write (as 4c). Automation pauses while
  the child is down (sidecar backoff, up to 30 s, sidecar.ts:226); TS never pauses.
- **moveFreeze stays Node's.** `hold` controls Node's timer, so a frozen server sends no tick; `switchAutomationsOff`
  sends manager calls through the lanes; a tick in flight when `freeze` runs meets `assertTurns` exactly as TS's
  awaiting tick does. Boot recovery still runs while frozen (TS's constructor does). Backup pause/resume become
  stop/start RPCs that flush progress; forwarded requests are already counted by Node's maintenance gate.
- **Rollback**: remove the owner group and restart; Node's managers load the files. No data-format bump (proposal): the
  owner writes TS's bytes (routines.json compact, the others 2-space, TS key order, JS numbers, `undefined` dropped with
  its key position kept, `writeFileAtomic`'s tmp/mode/fsync/rename), proven by state oracles.

## 3. Steps (each its own branch `migration/slice-7<x>-<name>` and PR, off by default, rollback by flag)

Order a -> b -> c -> d -> e -> f; g only after its decision (Q1).

- **(a) `tick` shadow** (library in `OMB_PYTHON_SHADOW`): the decisions of the constructor's recovery (:363-381),
  `queueStartupRuns` (:949-984), the timeout pass, the due/supersede/missed/overlap/skip commit (:991-1053) and each
  dispatch decision (:1064-1116), shown at the call point as before/after projections plus the recorded callback
  answers (targetState, handedOffWorkLive, pausedText, hasPendingDelegations), as 3d recorded `skip`. No prompt,
  output, error text or name is sent (3d H9). Port `P/routines/scheduler.py` on 3d's schedules/intervals/due. Keep the
  limit-clock seam text. Compared: the mutation list (run creations with status/scheduledFor/codes, routine fields,
  cancels, deferrals), in order. >= 20,000 recorded ticks; deliberate bugs in section 4.
- **(b) `admit` shadow**: webhook `admit` (webhooks.ts:675-725) with recorded findRun/pendingRuns/botState and the rate
  window; `unmatchedPayloadField`; app-event `handle` decisions (:485-536); wait `settle` verdicts given probe results
  (:334-375). Payloads can hold patient text: demo data only (BLOCKERS).
- **(c) `automation-read`**: `GET /api/routines` (index.ts:15252-15257), `GET /api/routines/wake` (:15272-15273),
  `GET /api/webhooks` (routes/webhooks.ts:21-26) served by Python from **Node's in-memory state** (`/v1/auto-state`),
  not the file (disk lags memory by the batch and the 5 s progress window), visibility via `/v1/visibility`
  (host.ts:330). `fallback: true` (read-only). Ports `routineWithHealth`, `routineForViewer`, `routineRunsFor`.
- **(d) `automation-waits` owner**: Python owns waits.json; Node keeps the timer, the probes (`/v1/auto-probe`: SSRF
  guard and `ps` stay Node's), `post`/notify/card (`/v1/auto-wait-post`, with its busy and already-posted checks) and
  the follow-up (`/v1/auto-enqueue` into Node's RoutineManager, same order: ending saved, post, remove, follow-up).
  `routes/waits.ts` forwarded `fallback: false`; `removeForBot`, `noteBotBusy`, cancel and `nextWakeAt` through the lane.
- **(e) `automation-webhooks` owner**: Python owns webhooks.json and `webhook-key`. Node keeps 8800 and the socket,
  runs the claim, asks the owner `authorize(endpointId, secret)` (webhooks.ts:618-621) **before** reading the body (TS's
  401-before-body order), then forwards `{endpointId, secret, deliveryId, eventName, contentType, userAgent, body}`;
  the owner asks Node's RoutineManager (`findRun`, `pendingRuns`, `enqueue`, `merge`, `cancelQueued`) inside that rid,
  keeping routines.json-before-webhooks.json. CRUD routes forwarded `fallback: false`. The Bot API door stays Node.
- **(f) `automation-app-events` owner**: Node keeps the broker poll, reconcile and token (no credential in the child,
  as QK3); each batch goes to the owner (`receive`), whose reply is the cursor Node acks with. Or keep app triggers in
  Node until an integrations slice (Q4).
  **As built (DECISIONS 90 to 93):** the owner holds `app-triggers.json` and decides each batch; the connected-apps
  token, the long-poll, reconciliation, every other call to the service, the routes, the input checks, the filter's
  verdict, the prompts and the runs stay in Node, which sends one operation at a time to `/internal/auto-app/<op>`
  (`load`, `receive`, and the changes it decided: `insert`, `edit`, `restore`, `remove`, `save`). The app asks, for the
  batch in flight, `/v1/auto-app-bot-state`, `-matches`, `-receipt`, `-merge`, `-pending` and `-enqueue`, naming the
  event and the automation by their places; no event data crosses. A run is enqueued (routines.json committed) before
  the cursor is saved, and Node acks only the cursor a reply holds.
- **(g) `automation-routines` owner**: routines.json moves; the mirror replaces ~120 synchronous reads; ~60 writes and
  every option callback become lane RPCs or host questions; runtime events for routine threads go through the lane
  (index.ts:6610), and the synchronous uses at 6844-6974 read the mirror plus a Node-side prediction, or are changed
  (Q1); boot order changes so steps at index.ts:9162-9233 wait for the child. Not started without Q1.

## 4. Test plan

- **Clock**: `P/core/clock.py` (`Date.now` semantics: integer ms) reads, in sealed tests only, the same
  `resume-clock-ms` skew as Node's hook, so both runtimes share one moved clock; a new sealed seam shortens
  `DUE_CLOCK_MS` (otherwise a jump waits up to 60 s for the shared interval). Unit and crosslang tests inject `now`.
- **Crosslang parity, in process** (like kb_store_driver.ts): Node's managers with stub options vs the ports, same
  seeded sequences (create/update/remove/runNow/enqueue/merge/cancel/runtime events/holds/limit re-times/clock jumps of
  59 s, 12 h - 1 ms, 12 h, 12 h + 1 ms, days; DST; restart = rebuild from the file). After each step compare: emitted
  frames, the callback sequence (createTask/startTurn arguments), and file bytes. >= 2,000 sequences of <= 60 steps.
- **Black-box contract** (pytest, real server, fake engines, shared clock): daily, weekly, interval with window,
  once, cron, limit reset; late by 1 min / 11 h 59 / 12 h 01 (`missed`); overlap skip and queue; skipped-while-waiting
  receipt once; superseded wait; timeout; busy deferral and the 30 min notice; runOnStartup with and without a launch
  id; checks' 2 min boot hold; webhook dedupe, filter, rate 429, pending 429, 401, 413; wait fire/expire/stop/busy chat;
  app-event merge. Compared TS vs owner: statuses, bodies, SSE frames, fake-engine prompts (FAKE_CLAUDE_TEXT_LOG), files.
- **Restarts** (count turns started per occurrence and per delivery: exactly TS's number): TS -> Py, Py -> TS, Py -> Py,
  with a run queued, running, waiting, waiting on a hand-off, and already retried once; kill -9 of the whole server at
  sealed crash points (after the due commit before emit; after `running` before `startTurn`; between create-task and
  `running`; between routines.json and webhooks.json; between a wait's remove and its follow-up; before an app cursor
  save); kill -9 of **the child only** mid-turn (no requeue, buffered events replayed, 503 while down); stdin closed
  mid-commit (not committed).
- **moveFreeze**: frozen at boot (no tick RPC, no turn, only boot recovery written); freeze with a tick in flight;
  thaw runs overdue work at once (move-freeze-thaw.test.ts:57-65); `automations:"off"` runs nothing; export-only never
  lifts; backup pause/resume around an owner.
- **Rollback round trips**: TS -> Py -> TS -> Py with operations in each phase; files and Node's lists equal an all-TS
  run's; a damaged file in each phase behaves as TS (routines/webhooks/app triggers unreadable 503; waits dropped).
- **Deliberate bugs, each alone, each caught**: catch-up at `<` 12 h; `initialOccurrence` as max(at, now);
  publish before commit; requeue without `retried`; recovery on a child relaunch; no re-entry guard; `scheduledFor =
  pendingAt` for intervals; two queued runs under `queue`; a late limit reset marked missed; a checks routine missed;
  `skipNeedsNotice` ignoring `lastSkippedAt`; `startupLaunchId` ignored; receipts window `>` for `>=`; receipts evicted
  instead of 429; active runs evicted at 2,000; `undefined` written as `null`; a key moved by `undefined`; pretty
  routines.json or compact waits.json; Python's `json.dumps` defaults; the rate window persisted or reset per request;
  dedupe by `deliveries` only; the body read before `authorize`; webhooks.json before routines.json; the wait follow-up
  before the remove; a Python clock ignoring the skew; lane reordering; `fallback: true`; a write by a child not
  launched as owner; a tick sent while frozen.

## 5. Hazards, what is not safe, decisions

- **Not safe**: two owners of any of the four files at any time (a TS fallback, a switch at run time, an old child);
  restart recovery on a child relaunch; Python listening on TCP or starting turns outside a Node request; the child
  holding the broker token or doing SSRF-guarded fetches; splitting routines.json; Python's own prompt bytes before
  Slice 10; a data-format change without approval; real patient data in shadows.
- **Known differences kept**: Node readers see a state one reply behind; background ticks a round trip late;
  automation pauses while the child is down; the in-memory webhook rate window and app-event failure counts reset on
  any restart (as TS's do).
- **Problems found (not migration work)**: a damaged waits.json is dropped silently and overwritten (waits.ts:163-172),
  unlike the other three; a 400/413 thrown inside `receive` (room-post checks) is recorded twice, by `rejectAttempt`
  (webhooks.ts:630-633) and by the ingress (webhook-ingress.ts:146-152) (read, not run); a crash between a wait's
  remove and its follow-up loses the follow-up (waits.ts:368-369, inferred).
- **Open questions (the user's decisions unless marked)**:
  1. **(user)** Move routines.json in Slice 7 (step g) or **defer it to Slice 10**, ending Slice 7 at a-f (recommended:
     the run lifecycle belongs to the turn runtime, and index.ts:6610 uses its result synchronously).
  2. **(user)** Keep the 8800 listener in Node and forward (recommended; DECISIONS 2), or let Python listen on TCP.
  3. **(user)** May the child check webhook secrets and hold `webhook-key` (the address hand-out needs it), or not?
  4. **(user)** App triggers: Node keeps the broker token and poll (recommended), the child holds it, or they stay Node.
  5. **(user)** Accept that automation pauses while the child restarts (no fallback), and the one-reply mirror lag.
  6. **(user)** No data-format bump (proposed); approve the sealed test seams (`DUE_CLOCK_MS`, the shared skew).
  7. (architecture) Prompt composition stays in Node (proposed) or is ported with golden bytes.
  8. (unknown) When `onDispatchError` fires relative to `startTurn`; whether any caller of webhooks, app triggers or
     waits runs inside `batchSaves`; libuv's F_FULLFSYNC fallbacks (as 4c).
