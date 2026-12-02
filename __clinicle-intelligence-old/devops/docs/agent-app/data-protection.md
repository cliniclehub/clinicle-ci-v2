# Data protection for AI providers

This page is for the person who decides what data may leave the computer that runs Clinicle Intelligence. It describes
the controls in the server, the setting that person edits, and what the controls do **not** cover. It is not a
compliance statement: whether a provider may receive patient data is a contractual and legal decision (DPA/BAA, region,
retention) that this software cannot make.

## Who can change the setting

The server, the engines it starts, and every agent's shell and file tools run as **the same operating-system user**. File
permissions cannot separate them: anything one of them can write, all of them can write. So the setting comes from three
places with different power:

| Source | Who can write it | What it can do |
|---|---|---|
| **Administrator file**: `/etc/clinicle-intelligence/data-protection.json`. `OMB_DATA_PROTECTION_POLICY` can name another absolute path, used only while the built-in file does not exist; if that path is missing or untrusted, every purpose is `local-only` | Only an administrator (`sudo`) | Approve hosted engines, pin every engine to its endpoint, set every purpose |
| **Data-folder file**: `<data dir>/data-protection.json` | The app's user, so also every agent | **Only tighten**: lower an allowance or narrow the approved list. It never approves anything. Advisory: a program of the same user can delete it (the restriction stays until the server restarts) |
| **Server setting**: `OMB_DATA_PROTECTION_CONVERSATIONS`, in the server's environment | Whoever starts the server (on the clinic's server, the host's `.env`). A running server's environment cannot be changed by an agent | **Only lower** the default for conversations ([below](#the-servers-conversations-setting)). The clinic's server install sets `local-only` |

The server uses the administrator file only when it is a regular file (not a symlink), and **neither it nor any folder
above it**, as named and as resolved (`/etc` → `/private/etc` on macOS), is writable by the server's user. It is opened
with `O_NOFOLLOW` and checked again on the open file. It is re-read for every decision. It is never trusted when the
server runs as `root` or on Windows (not implemented there).

**The enforcing code must be protected too.** A program of the same user could edit the app itself. So approvals in the
administrator file take effect only when the server's own code and the Node runtime running it are not writable by the
server's user, for example a packaged app installed by an administrator. Otherwise the administrator file can only
restrict, and the Knowledge Base screen says protection is not enforced on this installation. A developer checkout,
or an app the user installed into their own folders, is in this second group.

## The administrator file

```json
{
  "version": 2,
  "knowledgeBase": { "allow": "approved" },
  "conversations": { "allow": "any" },
  "speech": { "allow": "local-only" },
  "instances": [
    { "id": "ollama", "origin": "http://127.0.0.1:11434", "destination": "local" },
    { "id": "speech:local", "origin": "http://speech:8000", "destination": "local" },
    { "id": "speech:engine", "origin": "http://stt:8000", "destination": "local" },
    { "id": "openai-main", "origin": "https://api.openai.com", "destination": "hosted" },
    { "id": "claude", "destination": "hosted" }
  ]
}
```

```sh
sudo mkdir -p /etc/clinicle-intelligence
sudo cp data-protection.json /etc/clinicle-intelligence/data-protection.json
sudo chmod 644 /etc/clinicle-intelligence/data-protection.json
```

| Field | Values | Without an administrator file |
|---|---|---|
| `knowledgeBase.allow` | `local-only`, `approved`, `any` | `local-only` |
| `conversations.allow` | `local-only`, `approved`, `any` | `any`, or what `OMB_DATA_PROTECTION_CONVERSATIONS` lowers it to (`local-only` on the clinic's server install; elsewhere **chat is not restricted unless one of them is set**) |
| `speech.allow` | `local-only`, `approved`, `any` | `local-only` |
| `documents` | `{ "retentionDays": 1-3650, "sandbox": false }`, both optional. It can only tighten `config.json`'s `documents` section: the shorter of the two retentions applies (never more than 7 days, the life of the restricted data itself), and `"sandbox": false` hides `run_python` whatever Settings says. `"sandbox": true` is refused (the file is then invalid). | config.json decides |
| `instances` | Each engine instance (a key of `instances` in `config.json`), the origin of its configured URL (omit for an engine without one, such as a CLI sign-in), and whether it is on this computer or hosted. `approved` allows the `hosted` ones. | — |

- **Pinning:** while an administrator file is in force, an instance counts only if it is listed **and** its configured URL
  still has the pinned origin. An unlisted instance, or one whose URL was changed (for example to a local forwarder), is
  refused.
- **Speech-to-text:** a transcription is checked at **every hop the audio takes**: with the local provider,
  `speech:local` (the speech service, `stt.serviceUrl`) and `speech:engine` (the model server it forwards to,
  `stt.engineUrl`); with Fish, `speech:fish` (`https://api.fish.audio`, or `OMB_FISH_AUDIO_API`). It is sent only if
  every hop is allowed. In the compose stack both local hops use service names, which are not loopback, so the file
  must pin both, as in the example above; with only one pin the other hop is refused. Fish is hosted, so it is refused
  under `local-only`; it needs `approved` and a pin `{"id":"speech:fish","origin":"https://api.fish.audio","destination":"hosted"}`,
  or `any`.
- **Local engines:** without an administrator file, an instance is local only if it is an OpenAI-compatible engine whose URL
  is a loopback address, and its model is not cloud-served (`…-cloud` / `:cloud` Ollama models run on Ollama's servers).
- **Fail closed:** an administrator file that exists but is untrusted or invalid, or a data-folder file that is invalid,
  unreadable or a symlink, makes every purpose `local-only`.
- **Not written by the app:** no API or screen changes either file.

## The server's conversations setting

`OMB_DATA_PROTECTION_CONVERSATIONS` is the install's default for `conversations`:

| Value | Conversations may go to |
|---|---|
| `local-only` | Engines on this computer only. **The clinic's server install sets this**: its `compose.yaml` passes `${OMB_DATA_PROTECTION_CONVERSATIONS:-local-only}`, and the `.env` it writes on a first install says `local-only`, so a new install keeps chat on its own engines without anyone editing anything. On a server installed before this setting, an update (`update.sh`, or the Update server button) adds that one line to `compose.yaml` and changes nothing else in it or in `.env`. `docker-compose.yml` and the local `compose.yaml` do the same |
| `approved` | Engines on this computer, and the hosted ones a trusted administrator file approves |
| `any` | Any engine, as with the setting unset |
| unset or empty | The built-in default, `any` (a desktop app, a developer checkout, `npx openmausbot`) |
| anything else | `local-only` (a typo never opens anything) |

- **It only lowers.** It replaces the built-in default (`any`) with a lower one and never raises anything. The data-folder
  file still lowers it further, and an untrusted or invalid administrator file still makes every purpose `local-only`.
- **Opening it again** is the administrator's: a trusted administrator file whose enforcing code is protected (the
  server image is) and that names `conversations` decides, so `"conversations": { "allow": "approved" }` with the hosted
  instances pinned opens chat to exactly those engines. An administrator file that leaves `conversations` out keeps this
  setting. On an install whose code the server's user can write, the administrator file can only restrict, so it cannot
  open what this setting closes. Setting it to `any` (or `approved`) in `.env` and restarting the server also opens it.
- **Why an environment variable:** the server reads it once when it starts, from its own environment. An agent's shell
  cannot change a running server's environment, and restarting the server, even by stopping it, starts it again with the
  same environment. A file in the data folder would not do: a program of the server's user can delete it, and a restart
  then drops it.
- **Reported:** while it is set, every policy change in the server log and the operating system's log names it
  (`conversations setting local-only`, or `invalid`), and it is part of the policy's fingerprint in the audit rows. A
  refused chat shows the usual "not allowed" message.

## What the server enforces

| Path to a model | Control |
|---|---|
| Chat turns, steering, keep-warm pings and idle compaction for **every** engine | Checked against `conversations` before anything is sent (`data-protection/guard.ts`, applied by the engine registry to every instance it creates, including after an engine is edited) |
| Server-side text jobs: conversation summaries, memory, skill review, setup suggestions, representative replies, status replies, permission reviews, and the helper model | Same check, on the instance that would receive the text (the helper's own instance when the helper is used) |
| Agent hand-offs and team rooms | Each receiving agent's turn is checked against its own engine |
| Hosted helper services: room auto-routing (Jev, Workers AI, OpenRouter, the Cloud relay), `botExtract` / `botDecide` file extraction, inbox triage | Allowed only while `conversations` is `any`; otherwise refused before any request, and each decision is audited. They are not engine instances, so they cannot be pinned or approved one by one |
| Automatic recovery to a backup engine | The backup engine's turn is checked like any other |
| Knowledge Base answers | Checked against `knowledgeBase`; labelled identifiers are removed from questions and passages first, and every outgoing prompt is re-scanned and refused if anything detectable remains |
| Knowledge Base answers in chat (an agent's `knowledge_base` tool, and the answer found for a person's message before the turn) | The same as Ask, on every call, for the engine running the conversation; for handed-over work, also for every agent the answer goes back to ([below](#an-agents-own-knowledge-base-in-chat)) |
| Speech-to-text (the composer's dictation) | Checked against `speech` for every hop before any audio is sent, with one audit row per transcription (call `transcribe`, no agent id, 0 characters) |
| Knowledge Base embeddings | Sent only to a loopback Ollama endpoint, never to a hosted provider |

Every check writes one line to `<data dir>/audit/ai-outbound.jsonl` (mode 0600, never read or written through a
symlink): sequence number, hash of the previous line, time, purpose, call type, engine instance, local or hosted, sent
or refused, the reason, the agent id, the number of characters and a fingerprint of the policy in force. **It never
records content.** A failure to write the log is reported once and does not block sending; rows are lost until the log
can be read and written again. A server that starts on a log it can write but not read adds no rows to it and does not
rotate it. A server already running when that happens loses rows too: a log already over 5 MB is rotated at the next row and
the server goes on in a new one, while a smaller one cannot grow, so rows are lost until it can be read again. (A row that was written but could not be flushed is kept, and reported once of its own.)

- **Kept:** the log is rotated at 5 MB, and the 20 newest older logs are kept beside it (`.1` the newest, `.20` the
  oldest), about 105 MiB in all, roughly 300,000 to 550,000 rows depending on how long they are. Older rows are
  deleted. Backups of the data folder include them.
- **On disk before the call goes on:** each row is flushed to the drive (`fsync`) as it is written, which on a Mac
  with its internal drive adds about 3 ms to every checked call. The server does nothing else during that flush.
- **After a crash or a full disk:** a row left unfinished stays on its own line, and the next row continues the chain
  from the last whole one.

That file is in the data folder, so programs of the same user can edit it: it is a convenience log, **not evidence**.
To make deletion or rewriting detectable, the server also writes to the operating system's log (tag
`clinicle-data-protection`; macOS unified log, syslog or journald): every policy change (its fingerprint and state, never
its content), and the audit chain's sequence number and head hash when it opens, rotates and every 50 records. Each of
those also names its data folder (`folder=`, the first 16 hex digits of the SHA-256 of the audit folder's full path as
the server names it, links not followed), so the entries of several servers on one computer can be told apart. The chain
verifier (`be/app/scripts/verify_audit_chain.py`) does not call a chain intact while another folder's entries are left
unchecked (its `--other-folder` names one you know is another server's), or while an entry of this folder shows rows
gone that the 20-log limit cannot have deleted. Programs
of the same user can add entries there but cannot delete them. Read with
`/usr/bin/log show --last 1d --predicate 'process == "logger" AND eventMessage BEGINSWITH "clinicle-data-protection:"'`
on macOS (call `/usr/bin/log`: in zsh, `log` is a built-in command), or `journalctl -t clinicle-data-protection` on
Linux.

## What is removed before Knowledge Base text is sent

Removal applies **only to text sent to a hosted engine**. When the agent's engine runs on this computer, questions,
passages and citations stay as written (secrets are still redacted), so local use never loses clinical wording to a
false match. Removal is **best-effort pattern matching**, not a guarantee. In English and Arabic it removes:
- patient names after a label, with or without a colon (`Patient`, `Pt.`, `Next of kin`; `المريض` without a colon
  only on a line that also carries a record number, birth date, ID or event date), after
  `Mr`/`Mrs`/`Ms`, after `belongs to` / `named`, and `Name:` on a line that also carries a record number, date of birth,
  ID, age, sex, diagnosis, ward or bed;
- **clinicians' names after `Dr.`, `Prof.`, `Nurse` or `Sister`**. This is a privacy-first choice: a question about who
  signed something will not get the name;
- MRN, file, patient and chart numbers, national ID / Iqama / passport numbers and IBANs;
- dates of birth, and admission, discharge, visit and appointment dates;
- addresses after `Address:` or `lives at` / `resides at` / `resident of` followed by a street number;
- e-mail addresses, phone numbers, numbers of 9 or more digits, and secrets.

CSV columns and Markdown table columns are labelled with their header first, so a column called `Patient Name`, `Pt`,
`File` or `Birth` is covered.

**Not removed:** names in running text with no cue ("Layla was seen…", "زار المريض خالد العيادة"), other dates, identifiers in formats the patterns
do not know, and all clinical content. Do not rely on removal to justify sending patient records to a hosted provider.
The outgoing re-scan uses the same patterns, so it catches text that skipped preparation, not text the patterns miss.

## What is not covered

- **What a chat engine does after a turn starts.** Engines that run as their own program (Claude Code, Codex, Gemini
  / Antigravity, ACP engines) keep their own conversation history and make their own network calls, including their
  tools (web search, fetch). The server can refuse to start the turn; it cannot inspect or rewrite that traffic.
  Chat content is **not** de-identified.
- **Other outbound services** that are not AI engine instances: text-to-speech, live voice calls (OpenAI Realtime,
  Azure, Fish, with recent chat messages), meeting transcription, image generation, web search providers,
  MCP servers and app connectors (Composio), `@devs` reports (only where `OMB_BUG_REPORT_URL` names where they go; off
  otherwise), and model downloads.
- **Content kept on this computer.** These controls are about what leaves the machine. Local files still hold content:
  the server log shows the first 70 characters of every turn, the `events/` and `decisions/` logs hold tool input and
  output, conversations and Knowledge Base sources are stored as written, and unreadable Knowledge Base copies are kept
  (at most three per agent) until deleted. Where `OMB_BUG_REPORT_URL` is set, an `@devs` report sends the message that
  tagged it, the bot's summary of what went wrong and what it saw in the conversation, recent error lines, server log
  lines, facts about the bot, its group and the system and, when known, a contact email to that address, with known
  secrets removed and nothing else de-identified.
- **Retrieval sends some unrelated text.** A passage needs about a third of the question's words (one for a question of
  three words or fewer), so a one-word overlap can still send an unrelated passage to the model; semantic matches must
  stand out (a z-score of 2.2, calibrated for `nomic-embed-text` only). Precision was preferred over recall.
- **A loopback URL that forwards elsewhere.** Without an administrator file, a local proxy (for example LiteLLM) on
  `127.0.0.1` counts as local even if it forwards to a hosted provider. Pin instances in the administrator file to close
  this.
- **Agents that send data themselves.** These controls govern what the app sends. An agent with shell access (for
  example in Full approval mode) can read the Knowledge Base files and call a hosted service directly; nothing here stops
  that. Whether Full mode is allowed while patient data is stored is a decision for the data-protection owner.
- **Programs of the same user.** On an installation where the app's code is writable by its user, nothing in the app
  stops such a program (including a manipulated agent with shell access) from changing the app, its configuration or
  its data, or from reading the Knowledge Base files directly. The protections guard against misconfiguration and
  mistakes; a real boundary needs an administrator-installed app or running agents' tools as a separate OS user.
- **Provider retention and training.** No provider setting for retention or training is changed by this layer.

## Adding a data source later

A new source (a database, an EHR feed) should pass its text through `deidentify()` before it reaches a prompt, and send
through `guardKnowledgeText()` (or a new purpose in `data-protection/policy.ts`), so the same policy, re-scan and
audit apply.

## Who looks after a Knowledge Base

- **Admins (and the super admin)** look after every agent's Knowledge Base: add, edit, rename, replace and remove its
  files, and switch it off or on. **Settings → Knowledge Bases** (Advanced) lists every agent's by department, with its
  switch and file count, and opens each one.
- **A named department's manager** does the same for the bots in that department, whatever their own level on them
  (`managesKnowledge`, [teams.md](teams.md)), and sees only those on the Knowledge Bases page.
- **Anyone who can edit the agent** looks after its files as before; switching it stays an admin's or a manager's.

**Switched off**, nobody can ask it or add files, and readiness and meaning search stop for it (no embedding calls, no
keep-warm for its embedding model). Its files are kept and can still be corrected or removed. The switch is kept in
the agent's Knowledge Base file (`off`).

**Editing in place:** a file's text is kept from now on (`text` beside its passages), so it opens in an editor and is
read again when saved; its id changes with its name and text, so a question scoped to the old file says the files
changed. A file added before this keeps only passages: it can be renamed, or given its whole new text. A new name keeps
the file type, since the type decides how the file is read. `GET`/`PATCH /api/bots/<id>/knowledge/<file id>` read and
change one file; `PUT /api/bots/<id>/knowledge/enabled` switches it; `GET /api/knowledge-bases` lists what the person
looks after.

**Original PDFs.** A PDF uploaded to an agent's own files (`POST /api/bots/<id>/knowledge/pdf?name=…`, raw body, up to
30 MB, 200 pages and 512 KB of text) is read page by page on the server, with no OCR, and its original is kept at
`knowledge-base/<agent>.pdfs/<sha256>.pdf` until the file, or the agent, is removed. A Data Room PDF is never stored:
it is downloaded from Drive each time someone opens it, and refused when Drive's copy changed. `GET
/api/bots/<id>/knowledge/<file id>/original?revision=…` sends either original, whole and unmasked, to **anyone who may
ask the agent**: someone who can ask an agent holding the Data Room can read its PDFs in full without Drive access of
their own. Ask's de-identification applies to what is sent to models, not to these files. Logs name only the category
of a refusal, never a file.

## An agent's own Knowledge Base in chat

An agent whose Knowledge Base is on and holds files gets a `knowledge_base` tool in its conversations
(`be/ai/server/routes/knowledge-base-chat.ts`), and a turn note listing its files that tells it to call the tool first and
cite what it returns. The tool runs Ask's own code (`createBotKnowledge().chat` in `be/ai/server/routes/bot-knowledge.ts`):
the same ranking, quote checks, de-identification, `knowledgeBase` decision and outgoing guard, and Ask's
one-question-at-a-time lock per agent. It reads the agent's **own files only**; the Data Room keeps its own tool
(`knowledge_search`) and rules.

On every call the server checks, before anything is read or sent:

- the Knowledge Base is on and holds files;
- the conversation was not driven from outside (a webhook or an app event);
- the `knowledgeBase` policy allows the engine and model **this conversation actually runs on**, refused when that can't
  be known (each check writes an audit row);
- for handed-over work, the agents the answer goes back to (below).

While it answers, the turn, the switch, the files and the engine's decision are checked again before every model and
embedding call, as Ask re-checks the asker; a change stops it and nothing more is sent.

A person's own message to the agent is also put to its Knowledge Base **before the turn starts** (`knowledgeAutoAnswer` in
`be/ai/server/index.ts`), under the same checks for the conversation's engine: when a passage answers it, the sources show
as the tool's row would and the quotes ride in front of the message, so the reply cites them even when the model never
calls the tool (a small local model often answers from memory instead). A message no passage matches costs no model call.
This runs only for the person's own message, in a direct chat or to the member that answers in a room: never for a
webhook- or app-driven conversation, a continuation, or handed-over work, which stays with the tool and its chain check.

**Handed-over work may use it** (the Chief of Staff, a delegation, a peer ask, a room hand-off, or a conversation another
agent opened). This differs from the Data Room, which is never read for handed-over work so that an agent without the
grant can't get its contents through one that has it. A Knowledge Base is different: its files were given to this
agent to answer from, and answering its teammates is what it is for. But the answer goes back into the conversation of
every agent up the hand-off, and so to their models. So:

- each of those agents' engines and models must also be allowed Knowledge Base text by `knowledgeBase`, the same check
  this agent's own engine passes. One that is not is named in the refusal ("This answer would go back to …"), and the
  agent is told to ask this one directly. Each check writes an audit row;
- the chain is read from the harness's records (the coordinator's hand-offs, or the bot that opened the conversation),
  never from model text. When it can't be read, the call is refused;
- the answer is de-identified when any of those models is hosted, even if this agent's own engine is local.

With the default policy (`local-only`), a Chief of Staff on Claude (`pnpm demo chief claude`) is therefore refused
answers from a specialist's Knowledge Base; ask the specialist directly, or approve the Chief's engine in the
administrator file.

**What people see.** The answer's sources are added to the conversation as a row (`knowledgeAnswer` on an activity
message, shown even with tool steps hidden): each quote with its citation, `file.pdf, page N` for a PDF. A citation opens
the same viewer as Ask, with the PDF drawn on that page and the quote boxed, or the passage with the quote marked. The
original comes from `GET /api/bots/<id>/knowledge/<file id>/original`, which checks **the viewer's own right to ask that
agent** (`levelOf`): someone who can chat with the agent but not ask its Knowledge Base (a member who is not an admin on a
self-hosted server) sees the quotes in the chat, and the passage, but not the PDF. Quotes shown are masked exactly as the
model read them.

## Knowledge Base embeddings

Semantic ranking uses a local Ollama model on the agent's own loopback Ollama engine. The default model is
`qwen3-embedding:0.6b`; set `OMB_KNOWLEDGE_EMBEDDING_MODEL` (for example `nomic-embed-text`) to use another one. Each
known model has a measured similarity floor in `knowledge-base/embeddings.ts`; an unknown model gets a strict floor.
`nomic-embed-text` does not understand Arabic questions about English text.

Passages are embedded ahead of the questions, in the background, when the Knowledge Base page opens and after a file
is added, on the agent's own loopback Ollama only. Vectors are kept in memory (up to about 4,000 passages), so every
question is ranked by meaning against the whole Knowledge Base; a question itself embeds at most 96 passages that were
not prepared yet. After a restart, the first visit to the Knowledge Base page prepares them again.

The Knowledge Base page says whether Ask can answer from its files now and how it finds their passages
(`readiness` in `GET /api/bots/<id>/knowledge`):

- **Ready**: a model that writes Knowledge Base answers is connected and allowed, and passages are found by words and by
  meaning.
- **Words only**, with the reason and what helps: the agent's engine is not an Ollama on this computer, Ollama is not
  running, or the embedding model is not pulled (the page shows the `ollama pull` command). Ask still answers, but a
  question worded differently from the source can miss it.
- **Not ready**: no model that writes Knowledge Base answers is connected. A model the data-protection policy refuses
  is said on the Ask card.

Each file also shows how many passages Ask searches in it and, for an older edition of a document ("policy v1" beside
"policy v2"), that Ask answers from the newer edition unless a question names the older one.

To measure retrieval on a machine with Ollama running:

```sh
KNOWLEDGE_EMBED_URL=http://127.0.0.1:11434/api/embed KNOWLEDGE_EMBED_MODEL=nomic-embed-text \
KNOWLEDGE_EVAL_LOG=/tmp/semantic.jsonl \
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/knowledge-base/semantic-eval.integration.test.ts
```
