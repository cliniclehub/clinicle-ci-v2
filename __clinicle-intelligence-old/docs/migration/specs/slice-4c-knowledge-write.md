# Slice 4 step c: the Knowledge Base's writes served by Python (`knowledge-write`)

Read-only discovery of 2026-11-25 at commit 928d4af5 (plus an uncommitted DECISIONS.md line). `S` = `be/ai/server`,
`P` = `be/app/src/clinicle_app`; line numbers are 928d4af5's. Parent: [slice-4-knowledge-base.md](slice-4-knowledge-base.md)
("Stores", "(c)", "Not safe"). Nothing was run but `node -e` probes of `path.extname`, `JSON.stringify`, hashing a lone
surrogate and zod 4.6.7's key order and lengths. What the code does not settle is marked **unknown**.

## 1. The TS write routes (the oracle), S/routes/bot-knowledge.ts

Before the handler: CLIENT_ALLOW (request-auth.ts:503-506: every KB write is client scope, so `adminAuditPlan` makes no
admin-activity row, admin-audit-plan.ts:24; routes/always-on-audit.ts records none), visibility 404, gate, narrowing,
and `workspaceMaintenance.request()`, counted until the handler returns (index.ts:13349-13351). `handle` (:567-759)
sets `cache-control: private, no-store` on any KNOWLEDGE_ROUTE (:21) match (:582) and answers 404 `{"error":"No such
agent."}` (:583) before the method, so every matched method of a missing agent is 404 (non-GET `/original` PASSes at
:578; DELETE `.../ask|enabled|pdf` and PATCH of a non-id PASS after the 404 check). `routes` (:767-773) maps
KnowledgeStoreVersionError -> 409 STORE_NEWER (:22) and KnowledgeStoreUnavailable -> 503 STORE_UNAVAILABLE (:42, logged
`knowledge: store unavailable <code>`, :173-180); anything else goes to index.ts:15963-15968 (its status or 500).
Bodies: `readBody(req)` (harness/http.ts:38-80: 1,000,000 bytes, decoded once as UTF-8, JSON.parse, `onParsedBody`
checks; 413 `body too large`, 400 `invalid JSON body`).

| Route | Checks, in order (all `json()`) | Store call, then |
|---|---|---|
| PUT `.../enabled` :663-671 | canSwitch 403 (:664 text); body; strict `{enabled: boolean}` 400 (:666); canSwitch 403 | `setEnabled` (no write if unchanged); prepareVectors if enabled && ask(); 200 view |
| POST `.../knowledge` :672-680 | edit 403 `You cannot edit this agent’s Knowledge Base.`; on() 409 SWITCHED_OFF (:39; a store read); body; `uploadInput` 400 (:676); edit 403. **on() is not checked again** | `add` -> `uploaded` |
| POST `.../pdf` :681-721 (stays in Node) | edit 403; on() 409; `?name`/`?replaces` 400; content-type 415; content-length > 30 MiB 413 + `connection: close`; `rawBody` (:53-61) 413; no `%PDF-` in 1 KiB 422; 2 reads at once 429; pdf.js 422 x4; text > 512 KiB 422; no passages 422; edit 403; on() 409 | `addPdf` -> `uploaded` |
| DELETE `.../damaged` :722-726 | edit 403 (body never read) | `clearDamaged`; 200 view |
| PATCH `.../<id>` :733-752 | edit 403; body; `knowledgeEdit` 400 (:736); edit 403. **No on() check** | `edit`: missing 404 (:740, with code), same-name 409 (:741, no documentId), same-content 409, unsearchable 422 (:743), other-type 422, not-text 422; unchanged 200 `{...view, editedId: target}`; edited: prepareVectors if ask() && on(), 200 `{...view, editedId: newId}` |
| DELETE `.../<id>` :753-757 | edit 403 (body never read) | `remove` false 404 (:755, no code); 200 view |

`uploaded` (:645-655): replace-missing 409 (:646), same-name 409 `{code, documentId: sameName(bot, name), error}`
(:648: a second read, first nameKey match over all files), same-content 409, unsearchable 422, full 422; otherwise
("added", or "unchanged" with no write) prepareVectors(bot) whatever the uploader's ask right, then 200 view. `view`
(:281-295) reads rights and list/damaged/enabled synchronously, so in TS it shows exactly this write, then awaits
readiness (Ollama 2 s, Milvus ping 15 s) only when canAsk && enabled. `prepareVectors` (:321-335) reads the store
synchronously and embeds in the background (Milvus only; loopback Ollama, no audit row). **No write lock exists**: every
store method is one synchronous read-modify-write, so the event loop serialises them; the awaits are the body read,
PDF extraction and the reply's readiness. Ask's `answering`/`draining` (:317, :336) and prepareVectors' `preparing`
(:318) are never taken by a write; Ask notices a write through `unchanged()` (:442-446, 409 scope changed). No usage or audit rows.

