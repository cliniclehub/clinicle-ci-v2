# Slice 6: the data-protection policy and the outbound audit writer

Read-only discovery of 2026-11-25, at commit 928d4af5 (= `main`). `S` = `be/ai/server`, `P` = `be/app/src/clinicle_app`.
Plan: [Slice 6](../../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-6-data-protection-policy-and-audit-writer)
("the audit writer moves to Python, so the hash chain has one writer"; Node stops, Python continues from the last
`seq`/`prev`; the chain and the syslog anchors stay continuous). Probes: the session scratchpad's `s6/probe.mts` (Node
24.22.3 and 22.23.4, identical output) and `s6/probe2.mts` (24.22.3), run against the real `audit.ts` and `guard.ts`.
Behaviour the code does not settle is marked **unknown**; **[I]** marks an inference not probed.

## 1. TS behaviour (the oracle)

**Wiring.** One writer per process: `S/index.ts:940-944` builds `createDataProtection({policy, audit:
outboundAuditLog(DATA_DIR/audit/ai-outbound.jsonl), refusalError})`; the registry wraps every engine instance it
creates in `guardInstance` (`index.ts:945-948`, `S/harness/registry.ts:210`). No other entry point builds a writer
(`git grep outboundAuditLog`: index.ts and the test only). The data-folder lease keeps one Node per folder
(`be/ai/shared/host/data-dir-lease.mjs`); nothing locks the file itself. The Python app is built later
(`index.ts:9807`), starts asynchronously (ready within 20 s or killed, `python-app/sidecar.ts:17`, `:193-197`), restarts
after 1/3/8/15/30 s (`:24`), is refused on Windows (`:51-53`), and its environment carries no `OMB_DATA_PROTECTION_POLICY`
(`:123-140`).

**The row, byte for byte** (`S/data-protection/audit.ts:62`, `:65`). `line = JSON.stringify({seq, prev, ...record})`,
written as `line + "\n"`. Two key orders reach it:

