# Slice 4 step b2: Ask served by Python through a Node bridge (`knowledge-ask`)

Read-only discovery of 2026-11-25. `S` = `be/ai/server`, `P` = `be/app/src/clinicle_app`. Line numbers are as of commit
4cfcb4f5 (on no branch; kept by the local tag `spec-base/slice-4b2`) plus the uncommitted tree at the time of reading. Other agents were editing `be/` meanwhile (by the end:
`knowledge-base/answer.ts` +184 lines for the b1 review, `data-room/sync.ts`, `chief-router/passages.ts`), so answer.ts
numbers here are 4cfcb4f5's; re-check every number before editing. Parent spec: [slice-4-knowledge-base.md](slice-4-knowledge-base.md) (b2, "Model calls
and the Node bridge", "Not safe"). Nothing here was run; behaviour not determinable from the code is marked **unknown**.

## 1. Ask in TS mode (the oracle)

Before the handler (index.ts): visibility 404 `{"error":<hidden>}` (:13335-13338), access gate 403 (:13338; null for
KB paths), member narrowing `onJsonBody` (:13341), admin and always-on audits (:13342; neither records Ask:
routes/always-on-audit.ts:31-40), then `dispatchRoutes` (:13355) with the Python forward first (:9807 `unshift`).
Handler (S/routes/bot-knowledge.ts), in order; every answer is `json()` with `cache-control: private, no-store`:

