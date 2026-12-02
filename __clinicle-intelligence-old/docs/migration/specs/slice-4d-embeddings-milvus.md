# Slice 4 step d: embeddings and Milvus reached from Python (httpx)

Read-only discovery of 2026-11-25 at commit 928d4af5 (= `main`; the tree also held uncommitted DECISIONS 29-30 and the
4c spec). `S` = `be/ai/server`, `P` = `be/app/src/clinicle_app`, `E` = `S/knowledge-base/embeddings.ts`, `V` =
`S/knowledge-base/vector-store.ts`, `B` = `S/routes/bot-knowledge.ts`. Parent: [slice-4-knowledge-base.md](slice-4-knowledge-base.md)
("(d)", "Still unported", "Not safe", problems 1-3 and 6). Probes were run on this Mac (Node 24.22.3, Python 3.13.18,
httpx 0.28.1) against a throwaway server on 127.0.0.1:0 only: no Milvus or Ollama was touched. **Unknown** = settled by
neither the code nor a probe.

## 1. Callers (all in Node today)

| Caller | Where | Reaches |
|---|---|---|
| View readiness | B:262-271 (`embeddingModelStatus` :268; `vectorStoreReady` = `defaultVectorStore().ping()`, index.ts:12713); Python asks it through `/v1/kb-readiness` (host.ts:277) | Ollama `/api/tags`; Milvus `collections/list` |
| Background preparation | B:321-335 -> `prepareKnowledgeVectors` E:102-129; started at B:653 (upload), :660 (GET view), :669 (switched on), :748 (edit) and by `/v1/kb-prepare-vectors` (host.ts:278-281) | Milvus has/create/load/query/upsert; Ollama `/api/embed` |
| Ask ranking: TS route, `chat.ask` (B:809-814), the bridge's `/v1/kb-ask-rank` (knowledge-ask-bridge.ts:349-363) | B:447-448: `ollamaKnowledgeRanking(url, deadline, fetch, 8_000, model, keepAlive)` behind `unchanged()`; the wrapper drops `cached` (parent problem 6); called at answer.ts:1118-1121 | Milvus query/upsert/search; Ollama embed |
| Warm-up | index.ts:12689-12692, ollama-keep-warm.ts:208-211 -> `warmEmbeddingModel` E:132-142 | Ollama embed `["Hi"]`, 120 s |
| Tests | embeddings.test.ts (memory store, :8); vector-store.test.ts (stub; live :76-95); semantic-eval.integration.test.ts (live) | see section 4 |

What Node decides: the URL (`loopbackEmbeddingUrl` E:58-71 over the agent's instance config, index.ts:12714-12717:
catalog `ollama`, `http:`, WHATWG hostname localhost, 127.0.0.1 or [::1], no userinfo, query or hash, path `/` after
`ollamaOrigin` strips trailing `/` and `/v1`, drivers/ollama.ts:33-35); the model (`OMB_KNOWLEDGE_EMBEDDING_MODEL` or
`qwen3-embedding:0.6b`, index.ts:12712, E:6); keep_alive (`keepAliveValue`: a number <= 0 or `"<n>m"`,
drivers/ollama.ts:16-19; undefined off Ollama, index.ts:12718-12721); and the texts (`knowledgePassageTexts`,
answer.ts:365-367, under Node's masking, which scrubs held secrets; HOSTED when `alwaysDeidentify` or the destination
is not local, B:326). **Neither 4b2b nor 4c needs anything from 4d**: both keep asking Node (4b2 spec section 2, 4c
spec :34-35, :112).

## 2. The TS behaviour (the oracle)