| Source | Bytes after `{"seq":S,"prev":P,` |
|---|---|
| `record()` (`guard.ts:54-55`): every sent/refused decision | `"at","purpose","call","instanceId","destination"`, `"botId"` only if truthy (`""` is dropped), `"characters"`, `"policy"` only if a fingerprint (the server's reader always sets one, `policy.ts:205`), then `"decision":"sent"}` or `"decision":"refused","reason":R}` |
| guardKnowledgeText refusal (`guard.ts:149`) | `"at","purpose":"knowledge-base","call":"text","instanceId","destination","decision":"refused","reason":"unmasked-identifiers","botId"` (always, `""` kept), `"characters"`, `"policy"` if set |

- `S` = `(chain?.seq ?? 0) + 1` in JS doubles; `P` = `chain?.hash ?? "none"`. `at` = `now().toISOString()` taken at
  **decision** time in the guard (`guard.ts:48`, `:54`, `:149`), not at write. `characters` = UTF-16 `.length` of the
  text checked, or 0 (`:70`, `:74`, `:107`, `:130`) or `decision.message?.length ?? 0` (`:91`).
- Strings as JSON.stringify: `\"`, `\\`, `\b \f \n \r \t`, other U+0000-001F as lowercase `\u00xx`, lone surrogates
  as lowercase `\udxxx`; U+007F, U+2028/2029 and all other non-ASCII raw UTF-8; `/` unescaped; no spaces (probe).
- `hashOf(line)` (`:30`) = first 32 lowercase hex of SHA-256 over the UTF-8 of `line` without its `\n`.

**Each write** (`audit.ts:47-75`, synchronous on the event loop): `mkdirSync(dir, {recursive, mode 0o700})` every time
(`:49`) -> on the process's first row only, `chain = lastEntry(file)` and anchor `audit chain opened at
seq=${chain?.seq ?? 0} head=${chain?.hash ?? "none"}` (`:50-53`) -> `statSync(file).size > 5,242,880` (strictly
greater, follows symlinks) -> `renameSync(file, file.1)`, **replacing any earlier `.1`**, anchor `audit log rotated at
seq=… head=…` (`:54-61`; ENOENT ignored, any other error aborts the row) -> `openSync(O_WRONLY|O_APPEND|O_CREAT|
O_NOFOLLOW, 0o600)`, one `writeSync` whose byte count is ignored, `closeSync` (`:63-68`); **no fsync** -> only then
`chain = {seq+1, hashOf(line)}` (`:69`) -> anchor `audit chain seq=${seq} head=${hash}` when `seq % 50 === 0` (`:70`).
Any throw: `console.warn("data-protection: the outbound audit log could not be written", code ?? "unknown")` once per
process, the row is lost, the chain does not advance, and **the call proceeds** (`:71-74`; `devops/docs/agent-app/
data-protection.md:82`). Probed codes: `audit` a file -> EEXIST; the log a folder -> EISDIR; a symlink -> ELOOP.

**`lastEntry`** (`:32-42`): `readFileSync(file, "utf8")` (follows symlinks; bad UTF-8 -> U+FFFD; a BOM kept), JS
`trimEnd()`, `split("\n")`, last piece; empty -> null; `JSON.parse`; `typeof seq === "number"` -> `{seq, hashOf(last)}`
(hash of the *decoded, trimmed* text); any throw or a non-number -> null, so the chain **restarts at seq 1, prev
"none"**. Probed: a torn tail, a BOM-led single line, `null`, `{"seq":"4"}` restart; `{"seq":4,"seq":9}` continues at
10; CRLF and trailing JS whitespace are trimmed before hashing; `1.5` -> 2.5, -3 -> -2; `1e21` stays `1e+21` and
anchors on every row; `1e400` -> `"seq":null` for the rest of the process with no anchors; past 2^53, `+ 1` rounds as
a double (2^53 stays put, 2^53+2 jumps to 2^53+4).
**A torn tail:** the restart's first row is appended to the fragment (no newline is added), so that row is unreadable too.

**Anchors** (`audit.ts:25-28`): `execFile("/usr/bin/logger", ["-t", "clinicle-data-protection",
"clinicle-data-protection: " + message], {timeout: 5000}, () => {})`, darwin and linux only, never awaited, errors
ignored; anchor order in the OS log is **unknown** (concurrent `logger` children) [I]. The policy reader's changes go to
the same tag (`index.ts:934-938`: `policy <fp>: administrator <a>, enforcing code <c>, data folder <d>`).

**Every place that writes rows** (all through the one `dataProtection`):

| Entry (guard.ts) | Rows | Callers |
|---|---|---|
| `check()` in `guardInstance` (`:59-62`, `:83-140`) | turn, steer, keep-warm (ping, compact, warmModel), text, memory-text, permission-review | every registry instance (`index.ts:947`); side jobs' `generateText` (`S/side-jobs.ts:186-200`) |
| `respondToRequest` (`:88-94`) | respond (refused -> answer becomes deny) | engines' approval answers |
| `authorizeHelper` (`:69-71`) | helper, `instanceId` `helper:<service>` | `index.ts:880` decider (`decider/index.ts:228`), `:881` extractor (`extractor/index.ts:111`) |
| `authorizeKnowledge` (`:73-75`) | knowledge-base/text, characters 0 | Ask and `chat.ask` (`index.ts:12727-12730` -> `routes/bot-knowledge.ts:392`); `dataRoomVerdict(…, true)` (`index.ts:12368-12373`) from `:12339` (answer before a turn), `:13064` (`routes/knowledge-search.ts:58`), `:13066` (`routes/knowledge-base-chat.ts:92`, `:99`); chief routing (`index.ts:12751`) |
| `guardKnowledgeText` (`:144-155`) | the refusal above, else one check row; the instance's own `text` row follows | Ask's generate (`index.ts:12732-12736` -> `bot-knowledge.ts:455`) |

`decide` (`:65-67`) writes nothing. `authorizeHelper` and `authorizeKnowledge` return **synchronously** and every caller
uses the result synchronously; in `beginAnswer` the authorize at `bot-knowledge.ts:392` sits between the lock check
(`:389`) and `answering.add` (`:426`) in one synchronous run. Per Ask: 1 row, then 2 per model call (4b2 spec §1); the
pipeline makes at most 105 calls (4b2a status), so at most about 211 rows [bound, not measured]. The Python app makes
no model call today (shadows replay recorded calls; Ask's calls go through Node's guard, 4b2 spec §2), and Slice 5's
analytics calls a loopback Ollama that is not audited (`agent-platform/analytics/ollama.ts:57-63`). **So the chain
already has one writer: Node.**

**Readers.** In code, only `lastEntry`. No verifier, export, route or screen reads `ai-outbound.jsonl` (`git grep`
across `be`, `fe`, `devops`). Backups include `audit/` (absent from `EXCLUDED`, `S/workspace-backup.ts:32-54`) and a
restore replaces it at boot (`index.ts:710`), so after a restore the chain and anchors go back to the backup's seq.
People read the OS log by hand (`data-protection.md:84-91`). Other audit stores (admin activity `S/admin-activity.ts:33`,
`routes/always-on-audit.ts`, platform `audit_events` `agent-platform/db.ts:332`) are not hash-chained and are out of scope.

**Policy and the administrator-owned files.** `policyReader` (`policy.ts:153-207`) re-reads on every decision:
`/etc/clinicle-intelligence/data-protection.json` (`:72`), or `OMB_DATA_PROTECTION_POLICY` while that is missing
(`:169`, `index.ts:933`), trusted only if `readAdministratorFile` (`trust.ts:40-77`: not root, absolute, not a symlink,
file and every ancestor as named and as `realpathSync.native` resolves it not writable by the server's uid, groups or
others, O_NOFOLLOW, fstat) passes; approvals count only if `enforcingCodeProtected` (`trust.ts:85-111`) finds
`trust.ts` itself, `argv[1]` and `process.execPath` equally out of reach (`:87`). The data-folder file
(`<data>/data-protection.json`, `policy.ts:71`) only tightens, and its last restriction is **kept after deletion until
restart** (`:164`, `:197`). Fingerprint = first 16 hex of SHA-256 over administrator state, admin digest, code state,
data-folder state and its digest (`:200`). Defaults: KB `local-only`, conversations `any` (`:67`); unreadable or untrusted
-> both `local-only` (`:68-69`). `decide` (`guard.ts:27-40`) and `destinationOf` (`destination.ts:27-39`: local only for
`openai-compat` on a credential-free loopback URL, model not matching `/(?:^|[:-])cloud$/iu`) read `driver`, `displayName`,
`config.url|baseUrl` and the model. `alwaysDeidentify` = `clinicPrivate` (`index.ts:784`, `:12694`) is not policy.
Also outside the user's reach: `/usr/bin/logger` and the OS log, which the user can append to but not delete from.

**Tests.** `data-protection.test.ts` (22 cases: policy :33-78, administrator :80-135, decisions :137-158, engine
boundary :168-232, KB text :234-255, audit log :257-281, chain and anchors :283-324, override :326-351, re-scan :353),
`helpers.test.ts` (2), `deidentify.test.ts`; guard mocks in `routes/bot-knowledge.unit.test.ts`,
`knowledge-base-chat.test.ts`, `knowledge-search.test.ts`, `python-app/host-ask.test.ts`, `ollama-keep-warm.test.ts`.
No committed test reads a real server's `ai-outbound.jsonl` (4b2a's 47-row comparison is not in the tree).

## 2. Design

| Option | Latency on each audited call | A crash between call and row | Python down | One writer? |
|---|---|---|---|---|
| A. Awaited RPC per row, fail closed | One socket round trip before the call (Slice 1: +0.19/+0.45 ms p95 per forwarded request; under GIL load a 1 ms sleep took 14-26 ms, 3d-2), up to ~211 per Ask; every sync caller above becomes async | Row on disk before the call, as today; Python dying after its write and before its ack leaves a "sent" row for a refused call (rows carry no id, so no dedupe) | Every model call refused: at boot until ready (up to 20 s), through each restart (1-30 s), and wherever Python cannot run (Windows; npm and desktop, Q3) | Yes |
| B. In-memory queue | None | Rows queued, not written, vanish on a Node crash, and the chain cannot show it | Queue grows or drops: unaudited calls | Yes, weaker than today |
| B'. Durable spool Node writes, Python chains | None | Spool and log cannot be reconciled without a format change | Python catches up | No: Node still writes audit bytes |
| A'. A with Node failover while Python is down | As A | As A, plus every restart is two handovers | Node writes | One at a time, two code paths forever; a hung app must be killed to fail over |
| **C. Chain stays in Node** | None | As today | No effect | Yes (Node, as today) |

**Recommendation: C.** Keep the writer in Node in Slice 6, and deliver the ports, a verifier and a policy shadow (6a,
6b). The guard sits at the engine boundary (`registry.ts:210`), which stays in Node permanently (plan "Not planned for
Python", DECISIONS 1); Python originates no audited call through Slice 7. Moving the writer now buys nothing and adds a
hop per call, a sync -> async change at eight call expressions (one would open a race on the Ask lock), and new
outages (A) or silent gaps (B). The plan's acceptance (chain and anchors continuous) holds trivially. Revisit the move
(6c) only if the user decides it (D1), and then **no earlier than Slice 8**, when Python is the front door and
mandatory, so "Python down" already means "server down" and failing closed costs no extra outage.

**If the writer moves (6c, design A, strict boot-time ownership):**
- **Ownership** is an operator setting read at boot (an env var such as `OMB_PYTHON_OWNS=audit` [R]; never
  `config.json`, DECISIONS 4). With it set, Node never constructs its local writer; without it, Python never opens one.
- **Node** keeps `decide`, `record` and the guard (the gate and the `policy` fingerprint must be Node's: Python's own
  reader would see other enforcing-code paths, `trust.ts:87`, and other kept-after-deletion state, `policy.ts:197`).
  `audit(record)` puts `JSON.stringify(record)` (Node's bytes) on one FIFO, one request in flight, so seq order equals
  `record()` order; the guard awaits the ack before the engine call; `authorizeHelper`/`authorizeKnowledge` become async
  and `beginAnswer` must take the lock before the await. Failure or timeout -> the call is refused (D2), never retried.
- **Python** (`P/dataprotection/audit.py`): `POST /internal/audit/append` on the app socket, signed as the server
  (as `python-app/shadow.ts:134`); refuses a record that is not an object of OutboundRecord's keys or that holds `seq`
  or `prev`; builds `'{"seq":' + js_number(S, for_json) + ',"prev":' + json(P) + ',' + record_text[1:]`, never
  re-serializes the record, never stamps `at`; `os.write` once on an `O_APPEND|O_NOFOLLOW` fd (no buffered I/O), then
  advances the chain, then acks. It holds `flock(LOCK_EX|LOCK_NB)` on the `audit/` directory fd for its lifetime, which
  shuts out an orphaned child: a SIGKILLed Node leaves its child running until it reads EOF (Node signals the child's
  group only when it stops or kills it itself, `sidecar.ts:144-147`, `:196`). Anchors through `/usr/bin/logger` by
  absolute path, off the event loop, reaped.

**Handover with no gap or fork** requires: (1) one writer at a time, decided at boot, no live failover; (2) the new
writer starts from exactly the state the old one would use next. At boot Node has written nothing this process, so that
state is `lastEntry(file)`, computed by the port as Node computes it (§1), and the only anchor is the usual `audit chain
opened at seq=S head=H`, no new text; (3) no write by the other side can still be in flight: Node has no writer object,
Python holds the flock, and the lease stops a second Node; (4) a byte-identical format, so no data-format bump is needed
(as QK5) and either side can continue the other's tail; (5) a fault leaves the state TS leaves for the same fault (a
torn tail restarts at seq 1 in both), never a new one.

**Rollback:** unset the setting and restart. Node's `lastEntry` reads Python's last line as its own and continues at
seq+1 (§3 T2 proves it, rotation included). A live switch back while Python may be mid-write is not offered. 6a and 6b
serve nothing: take `policy` out of `OMB_PYTHON_SHADOW`. The TS writer stays until the slice is retired (plan §8).

## 3. Test plan

- **T1 row parity (6a, crosslang).** `tests/crosslang/audit_driver.ts` runs the real `outboundAuditLog` with an anchor
  sink; `audit_corpus.py` seeds at least 500 cases and 20,000 rows (gate: 2,000 or more), compared with the port on
  identical folders: the bytes of the log and `.1`, the anchors (text and order), the warning count and text, modes
  0600 and 0700, a symlink target left untouched. Axes: both key orders; every `call`, `reason` and `destination`;
  `botId` absent, `""`, present; `policy` absent and present; ids with `"`, `\`, U+0000-001F, U+007F, U+2028/2029, lone
  surrogates, astral and Arabic text; `characters` 0, 2^31, 2^53-1; tails: none, empty, torn, CRLF, JS whitespace
  (U+00A0, U+2028, U+FEFF) and characters only Python's `rstrip()` strips (U+0085, U+001C), a BOM, bad UTF-8, `null`, an
  array, duplicate keys, seq as string, bool, `-0`, 1.5, -50, 2^53±1, 1e21, 1e400; sizes at 5,242,880 and +1 bytes; an
  old `.1`; `audit` as a file, the log as a folder or a symlink; the first anchor and each multiple of 50.
- **T2 round trip offline (6a).** One folder: TS writes N rows, the port M, TS K, each a fresh writer, with a rotation
  inside each leg and one leg starting on a torn tail. A verifier (`verify_chain`, Python, not served) checks every
  `prev`, seq steps and restarts, and that each `opened at` anchor names the previous leg's last row.
- **T3 round trip live (6c).** The real server and a loopback openai-compat stub (DECISIONS 27): boot TS, then with
  ownership, then TS, the same script each time; rows minus `at` equal a TS-only run's; the chain verifies; anchors read
  from the OS log or a sealed test hook (D6).
- **T4 a crash at each point (6c, fault injection in the port).** Before mkdir; after the tail read, before its anchor;
  after the rename, before the open (live file absent: the next writer restarts at 1, as TS); after the open; a half
  write; after the write, before the ack (Node refuses, one extra row); Node killed with a request in flight; the app
  killed while Node waits; an orphaned app writing while a new Node and app start. Each must end in the state TS ends
  in for the same fault, every restart anchored.
- **T5 concurrent writers refused (6c).** A second app process on the folder gets no lock and writes nothing; Node with
  ownership never calls a local writer (spy); the app with no ownership never opens the file; two Nodes stopped by the lease.
- **T6 deliberate bugs**, each alone, caught by T1-T5: `rstrip()` for `trimEnd`; hashing the raw bytes or
  `line + "\n"` or 64 hex; `>=` 5 MiB; keeping `.2`; seq as a Python int past 2^53; Python's `json.loads` (accepts
  `NaN`); a bool taken as a number; the chain advanced before the write; two writes (line, then `\n`) or buffered
  writes; open without O_NOFOLLOW; `ensure_ascii` or spaces; uppercase `\uD800`; reading `.1` when the log is absent;
  `at` re-stamped; a failed row retried; the opened anchor at seq+1.