| # | Step | Answer | Line |
|---|---|---|---|
| 1 | ROUTE match (`KNOWLEDGE_ROUTE` :20), sets no-store for any method | | :407-414 |
| 2 | `exists` | 404 `{"error":"No such agent."}` | :415 |
| 3 | `ask()` (rightsFor :175-182) | 403 `{"error":"You cannot ask this agent’s Knowledge Base."}` | :591 |
| 4 | `on()` (store read) | 409 SWITCHED_OFF (:29); a store throw -> 409 STORE_NEWER / 503 STORE_UNAVAILABLE via the routes catch | :592, :620-628 |
| 5 | `readBody(req)` (harness/http.ts:38-80, limit 1,000,000, gate `onParsedBody` checks) | throws -> index.ts:15963-15968: 413 `{"error":"body too large"}`, 400 `{"error":"invalid JSON body"}` or the gate's refusal | :593 |
| 6 | `askInput` (:67-73: strict; question trim, 1..2000; scope strict, mode only/except, 1..32 ids) | 400 `{"error":"Enter a question of up to 2,000 characters and select valid files."}` | :594 |
| 7 | `ask()` again | 403 as 3 | :595 |
| 8 | `documents = searchable(botId)` (store + Data Room, :242) | store throw -> 409/503 | :596 |
| 9 | a selected id not in documents | 409 `{"code":"knowledge_scope_changed","error":"The selected files changed. Check the current files and ask again."}` | :597-602 |
| 10 | `cancel` AbortController, `res.once("close", abort)` | | :604-606 |
| 11 | `answer()`: `draining` | 409 `{"code":"knowledge_still_finishing",...}` | :331 |
| 12 | `answering` | 409 `{"error":"This Knowledge Base is answering a question. Try again when it finishes."}` | :332 |
| 13 | `scoped = documents().filter(inScope)` (2nd store read, outside the try: throw -> 409/503) | 422 `{"error":"There are no searchable files in the selected scope."}` | :333-334 |
| 14 | `protection.authorize` (**writes an audit row**, guard.ts:73-75, :51-57) | 403 MODEL_NOT_ALLOWED (:22) | :335-336 |
| 15 | `writer` (`sideJobs.text("knowledge-base")`, index.ts:12704) | 503 `{"error":"This agent needs a connected model that supports Knowledge Base answers."}` | :337-338 |
| 16 | `deidentify` = alwaysDeidentify or destination not local (or hostedReader, chat only) | | :341 |
| 17 | lock `answering.add`; `timeout = AbortSignal.timeout(ASK_TIMEOUT_MS=120_000)`; `deadline = any(cancel, timeout)` | | :345-352 |
| 18 | `ranking` only with an embedding URL; `rank` = `unchanged()` then ranking, **wrapped, so `cached` is dropped** | | :365-366 |
| 19 | `maxOutputTokens = 700 * max(1, questionParts(question).length)`; `call` = throwIfAborted + `writer.generateText(prompt, {signal: deadline, timeoutMs, responseFormat:"json_object", maxOutputTokens})`; `generate` = `unchanged()` (allowed -> on -> sameFiles, :360-364) + `protection.guard(call)` | | :368-377 |
| 20 | `answerFromKnowledge(question, scoped, generate, rank, individual=Boolean(embeddingUrl), {deidentify})`, raced by `untilAborted(pending, deadline)` (:58-65) | | :378-380 |
| 21 | post-checks: client gone -> null (nothing written); !allowed 403 (3's body); !on 409 SWITCHED_OFF; !sameFiles 409 SCOPE_CHANGED (:26); else `decorate` (:245-259) | | :381-385 |
| 22 | catch, in order: gone -> null; SwitchedOff 409; ScopeChanged -> allowed() ? 409 : 403; DataProtectionRefusal -> `unmasked-identifiers` 422 NOT_PROTECTED (:23) else 403; StoreVersion 409; StoreUnavailable 503; `timeout.aborted` 504 `{"error":"The model took too long to check the sources. Try one question or select fewer files."}`; InvalidKnowledgeReply 502 `{"error":"The model returned an unreadable answer. Try again or choose another model."}`; else 503 `{"error":"The model could not answer right now. Try again or check the agent’s model settings."}` | | :386-397 |
| 23 | finally `releaseWhenSettled(botId, work)` | | :398-400 |
| 24 | 200: `scope ? {...answer, scope:{mode, files: documents(step 8).filter(selected).map({id,name})}} : answer` | | :611-613 |

**Lock.** One Set per process, shared with `chat.ask` (:647-667: `POST /api/internal/knowledge/base`, the pre-turn
`knowledgeAutoAnswer` index.ts:12338-12343). Held from step 17 until the outcome, then `draining` while `work` (the
pipeline promise) is unsettled, at most `drainLimitMs` (default 120,000, :281-303; logs a warning when it gives up).
**Deadline** starts at step 17 and covers model, embedding and pipeline CPU. On expiry the route answers 504 at once;
`work` stops at its next call (`throwIfAborted`). **Client close** aborts the same deadline: in-flight calls abort,
nothing is written, the lock drains. A client that leaves before :606 is not noticed (no listener yet).

**Writes** (all Node): `DATA_DIR/audit/ai-outbound.jsonl` (index.ts:942): one `knowledge-base`/`text` row at step 14
(characters 0); per `generate`: a refused `unmasked-identifiers` row when hosted and `deidentify(prompt).text !==
prompt` (guard.ts:144-151), else a `knowledge-base`/`text` row with `prompt.length` (:152), then the registry
instance's `conversation`/`text` row (guard.ts:119-126). Usage: `booked` (side-jobs.ts:126-147) checks the budget, then
books one row per call that reports usage, thread `knowledge-base-<uuid>`, trigger `{kind:"bot"}`, into
`DATA_DIR/usage/<yyyy-mm>.jsonl` (usage-ledger.ts:77, :99). Milvus upserts of missing passages in `rank`
(embeddings.ts:181-225). A damaged store file is set aside by any read (steps 4, 8, 13, `unchanged`).

## 2. Bridge design

**Shape.** Node prelude (steps 1-4) -> forward.ts reads the body (5) -> Python `POST .../ask` -> `/v1/kb-ask-begin`
(Node: 6-17) -> Python's `answer_from_knowledge` (P/knowledgebase/answer.py:650) calling `/v1/kb-ask-generate` and
`/v1/kb-ask-rank` -> `/v1/kb-ask-finish` (Node: 21-24, or the mapped failure) -> Python replies Node's status and body.
Python decides no status; it runs the pipeline only.

**Node refactor (inside `createBotKnowledge`, so the Sets stay one).** Split `answer()` into `beginAnswer(botId,
question, options)` returning a refusal `AnswerOutcome` or a session `{question, documents:{id,name,passages}[],
hosted, individual, ranking, generate, rank?, finish(result), close()}`; `answer()` becomes begin + local
`answerFromKnowledge` + finish, so TS mode, `chat.ask` and the bridge share every Node step. The route's steps 1-4
become an exported `askPrelude(ctx)` used by both the TS handler and forward.ts; steps 6-9 + begin and 21-24 become
`ask.begin(auth, botId, body, signal, respond)` / `session.finish`. Session rules:
- `generate`/`rank` run steps 18-19's code (`unchanged()`, the guard, `call`, the same `ranking`), each raced by
  `untilAborted(_, deadline)`; the underlying promise is kept in the session's in-flight set (the "work").
- The **first failure fixes the outcome** with step 22's mapping, evaluated when the call fails (TS maps when the error
  surfaces), and Node answers the request with it through `respond` at once, as TS answers a failure (4b2a review);
  later calls are refused (401 once the request ended). `finish` returns the fixed outcome if any.