**Every request.** undici `fetch`, one at a time, **no retries anywhere**, `redirect: "error"` (a 3xx rejects with
`TypeError: fetch failed`, cause `unexpected redirect`: probed). Bodies are `JSON.stringify` strings sent as UTF-8
(lone surrogates `\udxxx`, U+2028/9 raw: probed). On the wire (probed): Ollama `content-type: application/json` plus
undici's `accept: */*`, `accept-language: *`, `sec-fetch-mode: cors`, `user-agent: node`, `accept-encoding: gzip,
deflate`, `connection: keep-alive`, `content-length`; Milvus the same with `accept: application/json` (V:54) and
`authorization: Bearer <OMB_MILVUS_TOKEN>` when the token is set. Timeouts are `AbortSignal.timeout`: one wall-clock
budget over connect, headers and body. A URL with userinfo is refused before sending (`Request cannot be constructed
from a URL that includes credentials`: probed), so such an `OMB_MILVUS_URL` fails every call. A proxy is used only
under NODE_USE_ENV_PROXY, by undici's rules, loopback included (P/core/outbound.py:60-73). **Nothing is logged**: E
and V have no console call and B:332-334 swallows; every failure becomes null, 0, a status or false.

**Ollama `/api/embed`** (`embedBatch` E:81-96): POST, keys `model, input, truncate:false[, keep_alive]` (keep_alive
only when not undefined, E:85). Non-2xx: body cancelled, throw. 2xx: `response.json()` (BOM stripped, bad UTF-8
replaced, JSON.parse: `1e400` is Infinity, big integers doubles); `embeddings` must be an array of exactly
`inputs.length`; each (`unitVector` E:73-79) a non-empty array of at most 4,096 finite numbers; length = `Math.sqrt` of
a **left-to-right** float64 sum of `n*n`; a zero or non-finite length throws; components `Float32Array.from(n /
length)`: float64 division, then round-to-nearest-even to float32, subnormals kept (7.1e-46 -> 1.401298464324817e-45,
7e-46 -> 0: probed).

**Profiles** (E:14-31): the key is the model up to its first `:`, case-sensitive (`QWEN3-...` is unknown). qwen3-embedding:
query `Instruct: Given a user question, retrieve passages that answer it\nQuery: <q>`, passage unchanged, floors
0.49/0.49; nomic-embed-text: `search_query: `/`search_document: `, 0.6/0.75; unknown: unchanged, 0.75/0.75. A key that
is an `Object.prototype` name (`constructor`, `__proto__`) gives no `query` function, and `rank` rejects (E:192 is
outside the try); the model is operator-set only.

**Milvus** (`call` V:51-64): POST `new URL("/v2/vectordb/<path>", base)` (the base's own path, query and hash are
dropped: probed), 15 s per call (V:34, :56), **not tied to the caller's signal**. The reply is read as text; not JSON
throws; `!ok || reply.code !== 0` throws (`code` must be the number 0: `false`, `"0"` or none throw). Key order as
written:

| Op | Body | When |
|---|---|---|
| `collections/has` | `{"collectionName":c}`; a truthy `has` is cached in `ready`, but the answer is `has === true` (V:72-77) | first use of a collection in a process; only "exists" is cached, never invalidated |
| `collections/create` | V:83-95: `collectionName, params{consistencyLevel:"Strong"}, schema{autoId:false, enableDynamicField:false, fields:[{fieldName:"id", dataType:"VarChar", isPrimary:true, elementTypeParams{max_length:"64"}}, {"vector", "FloatVector", {dim: String(d)}}, {"text", "VarChar", {max_length:"65535"}}]}, indexParams:[{fieldName:"vector", indexName:"vector_idx", metricType:"IP", indexType:"AUTOINDEX"}]` | first put into a collection not known to exist; on error `has` again and rethrow unless it now exists (V:96-99) |
| `collections/load` | `{"collectionName":c}`, errors ignored (V:100) | after create |
| `entities/query` | `collectionName, filter:'id in ["<hex>",...]', outputFields:["id"], limit:n`, per 200 ids (V:109-113) | `has` with ids, collection exists |
| `entities/upsert` | `collectionName, data:[{id, vector, text}]`, per 100 rows; `vector` = `Array.from(float32)` printed as doubles (0.1f `0.10000000149011612`, 1e-7f `1.0000000116860974e-7`, -0 `0`: probed); `text.slice(0, 65000)` in UTF-16 units (V:123-126) | `put` with rows |
| `entities/search` | `collectionName, data:[[q]], annsField:"vector", limit:n, filter, outputFields:["id"], searchParams{metricType:"IP"}`, one per 200-id slice x query, slice-major (V:134-146) | ids and queries non-empty, collection exists |
| `collections/list` | `{}` (V:150-157) | `ping` |

Before any call (V:66-70): collection `^[A-Za-z_][A-Za-z0-9_]{0,254}$`, ids `^[0-9a-f]{64}$` (JS `$`: no trailing
newline); empty ids, rows or queries make no call. Replies: `for...of` over `data` (a string iterates its characters;
an object or null throws); a hit counts only with a string `id` among those asked and a finite number `distance`;
**duplicate ids: the last position wins** (`new Map`, V:133), and a later hit for one id overwrites. `collectionFor`
(V:37-40): lower-cased, runs of `[^a-z0-9]` -> `_`, `_` trimmed, 120 chars, prefix `knowledge_` (`model` when empty).
Ids: `sha256(passage)` over JS UTF-8 (a lone surrogate is EF BF BD; E:52). The default store is memoized on success
only (V:164-166).

**Status** (E:153-177): GET `new URL("/api/tags", url)`, 2 s; non-2xx `unreachable`; names from `models[].name` and
`.model` strings, `sameModel` (E:149) -> `ready` or `model-not-pulled`; a thrown error -> `ollama-not-running` when every
cause is ECONNREFUSED (drivers/ollama.ts:101-105, an AggregateError for `localhost`), else `unreachable`. The
**promise** is reused for 5 s per `url#model` (concurrent callers share one request), 16 keys, the oldest inserted
evicted.

