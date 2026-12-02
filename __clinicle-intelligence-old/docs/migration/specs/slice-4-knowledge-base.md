# Slice 4: the Knowledge Base subsystem moves to Python

Read-only discovery of 2026-11-25 (Agent 1), at commit 62284543 (on no branch; kept by the local tag
`spec-base/slice-4`). `S` = `be/ai/server`, `P` = `be/app/src/clinicle_app`.
Probe scripts: the session scratchpad's `discover-4/probe/`. Decisions taken under the user's grant of 2026-11-25 are
in DECISIONS.md (entries 20 onward).

## Local services (probed)

- Milvus 2.5.4 at 127.0.0.1:19530: `knowledge_qwen3_embedding_0_6b` (id VarChar(64), vector FloatVector(1024), text
  VarChar(65535), IP, AUTOINDEX, Strong, 43 rows) and a leftover `knowledge_test_1795048152977` (S/knowledge-base/
  vector-store.test.ts:80 never drops it).
- Ollama 0.40.15 at 127.0.0.1:11434: `qwen3-embedding:0.6b`, `qwen2.5:7b-instruct` (+`-omb-32k`), `qwen3:4b-instruct-2507`.
- **No new dependency is needed**: httpx speaks Milvus REST v2 and Ollama. Node's real `ollamaKnowledgeRanking` and a
  Python re-implementation produced byte-identical `/api/embed`, `entities/upsert` (Float32 unit vectors) and
  `entities/search` bodies and rank rows. Do not add pymilvus.

## Routes (S/routes/bot-knowledge.ts)

Gate order for every KB path: CLIENT_ALLOW (request-auth.ts:502-509), visibility 404 (index.ts:13336-13338), access gate
(bot-access-gate.ts:35-38: null for KB paths except `GET .../original` needs `view`), member narrowing (index.ts:13341),
the Python forward (index.ts:9807), the TS handler (index.ts:12739). No admin-activity row; no SSE. The handler sets
`cache-control: private, no-store` on any ROUTE match (:306) and answers 404 `{"error":"No such agent."}` (:307) before
the method. Rights (`rightsFor` :130-137): edit = `level==="edit" && (sharedWorkspace || ownerOrAdmin)` or `manages`;
ask = `(shared || ownerOrAdmin) && level in {chat, edit}` or `manages`; canSwitch = exists && (deps.canSwitch ||
ownerOrAdmin || manages).

| Route | Lines | Notes |
|---|---|---|
| GET /api/knowledge-bases | :295-298 | bots the person can edit or switch; hidden and personal default bots left out (:203-212) |
| GET /knowledge | :413-417 | `KnowledgeBaseView` (:320-341, key order canEdit, canAsk, enabled, canSwitch, documents, dataRoom?, damaged?, model?, readiness?); readiness (:310-319) uses writer, `protection.decide`, `embeddingStatus` (Ollama tags, 2 s, 5 s cache), Milvus ping; **calls prepareVectors (writes Milvus) when canAsk && enabled** |
| PUT /knowledge/enabled | :418-426 | 403 !canSwitch; strict `{enabled}`; rights re-checked |
| POST /knowledge | :427-435 | 403/409 off; `uploadInput` (name <=180, .txt/.md/.markdown/.csv, no \p{Cc} or bidi; text no \0 or U+FFFD, <=128 KiB UTF-8; `replaces`); results replace-missing 409, same-name 409 + documentId, same-content 409, unsearchable 422, full (32) 422 |
| POST /knowledge/pdf | :436-476 | 415, 413 with `connection: close` before reading, 422s (unreadable, too many pages, too much text, no text), 429 at two reads; pdf.js child |
| DELETE /knowledge/damaged | :477-481 | |
| GET/PATCH/DELETE /knowledge/:id | :482-512 | PATCH results missing 404, same-name 409, same-content 409, unsearchable/other-type/not-text 422, unchanged/edited 200 + editedId |
| POST /knowledge/ask | :513-540, answer() :218-293 | refusals in order (see the catch at :278-289: client gone, off 409, scope 409/403, DataProtectionRefusal 422/403, store 409/503, timeout 504, InvalidKnowledgeReply 502, else 503); post-checks; `scope` |
| GET /knowledge/:id/original | :345-398 | revision `/^[a-f\d]{32,64}$/u`; 4 at once; Data Room via Drive (md5) or PDF file (sha256); `content-security-policy: sandbox`, `nosniff` |

Ask's `answer()` and per-bot lock (`answering` :159, `draining` :178) are shared with `POST /api/internal/knowledge/base`
(routes/knowledge-base-chat.ts:84-121), the pre-turn `knowledgeAutoAnswer` (index.ts:12336-12355) and `chat.ready`.