- On the deadline Node answers 504 itself through `respond` (below).
- `close()` (rid ended) closes the session; the lock is released by `releaseWhenSettled` once the session is closed
  (kb-ask-finish or rid end) **and** every in-flight call settled, capped by `drainLimitMs`. No call can start on a
  closed session, so releasing at kb-ask-finish equals TS's `finally`; forward's `done()` runs in the same tick as the
  reply write, so a client cannot see a difference.

**Host questions** (host.ts; dispatch `/v1/kb-ask-` before the `/v1/kb-` read branch at :310, whose :236 already
forbids non-read groups). All POST, signed as today; all answers 200 JSON unless noted. host.ts's server callback is
already async and awaits `readiness` (:261, :269); what is new is awaits as long as the deadline, cancellation through
the rid's signal (no need to watch the host connection: Python dying ends the rid), and per-rid session state, kept in
`createBotKnowledge` keyed by rid, not in host.ts.

| Question | Request | Reply |
|---|---|---|
| `/v1/kb-ask-begin` | `{}`: Node uses the body it read (inflight entry), never one from Python | `{refused:{status,body}}` (steps 6-15, store throws mapped as :620-628); `{answered:{status,body}}` (held-secret case, below: Node answered the request with it through `respond` first) or `{gone:true}` (the request ended first); `{session:{question,documents,hosted,individual,ranking}}`; 500 `thrown` as 4a (:311-318) |
| `/v1/kb-ask-generate` | `{prompt}` | `{reply}`; or `{failed:k}`, k in switched-off, scope-changed, refused (+`reason`), store-newer, store-unavailable, held, timeout, aborted, failed |
| `/v1/kb-ask-rank` | `{queries, passages}` | `{output: number[][] \| null}`; `{failed:k}`; 400 when the session has no ranking or a passage is not one Node prepared |
| `/v1/kb-ask-finish` | `{answer}` \| `{error:"invalid-reply"}` \| `{failed:true}` | `{status, body}` (fixed outcome, else 502 for invalid-reply, 503 generic for an app fault, else post-checks + decorate + scope wrapper) \| `{gone:true}` |

