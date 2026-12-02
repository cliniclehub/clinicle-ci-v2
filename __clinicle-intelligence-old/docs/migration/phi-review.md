# Patient-data review sheets

For the owner, as the patient-data (PHI) reviewer ([CONTINUE.md](CONTINUE.md), question A3 and list B). Read the
summary, then tick one box on each sheet and tell the lead, who records the answers. No review is recorded yet.
Written 2026-11-27 for `main` `9a3a2679` and updated for the fixes merged the same day (held secrets,
`onnxruntime`'s usage reporting, the `knowledge-read` error text); later fixes may close more of the weaknesses.

- The [README](../../README.md#11-limitations-and-known-issues) says the product is **not for real patient data**. A
  "Yes" here answers only the patient-data question for one part. It does not approve the product.
- A "Yes" does not settle the other things listed before a part is switched on
  ([list B](CONTINUE.md#b-before-anything-is-turned-on)), such as speed, or whether the new Python program needs its own
  sandbox (question A10).

## Summary, highest risk first

The order and the recommendations are this document's judgement, not a measurement.

| Sheet | Part | On now? | Most sensitive data it handles | Recommended: use with real patient data? |
|---|---|---|---|---|
| [1](#1-documents) | Documents (PR #33, #58) | **Yes**, in the Docker install | Whole files and conversation text | **No**, not yet |
| [2](#2-speech-to-text) | Speech to text (PR #33, #58) | No, needs setting up | Voice recordings | **No**, not yet |
| [3](#3-early-shadows-slices-3-and-4b1) | Early shadows (slices 3, 4b1) | No | Text before names are removed; whole files | **No**, a test tool |
| [4](#4-platform-read) | `platform-read` (5d) | No | Saved memory, workflow runs, real database values | **No**, not yet |
| [5](#5-analytics-shadow) | `analytics` shadow (5b) | No | Database result rows | **No**, a test tool |
| [6](#6-knowledge-read) | `knowledge-read` (4a) | No | Every Knowledge Base file | **No**, not yet |
| [7](#7-knowledge-ask) | `knowledge-ask` (4b2a, 4b2b) | No | Questions, file passages, answers | **No**, not yet |
| [8](#8-automation-webhooks) | `automation-webhooks` (7e) | No | Start of every incoming message (2,000 characters) | **No**, not yet |
| [9](#9-automation-app-events) | `automation-app-events` (7f) | No | Sender and subject of every event | **No**, has a bug |
| [10](#10-admit-shadow) | `admit` shadow (7b) | No | Selected fields of incoming events | **No**, a test tool |
| [11](#11-access-map-read) | `access-map-read` (5d) | No | Staff names and e-mails, no patient records expected | **Yes, after A10** |
| [12](#12-sqlserver-read) | `sqlserver-read` (5d) | No | Database addresses and login names, no patient records | **Yes, after A10** |
| [13](#13-policy-shadow) | `policy` shadow (6b) | No | Settings, no patient records | **No**, a test tool |

## Words used

- **Python app:** a second server program on the same computer, which is taking over work from the main server.
- **Shadow:** the main server gives the Python app a copy of an input and of its own answer. The app redoes the work and
  reports only "same" or "different". People never see the app's answer.
- **Held secrets:** passwords and keys the server keeps. Hiding them is **not** hiding patient names.
- **A5, A10 and the like:** numbered questions for you in
  [CONTINUE.md, list A](CONTINUE.md#a-questions-only-the-owner-can-answer).

## True for sheets 3 to 13

- Nothing runs unless `OMB_PYTHON_APP=1` is set and the part is named in `OMB_PYTHON_ROUTES` or `OMB_PYTHON_SHADOW`.
  To undo: remove the name and restart.
- **The Python app runs as the same computer user as the main server, with no sandbox.** With any one part on, nothing
  but its own code stops it reading every file the server can (the secret store and its key too) or using the network.
  This is question A10.
- It talks to the server through a private channel on the computer. The server passes it no password or token, except
  one written inside a web-proxy address where a proxy is used.
- It stays off on a Team Cloud or hosted workspace.
- Shadows are meant for made-up data only. **Nothing detects real data.**

## How to try a part safely

Use a test computer, a new data folder and made-up people ("Test Patient One"). Never copy a real data folder. For
sheets 3 to 13, from the project folder, filling in only the names on that sheet:

```sh
pnpm install --frozen-lockfile && (cd be/app && uv sync --locked --all-extras)
pnpm omb demo seed --data-dir ~/clinicle-phi-try          # a new, empty folder
OMB_PYTHON_APP=1 OMB_PYTHON_ROUTES= OMB_PYTHON_SHADOW= \
  pnpm omb serve --data-dir ~/clinicle-phi-try --port 8890
```

Sign in with a [demo account](../../README.md#9a-demo-accounts-demo-only). Signed in as an administrator,
`/api/python/health` shows what the app answered and, for shadows, how many comparisons differed. Anything that uses a
Knowledge Base also uses the computer's local Ollama and Milvus. Stop the server and delete the folder afterwards.

Each sheet names automatic tests, which use made-up data. A developer runs them like this (macOS, Node 24):

```sh
pnpm exec vitest run --config fe/desktop/vite.config.ts --root . <file.test.ts>
cd be/app && DYLD_FALLBACK_LIBRARY_PATH=/opt/homebrew/lib .venv/bin/python -m pytest -q <tests/....py>
```

## 1. Documents

Bots make Word, Excel, PowerPoint and PDF files, and can run their own Python code on files.

- **Data it can touch:** everything put into a file; pictures, templates and files taken from the conversation; and up
  to 20,000 characters of the conversation (typed text, tool results, earlier replies) for a number check.
- **Where it goes:** to two helper programs on the same computer (one draws files, one, the "sandbox", runs code); in the
  Docker install they have no network. Files are saved on disk, most with the exact text used to make them. Results and
  slide pictures (4 a turn at most) go **back to the bot's AI model**, which may be an outside service: chat is
  unrestricted unless an administrator sets a rule, and names are not removed from it.
- **Protected by:** locked-down containers; only files of that conversation can be passed in; the sandbox cleans up after
  every run and will not start without its isolation; files made after loading **restricted** clinic data are deleted
  after 7 days (a setting); an administrator can switch off code running.
- **Weak:**
  - In the Docker install it is on for every bot by default.
  - Patient data a person types or uploads gets **no automatic deletion**. The 7-day deletion removes the file, its
    preview and its stored text, not the conversation.
  - Stored files are included in backups, and programs running as the server's user (bots' command tools among them) can
    read them.
  - Server logs can contain pieces of document text when something fails.
  - The drawing program starts even if its isolation is missing. No screen shows this; only the health address below
    reports it.
  - This migration has not shown the sandbox working: its tests fail on macOS. The author of PR #33 reports they passed
    in real containers. In a Linux test container (2026-11-28), not those containers, they passed, one skipped.
  - The number check misses names, whole numbers up to 10 (such as "5 mg"), files marked as sample figures, and is off
    once the person has attached a file.
- **Try:** on a test Docker install, signed in as an administrator, open `/api/documents/health` (both programs
  reachable, both `selfCheck` lists empty); ask a bot for a letter about "Test Patient One" and open it. Throw the
  test install away afterwards. Tests:
  `be/ai/server/routes/documents-tools.test.ts`, `be/ai/server/documents/retention.test.ts`,
  `tests/unit/test_documents_facts.py`.

**Use with real patient data?** [ ] Yes [ ] No

**Recommended: No, not yet.** If an install may already see real data, switch it off (Settings → Documents). Say yes
after: the container tests pass on the Linux server you will use; an administrator rule limits chat to approved models;
you accept or have fixed the deletion and log points.

## 2. Speech to text

The microphone button in the message box.

- **Data it can touch:** the recording (5 minutes at most by default), sent phrase by phrase at pauses, and the text made
  from it.
- **Where it goes:** browser → main server → speech program → recognition engine → text back to the message box. Once
  sent, it is ordinary chat. The other setting, **Fish Audio**, is an internet company: the audio leaves your computer.
- **Protected by:** off until set up; before any audio is sent every step is checked against a rule that by default
  allows this computer only (in the Docker install an administrator must approve both steps); the server and speech
  program keep audio in memory only and log no audio or text; one audit line each time audio is sent, without content.
- **Weak:**
  - A library in the speech program (`onnxruntime`) has built-in usage reporting. The project now switches it off, shown
    on macOS only. Its tests ran in a Linux test container, but the check that proves they can fail runs on macOS only,
    so the effect is not shown on Linux. The `speech`, `documents` and `stt` images were not built. The speech program
    is not cut off from the network, and what the reporting would send was not examined.
  - Whether the recognition engine keeps its own logs was not checked.
  - A failed recording stays in the browser's memory so it can be sent again.
  - Accuracy on medical speech has never been measured here; check every drug name and number.
- **Try:** read made-up sentences only ([clinic speech check](../features/documents-and-speech/CLINIC-SPEECH-CHECK.md)).
  Tests: `be/ai/server/routes/speech.test.ts`, `tests/unit/test_speech_service.py`.

**Use with real patient data?** [ ] Yes [ ] No

**Recommended: No, not yet.** Say yes after: the switch-off of usage reporting is checked on Linux; the speech program
and engine have no route to the internet; the speech rule stays "this computer only" (which excludes Fish Audio);
accuracy is measured with made-up clinic sentences.

## 3. Early shadows (slices 3 and 4b1)

Names: `deidentify`, `redact`, `route`, `chunk`, `rank`, `schedule`, `due`, `answer`. Merged before a reviewer was named.

- **Data it can touch:** `deidentify` and `redact` copy text **as it was before cleaning**, from wherever the server
  cleans text. `chunk` copies Knowledge Base file names and text. `route`, `rank` and `answer` copy questions, document
  text and what the AI model replied (`route` and `answer` also what it was asked). `schedule` and `due` copy times
  and settings of scheduled tasks, not their instructions.
- **Where it goes:** to the Python app, in memory. No file, no AI model. Logs hold only counts and which part differed.
- **Protected by:** off by default; held secrets are hidden, or the whole copy is skipped; size limits; the app's answer
  is never used.
- **Weak:** patient details are not removed; a held secret written differently (other capitals or accents), or split in
  rarer ways (such as more than two lines on one side of a PDF page break), can still be copied.
- **Try:** `OMB_PYTHON_SHADOW=deidentify,redact,route,chunk,rank,schedule,due,answer`. Test:
  `be/ai/server/python-app/shadow.test.ts`.

**Use with real patient data?** [ ] Yes [ ] No

**Recommended: No.** It only tests the new code and gives users nothing. Keep to made-up data.

## 4. `platform-read`

The AI-platform screens are answered by the Python app.

- **Data it can touch:** the app opens the whole platform database. It answers with saved memory notes, workflow runs
  and their saved steps, action summaries, question history, the audit list, **real example values from database
  columns** (left out for "restricted" connections) and staff names and e-mails.
- **Where it goes:** database file → Python app → main server → the signed-in person's browser. Nothing is written; no AI
  model.
- **Protected by:** opened read-only; the main server decides who the person is; administrator pages are refused to
  others; passwords are only reported as "stored" or not; anything unusual is handed back to the main server; logs name
  the page and a reason, not data.
- **Weak:** what each person may see is now worked out by new Python code (recorded tests found no difference); the app
  also reads secret-store reference numbers and webhook addresses; a secret someone typed into a normal field is not
  hidden from it; the review's two small findings are not written down; large workspaces were not tried.
- **Try:** `OMB_PYTHON_ROUTES=platform-read`. Tests: `be/ai/server/python-app/platform-read.test.ts`,
  `tests/unit/test_platform_reads.py`.

**Use with real patient data?** [ ] Yes [ ] No

**Recommended: No, not yet.** Say yes after: A10 is decided and the two review findings are described to you.

## 5. `analytics` shadow

- **Data it can touch:** the question, database catalog values, the AI model's planning replies, the database query,
  **the rows it returned** and the written answer.
- **Where it goes:** to the Python app, in memory. Logs hold only counts and which part differed.
- **Protected by:** off by default; held secrets cause the copy to be skipped; size limit.
- **Weak:** rows from a real database are patient records, copied as they are. Its pull request (#28) was not flagged for
  your review.
- **Try:** `OMB_PYTHON_SHADOW=analytics`, with a made-up database only. Tests:
  `be/ai/server/agent-platform/analytics/analytics-shadow.test.ts`,
  `tests/contract/test_analytics_shadow_contract.py`.

**Use with real patient data?** [ ] Yes [ ] No

**Recommended: No.** A test tool.

## 6. `knowledge-read`

Showing Knowledge Base lists and files. Merged before a reviewer was named.

- **Data it can touch:** every agent's Knowledge Base files, **as stored, with all names**.
- **Where it goes:** disk → Python app (kept in memory for speed) → main server → the browser of someone allowed to see
  it. The app writes nothing.
- **Protected by:** the main server decides who may see what; browsers are told not to keep copies; when the app's
  question to the main server fails, the user is shown one fixed message and the reason goes to the server's log only.
- **Weak:** the app reads the files before anything is hidden, held secrets included.
- **Try:** `OMB_PYTHON_ROUTES=knowledge-read`, upload a made-up file, open it. Test:
  `be/ai/server/python-app/host.test.ts`.

**Use with real patient data?** [ ] Yes [ ] No

**Recommended: No, not yet.** Say yes after: A10 is decided. `knowledge-write`, which also hands the app uploads,
needs the same answer.

## 7. `knowledge-ask`

"Ask" on a Knowledge Base. 4b2a built the main server's side; nothing uses it without this part.

- **Data it can touch:** the question, file names, passages from the files, the AI model's replies and the answer.
  Labelled names and identifying numbers are removed first on a clinic server or when the model or a reader is outside; otherwise the app gets
  the original text. Removal is pattern matching and misses some names.
- **Where it goes:** main server ↔ Python app, in memory. **Only the main server calls the AI model**, under the data
  rule (by default this computer only). The app writes no question, file or reply.
- **Protected by:** the main server checks rights first, checks every prompt the app proposes against what it expects, and
  refuses and stops trusting the app when it does not match.
- **Weak:** recorded small gaps (a faulty app might guess a one-time code piece by piece); timing shows whether any secret
  is held; about 3.5 times slower; planned answer-quality checks have not been run; its pull request (#52) was not
  flagged for your review.
- **Try:** `OMB_PYTHON_ROUTES=knowledge-ask`, ask about a made-up file. Tests: `be/ai/server/python-app/host-ask.test.ts`,
  `tests/contract/test_knowledge_ask_contract.py`.

**Use with real patient data?** [ ] Yes [ ] No

**Recommended: No, not yet.** Say yes after: the small gaps are fixed or accepted, answer quality is checked, and A10 is
decided.

## 8. `automation-webhooks`

Messages other systems send to start a bot.

- **Data it can touch:** the **first 2,000 characters of each message**, its type and ID, and each webhook's name,
  instructions and filters. The full message stays in the main server.
- **Where it goes:** sender → main server → Python app → the webhook file on disk (today the main server saves the same
  previews there).
- **Protected by:** held and webhook secrets are hidden in previews; the key never leaves the main server; the file is
  readable only by the server's user; only one program writes it.
- **Weak:** previews keep patient details; the app holds each webhook's scrambled secret, and a faulty app could swap two
  of them; it refuses some entries today's server accepts; while it is down, messages are refused (the sender must retry);
  two small review findings are open.
- **Try:** `OMB_PYTHON_ROUTES=automation-webhooks`, send a made-up message. Tests:
  `be/ai/server/python-app/webhooks-owner.test.ts`, `tests/contract/test_webhooks_owner_contract.py`.

**Use with real patient data?** [ ] Yes [ ] No

**Recommended: No, not yet.** Say yes after: you answer A5, A6 and A17, and A10 is decided.

## 9. `automation-app-events`

E-mails and other events from connected apps that start a bot.

- **Data it can touch:** one line per event (**sender and subject, or the start of the message**, 160 characters at most),
  and each automation's name, instructions and filters, which may name people. The full event stays in the main server.
- **Where it goes:** connected-apps service → main server → Python app → a file on disk.
- **Protected by:** the event's content and the service's token never reach the app; held secrets are hidden.
- **Weak:** **bug:** pausing an automation while events are being handled can leave a run waiting, so **the bot may still
  act after you paused it** (A8); a secret written in web-address coding can slip through in IDs; the switch-off made
  when a bot is moved while the app is down is forgotten if the server stops first (A9); four small review findings are
  open.
- **Try:** `OMB_PYTHON_ROUTES=automation-app-events` (real events need the connected-apps service; use the tests).
  Tests: `be/ai/server/python-app/app-triggers-owner.test.ts`, `tests/contract/test_app_events_owner_contract.py`.

**Use with real patient data?** [ ] Yes [ ] No

**Recommended: No.** Say yes after: the pause bug is fixed, you answer A7, A9 and A17, and A10 is decided.

## 10. `admit` shadow

- **Data it can touch:** of each incoming message or event, **only the fields its filters look at**; all of an event's
  content if a filter searches its text.
- **Where it goes:** to the Python app, in memory. Logs hold only counts and which part differed.
- **Protected by:** no secrets, automation names, instructions or real IDs are copied; anything that looks like a secret skips the
  copy; size limit.
- **Weak:** the selected fields may be patient data; part of a secret inside longer text, or split across fields, can be
  missed.
- **Try:** `OMB_PYTHON_SHADOW=admit`. Tests: `be/ai/server/automation-admit-shadow.test.ts`,
  `tests/contract/test_admit_shadow_contract.py`.

**Use with real patient data?** [ ] Yes [ ] No

**Recommended: No.** A test tool.

## 11. `access-map-read`

- **Data it can touch:** staff names, e-mails and roles, teams, bots and who may open which. No patient records expected
  (unless someone types them into a description).
- **Where it goes:** platform database → Python app → main server → an administrator's browser. Read-only.
- **Protected by:** as sheet 4; administrators only.
- **Weak:** it opens the same database file that holds clinic data, though this page does not show it.
- **Try:** `OMB_PYTHON_ROUTES=access-map-read`. Tests as sheet 4.

**Use with real patient data?** [ ] Yes, after A10 [ ] No

**Recommended: Yes, after A10.** This answers the patient-data question only. The new Python program, which has no
sandbox, would then run beside real data: that is A10.

## 12. `sqlserver-read`

- **Data it can touch:** database connection names, server addresses, database and login names, settings and what uses
  them. Never the password. No patient records.
- **Where it goes:** as sheet 11.
- **Protected by:** as sheet 4; administrators only.
- **Weak:** as sheet 11.
- **Try:** `OMB_PYTHON_ROUTES=sqlserver-read`. Tests as sheet 4.

**Use with real patient data?** [ ] Yes, after A10 [ ] No

**Recommended: Yes, after A10.** This answers the patient-data question only. The new Python program, which has no
sandbox, would then run beside real data: that is A10.

## 13. `policy` shadow

- **Data it can touch:** the data-protection settings, and each AI engine's name and web host. No messages, audio or API
  keys.
- **Where it goes:** to the Python app, in memory.
- **Protected by:** addresses are cut to the host; copies that could hold a secret are skipped.
- **Weak:** whatever someone typed into engine names or the settings files is copied; when the rules pin no web address,
  a host name written in lower case is still copied while a secret is held.
- **Try:** `OMB_PYTHON_SHADOW=policy`. Tests: `be/ai/server/data-protection/policy-shadow.test.ts`,
  `tests/unit/test_policy_shadow.py`.

**Use with real patient data?** [ ] Yes [ ] No

**Recommended: No.** It holds no patient records, but it is a test tool with no use on a real install.

## Not covered by these sheets

Question A3 does not list these, no review of them is recorded either, and some carry sensitive data: the `records`,
`usage`, `traces`, `automation-read` and `knowledge-write` route groups, `automation-waits`, the vectors switch
(`OMB_PYTHON_VECTORS`, file passages) and the `sql`, `grants` and `tick` shadows (database statements; names and
e-mails). Say if you want sheets for them.

## Evidence

<details>
<summary>Where each statement was checked (for a developer)</summary>

Code was read on `main` `9a3a2679`, and again where a fix merged since altered it; line numbers are those of the
tree with those fixes. Items marked (record) rest on an earlier written check and were not reproduced for this
document.

**Everywhere**

- Not for real patient data: [README.md:292](../../README.md?plain=1#L292)
- No review recorded: [BLOCKERS:62](BLOCKERS.md?plain=1#L65)
- Off unless named; refused on a Team Cloud or hosted workspace: [sidecar.ts:117](../../be/ai/server/python-app/sidecar.ts#L117), [sidecar.ts:129](../../be/ai/server/python-app/sidecar.ts#L129)
- Plain child process, no sandbox; small environment without credentials: [sidecar.ts:435](../../be/ai/server/python-app/sidecar.ts#L435), [sidecar.ts:507](../../be/ai/server/python-app/sidecar.ts#L507), [BLOCKERS:60](BLOCKERS.md?plain=1#L63)
- Private socket: owner-only folder and file: [sidecar.ts:205](../../be/ai/server/python-app/sidecar.ts#L205), [sidecar.py:436](../../be/app/src/clinicle_app/sidecar.py#L436)
- Nothing detects real data in a shadow: [BLOCKERS:41](BLOCKERS.md?plain=1#L44)
- Health address shows shadow and platform-read counts: [app.py:218](../../be/app/src/clinicle_app/app.py#L218)

**1 Documents**

- On by default; sockets set by the Docker install; per-bot switch defaults on: [documents-config.ts:86](../../be/ai/server/documents-config.ts#L86), [compose.yaml:40](../../devops/deploy/compose.yaml#L40), [documents-config.ts:184](../../be/ai/server/documents-config.ts#L184)
- Files, templates and pictures only from this conversation: [documents-tools.ts:183](../../be/ai/server/routes/documents-tools.ts#L183)
- Conversation text for the number check; none once a file was attached: [documents-tools.ts:111](../../be/ai/server/routes/documents-tools.ts#L111), [documents-tools.ts:113](../../be/ai/server/routes/documents-tools.ts#L113), [documents-config.ts:89](../../be/ai/server/documents-config.ts#L89)
- Containers: no network, read-only, no capabilities: [compose.yaml:124](../../devops/deploy/compose.yaml#L124), [compose.yaml:158](../../devops/deploy/compose.yaml#L158)
- Review pictures go to the bot's model, 4 a turn: [documents-tools.ts:309](../../be/ai/server/routes/documents-tools.ts#L309), [documents-config.ts:88](../../be/ai/server/documents-config.ts#L88)
- Chat allowed to any engine unless a rule is set; not de-identified: [policy.ts:79](../../be/ai/server/data-protection/policy.ts#L79), [data-protection.md:134](../../devops/docs/agent-app/data-protection.md?plain=1#L134)
- Stored input beside each file: [sources.ts:10](../../be/ai/server/documents/sources.ts#L10)
- Timed deletion only after restricted data, 7 days by default: [documents-tools.ts:237](../../be/ai/server/routes/documents-tools.ts#L237), [sheet.ts:181](../../be/ai/server/data/sheet.ts#L181), [retention.ts:35](../../be/ai/server/documents/retention.ts#L35), [clinic-data.ts:11](../../be/ai/shared/clinic-data.ts#L11)
- Backups: the `documents` folder is not on the exclusion list: [workspace-backup.ts:32](../../be/ai/server/workspace-backup.ts#L32)
- Same operating-system user for server and agents' tools: [data-protection.md:10](../../devops/docs/agent-app/data-protection.md?plain=1#L10)
- Logs can carry text: [worker.py:42](../../be/app/src/clinicle_app/documents/worker.py#L42), [client.ts:132](../../be/ai/server/documents/client.ts#L132)
- Drawing program only reports missing isolation; the sandbox refuses; the server asks neither before use: [selfcheck.py:1](../../be/app/src/clinicle_app/documents/selfcheck.py#L1), [service.py:494](../../be/app/src/clinicle_app/documents/service.py#L494), [documents-config.ts:170](../../be/ai/server/documents-config.ts#L170), [documents-tools.ts:393](../../be/ai/server/routes/documents-tools.ts#L393)
- Sandbox clean-up after each run: [sandbox.py:278](../../be/app/src/clinicle_app/documents/sandbox.py#L278)
- Administrator can switch code running off: [documents-config.ts:176](../../be/ai/server/documents-config.ts#L176)
- Sandbox tests fail on macOS (record): [BLOCKERS:17](BLOCKERS.md?plain=1#L17)
- Number check limits (also run with made-up text: `5 mg` and an invented name passed unflagged): [facts.py:161](../../be/app/src/clinicle_app/documents/facts.py#L161), [facts.py:137](../../be/app/src/clinicle_app/documents/facts.py#L137)

**2 Speech**

- Off until set up; 5 minutes; Fish as a choice: [stt-config.ts:87](../../be/ai/server/stt-config.ts#L87), [stt-config.ts:46](../../be/ai/server/stt-config.ts#L46), [guard.ts:40](../../be/ai/server/data-protection/guard.ts#L40)
- Every step checked before sending; default this computer only; one audit line: [speech.ts:108](../../be/ai/server/routes/speech.ts#L108), [guard.ts:103](../../be/ai/server/data-protection/guard.ts#L103), [policy.ts:79](../../be/ai/server/data-protection/policy.ts#L79), [data-protection.md:69](../../devops/docs/agent-app/data-protection.md?plain=1#L69)
- Memory only, no content in logs, no proxy: [speech.ts:3](../../be/ai/server/routes/speech.ts#L3), [service.py:4](../../be/app/src/clinicle_app/speech/service.py#L4), [service.py:59](../../be/app/src/clinicle_app/speech/service.py#L59)
- Sent phrase by phrase; failed recording kept in the browser: [server-speech.ts:119](../../fe/desktop/src/lib/server-speech.ts#L119), [server-speech.ts:136](../../fe/desktop/src/lib/server-speech.ts#L136)
- `onnxruntime` imported; its reporting switched off by the app and in the image; the record: [models.py:14](../../be/app/src/clinicle_app/speech/models.py#L14), [__init__.py:19](../../be/app/src/clinicle_app/__init__.py#L19), [Dockerfile:21](../../devops/deploy/speech/Dockerfile#L21), [BLOCKERS:18](BLOCKERS.md?plain=1#L18)
- Speech container has no `network_mode: none`: [compose.yaml:187](../../devops/deploy/compose.yaml#L187), [compose.yaml:210](../../devops/deploy/compose.yaml#L210)

**3 Early shadows**

- Text before cleaning: [deidentify.ts:207](../../be/ai/server/data-protection/deidentify.ts#L207), [redact.ts:19](../../be/ai/server/redact.ts#L19)
- Files, questions, documents, model replies: [store.ts:171](../../be/ai/server/knowledge-base/store.ts#L171), [router.ts:396](../../be/ai/server/chief-router/router.ts#L396), [answer.ts:1420](../../be/ai/server/knowledge-base/answer.ts#L1420), [answer.ts:1447](../../be/ai/server/knowledge-base/answer.ts#L1447), [routine-due.ts:32](../../be/ai/server/routine-due.ts#L32)
- Held secrets, size limits, counts only: [shadow.ts:5](../../be/ai/server/python-app/shadow.ts#L5), [shadow.ts:37](../../be/ai/server/python-app/shadow.ts#L37)
- Known gaps (record): [CONTINUE:164](CONTINUE.md?plain=1#L164), [CONTINUE:188](CONTINUE.md?plain=1#L188)

**4, 11, 12 Platform reads**

- The three groups and their pages: [groups.ts:120](../../be/ai/server/python-app/groups.ts#L120), [groups.ts:269](../../be/ai/server/python-app/groups.ts#L269)
- Database opened read-only: [platformdb.py:78](../../be/app/src/clinicle_app/agentplatform/platformdb.py#L78), [platformdb.py:82](../../be/app/src/clinicle_app/agentplatform/platformdb.py#L82)
- Server decides the reader; passwords as stored or not: [platform-read.ts:6](../../be/ai/server/python-app/platform-read.ts#L6), [platform-read.ts:72](../../be/ai/server/python-app/platform-read.ts#L72)
- Administrator pages, hand-back, log without data: [read_routes.py:167](../../be/app/src/clinicle_app/agentplatform/read_routes.py#L167), [read_routes.py:186](../../be/app/src/clinicle_app/agentplatform/read_routes.py#L186)
- Memory, history, actions; column values except restricted: [reads.py:573](../../be/app/src/clinicle_app/agentplatform/reads.py#L573), [reads.py:544](../../be/app/src/clinicle_app/agentplatform/reads.py#L544), [reads.py:522](../../be/app/src/clinicle_app/agentplatform/reads.py#L522)
- Connection fields: [reads.py:913](../../be/app/src/clinicle_app/agentplatform/reads.py#L913)
- Access Map fields: [access-map.ts:50](../../be/ai/shared/access-map.ts#L50)
- Reference numbers, addresses, typed secrets, parity run (record): [python-backend-migration-analysis.md:1961](../../devops/docs/system_docs/python-backend-migration-analysis.md?plain=1#L1961), [python-backend-migration-analysis.md:1944](../../devops/docs/system_docs/python-backend-migration-analysis.md?plain=1#L1944), [BLOCKERS:219](BLOCKERS.md?plain=1#L219)

**5 Analytics shadow**

- What is copied; held secrets: [analytics-shadow.ts:1](../../be/ai/server/agent-platform/analytics/analytics-shadow.ts#L1), [analytics-shadow.ts:17](../../be/ai/server/agent-platform/analytics/analytics-shadow.ts#L17)
- Not flagged (record): [BLOCKERS:62](BLOCKERS.md?plain=1#L65)

**6 Knowledge read**

- Reads the store itself, never writes: [store.py:1](../../be/app/src/clinicle_app/knowledgebase/store.py#L1), [groups.ts:211](../../be/ai/server/python-app/groups.ts#L211)
- Kept in memory: [store.py:30](../../be/app/src/clinicle_app/knowledgebase/store.py#L30)
- A failed question to the server answers one fixed message; the reason is logged: [routes.py:62](../../be/app/src/clinicle_app/knowledgebase/routes.py#L62), [routes.py:337](../../be/app/src/clinicle_app/knowledgebase/routes.py#L337)
- Files reach the app as on disk (record): [CONTINUE:184](CONTINUE.md?plain=1#L184)

**7 Knowledge ask**

- What the server does and checks: [knowledge-ask-bridge.ts:1](../../be/ai/server/routes/knowledge-ask-bridge.ts#L1), [ask.py:33](../../be/app/src/clinicle_app/knowledgebase/ask.py#L33)
- When names are removed: [bot-knowledge.ts:484](../../be/ai/server/routes/bot-knowledge.ts#L484), [index.ts:788](../../be/ai/server/index.ts#L788)
- Removal misses some names: [data-protection.md:125](../../devops/docs/agent-app/data-protection.md?plain=1#L125)
- Open gaps, timing, speed, checks, flag (record): [BLOCKERS:31](BLOCKERS.md?plain=1#L34), [BLOCKERS:239](BLOCKERS.md?plain=1#L239), [CONTINUE:105](CONTINUE.md?plain=1#L105)

**8 Webhooks**

- What reaches the app; what stays: [webhooks-owner.ts:16](../../be/ai/server/python-app/webhooks-owner.ts#L16), [webhooks-owner.ts:144](../../be/ai/server/python-app/webhooks-owner.ts#L144)
- 2,000-character preview, also saved today: [webhooks.ts:361](../../be/ai/server/webhooks.ts#L361), [webhooks.ts:1009](../../be/ai/server/webhooks.ts#L1015)
- File private, one writer: [webhooks_store.py:9](../../be/app/src/clinicle_app/automation/webhooks_store.py#L9), [webhooks_owner.py:7](../../be/app/src/clinicle_app/automation/webhooks_owner.py#L7)
- Open items (record): [CONTINUE:109](CONTINUE.md?plain=1#L109), [BLOCKERS:220](BLOCKERS.md?plain=1#L220), [CONTINUE:189](CONTINUE.md?plain=1#L189)

**9 App events**

- What reaches the app: [app-triggers-owner.ts:15](../../be/ai/server/python-app/app-triggers-owner.ts#L15), [app-events.ts:46](../../be/ai/server/app-events.ts#L46)
- The pause bug: cancel first, a batch in flight may still queue: [app-triggers.ts:377](../../be/ai/server/app-triggers.ts#L377), [app-triggers-owner.ts:477](../../be/ai/server/python-app/app-triggers-owner.ts#L477), [BLOCKERS:32](BLOCKERS.md?plain=1#L35)
- Other open items (record): [CONTINUE:68](CONTINUE.md?plain=1#L68), [CONTINUE:110](CONTINUE.md?plain=1#L110)

**10 Admit shadow**

- What is copied and what never is: [automation-admit-shadow.ts:1](../../be/ai/server/automation-admit-shadow.ts#L1), [automation-admit-shadow.ts:39](../../be/ai/server/automation-admit-shadow.ts#L39)
- Known gaps (record): [CONTINUE:187](CONTINUE.md?plain=1#L187)

**13 Policy shadow**

- What is copied: [policy-shadow.ts:5](../../be/ai/server/data-protection/policy-shadow.ts#L5), [policy-shadow.ts:219](../../be/ai/server/data-protection/policy-shadow.ts#L219)
- Known gap (record): [CONTINUE:186](CONTINUE.md?plain=1#L186)

**Automatic tests**, run on 2026-11-27 on macOS with made-up data on `main` `9a3a2679`: the 13 `be/ai/server` test
files `documents-tools`, `retention`, `speech`, `data-protection`, `platform-read`, `policy-shadow`, `automation-admit-shadow`, `webhooks-owner`,
`app-triggers-owner`, `host-ask`, `host`, `analytics-shadow` and `shadow`: 439 passed. Python unit tests `documents_facts`,
`speech_service`, `platform_reads`, `policy_shadow`, `admit_port`, `webhooks_owner`, `app_events_owner`, `kb_ask`,
`analytics_shadow` and `shadow`: 327 passed. Contract tests `admit_shadow`, `analytics_shadow`, `webhooks_owner`,
`app_events_owner` and `knowledge_ask`: 20 passed. Not run: anything in Docker or on Linux.

</details>