- **T7 policy parity (6b).** Node's `parseAdministratorPolicy`, `parsePolicy`, `tighten`, `decide`, `destinationOf`
  over generated files (BOM, `version` 1/2, strict keys, 128/129-unit ids in astral text, zod's code-point lengths,
  origin refine) and the fixture trees of `data-protection.test.ts:80-135` for `readAdministratorFile`.
- **T8 cost (6c).** p95 per row and per Ask against Q12.

## 4. Hazards, not safe, decisions, split

**Not safe:** live failover between writers; Python building the record, its `at` or its fingerprint; a second policy
reader whose answer is used; retrying a row; any of it with real patient data (plan §9).

**Hazards.** Sync -> async at the eight synchronous call expressions in §1's table, and the Ask lock window; GIL
stalls on every model call (6c); the Python app does not run on Windows or ship with npm or the desktop (Q3, Q9); with
Python in the enforcing path, `enforced` would vouch for code `enforcingCodeProtected` never checks (the interpreter,
`OMB_PYTHON_BIN`, else the venv's or `python3` on PATH, `sidecar.ts:47`, and `be/app/src`); macOS `os.getgroups()` may differ from
getgroups(2), and `os.path.realpath` from `realpathSync.native` [I]; an instance entry holds API keys in `config.json`, so
a shadow sends only `driver`, `displayName` and a URL without user info (else skipped); only one rotated generation and
restores both limit what any verifier can check.

**Decisions that are the user's:**
- **Q13:** name the data-protection (PHI) reviewer; needed before 6b ships and before 6c is built.
- **D1:** keep the chain in Node (recommended) or move the writer (6c).
- **D2 (only with 6c):** fail closed, refusing every audited call while the app is not ready (a change from
  `audit.ts:71-74`, where a failed row never blocks), or fail open (calls go unaudited).
- **D3:** Windows and Python-less installs keep the Node writer, or are not supported (Q3, Q9).
- **D4:** whether rows may cross to Python under DECISIONS 13: they hold no content, only instance ids (config keys),
  bot ids and a fingerprint, and Python can already read the file; scrubbing them would change their bytes.
- **D5:** port the defects below byte for byte (recommended), or fix them in Node first, each a TS behaviour change.
- **D6:** a sealed test hook for anchors, or tests read the OS log. **D7:** no data-format bump (recommended). Q12 for T8.

**Split.** **6a** (no Node change, nothing served): `P/dataprotection/audit.py` (`last_entry`, the writer, `verify_chain`,
`js_trim_end`), T1, T2, T6. **6b** (needs Q13): the policy, trust and destination ports and a `policy` shadow on
Node's decisions (projected inputs, Node's answer always used), T7. **6c** (only on D1-D4, not before Slice 8): the
setting, the async guard, the Node FIFO, the Python endpoint with its flock, T3-T5, T8.

## Problems found in the existing code (not migration work)

1. A torn tail restarts the chain at seq 1 and makes the first new row unreadable (`audit.ts:34-41`, `:63-65`; probe).
2. Rotation keeps one generation: the second rotation deletes the older 5 MiB of rows (`audit.ts:56`).
3. A row that fails after a rotation leaves no live file, so the next process restarts at seq 1 (`:34`).
4. No fsync: a power loss can drop or tear acknowledged rows (`:63-68`).
5. The `unmasked-identifiers` row records the configured destination, not the pinned one, and wins over a policy
   refusal: a pin marking a loopback instance hosted gives `"destination":"local"` (`guard.ts:146-152`; probe2).
6. `lastEntry` reads through a symlink that the write then refuses, so a planted link sets the `opened` anchor while no
   row is written (`:34`, `:63`).

**Open questions:** whether `writeSync` can return short on a local file (the count is ignored); anchor order in the
OS log; flock on directory fds on both platforms [I]; whether Slice 10's driver RPC leaves the guard in Node.