**What the app may send (4b2a review).** Each refusal decides the outcome and is counted and logged without content.
`kb-ask-generate` sends only a prompt the pipeline could build for the session: at most `knowledgeCallLimits(prepared
passages).prompt` units (instructions under 4,096, then 8 rows of a question, context and translation at 2,000 units x 6
and a quote and 3 passages at the longest passage's JSON length: 329,408 for 1,100-unit passages), opening with one of
answer.ts's own first lines (`opensAsKnowledgePrompt`), and no run of characters (`longestRun`) longer than its texts'
(2,000 units or the longest passage's, + 6), since de-identifying takes time to the square of a run (`failed`, 503).
For a masked session (`hosted`, a clinic's own model too) a prompt or query `deidentify` would change is refused before
the call, as the guard refuses it for a hosted model (`refused`/`unmasked-identifiers`, 422). A reply holding a held
secret (as heldInAnswer reads it: as is, folded, its parsed strings) is not given to the app (`held`, 503).
`kb-ask-rank` holds queries to at most 16, each at most 24,018 units, with the same run bound, and (4b2b) each to one
the pipeline ranks, rebuilt from what the app was shown: the question or a part as masked, `part (context)`, a
translation given, or `translation (prior)` (the first translation of the same reply, which has one for each query);
any other is refused (`foreign-query`, 503) and distrusts the app, whether it holds a held secret or not, before the
held secrets are read. Node accepts no query holding a held secret when it writes it: such a question is answered by
Node at begin, and such a plan or translation reply is not given to the app (`held-since`, 503); a pipeline query
holding one at the ranking was held since (`held-since`, 503, no distrust) (DECISIONS 36). `kb-ask-finish` takes
parts only as `answerPartsPossible` allows (the question's own `questionParts`, or a plan planQuestions keeps, asked only
for a question in one part joining several with evidence) and none holding a held secret.

No `/v1/kb-cached`: the route never asks it (step 18; parent spec, problem 6); Python passes `Ranking(rank, None)`.
Adding it would change which passages Ask ranks.

**Binding.** Refused 403 unless the rid's group is `knowledge-ask`; the agent is the path's (`knowledgeAskTarget`), never
a field; begin once per rid (409 after); generate/rank/finish need an open session for that rid; one call in flight
per session (the pipeline is sequential; 409 otherwise); a call cap (suggested 128; the pipeline's true maximum was
not derived) fails the session as `failed`; no call after a failure or after finish. A rid that ended is already
refused by `verify` (host.ts:230-231, 401). `kb-ask-rank` checks each passage against `searchablePassages(scoped,
masking)` (Milvus stores this text). `kb-ask-finish` validates the answer's shape (zod for `KnowledgeAnswer`) and that
every `source`/`conflict` names a scoped document, an existing passage, its name, and a quote that is a substring of
that passage as Node prepares it (the same `searchablePassages` call `decorate` makes); otherwise 503 generic + a log
line without content. `part.question` is checked as above.

**Held secrets.** Python's masking never scrubs them (answer.py:21, privacy.py `searchable_text`, core/redact.py
`held` identity), while Node's does at every masking step (S/knowledge-base/privacy.ts:27-36). So: (a) begin runs
the `answer` shadow's own library predicate, so b2 and the shadow skip the same inputs. At 4cfcb4f5 that is
`heldInLabelledPassages(documents) || heldInText(question)` (answer.ts:617, :722); the uncommitted b1 review being
written beside this spec widens it to `heldInRanking(question, documents, masking, {searched})` (folded forms, names,
prepared passages; `heldInText` is not exported). It needs `scoped`, so it runs inside `beginAnswer` after step 13; if
true, the session runs TS's own `answerFromKnowledge` (the same lock, deadline and rows), answers the request with its
outcome through `respond` once known, and begin returns `{answered}`/`{gone}`: such passages never leave Node, as
DECISIONS 13 requires for shadows. The app's begin question still waits for that answer: its host-question timeout for
`kb-ask-*` must be above Node's deadline (150 s, below), or the app would answer its own error first. (b) `kb-ask-generate` and
`kb-ask-rank` refuse a text where `scrubHeldSecrets(t) !== t` (`failed:"held"`, never sent; 503 generic). (b) fires only
when a model reply (a plan part, a translation) or a secret registered mid-answer carries a held value, which TS would
mask and carry on: a fail-closed difference, counted and logged without content.

**forward.ts / groups.ts.** Group `knowledge-ask`: `POST` and `^/api/bots/([\w-]{1,128})/knowledge/ask$`, `body:
"json"`, default limit, `fallback: true`, `noStore: true`, not `runsToEnd`, `prelude: "knowledge-ask"`, `timeoutMs`
180,000. New `prelude` hook (`(ctx) => Promise<boolean>`, given like `contexts`): after the readiness check (:48),
before the body read (:50); re-check readiness after it (PASS then, the body still unread). The inflight entry
(host.ts:161) gains `body` (the parsed body), `signal` (an AbortController aborted by `done()`, i.e. on the reply, on
Node's own failure, on client close via :99-103 -> `upstream.destroy()` -> :105-112) and `respond(status, body)`
(writes through `json()` unless settled, then `done()` and `upstream.destroy()`).

**Timeouts.** Node's deadline (120 s) always answers first: Node writes the 504 at the deadline and generate/rank
return `failed:"timeout"`. Backstops above it: Python's host-question timeout for `kb-ask-*` 150 s (P/core/host.py:27 is
20 s today: add a per-question timeout), forward's idle timeout 180 s (an upstream socket is idle for the whole answer;
the 30 s of `knowledge-read` would answer 504 PYTHON_APP_TIMEOUT). A Python fault after the deadline is invisible to
the caller.

**Python app dies mid-answer.** forward.ts answers its own 502 PYTHON_APP_BAD_REPLY (no-store); `done()` aborts the
session; in-flight calls abort; the lock drains. **No fallback once the body is read** (forward.ts:62-63; TS's
`readBody` cannot re-read the stream; calls already made are spent, audited and booked, so a re-run would duplicate
rows). A restarted child has a new key; old rids are gone.

**Python side.** `KnowledgeEndpoint.respond` (P/knowledgebase/routes.py:214-237) serves `POST .../ask` (today 404 at
:220-221; app.py:165 already routes it there). `answer_from_knowledge` is synchronous with synchronous callbacks
(answer.py:61, :68-73) and `HostClient` is async (host.py:118-150): run the pipeline with `anyio.to_thread.run_sync` on
a dedicated `CapacityLimiter` (not the default pool 4a's store reads use) and bridge each callback with
`anyio.from_thread.run(host.kb_ask_generate, rid, prompt)`; a `failed` reply raises a typed exception that the
pipeline does not catch (no `except` in answer.py's model path, :206-208 only). Every answer is `JsJSONResponse` with
no-store, including its own faults (a catch-all; Starlette's text/plain 500 would be piped raw without no-store).
HostThrew/HostError as 4a (:239-249).

**Same audit and usage rows** follow from: begin calling `authorize` exactly at step 14; every model call being Node's
own `generate` with the session's deadline, `timeoutMs`, `responseFormat`, `maxOutputTokens` (from Node's trimmed
question); identical prompts in identical order (b1's shadow result); Python never retrying or continuing after
`failed`; JSON round trips exact (lone surrogates escaped by `JSON.stringify` and `js_json_dumps`; `characters` is
UTF-16 length of the string Node receives).

**4b2b review (2026-11-25): the protocol as built.** The caller is answered only by Node, through `respond`: forward.ts
never sends a bridged group's reply on. begin answers `{session:{question,documents,hosted,individual,ranking,library,
heldEpoch}}` or `{ended:true}` (Ask's refusal, the question answered by Node itself, or the request ended); finish
always answers `{ended:true}` once Node has answered the request. begin takes `{}` or `{busy:true}`: the app runs at
most ASKS_AT_ONCE (16) answers, and Node answers the next one itself, as TS mode does, so concurrency matches TS. A
host question Node cannot read (a malformed body, a field of the wrong type, a finish of no known shape, an unknown
`/v1/kb-ask-*` path) stops the answer at once with Ask's generic 503; so does the app's reply when it comes before
Node's own answer (unless Node is answering the question itself). The app must ask begin within the group's
`firstQuestionMs` (10 s), or Node answers 504 itself. generate's prompt must carry the pipeline's JSON with only
passages Node prepared for the session and pieces of them (`knowledgePromptExcerpts`). `library` (the ids of every file
the agent's Ask could search) and `heldEpoch` (changes whenever the held secrets do, never showing them) let the app
drop prepared passages of files gone and clear them all when what is held changed; the app keeps at most 96 prepared
files and 8 Mi units once it serves Ask.

## 3. Forwarding hazards

| Hazard (parent spec) | b2 |
|---|---|
| A JSON body read before rights: an unauthorized caller's bad body gets 400, not 403/404 | The prelude runs steps 1-4 (404, 403, 409 off, store 409/503, no-store) before forward.ts reads anything; step 7 is repeated in begin |
| Raw bodies unsupported | Ask's body is JSON; forward's re-serialised copy (:60) is not used: begin takes Node's parsed body |
| Raw replies drop `x-content-type-options`/CSP | Ask replies are JSON; `cache-control` survives (:21, :140-143); the Python catch-all keeps every reply JSON |

## 4. Test plan

**Existing knobs** (S/testing/fake-claude-cli.ts:23-34, :511-531): `FAKE_CLAUDE_TEXT_LOG` appends `{prompt}` per
one-shot; `FAKE_CLAUDE_TEXT_HANG` never replies; `FAKE_CLAUDE_TEXT_FILE` holding `__FAIL__` exits 1;
`FAKE_CLAUDE_TEXT_ROUTES` picks a reply by marker; usage is fixed (:467-477). **None reaches Ask's model calls:** the
CLI is hosted (data-protection/destination.ts:28-39: only a loopback `openai-compat` is local), the default policy is
`local-only` (policy.ts:67), and approval needs an administrator file the server's uid cannot write (trust.ts:19-42,
policy.ts:176-187). Every fake-CLI Ask is 403 at step 14 with no prompt. Use it only for that step (TEXT_LOG stays empty
in both modes). Do **not** add a policy bypass. The stand-in is a loopback openai-compat stub (as in
routes/bot-knowledge.test.ts:21-34) that logs each request body (prompt, `max_tokens`, `response_format`, model),
routes replies by prompt prefix, returns `usage`, and can fail (HTTP 500), hang, delay, or block until released.

**Test-only hooks to add.** `OMB_TEST_KNOWLEDGE_ASK_TIMEOUT_MS` (QK9) read in index.ts only when
`OMB_TEST_SEALED_PATH=1` (the contract launcher sets it, launcher.py:124), clamped 1,000..120,000, passed as
`deps.askTimeoutMs` (replaces `ASK_TIMEOUT_MS` at :350 for both `timeout` and `timeoutMs`; the openai-compat driver
ignores `timeoutMs`, openai-chat.ts:1005, so a hang ends on the deadline, not a driver timer). Nothing else in product
code; drain and abort-ignoring engines are driver-level (`deps.drainLimitMs` exists, :158).

**Contract, black-box** (pytest, real server TS mode vs Python mode, 4a's harness and stub Ollama/Milvus;
`OMB_PYTHON_ROUTES=knowledge-ask`). Compared: status, cache-control, body bytes (ids masked); the stub's request log
(sequence and bodies); `ai-outbound.jsonl` lines minus `at`; usage rows minus `at` and the thread uuid (count, prefix,
distinctness kept); Milvus stub calls; the app's `served` count equals the forwarded POSTs. Steps:
- Every refusal in order: missing agent 404; hidden agent 404 (gate); paired guest 403 with a valid body **and** with
  invalid JSON / 1,000,001 bytes (must stay 403: prelude); off 409 with an invalid body; version-2 store 409 and
  folder-for-file 503 at the prelude; 413; 400 invalid JSON; 400 askInput (empty, whitespace, 2,000/2,001 units with
  astral characters at the edge, unknown key, `__proto__` key, `scope:null`, 0 and 33 ids, a bad id); 409 unknown id;
  422 empty scope; 403 hosted fake-CLI agent (audit row identical, TEXT_LOG empty).
- 200s: batched (no Ollama) and individual (stub Ollama: ranking, Milvus upserts); scope `only`/`except` (wrapper key
  order); a two-part question (`max_tokens` 1,400); superseded editions; a PDF upload cited with `page`, `revision`,
  `context`; a document with a lone surrogate; local masking (names stay, secrets redacted) on the stub.
- Failures: 502 (stub returns non-JSON twice: askForJson's retry seen in the log); 503 (stub 500 on the first call;
  no further prompts); 504 (stub hangs, test timeout 2 s; answered at ~2 s; lock drains then frees).
- Mid-answer (stub blocks the first reply until the test acts): file deleted -> 409 knowledge_scope_changed;
  switched off -> 409 knowledge_off; on a Team Cloud, access taken away -> 403; no prompt after the change.
- Shared lock: while one Ask (either mode) is blocked, a second Ask in the other mode -> 409 answering.
- Client disconnect: the stub sees its request aborted, no later prompt, the next Ask gets 409
  knowledge_still_finishing or 200 once settled, same as TS.
- Python mode only: the app killed mid-answer (502 no-store, lock freed, TS answers while it restarts); host socket
  gone (500 private).

**Driver level** (a Node script like tests/contract/answer_shadow_driver.ts: `createBotKnowledge` with injected deps
plus `createPythonApp` and the real forward/host): hosted masking (`alwaysDeidentify`, or a protection mock allowing a
hosted destination); guard 422 `unmasked-identifiers` with its audit row; a refusal mid-answer (403); no writer (503;
4a found every local engine has a text call); Data Room decoration (`link`, `origin`); a held secret (scrubber
registered: Node answers, Python never sees the passage); a writer that ignores abort (drain 409, warning, release at
`drainLimitMs`); the deadline while the Python thread is busy (Node's 504 on time). Node unit tests: group definition
(principal.test.ts style); forward prelude order, readiness re-check, `done()` aborting, `respond`; host binding (wrong
group, second begin, concurrent calls, call after failure/finish, cap, foreign passage, forged answer, held prompt).

**Deliberate bugs the tests must catch:** prelude after the body read; no no-store on the prelude's 404; begin
skipping the step-7 re-check; Python passing `cached`; a separate lock Set; lock freed at the deadline without drain;
session not aborted on client close (or `runsToEnd`); group timeout 30 s or host timeout 20 s (slow-stub tests, 35 s,
marked slow); Python continuing after `failed`; `maxOutputTokens` fixed at 700 or from the untrimmed question; no
`responseFormat`; `hosted` inverted; `individual` wrong (batched vs one part at a time); generate without
`unchanged()`; generate without the guard; the scope wrapper's `files` taken from `scoped` instead of step 8 (empty for
`except`); the held-secret gate missing; the answer check missing.

**Live evals (QK7):** none exist; to be defined and run on the demo services before b2 ships.

## 5. Hazards, not safe, split

- **Not safe:** a second lock in Python; any fallback that re-runs an answer after a model call; a policy bypass for
  tests; Python building prompts from passages that hold a held secret; enabling with real patient data (parent spec).
- **Unicode tables:** Python lower-cases and normalises with 15.1, Node with 18.0 (answer.py:21-24): text with newer
  characters can give different prompts (not a leak; different audit `characters` and answers). Run the b1 `answer`
  shadow on the target corpus first; `kb-ask-rank`'s passage check turns a masking drift into a 503, not silent drift.
- **CPU under one GIL:** the deadline includes Python's CPU; concurrent Asks on different agents share it (DECISIONS
  18). A Python thread cannot be cancelled; after a 504 it stops at its next host call. Measure p95 vs TS.
- **Data Room passages** cross the host socket per request (never stored by Python); their size is not bounded by the
  KB's 32-file cap (Data Room size: unknown; host.ts BODY_MAX 32 MiB caps Python's questions, not Node's replies).
- **Known differences kept:** Python's death mid-answer is 502 where TS answers; a held value in a model reply or a
  part's question is 503; a masked session's prompt or query `deidentify` would change (a translation holding a phone
  number) is 422 where TS sends it to a clinic's local model, and for a hosted model it is refused before the guard's
  own refused audit row is written.
- **Split:** b2a (Node only, behaviour unchanged, no group active): `beginAnswer`/session with TS and `chat.ask` on it,
  `askPrelude`, the test timeout, forward `prelude`/inflight `body`/`signal`/`respond`, host `kb-ask-*` with binding;
  gated by the existing route and chat tests plus the new unit tests. b2b: the group, the Python endpoint and thread
  bridge, contract and driver tests, deliberate bugs, live evals.

**Found while building 4b2a (to settle in 4b2b, before its contract compares audit lines).** In TS mode a ranking
cut by the deadline or by the asker leaving swallows the abort and returns null, and the pipeline runs on in the
background to its next model call, which writes one `knowledge-base/text` audit row through the guard before it
refuses (`throwIfAborted`): no prompt is sent. A model that ignores its abort and replies late does the same. Through
the bridge the raced call answers `aborted` or `timeout` and the app stops, so `ai-outbound.jsonl` has one row fewer.
Either accept and document the difference (the extra row records a prompt never sent) or have Node write the row the
TS pipeline would; decide before the disconnect and deadline audit comparisons are written. **Decided:** accept and
document it (DECISIONS 29).
Confirmed by the 4b2a review, through the route and `chat.ask`: never a usage row; the same next `unchanged()` also
re-reads the store, which can set a damaged file aside. Moving TS's `throwIfAborted` before the guard would remove the
row but change TS mode, so it is a separate decision.

The 4b2a review also corrected this spec: a part's `question` can be checked. In TS mode it is always one of
`questionParts(question)` or what planQuestions returns (a distinct normalised span of the masked question), so finish
holds the app to those (4b2a's review fixes).

**Open questions.** (1) Whether a contract test can make a clinic server (`clinicPrivate`, index.ts:784) to reach
hosted masking black-box: unknown. (2) The pipeline's maximum call count (for the cap); answered in 4b2a: at most 105,
capped at 128 (`routes/knowledge-ask-bridge.ts`, `ASK_CALLS_MAX`). (3) Whether `userErrorFields`/
`cloudLimitFields` (index.ts:15968) add fields to step 5's errors: assumed empty for plain `Error`s, not checked.
(4) Whether Node should answer from the prelude-only path when Python dies before begin (needs the TS handler to accept
a parsed body): not proposed. (5) Whether TS's gap for a client leaving before :606 should be kept in forward (it is
today: forward registers its listener after the body read, :99).