**prepare** (E:102-129): 0 while `url#model` is backed off; dedup by `Set` (first-seen order); `has` over every id
(failure -> 0); at most 3,584 missing; batches of 24 passage-profiled inputs, 30 s each (B passes no other); `put` with
the raw texts; stops at the first failure; never sets the back-off. B allows one run per agent (`preparing` B:318) and
ignores the count.

**rank** (E:189-221): backed off -> null; else the entry is deleted; queries profiled; one 8 s budget
(`any(caller, timeout(8000))`, started by the call, embeddings.test.ts:38-48) bounds the embeds only; `has` (15 s per
call, not cut by the budget); more than 96 missing -> null (no embed, no back-off); `throwIfAborted` (the budget spent
during `has` throws here and backs off); embed
`[...queries, ...missing passages]` in 24s; ragged or no dimensions -> null (no back-off); `put` the missing (vector of
the profiled input, text the raw passage; a passage twice in the pool is embedded and upserted twice); `similarities`
over every id; a score is kept when `>= minimum` and `distinctive`, else 0. `minimum` is `other` when the question has a
character outside `[\p{Script=Latin}\p{N}\p{P}\p{S}\s]` (u flag, E:45). `distinctive` (E:37-42): fewer than 8 ->
`s >= minimum + 0.05`; else population mean and SD (left-to-right sums; `**2`, equal to `x*x` in V8 on 10^6 random
doubles: probed), `spread > 0 && (s - mean) / spread >= 2.2`. Any throw -> null and a 30 s back-off on `url#model` (16
keys, FIFO) **unless the caller's signal aborted** (Ask's deadline or the asker leaving); its own 8 s timeout does back
off. `cached` (E:222-224): `has`, failure -> all false; Ask never asks it.

## 3. Python as the client (design)

- **Scope.** The transport only: `P/knowledgebase/vectors.py` (store has/put/similarities/ping, embed_batch,
  unit_vector, profiles, distinctive, minimum_for, rank, prepare, model_status). Node keeps deciding URL, model,
  keep_alive and masking, and **builds every text**: Python's masking does not scrub held secrets (DECISIONS 26) and a
  different text is a different id. Not ported: `loopbackEmbeddingUrl` (Node checks the URL only where it picks it,
  index.ts:12690 and :12716, never in the client, so 4d1's client checks nothing; 4d2 must check the URL where it
  enters Python, and refuse `data:` URLs, which Node's fetch serves), warm-up, readiness (it needs Node's decision and
  writer, and Node keeps its own client for chat, QK6).