## Stores

- `DATA_DIR/knowledge-base/<bot>.json` `{"version":1,"off"?,"documents":[...]}` (compact JSON, zod output key order:
  characterize before porting). Documents `{id, name, passages>=1, text?, pages?, revision?}`; at most 32. Ids
  `sha256(name\0text)` over JS UTF-8 (a lone surrogate is EF BF BD); PDFs `sha256("pdf\0"name\0revision)`, revision
  sha256(bytes); renamed legacy `sha256("renamed\0"name\0oldId)`. Originals `<bot>.pdfs/<revision>.pdf`, written
  before the index; `prunePdfs` after every save. A file that fails to parse is quarantined **during a read**
  (`<bot>.damaged-<Date.now padded 15>-<4 random bytes hex>.json`, newest 3 kept); version > 1 throws. Atomic writes
  (atomic.ts: tmp, 0600, fsync with F_FULLFSYNC on darwin, rename); no cache; synchronous read-modify-write per change.
- Readers besides the routes: chat.ready/ask, `knowledgeBasePrompt`, `hasKnowledge`, chief routing, the platform's
  libraries list, knowledge-spaces, the workspace backup. `deleteForBot` (index.ts:9427) is a Node writer.
- Single writer: two writers of `<bot>.json` lose updates; one writer's `prunePdfs` can delete another's fresh
  original; Node's reads count as writes (quarantine).
- The Data Room index stays in Node (Drive and service-account credentials).
- Milvus `knowledge_<model slug>` (vector-store.ts): `has` (200-id slices), `put` (100-row upserts, text cut to 65,000
  units), `similarities`, `ping`; 15 s timeouts; `OMB_MILVUS_URL`/`OMB_MILVUS_TOKEN`. Ids are sha256 of the masked
  text, shared by all bots; upserts idempotent; nothing deletes KB vectors.

## Model calls and the Node bridge

Ask's calls are sequential: planQuestions (<=2), translatedQueries (askForJson, <=2), the answer and verify prompts,
supportedAlone, confirmConflict, follow-ups; individual mode answerOne per part; every askForJson retries once. Each
goes through `generate` = `unchanged()` + `guarded` (guardKnowledgeText: refusal audit row or a `knowledge-base/text`
row) + `call` (deadline, `writer.generateText` with timeoutMs 120000, `json_object`, maxOutputTokens 700 x parts) on
`sideJobs.text("knowledge-base")` (budget, usage row thread `knowledge-base-<uuid>`) over the registry instance (a
second audit row `conversation/text`). Embeddings are loopback Ollama only (no audit rows). Deadline: the client
closing or 120 s; the lock drains up to 120 s.

Bridge (none exists yet): split `answer()` into `beginAnswer` returning a refusal or a session (documents, deidentify,
individual, ranking, generate, rank, cached, finish), shared by the TS path and new rid-bound host questions:
`/v1/kb-begin`, `/v1/kb-generate` (typed errors: switched-off, scope-changed, refused+reason, store-newer,
store-unavailable, aborted, timeout, failed), `/v1/kb-rank`, `/v1/kb-cached`, `/v1/kb-finish`. Needs: async host
handlers, an AbortController per in-flight request (aborted by forward.ts's done() and client close), a Python-side
timeout above 120 s, the lock released when the rid ends and every bridged call settled. Forwarding hazards: forward.ts
reads a JSON body before Python checks rights (a bad body from an unauthorized caller would get 400, not 403/404), raw
bodies are unsupported, and raw replies drop `x-content-type-options` and `content-security-policy`.

## Still unported

answer.ts's model path (zod schemas; parseModelJson/askForJson; INVISIBLE and STRAY_GLYPH with \p{Co}; locateQuote
(UTF-16) and looselyLocated (code points); COORDINATION; planQuestions; translatedQueries (float `step`);
numberDisagreements; quotedSentence; findConflict/confirmConflict; supportedAlone; answerOne; the rest of answerTraced;
withStatus); language.ts dominantScript/textLanguage (\p{Script=Latin|Cyrillic|Greek|Hebrew|Hangul|Devanagari|Thai});
months.ts; the route's orchestration; jsregex tables Cc, Cf, Co, P, S, Script=Latin and the seven scripts; embeddings.ts
(profiles, distinctive with reduce and Math.sqrt, Float32 unit vectors, embedBatch with redirect error, caches and
back-off, loopbackEmbeddingUrl); vector-store.ts; the store (nameKey NFKC + \p{Cf} + lower, JS-compatible UTF-8 for ids,
Buffer.byteLength limits, quarantine, prunePdfs, atomic write). PDF extraction stays in Node (pdf.js; a Python library
would extract different text).