## 2. The store, S/knowledge-base/store.ts

- **File**: `DATA_DIR/knowledge-base/<bot>.json` = `JSON.stringify({version: 1, ...(off ? {off} : {}), documents})`
  (:262): compact, no trailing newline, `"`/`\`/C0 escaped (`\b\t\n\f\r`, else `\u00xx`), lone surrogates `\udxxx`,
  U+2028/9 raw (probed). Documents in zod's shape order (probed: id, name, passages, text, pages, revision; unknown keys
  dropped, so the next write of a file with extra keys drops them). New ones: add `{id,name,passages,text}` appended;
  addPdf `{id,name,passages,pages,revision}` appended; edit with text `{id,name,passages,text}` in place; rename without
  text `{...doc, id, name}` in place. A replaced file is removed from its place and the new one appended.
- **Write** (atomic.ts:51-75): tmp `${path}.${process.pid}.${randomUUID()}.tmp` opened `"w"` with mode 0600 (umask
  applies), written, `fsyncSync` (F_FULLFSYNC on macOS, :1-3), closed, `renameWithRetry` (EPERM/EACCES/EBUSY retried
  after 5, 10, 20, 40, 80 ms on every platform, :26-49); on error close, unlink tmp, rethrow. No directory fsync.
  `mkdirSync(..., {recursive, mode: 0o700})` for the folder and `<bot>.pdfs/`. `save` failures -> Unavailable; every
  save is followed by `prunePdfs` (:239-256: removes every entry of `<bot>.pdfs/` that is not a saved document's
  `<revision>.pdf`, tmp files included; ENOENT silent, other errors warned).
- **Read** (:216-232): `readFileSync` utf8 (U+FFFD for bad bytes, BOM kept); ENOENT -> empty and on; other errors ->
  Unavailable; JSON.parse; a numeric version > 1 throws VersionError (nothing renamed); zod failure -> `quarantine`
  (:206-215: rename to `<bot>.damaged-<Date.now() 15 digits>-<8 hex>.json`, mtime kept; delete all but the newest 3 by
  name in UTF-16 order; warn `knowledge: the Knowledge Base of agent <bot> was unreadable; it was set aside and an
  empty one started`) and return `{documents: []}` (a damaged file that was off comes back on). At most 32 documents.
- **Names and ids**: name = zod `trim` (JS whitespace), 1..180 code points (zod 4.6 counts code points, probed), none of
  `/ \ \p{Cc} U+061C U+200B U+200E U+200F U+202A-202E U+2060 U+2066-2069 U+FEFF`, posix `extname` lowercased in the list
  (`..txt` is `.txt`, probed; Python's splitext says no). Text: >= 1 code point, no `\0`, no U+FFFD,
  `Buffer.byteLength` <= 131,072 (a lone surrogate is 3 bytes). `nameKey` (:178-180) = NFKC, drop `\p{Cf}`,
  `toLowerCase`, on Node's ICU tables. ids: `sha256(name 0x00 text)` over JS UTF-8 (a lone surrogate hashes as EF BF
  BD, probed); PDF `sha256("pdf\0" name "\0" revision)`, revision = sha256(bytes); a rename without kept text (legacy
  file **or PDF**) `sha256("renamed\0" newName "\0" oldId)` (:372).
- **Order of each op**: add (:298-311) replace-missing, unchanged (id among all; no write), same-name (vs files minus
  the replaced one), chunk, unsearchable, same-content (same passages vs files minus the replaced), full (>= 32 minus
  the replaced), save. addPdf (:314-334) the same (unsearchable also when passages and pages differ in length), then the
  original saved before the index; a failed index save removes the original unless a file already used that revision.
  edit (:356-383) missing, not-text (PDF + text), other-type, same-name (others), no kept text (same name: unchanged;
  else renamed id), unchanged id, passages (chunk only if text given), unsearchable, same-content (others), save.
  remove (:396-402); setEnabled (:388-392); clearDamaged (:293-297, never reads the index); deleteForBot (:283-287: the
  index, `.pdfs/` recursively, the copies; tmp leftovers stay).

## 3. Every reader and writer of `knowledge-base/*`

| Who | Where | Calls | Renames a damaged file today |
|---|---|---|---|
| KB routes: views, overview, file text, original, Ask, preludes | bot-knowledge.ts:245-254, :297, :387, :521, :585, :609, :729 | list, damaged, enabled, original | yes |
| KB routes: writes | :648, :668, :679, :720, :724, :738, :755 | sameName, setEnabled, add, addPdf, clearDamaged, edit, remove | yes (read first) |
| chat.ready/ask, pre-turn answer, turn prompt | :801-821; index.ts:2025, :12336-12359 | enabled, list | yes |
| Ollama warm-up; chief routing library | index.ts:12690; :12745 | enabled, list | yes |
| Agent platform | host/agent-platform-host.ts:198; agent-platform/knowledge-spaces.ts:70, :126, :138 | list | yes |
| Python 4a reader | P/knowledgebase/store.py:160-205 (never writes); damaged -> `/v1/kb-store` (host.ts:261-266) | Node's list | via Node |
| Bot deletion | index.ts:9427 `deleteForBot`, in one try with `forgetBot` (:9426-9431), inside async deleteBotWithLifecycle (:9288) | rm | writer |
| Restore | index.ts:710, at start, before `createPythonApp` (:9807) spawns the child | whole folder | writer, before the app exists |
| Backup | workspace-backup.ts (raw copy in a worker, `.tmp` files included; only with no request in flight) | raw | no |

Nothing else touches the folder (grep of `be/` for it, `.pdfs`, `damaged-` and every store method).

**Why Node's readers must stop renaming.** The rename is by path and not atomic with the read (:220 vs :209): with a
second writer, a Node read of a damaged file can rename the good file Python just put in its place; the next write
then starts from empty and its prune deletes every original. **What it takes:** (a) a store mode fixed at start,
`createKnowledgeStore(dataDir, {writer: "here" | "app"})`. In "app" mode a parse failure returns `{documents: []}` (what
TS returns after setting aside, so every reader above gets what it gets today) with no rename and no log, `state(bot)`
says ok/damaged/absent for the host, and every mutating method throws (a missed path fails loudly instead of becoming a
second writer). (b) Setting aside moves to the writer: Python does it under its lock on its own reads (views, overview,
file text, so knowledge-read must be on) and before every write, and only when Node confirms the bytes do not parse.
(c) In "app" mode `/v1/kb-store` never renames and answers `{damaged: true}` instead of an empty list. **Safe while Node
is the only writer:** renaming nothing is never less safe; with the group off the mode is "here" and nothing changes
(Node renaming is safe today only because each store call is synchronous in its only writer).

## 4. Design: Python as the writer

**Single writer.** The writer is the app for the life of the process iff `OMB_PYTHON_APP=1` and `OMB_PYTHON_ROUTES`
names both `knowledge-write` and `knowledge-read` (activeGroups logs and refuses `knowledge-write` alone); it is never
switched at run time. The launch line (sidecar.ts:192) gains the active groups (the child sees no OMB_PYTHON_ROUTES,
:26-28), and the app refuses every write unless it is the writer. **One lock, in the app**: an `asyncio.Lock` per agent
id (FIFO, in memory, gone with the process; nothing on disk). Each mutation runs under it in a worker thread on its own
CapacityLimiter, the whole critical section shielded from cancellation (a cancelled request must not release the lock
while its thread still writes). Under the lock, in TS's order: the rights re-check (host), the store read (set aside if
damaged), the op, the writes, the prune, `kb-prepare-vectors` where TS calls it, and the reply view's store reads;
released before readiness. Node holds no lock and never waits on the app synchronously (it would deadlock with an app
that holds the lock and asks Node a host question). Node's own writers: route writes are forwarded; the PDF upload and
`deleteForBot` call the writer RPC; setting aside is the app's; restore runs before the child exists; backups only read.

**While the app is down.** The write group has `fallback: false` (503 PYTHON_APP_UNAVAILABLE, no-store): a TS write
passed on at forward time runs after awaits, by when a new child may be ready and writing. The PDF route answers the
same 503. `deleteForBot`: if `sidecar.status() !== "ready"`, Node runs its three removals itself in one synchronous
block. That is safe because the app touches the store only while answering a request or RPC this server sent, `sign()`
needs "ready" (sidecar.ts:250-252), and any other status means the ready child has exited (`onGone` :218-232) or the
new one has been sent nothing. While closing (status still "ready", key null, :263-282) or when the RPC fails, today's
catch runs (warning; forgetBot skipped). Invariant under test: the app never writes at start, in the background, or
for another group's request.

**The writer RPC (Node -> app).** `POST /internal/kb-write/<op>` on the app socket, signed as shadow.ts:124-128 signs
(no group matches `/internal`, so no client reaches it). Node registers an inflight entry `{auth, path of the caller's
route, group: "knowledge-write", op}` for its rid so the app may ask host questions, and deletes it when the RPC settles.
- `add-pdf {bot, name, replaces?, passages, pages, bytes: base64}`: under the lock, `kb-rights` edit (403 as :718) and
  on from its own read (409 as :719), which also refuses a write for an agent deleted meanwhile; then addPdf exactly.
  Reply `{result, documentId?}` (same-name's id from the same read, not a later one), `{refused: "newer" | "unavailable"}`
  (Node throws the matching error so `routes` answers 409/503) or `{status, body}`. Node then runs `uploaded` with its
  own view (read after the lock is released: a concurrent write can show, which TS never does). The app caps this path
  at 48 MiB (30 MiB as base64 plus passages). 30 s timeout -> 504 PYTHON_APP_TIMEOUT; app down -> 503.
- `delete-bot {bot}`: under the lock, the three removals; `{failed: code}` makes Node throw into :9429's catch.
  Called after `store.deleteBot`, and awaited.

**The port, P/knowledgebase/writer.py.** Reuses store.py's read and parse (4a parity), chunks.py `chunk` and
`node_extname` (3c-1), jscompat (`js_json_dumps`, `js_trim`, `utf8_decode`, `utf16_key`), zodlike `code_points`. New: a JS
UTF-8 encoder for ids and byteLength (pairs merged, lone surrogates EF BF BD); nameKeys asked of Node (`/v1/kb-name-keys
{names}`), since Python's NFKC and lower-casing are Unicode 15.1 and Node's are newer (DECISIONS 11) and same-name
decides what is stored; copies named `f"{bot}.damaged-{ms:015d}-{token_hex(4)}.json"`, three kept by `utf16_key`. The
atomic write follows atomic.ts: the same tmp pattern (`os.getpid()`, `uuid4()`), `os.open(O_WRONLY|O_CREAT|O_TRUNC,
0o600)`, write all, `fcntl(F_FULLFSYNC)` on macOS (libuv's fallbacks if it fails: **unknown**, check the bundled libuv)
or `fsync` on Linux, close, `os.rename` with the same retry codes and delays, unlink on error, `makedirs(0o700)`, no
directory fsync. The app runs on macOS and Linux only (sidecar.ts:51-53): posix `extname`, no Windows rename cases. No
cache of store state; Node's log lines, on stderr; no commit once the app's stdin closed (a restarted Node must not
meet its old child's last write).

**Groups, prelude, forward.** `knowledge-write`: PUT `.../knowledge/enabled`, POST `.../knowledge`, PATCH
`.../knowledge/<64 hex>` with `body: "json"` (default limit, as TS's `readBody(req)`), and DELETE `.../knowledge/damaged`
and `.../knowledge/<64 hex>` with `body: "none"` (a json group's DELETE body would be read at forward.ts:66; TS never
reads one, so an invalid one must stay 200): two entries under one name, or a per-method body. `fallback: false`, `runsToEnd` (TS writes
and prepares vectors after the caller left), `noStore`, `prelude: "knowledge-write"`, 30 s (the view's readiness). Every
other method and path stays TS. `writePrelude(ctx)` in createBotKnowledge beside `askPrelude` (:774-783), run by
forward.ts:55-62 before the body: no-store; exists 404; enabled: canSwitch 403; POST: edit 403, on() 409 (and the store's
409/503); PATCH and DELETEs: edit 403. The Python routes (routes.py:220 refuses non-GET today): after the body,
`kb-rights` (403 for upload/PATCH/enabled, TS's second check; for a DELETE, missing -> 404 "No such agent.", no edit ->
403); never re-check on() for an upload; reply views without another prepare (routes.py:196-202 prepares on GET only);
`editedId` last. Forward re-serialises the body (forward.ts:74): duplicate keys collapsed, lone surrogates escaped.

**Host questions** for knowledge-write, bound to the group and the path's agent through a new
`knowledgeWriteTarget(method, path)` (reusing `knowledgeReadTarget` would take `/knowledge/enabled` for the overview,
host.ts:254-263): `kb-rights {bot, dataRoom}` (`rightsNow`, without the visibility re-check that `kb-facts` applies at
host.ts:272, since TS re-checks rights, not the gate), `kb-name-keys`, `kb-store` (non-renaming), `kb-readiness`,
`kb-prepare-vectors` (refused on DELETE paths). P/core/host.py:27's 20 s bounds a question asked under the lock.

**Rollback, no format bump (QK5).** Version 1 with Node's bytes. Taking `knowledge-write` out and restarting makes Node
the writer and its readers set aside again; nothing is migrated or rewritten. Copies the app set aside carry Node's
names, so `damaged`, `clearDamaged` and `deleteForBot` find them. Leftovers either runtime can leave: a `.tmp` beside
the index after a crash (never read, never removed) and an orphan original (pruned at that agent's next save).

**The app dying mid-write.** Temp-then-rename leaves the old or the new index; an original lands before its index, so a
death between leaves an orphan the next save prunes; the lock dies with the process. The caller gets 502
PYTHON_APP_BAD_REPLY (no-store; the body was read, so no fallback, forward.ts:76-77), or 504 after 30 s, **and the write
may or may not have landed** (TS has no such state). Writes answer 503 until the new child is ready; reads fall back to
Node. A write still running after Node's 504 completes under the lock, possibly after the request left the backup's
count (index.ts:13351).

## 5. Test plan

- **Writer parity in process** (crosslang, like kb_store_driver.ts): Node's store vs writer.py on copies of one folder,
  Node the oracle. Every op on each of 4a's 2,128 corpus folders, and >= 1,000 seeded sequences of <= 40 ops: add with
  names from a pool that collide by trim, NFKC (ﬁ, fullwidth, ①), `\p{Cf}` (U+00AD, U+200D), case (Kelvin sign, final
  sigma, İ) and a letter newer than Unicode 15.1, plus lone surrogates, 180/181 code points with an astral edge, `..txt`,
  `.TXT`; texts (CSV, tables, unsearchable, same passages by whitespace, 128 KiB +-1 byte with 3-byte characters and
  lone surrogates at the edge); replaces (present, missing, itself); addPdf with fixed bytes, passages and pages (shared
  revisions, length mismatch); edit (rename, text, both, PDF rename, kept-text-less files, other-type, not-text);
  remove; setEnabled both ways and unchanged; clearDamaged; deleteForBot; damage between ops (garbage, BOM, bad UTF-8
  in valid JSON, 33 documents, broken refine, unknown keys, version 2, nesting > 10,000, a folder for the file, mode
  0000); junk in `.pdfs/`. After each op: the result, and the tree identical (`listing()` masking, bytes, modes, types,
  `.pdfs/` recursed, no `.tmp`), damaged sources given fixed mtimes so `latestAt` compares.
- **Black-box contract** (pytest, real server TS vs Python mode, 4a's harness, stub Ollama, in-memory Milvus): every
  refusal of section 1 in order per route (a guest's 403 with invalid JSON and with 1,000,001 bytes; off 409 with an
  invalid body; version-2 409 and folder-for-file 503 in the prelude; 413; 400; each schema edge; a DELETE with an
  invalid body is 200; rights removed while a slow body arrives -> 403 after it); every store outcome; enabled both
  ways; damaged; PDF through the RPC (its refusals unchanged, success, same-name with documentId, replace pruning the old
  original); agent deletion with files. Compared: status, cache-control, body bytes, the folder after each step, the
  stub's embed calls (vectors prepared exactly where TS prepares them), the app's `served` count. Plus >= 200 seeded
  HTTP sequences of <= 25 operations, compared after each.
- **Concurrency** (Python mode, checked against TS replaying the app's recorded lock order): 32 parallel uploads to an
  empty agent (32 x 200, 32 documents, no tmp); 33 (exactly one 422 full); 8 same-name uploads (one 200, seven 409 with
  the winner's documentId); 8 agents at once; PATCH, DELETE and enabled mixed with uploads (no lost update); two PDF
  RPCs with text uploads and a DELETE of the PDF (originals equal the referenced revisions); agent deletion racing a
  queued write and a PDF RPC (nothing left).
- **Rollback round trips**: TS -> Python -> TS -> Python with operations and restarts in each phase; after each switch
  the folder bytes and Node's list/enabled/damaged equal an all-TS run's; back in TS, Node sets aside a file left damaged.
- **Faults** (sealed-test hooks in the app only): kill -9 before the rename, between an original and its index, and
  during delete-bot (folder is the before or the after; 502 no-store; the next save prunes); a write held past 30 s
  (504; it lands once; the next write sees it; the lock was held to the end); app down (writes 503, reads from Node,
  deleteForBot direct); stdin closed mid-write (not committed).
- **Deliberate bugs, each alone, each caught**: a Node reader renaming in "app" mode; set-aside without Node's
  confirmation or without re-reading under the lock; Python's own nameKey (no NFKC, no Cf, Python lower); ids with
  `surrogatepass`; byteLength in UTF-16 or code points; name length in UTF-16; `str.strip` for trim; `splitext`;
  `json.dumps` defaults, spaces, sorted keys or a newline; text before passages or pages before passages; `off` dropped
  or written false; no prune, prune before the save or outside the lock; the original after the index, kept after a
  failed save, or removed while shared; `full` before unchanged/same-name, or at 33; a replace not freeing a slot;
  same-content against every file; no lock; the lock released on cancellation; an upload re-checking on() after its
  body; edit not re-checked; the gate on the re-check (404 for 403); the prelude after the body; a DELETE's body read;
  `fallback: true`; no `runsToEnd`; deleteForBot direct while ready, or not awaited; documentId from a read after the
  lock; vectors prepared on a DELETE or an unchanged PATCH, or for an edit without ask() && on(); four copies kept or
  code-point order; tmp mode 0644; a write accepted by an app not launched as the writer. **Timings**: p95 per write in
  each mode, 32 parallel uploads' wall time, the fsync cost.

## 6. Hazards and what is not safe

- **Not safe** (parent): splitting the per-bot lock across runtimes (a Node lock, a lock file, or Node holding the app's
  lock across its view); moving the writer before Node's readers stop renaming; a body route forwarded without the
  prelude; a Python PDF extractor; pymilvus; real patient data. **Also not safe:** a TS fallback for any write; switching
  the writer at run time; a lock a cancellation can release; Python's Unicode tables deciding same-name; Python's parser
  alone deciding a file is damaged; `knowledge-write` without `knowledge-read`; reading a DELETE's body.
- **Known differences kept**: a 502/504 for a write that landed; a damaged file set aside at the app's next read or
  write of that agent (TS: at the first read anywhere), and Node's fallback view while the app is down shows it as empty
  with no `damaged`; the chunk shadow no longer sees uploads; the PDF reply's view can show a later write; warnings come
  prefixed `python-app:`; a deleted agent's files stay when the app is closing or its RPC fails, as today's failure path.
- **Known difference added in 4c2** (the user approved a limit, 2026-11-26): while the app writes, a PDF whose passages
  come to more than 16 MiB (UTF-8) is refused with the 422 `knowledge_pdf_too_much_text` (its words speak of 512 KB of
  text) before the app is asked; TypeScript takes it, as before. A long table header repeated in each passage can make
  them hundreds of times the page text, and two of the largest such PDFs took the app to about 2.6 GB. The longest
  header either side takes follows from the limit (`KNOWLEDGE_WRITE_HEADER_MAX`, `HEADER_MAX`: about 100 MiB). This
  replaces the 48 MiB cap proposed in section 4.
- **Problems found (not migration work)**: crash leftovers `<bot>.json.<pid>.<uuid>.tmp` are never removed and are
  backed up (they hold file text); deleteForBot ignores them; a failed deleteForBot skips forgetBot (index.ts:9426-9431);
  setting aside a damaged file that was off switches the Knowledge Base back on.

## 7. Split

- **4c1, no group, no behaviour change**: the store's "app" mode (section 3), `writePrelude`, the `knowledge-write` host
  questions and `knowledgeWriteTarget` (bound to a group not yet defined), the RPC client with its inflight entries,
  writer.py and `/internal/kb-write/*` (refused unless launched as the writer), the launch line's groups, the writer
  parity suite and its deliberate bugs. Gate: the TS route, store and `index.test.ts` tests unchanged.
- **4c2, the group**: the definitions and activeGroups' pairing rule, forward's bodiless DELETEs, the Python write
  routes and writer-mode reads, the PDF route and deleteForBot switched to the RPC in "app" mode, the contract,
  concurrency, rollback and fault tests. It cannot split further: once the app writes anything, PDF uploads, agent
  deletion and setting aside must already go through it.

## 8. Open questions

1. QK8 (DECISIONS 23, "deferred to step (c)") is written down nowhere: its subject is **unknown**.
2. deleteForBot while the app is closing or its RPC fails: keep today's warning (proposed), retry once ready, or refuse.
3. nameKey by host question (proposed; exact, one call per write) or by Node-generated tables (no call; NFKC is large).
4. Accept a write landing after Node's 502/504 as documented, or have the app re-check before the rename that its
   request is still open (best effort only)?
5. The RPC's PDF transport: base64 in JSON (proposed) or a raw body with the metadata framed beside it.
6. Should Node's readers in "app" mode also ask the app to set a damaged file aside (fire and forget), to close the gap?
7. The longest single write on the slowest supported disk (**unknown**), which sets the 30 s timeout's margin.

## Design review (2026-11-25, against 928d4af5)

An independent review, before 4c1 was finished, found no path traversal and no cross-agent write. It found gaps in time:
writes that outlive the process or the request that started them. 4c1 builds the fixes marked (4c1); 4c2 builds the rest.

| # | Severity | Finding | Fix |
|---|---|---|---|
| 1 | Medium, VERIFIED | After Node is killed outright, the detached child lives on and uvicorn waits for in-flight work with no limit (a commit landed 1.7 s after the parent died); the lease checks only Node's pid, so a new server can start and write too: a late save lost the new writer's index entry and its prune deleted that PDF's original | Node refuses to start over a live previous child, and the child ends itself on stdin EOF after a short grace (coexistence hardening); the writer holds `flock(LOCK_EX)` for its life and checks "parent gone" before every irreversible call (4c1) |
| 2 | Medium | Store mode, forward's groups and the launch line could each compute "writer" separately | One exported `knowledgeWriter: "app" \| "here"`, computed once after `enabled`, the pairing rule and the win32 refusal, with a start-up assertion (4c1) |
| 3 | Medium-low | The per-agent `asyncio.Lock` is not re-entrant: a read under the lock that sets a damaged index aside (DELETE `.../damaged` with a damaged index) would deadlock the agent until a restart | A "lock held" token so reads under the lock take a lock-free path; never two agents' locks at once (4c1) |
| 4 | Low-medium | A 504 that lands, and writes that outlive Node's request accounting: a backup or move-freeze `forget()` can overlap the file-system phase; PATCH or DELETE retried after a landed 504 answer 404 | A `kb-commit {rid}` handshake before the rename (a committing request is not answered 504) and a `quiesce` RPC from the backup's flush and from move freeze/forget (4c2) |
| 5 | Low-medium, VERIFIED | `os.makedirs(..., 0o700)` leaves `knowledge-base/` 0755 under umask 022 where Node gives 0700 | `os.mkdir` per level (4c1) |
| 6 | Low | Agent deletion over the RPC: partial deletions on timeout, `forgetBot` skipped, `shutil.rmtree` raising on a symlinked `<bot>.pdfs` where `rmSync` unlinks it | Port `rmSync` exactly; direct removal once the app is gone; `forgetBot` always (4c1) |
| 7 | Low, VERIFIED | Base64 in JSON breaks legal input (a 512 KiB text with a repeated 20,000-character header gives a 58.3 MiB body), and nothing bounds RPC payloads in flight | Raw bytes with a small JSON header; the PDF slot held until the RPC settles (4c1; DECISIONS 33) |
| 8 | Low | A damaged file is confirmed by path, not by bytes | Confirm a digest of the bytes read, checked again before the rename (4c1) |
| 9 | Note | Node's sequences of reads are no longer snapshots once another process writes; `damaged()` can throw ENOENT between `readdirSync` and `statSync` | Recorded; contract cases in 4c2 |
| 10 | Spec corrections | A missing file reads as on, and what refuses a deleted agent is kb-rights, which must be asked under the lock; `move-freeze.ts:132 forget()` and `ensureDirs` also touch the folder; libuv's macOS fsync falls back F_FULLFSYNC, then F_BARRIERFSYNC, then fsync (to verify against the bundled build); a host failure after the rename must not turn a landed write into an error | Applied in 4c1 and 4c2 |