- **httpx.** A client from `P/core/outbound.py` `fetch_client`, shared with the announcements download:
  `trust_env=False`, `follow_redirects=False`, `timeout=None`, no cookie jar (Node's fetch keeps none), and a new
  connection per request (undici drops a connection that sent bytes past its reply, which h11 would read as the next
  reply; it also lifts httpx's 100-connection cap, as undici has none). A request Node would send through a proxy
  (undici's `NO_PROXY` rules) is refused before anything is sent: Node tunnels with CONNECT, httpx would forward.
  Replies are read by `FetchReply`: gzip and deflate as Node's zlib reads them, 204, 205 and 304 as empty, and a head
  Node refuses (Content-Length with Transfer-Encoding, 16 KiB or more, control bytes) refused. Each request inside
  `anyio.fail_after` (httpx's timeouts are per phase, not a total); a 3xx raises; undici's headers (above) set
  explicitly, `accept-encoding: gzip, deflate` pinned; bodies `js_json_dumps(...).encode()`
  (P/core/jscompat.py:409-447: V8's number layout `js_number` :89-140, lone surrogates :156-161; equal to V8 on the
  float32 probes above); replies `utf8_decode(strip_bom=True)` (:266) then `js_json_loads` (:203); a URL with userinfo
  refused before sending. Milvus calls shielded from the caller's cancellation, as V:56.
- **Numbers.** Plain left-to-right loops for every sum: Python 3.13's `sum()` is compensated
  (`[0.1, 0.2, 0.3, 1e16, 1.0, -1e16]`: `sum()` 1.6, the loop and JS 0.0: probed); no `math.fsum`, `hypot` or numpy;
  every component `float()` first (`js_json_loads` keeps small integers as `int`, whose squares Python sums exactly);
  `math.sqrt`; `d * d`; float32 by `struct.pack("<f")`/`unpack` (no new dependency); "a number" excludes `bool`; `code`
  a non-bool number equal to 0; `has` cached by `js_truthy`, answered by `is True`.
- **Text.** A new `js_utf8` (pairs merged, lone surrogates -> U+FFFD, then UTF-8; 4c needs it for ids too);
  `js_slice(text, 0, 65000)`; `minimum_for` through `core/jsregex.py`, which has no `\p{P}` or `\p{S}` today
  (jsregex.py:31-36): add both to `core/jsunicode.py` from Node's tables (tests/fixtures/gen-jsunicode.mjs, DECISIONS 11).
- **Caches.** The same keys, caps, FIFO order and lifetimes: the back-off (30 s, set only as in section 2), the status
  tasks (5 s), `ready` per store, an injectable clock. Not shared with Node: each runtime backs off and caches alone.
- **Credentials: the user's decision (QK3, DECISIONS 23).** Ollama needs none. For Milvus: **(A)** a Node relay
  `/v1/kb-milvus` for the six paths and `knowledge_*` only, bytes passed through, Node adding the token; **(B)** Node
  hands URL and token to the child on stdin at launch, as the key (sidecar.ts:192), never in its environment
  (sidecar.ts:123-131); **(C, recommended)** the URL on stdin always, the token never: with `OMB_MILVUS_TOKEN` set, 4d2
  stays off and says so once. Trade-off: every shipped recipe runs Milvus with no login (devops/deploy/milvus/user.yaml:4,
  compose.yaml:48-51) reachable from the server's container, so there the child gains only the address and QK3 protects
  nothing new. Where an operator set a token, (B) gives a faulty or compromised child every right of that token on every
  collection of the instance, the Data Context Engine's included (agent-platform/vector-store.ts:10-12), drop and delete
  too; (A) limits it to the KB's reads and upserts, for one host hop per call. The child already reads the data folder,
  raw KB texts included (sidecar.ts:127), so what (A) protects is integrity, not confidentiality.
- **Switch (proposal).** `OMB_PYTHON_VECTORS=1` (environment, DECISIONS 4), read by Node at launch; effective for rank
  only with `knowledge-ask` on, and for prepare only while Python is the writer (DECISIONS 30), so each agent has one
  `preparing` gate. When on: begin's session gains `embedding: {url, model, keepAlive?}` (absent key for undefined,
  never null); a new `/v1/kb-ask-rank-permit {queries, passages}` runs every check of knowledge-ask-bridge.ts:349-359
  and `unchanged()` (B:448) and counts toward the call cap, after which Python ranks itself (`kb-ask-rank` refused while
  on); `/v1/kb-vector-texts {bot}` answers `{url, model, keepAlive?, texts}` or a skip where B:321-331 would start, and
  Python prepares in the background. The back-off's "caller aborted": Python's own request disconnecting (forward.ts
  destroys the upstream on Node's answer, 4b2 spec :139-141); whether that reaches the app in time is unknown.
  **Rollback:** unset the variable and restart; Node's client is still there, and both write one schema, the same ids
  and the same text cut, so each reads the other's vectors (tested).

**As built (4d2, DECISIONS 95 to 98; this replaces the Switch bullet where they differ).** Node's per-batch held checks
came after this spec, so a single permit and a single list of texts are not enough. Ask: `/v1/kb-ask-rank-permit
{queries, passages}`, then `/v1/kb-ask-rank-check {queries, passages}` (places in the permit's lists) before every
embedding batch and before the upsert, answered `{send: true}` or `{held: true}`. Preparation: a call of Node's own to
`/internal/kb-vectors`, during which the app asks `/v1/kb-vector-job {}` -> `{url, model, keepAlive?, ids}`,
`/v1/kb-vector-texts {known}` (then `{}`) -> `{texts}` | `{done: true}` and `/v1/kb-vector-store {}` -> `{places}`.
The launch line carries `vectors: {milvus: <origin>}`. The switch also stays off while the server's fetch takes its proxy
from the environment (`usesEnvProxy`), whether or not a proxy would apply: the client refuses a proxied request.

## 4. Test plan

**Transport parity** (`tests/crosslang/test_kb_vectors_parity.py`, `kb_vectors_driver.ts`, `kb_vectors_corpus.py`, as
test_kb_ask_parity.py). A recording stub (from test_knowledge_contract.py:63-189) answers from each case's script
(status, raw body bytes, delay, slow drip, reset, 3xx) and records method, path, headers and body bytes. Each case runs
Node's own `ollamaKnowledgeRanking`, `prepareKnowledgeVectors`, `embeddingModelStatus` and `createMilvusVectorStore`
(Date.now patched, short timeouts through their parameters), then Python's client on a fresh stub with the same script.
Compared exactly: the request sequence with body bytes; the headers the code sets plus the pinned undici set; results
(rows through `js_json_dumps`, so doubles compare exactly; counts; statuses; booleans; throws); then follow-up calls
that read state (inside and past the back-off and the 5 s reuse, `ready`, the 16/17-key eviction). At least 1,200
seeded cases: 600 rank, 300 prepare, 150 status, 150 store calls. Corpus: components 0, -0, 1, -1, 5e-324, float32
subnormals and halfway ties, 1e-7, 1e-6, 1e21, 1e154, 1e200 (overflow), 1e400, 2**53+1, 10^15 integers, strings, null,
bools, nested arrays; lengths 0, 1, 4,096, 4,097; ragged batches; counts unlike the inputs; 0, 1, 23, 24, 25, 48, 49
inputs (empty batches); 95/96/97 missing; 199/200/201/450 ids; 100/101 rows; 3,584/3,585 to prepare (a few); no
queries, no passages, neither; duplicate passages; 32- and 33-document libraries through `knowledgePassageTexts` (the
store's 32 cap: no 32 appears in E or V); unicode in passages and questions (astral, a lone high at the 65,000 cut, a
lone low, U+2028/9, NUL, U+FEFF, RTL, CJK, ZWJ emoji, combining marks; the floor rule on Latin, digits, punctuation,
symbols and JS whitespace against Arabic, CJK and U+200D); keep_alive absent, -1, 0, `"30m"`; models qwen3, nomic,
unknown, upper-case, `:x`, empty, 130 chars, `constructor`; Milvus `code` 0, 0.0, -0, false, `"0"`, absent; `has` 1,
`"x"`, true; `data` a string, an object, null; hits with string distances, unknown and duplicate ids; non-JSON, BOM,
bad UTF-8, an empty 204, 301; Ollama 200, 299, 300, 301, 404, 500; a closed port on 127.0.0.1, [::1] and `localhost`.

**Live** (opt-in `OMB_TEST_MILVUS_URL`, `OMB_TEST_OLLAMA_EMBED`, as semantic.live.integration.test.ts:26-27). Every
collection is `knowledge_it_<8 hex>_<slug>` through a renaming store (Node: the `store` parameter, E:102 and E:181;
Python: the same seam); a guard throws on any other name; all are dropped in `afterAll`/`finally` by prefix
(`collections/drop`, the pattern at :41-49); the shared `knowledge_qwen3_embedding_0_6b`'s row count is read before and
after and must not change (`collections/get_stats` on 2.5.4: unknown; else a query count). Cases: Node writes, Python
reads, and the reverse (identical has and search rows); one library prepared by each; a create race between the two
(one schema, both succeed); the semantic-eval corpus ranked by both with qwen3 (equal within a tolerance, as Ollama's
run-to-run determinism is unknown; floors and `distinctive` decisions compared). Fix both existing hazards here (test
files only, QK10): vector-store.test.ts:80 drops its collection; semantic-eval.integration.test.ts:71 ranks on a renamed
collection it drops, not the production one.

**Contract (4d2)**: test_knowledge_contract.py's stubs, TS mode against Python mode with the flag: embed and upsert
multisets identical (`prepared()`, :132-142), identical Ask stub logs, the back-off seen alike, rollback round trips.

**Deliberate bugs** (each alone, each must be caught): `sum()` or `fsum` for a length or mean; integer components left
as `int`; no float32 rounding; `json.dumps` bodies; keep_alive null when absent, or keys reordered;
`follow_redirects=True`; httpx per-phase timeouts (slow drip); back-off after the caller's abort, none after the own
timeout, 3 s, or keyed by URL alone; the status result cached instead of the task, or LRU eviction; "does not exist"
cached; `code == 0` taking `false`; Python `$` in the id check; slices of 201, 101 or 25, `>= 96`, 3,585 prepared; SD
over n-1, `<= 8`, `spread > 0` dropped, `>` for the margin; Python `\s` or no `\p{S}` in the floor; first-wins duplicate
ids; text cut by code points; `surrogatepass` ids; dedup in rank; the dimension check dropped; Milvus calls cancelled
with the caller (a timing test).

## 5. Hazards, not safe, split

- **Not safe:** Python building passage texts or deciding URL, model or masking; ranking in Python without
  knowledge-ask-bridge.ts:349-363's checks; a token in the child's environment; pymilvus (parent); live tests on the
  shared collections or without a drop; real patient data.
- **Two writers** of `knowledge_*`: Node's chat path keeps ranking and upserting (QK6) beside Python. Rows are
  content-addressed and upserts idempotent, so data cannot conflict, but DECISIONS 6 and the plan's "ownership moves"
  (plan :1219) are not met before step (e).
- **Lock and load:** with the permit, Node's lock no longer waits for Python's ranking (TS waits for the pipeline
  promise, B:338-358, :491-492); one ranking's tail can overlap the next question on Ollama.
- **GIL:** pure-Python `js_json_dumps` over 100 rows x 1,024 floats per upsert, and float32 work per batch, run under the
  app's one interpreter (DECISIONS 18): measure; a fast path is allowed only once the parity corpus proves it.
- **Stale `ready`:** a collection dropped while a process runs stays "ready" there (V:49, :73), so tests drop at the end.
- **Split:** **4d1** (no behaviour change, no credential, QK3 untouched): vectors.py, `js_utf8`, `\p{P}`/`\p{S}`, the
  parity suite, the live tests, the two test fixes; optionally a `vectors` shadow replaying Node's recorded replies
  (held-secret and size skips counted, DECISIONS 13, 21, 26). **4d2**, after 4b2b and 4c2 and the user's decisions: the
  flag, the launch handshake, `embedding` in begin, the permit, `kb-vector-texts`, contract tests, rollback.

## Problems found in the existing code (not migration work)

1. A passage text twice in a ranking pool (two files sharing a passage; answer.ts:1121 does not dedup) is scored only at
   its last position (V:133), the others 0, and is embedded and upserted twice in one request (E:197-207); what Milvus
   does with two rows of one primary key in one upsert is unknown.
2. Milvus calls ignore the caller's abort (V:56): after the asker leaves, an Ask's upsert and searches run on, up to 15 s
   each, and TS's lock waits for them.
3. An `OMB_MILVUS_URL` that does not parse throws at every `defaultVectorStore()` (V:45, :165): each Ask of an agent with
   a loopback Ollama answers 503 (thrown at B:447 inside beginAnswer's try, :427-482) and the view's readiness rejects.
4. A collection dropped while the server runs stays in `ready` until a restart: its upserts and searches fail meanwhile.

## Open questions

1. **User's decision:** QK3: relay (A), token on stdin (B) or address only and off with a token (C, recommended).
2. **User's decision:** accept two writers of `knowledge_*` while chat stays in Node (QK6), or defer 4d2 to step (e).
3. **User's decision:** whether 4d2 is wanted before (e) at all: 4b2b and 4c need nothing from it; its gain is the
   embedding JSON (roughly half a megabyte per 24-passage batch at 1,024 dimensions, an estimate) off Node's event loop.
4. **User's decision:** the flag's name and rules (`OMB_PYTHON_VECTORS`, a proposal).
5. Recommended, the user may prefer its own PR (as DECISIONS 22): fixing the two live-test hazards in 4d1.
6. Unknown: how httpx/anyio report a refused `localhost` on both families (to match `nobodyListening`); duplicate
   primary keys in one upsert; Ollama's determinism; `collections/get_stats` on 2.5.4; whether the app sees its
   request end before its next transport call.
7. The 4b1 status (plan :1187) says jsunicode gained P and S; jsregex.py:31-36 maps neither: check before porting.
   Answered: 4b1 added neither (Cc, Cf, Co and seven scripts only); the plan's 4b1 status is corrected, and P and S
   come with 4d1.