## Steps (each its own branch and PR, off by default, rollback by flag)

Order a -> b1 -> b2 -> c -> d (e deferred).

- **(a) `knowledge-read`**: GET /api/knowledge-bases, GET /knowledge, GET /knowledge/<id> served by Python; Node stays
  the only writer. Host additions `/v1/kb-facts` (rights, bots, decision, enforced, writer, Data Room view, embedding
  URL present, model), `/v1/kb-readiness`, `/v1/kb-prepare-vectors` (fire and forget, where :415 calls it), `/v1/kb-list`
  (Node's own list, which quarantines; Python falls back to it whenever its parse fails). Tests: store-reader parity over
  >= 2,000 generated files (BOM, invalid UTF-8, version 2, unknown keys, pages/revision mismatch, 33 documents, off,
  damaged, lone surrogates); contract TS vs Python (owner, client guest, missing bot, refused hosted bot, every readiness
  reason with stub Ollama and Milvus, damaged, superseded, editable); the stub Ollama sees the same prepareVectors calls.
- **(b1) `answer` shadow**: the whole Ask pipeline recorded (every generate prompt and reply, rank and cached) and
  replayed in Python; compared parts calls, prompts, rank, answer, raised. Held-secret and unsafe-row skips as in 3c-2.
  >= 5,000 full answers; deliberate bugs (locateQuote by code points, Python's \s, looselyLocated <8 vs <=8, a missing
  SAME_PUNCTUATION entry, "may" missing from AMBIGUOUS, 0.75 vs 0.7, the year rule, askForJson without retry, zod
  lengths in UTF-16, textLanguage > vs >=, an integer step, no single-source retry).
- **(b2) `knowledge-ask`**: Ask served by Python through the bridge, with a Node prelude (exists, ask, switched on)
  before the body is read; the lock, Data Room, store, rank/cached, policy, audit, ledger, budget and timeouts stay in
  Node. Contract: every refusal, 504 via FAKE_CLAUDE_TEXT_HANG (needs a test-only ask timeout), 503 via __FAIL__, scope,
  PDF decoration, local masking via an openai-compat stub, identical FAKE_CLAUDE_TEXT_LOG prompt sequences, identical
  usage rows and audit lines, the shared lock (409), client disconnect. Live Tier 3 knowledge evals (none exist yet).
  Superseded in detail by [slice-4b2-ask-bridge.md](slice-4b2-ask-bridge.md): the fake Claude CLI cannot reach Ask
  (a hosted engine, refused by the default policy), so its tests use a loopback openai-compat stub (DECISIONS 27).
- **(c) `knowledge-write`**: uploads, PATCH, DELETE, damaged, enabled served by Python with the prelude, per-bot
  serialized read-modify-write; PDF upload stays Node-fronted and calls a writer RPC; Node's readers stop quarantining
  first; `deleteForBot` calls the RPC; no format bump. State oracles (folder byte-identical after each scenario),
  random operation sequences, 32 parallel uploads, rollback round trips.
- **(d) embeddings and Milvus in Python** with httpx; transport-body parity over >= 1,000 cases; live tests on unique,
  dropped collections.
- **(e) the chat path through Python**: deferred.

## Not safe

Splitting the per-bot lock across runtimes; moving the writer before Node's readers stop quarantining; forwarding a
body-carrying KB route without the Node prelude; porting PDF extraction to a Python library; pymilvus; any of it with
real patient data.

## Problems found in the existing code (not migration work)

1. KB vectors are never deleted, even after a file is removed; for local-model bots the stored text is only
   secret-redacted, so identifiers stay in Milvus.
2. vector-store.test.ts:80 leaves `knowledge_test_<ms>` collections in a real Milvus.
3. semantic-eval.integration.test.ts writes to the production collection through the default store.
4. A document in answer.ts's prepared cache keeps its old masked passages: a held secret registered afterwards is not
   scrubbed from them until the entry changes.
5. forward.ts drops the PDF security headers on raw replies and reads bodies before rights are checked.
6. The Ask route never asks `cached`: routes/bot-knowledge.ts:366 wraps the embedding ranking in a new arrow function
   (since f92100b0) and so drops `ranking.cached`, and rankingPool never adds the passages that already have vectors.
   Only tests reach the shadow's `cached` path. Left as it is: changing it changes which passages Ask ranks (found by the
   Slice 4b1 review).
