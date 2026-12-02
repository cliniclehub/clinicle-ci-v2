<div align="center">

<img src="devops/docs/agent-app/assets/brand/logo/clinicle-horizontal-color-with-tagline.svg" alt="Clinicle Intelligence: Connecting health. Empowering lives." width="420">

# Clinicle Intelligence V2

**A local-first agent workspace for healthcare teams: AI agents in a chat app, with people approving what matters.**

</div>

> [!IMPORTANT]
> **Not approved for real patient data or for production healthcare use.** This version is for evaluation and
> development on a single computer with **synthetic data only**. Hosted AI providers may not receive patient data until
> the organisation's data-protection owner has explicitly approved them. Patient-identifier removal is best-effort, applies
> only to Knowledge Base text sent to a hosted engine, and does **not** cover the whole application. See
> [Security and patient-data protection](#12-security-and-patient-data-protection).

## Contents

1. [Overview](#1-overview)
2. [Features](#2-features)
3. [Technology stack](#3-technology-stack)
4. [Architecture](#4-architecture)
5. [Directory structure](#5-directory-structure)
6. [Installation](#6-installation)
7. [Configuration and environment variables](#7-configuration-and-environment-variables)
8. [Dependencies](#8-dependencies)
9. [Running the application](#9-running-the-application)
   - 9a. [Demo accounts (demo only)](#9a-demo-accounts-demo-only)
10. [Testing](#10-testing)
11. [Limitations and known issues](#11-limitations-and-known-issues)
12. [Security and patient-data protection](#12-security-and-patient-data-protection)
13. [License and attribution](#license-and-attribution)

## 1. Overview

Clinicle Intelligence is a web app and a Node.js server in which every chat is an AI agent ("bot"). Each bot runs on an
AI engine installed or configured on your own computer: an agent CLI such as Claude Code or Codex, or a model endpoint
such as a local Ollama server. A bot has its own instructions, model, working folder, approval level and, optionally,
its own Knowledge Base of documents. You talk to bots like contacts, watch them work, and answer approval cards before
they take risky actions.

V2 adds a per-agent **Knowledge Base** with source-grounded answers and a **data-protection layer** that controls what
may be sent to AI providers. It is built on the open-source [OpenMausBot](https://github.com/milind-soni/OpenMausBot)
project (Apache 2.0).

## 2. Features

Status key: **Implemented** works in this repository; **Partial** works with the limits stated; **Unavailable** is not
in this repository or not working.

| Area | Status | What it does |
|---|---|---|
| Chat with agents | Implemented | One chat per bot, streamed replies, tool activity, rooms with several bots, conversation history with Back/Forward navigation |
| AI engines | Implemented | Drivers for agent CLIs (Claude Code, Codex, Grok and ACP engines such as Gemini, Copilot, Cursor and OpenCode) and for OpenAI-compatible endpoints, including local Ollama. An engine that is not installed shows as unavailable |
| Approval levels | Implemented | Per-bot levels; at **Ask**, risky steps wait for a person. New bots start at **Full access**, so set the level before giving a bot real work. See [approval levels](devops/docs/agent-app/approval-levels.md) |
| Knowledge Base | Partial | Per-agent document library (`.txt`, `.md`, `.markdown`, `.csv`, up to 128 KB per file). Answers quote their sources and are checked against them. Ranking is lexical, with semantic ranking through a local Ollama embedding model whose vectors are stored in a **Milvus** vector database (collections are created automatically; the Docker recipes ship it). **PDF and DOCX are not supported**, and the Knowledge Base is not yet used inside ordinary chat turns |
| Data-protection policy | Partial | An administrator policy decides which engines may receive Knowledge Base text and conversations, with endpoint pinning, refusal before sending, and a content-free audit log. It is enforced only on an installation whose code its own user cannot modify (see §12) |
| Patient-identifier removal | Partial | Best-effort pattern matching in English and Arabic, applied only to Knowledge Base text sent to a hosted engine. Not applied to chat |
| Triggers | Implemented | Schedules and local webhooks (`127.0.0.1:8800`) that start a bot. See [routine schedules](devops/docs/agent-app/routine-schedules.md) |
| Connected apps and MCP | Implemented, third-party | Composio app connections and your own MCP servers. These are outside the data-protection layer |
| Voice, dictation, image generation | Implemented, third-party | Use external services. These are outside the data-protection layer |
| Self-hosting | Implemented | A Docker or Podman image and Compose recipes in `devops/deploy/`. See [self-hosting](devops/docs/agent-app/self-hosting.md) |
| Desktop app packaging (Electron) | **Unavailable** | The Electron shell is not in this repository. Run the server and the web app as described in §9 |
| Mobile client | **Unavailable** | `fe_mobile/` is a placeholder |
| SQL Server and Azure SQL | Implemented | A bot loads tables and views from a connection its owner saved (`openmausbot sqlserver add`), by name, so the password never reaches a chat or a model. See [SQL Server](devops/docs/agent-app/sqlserver.md) |
| Demo workspace | Implemented | `pnpm demo setup` / `pnpm demo start`: a synthetic clinic with an owner, people, departments, bots and documents. See [demo workspace](devops/docs/agent-app/demo-workspace.md) |
| Hosted embeddings, EHR connectors | **Unavailable** | Not implemented |

## 3. Technology stack

| Layer | Technology |
|---|---|
| Server | Node.js **24+** running TypeScript directly (`--experimental-strip-types`), the built-in `node:http` and `node:sqlite`, and Server-Sent Events |
| Web app | React, Vite and Tailwind CSS (`fe/desktop/`) |
| Documentation site | Next.js (`fe/docs-site/`) |
| Edge services | Cloudflare Workers (`be/ai/cloudflare/`), deployed separately |
| Package manager | pnpm 10 workspaces (`pnpm-lock.yaml`) |
| Tests and checks | Vitest, TypeScript (`tsc`) and oxlint |
| Containers | Dockerfile, Docker Compose and Podman (`devops/deploy/`) |
| Optional local AI | Ollama, for local models and Knowledge Base embeddings |

## 4. Architecture

```mermaid
flowchart LR
    subgraph web ["Web app · React (port 5199 in development)"]
        UI["Chats · Library · Knowledge Base · Settings"]
    end
    subgraph server ["Harness server · 127.0.0.1:8799"]
        API["HTTP API + SSE"]
        REG["Engine registry"]
        DP["Data-protection guard + audit"]
        KB["Knowledge Base: store, retrieval, verified answers"]
        BROKER["Permission broker"]
    end
    subgraph local ["This computer"]
        CLI["Agent CLIs (claude, codex, ACP engines)"]
        OLL["Ollama (optional)"]
        DATA[("Data folder ~/.openmausbot")]
    end
    HOSTED[("Hosted AI providers")]
    UI -- "HTTP commands" --> API
    API -- "one SSE stream" --> UI
    API --> REG --> DP
    KB --> DP
    DP -- "allowed by policy" --> CLI & OLL
    DP -. "only if approved" .-> HOSTED
    CLI -- "permission requests" --> BROKER
    server --> DATA
```

- The **web app** holds no transports of its own. It sends HTTP commands and folds one SSE event stream into its state.
- The **harness server** owns every agent process. It turns each engine's protocol into one event stream, stores
  conversations and Knowledge Base files in the data folder, and wraps every engine instance in the data-protection
  guard, which checks the policy before a turn, steer, keep-warm ping or text job is sent.
- **Knowledge Base answers** retrieve passages, remove identifiers when the destination is hosted, re-scan the outgoing
  prompt, call the agent's engine, and check the returned quotes against the sources.

| Path | Role |
|---|---|
| `be/ai/server/index.ts` | HTTP API, SSE and server wiring |
| `be/ai/server/drivers/` | One driver per engine family |
| `be/ai/server/harness/` | Engine registry and event bus |
| `be/ai/server/routes/` | Route handlers, including `bot-knowledge.ts` |
| `be/ai/server/knowledge-base/` | Store, lexical and semantic retrieval, answers |
| `be/ai/server/data-protection/` | Policy, guard, destination rules, de-identification, audit log |
| `be/ai/shared/` | Wire types shared by the server and the app |
| `fe/desktop/src/` | React app |

## 5. Directory structure

```text
.
├── be/ai/
│   ├── server/          Harness server, drivers, routes, Knowledge Base, data protection
│   ├── shared/          Shared wire types and helpers
│   ├── companion/       Desktop companion process
│   ├── connector/       Connector service
│   ├── relay/           Phone relay
│   ├── cloudflare/      Cloudflare Worker services (deployed separately)
│   ├── enterprise/      Source-available enterprise features (separate license)
│   ├── evals/           Behaviour evaluations
│   └── skills/          Built-in agent skills
├── fe/
│   ├── desktop/         React + Vite web app and the shared Vitest config
│   └── docs-site/       Documentation website
├── fe_mobile/           Placeholder (not implemented)
├── devops/
│   ├── deploy/          Dockerfile, Compose and Podman recipes, install scripts
│   ├── docs/agent-app/  User and operator guides
│   ├── scripts/         Build, check and test tooling
│   └── third_party/     Vendored code with provenance and licences
├── test_unit_be/ test_unit_fe/ test_st_api/ test_st_ui/   Suite pointers (tests sit next to the code)
├── .github/workflows/   CI definitions
├── package.json · pnpm-lock.yaml · pnpm-workspace.yaml · Makefile
└── LICENSE · LICENSING.md · NOTICE · SECURITY.md · CONTRIBUTING.md
```

## 6. Installation

**Requirements**

- macOS or Linux. The data-protection administrator file is not supported on Windows (see §12).
- **Node.js 24 or later.** The server uses `node:sqlite`; on older Node versions parts of the server and test suite do
  not load.
- pnpm 10 (`corepack enable` provides it).
- At least one AI engine: an agent CLI you have installed and signed in to, or a local model server such as
  [Ollama](https://ollama.com). For the evaluation use this version supports, prefer a **local** engine.

```sh
git clone https://github.com/mohammadob-clinicle/clinicle-intelligence-V2.git
cd clinicle-intelligence-V2
corepack enable
pnpm install
```

## 7. Configuration and environment variables

Local chat needs no environment variables. Settings and keys entered in the app are stored in the data folder
(`~/.openmausbot` by default), and the app only shows whether a key is configured, never its value. **Never commit
`.env` files or keys.** `.env.example` files are templates only.

| Variable | Default | Purpose |
|---|---|---|
| `OMB_DATA_DIR` | `~/.openmausbot` | Data folder: conversations, configuration, Knowledge Base, audit log |
| `OMB_PORT` | `8799` | Server port |
| `OMB_LAN` | unset | `1` listens on the local network (private addresses only). Leave unset to stay on `127.0.0.1` |
| `OMB_WEBHOOK_PORT` | `8800` | Local webhook receiver |
| `OMB_PUBLIC_URL` | unset | Public address when self-hosting behind a proxy |
| `OMB_PLATFORM_PORT` | unset | A separate address for the platform admin: a second port, on `127.0.0.1` only. When set, platform admins sign in and are served there alone, and everyone else on the main address alone ([how to set it up](devops/docs/agent-app/self-hosting.md#a-separate-address-for-the-platform-admin)) |
| `OMB_DATA_PROTECTION_POLICY` | unset | Absolute path to an administrator policy file. Used only while `/etc/clinicle-intelligence/data-protection.json` does not exist |
| `OMB_DATA_PROTECTION_CONVERSATIONS` | unset (`local-only` on the server install) | Where conversations may go by default: `local-only`, `approved` or `any`; empty is unset, and any other value is `local-only`. It only lowers the built-in default. A trusted administrator policy that names conversations decides instead, but only where the server's code is out of reach of the user it runs as (as in the server image); elsewhere that policy can only lower it further ([data protection](devops/docs/agent-app/data-protection.md#the-servers-conversations-setting)) |
| `OMB_KNOWLEDGE_EMBEDDING_MODEL` | `qwen3-embedding:0.6b` | Local Ollama embedding model for Knowledge Base ranking |
| `OMB_MILVUS_URL` | `http://127.0.0.1:19530` | The Milvus vector database that holds the Knowledge Base's vectors. The Compose recipes set it to their `milvus` service; `pnpm demo start` starts a Milvus container by itself. `OMB_MILVUS_TOKEN` is its login, when it has one |
| `VITE_PROMOTIONS` | unset | `on` shows third-party promotional cards in the app. They are off by default |

The container variables are listed in [`.env.example`](.env.example) and in [self-hosting](devops/docs/agent-app/self-hosting.md).

**Data-protection policy.** The setting that decides which engines may receive data is an administrator-owned file,
`/etc/clinicle-intelligence/data-protection.json`, which the app never writes. Without it, Knowledge Base text goes
only to local engines and chat is unrestricted. Its format and limits are documented in
[data protection](devops/docs/agent-app/data-protection.md).

## 8. Dependencies

All JavaScript dependencies are pinned in `pnpm-lock.yaml`.

```sh
pnpm install --frozen-lockfile
```

Optional platform binaries (browser, DuckDB, computer-use runtime) are fetched by the `build:*` scripts in
`package.json` only when you need them. For semantic Knowledge Base ranking, install Ollama, pull an embedding model, and have a Milvus running (the Docker recipes and `pnpm demo start` start one; otherwise `docker run -p 127.0.0.1:19530:19530 milvusdb/milvus:v2.5.4 milvus run standalone` with the config in `devops/deploy/milvus/`):

```sh
ollama pull qwen3-embedding:0.6b   # or: ollama pull nomic-embed-text
```

## 9. Running the application

Run the server and the web app in two terminals:

```sh
pnpm dev:server   # harness server on http://127.0.0.1:8799
pnpm dev          # web app on http://127.0.0.1:5199
```

Then open `http://127.0.0.1:5199`, add an engine in **Settings**, and create a bot. To use a Knowledge Base, open the
bot's **Library**, add synthetic documents and ask a question.

Production build and container image:

```sh
pnpm build                                                         # type-check and build the web app
docker build -f devops/deploy/Dockerfile -t clinicle-intelligence .
```

`make help` lists the same tasks.

## 9a. Demo accounts (demo only)

> [!WARNING]
> **Demo only. Never use these accounts or passwords on a clinic's real installation.** The passwords below are
> public. The command that makes them refuses to run on the default data folder (`~/.openmausbot`), on the folder in
> `OMB_DATA_DIR`, and on any folder that is not new and empty, and it never runs by itself.

<!-- demo-accounts:start -->
To try every role on a throwaway data folder:

```sh
pnpm omb demo seed --data-dir ~/clinicle-demo           # a new, empty folder: never ~/.openmausbot
pnpm omb serve --data-dir ~/clinicle-demo --port 8890   # then open http://127.0.0.1:8890
```

Sign in with an email and password from this table. Demo accounts do not ask for a new password at first sign-in.

| Role | Name | Email | Password | What it shows |
|---|---|---|---|---|
| Platform admin | Sara Support (demo) | `sara@clinicle.example` | `Demo-Support-2026!` | Installation health, version, counts and the activity log; assigns an owner and resets owner and admin passwords, each with a written reason that the owner and admins see in the app. Never sees conversations, files or Knowledge Bases. |
| Owner | Olivia Owner (demo) | `owner@allure-clinics.example` | `Demo-Owner-2026!` | Everything an admin sees, plus adding and removing admins, handing ownership over, the clinic's rules, backups and exports. |
| Admin | Adam Admin (demo) | `admin@allure-clinics.example` | `Demo-Admin-2026!` | Accounts, departments, bots and settings. Can't read other people's conversations. |
| Head of department (Nursing) | Hana Head (demo) | `head@allure-clinics.example` | `Demo-Head-2026!` | Nursing's people, bots and Knowledge Bases; makes staff accounts for Nursing. |
| Staff (Nursing) | Sam Staff (demo) | `staff@allure-clinics.example` | `Demo-Staff-2026!` | Nursing's bots and the clinic-wide (General) bots; their own conversations and those shared with them. |

Each conversation is private to the person who started it; they can share it with named colleagues. To start again,
stop the server and delete `~/clinicle-demo`.
<!-- demo-accounts:end -->

## 10. Testing

```sh
pnpm typecheck                                                   # app + server types
pnpm lint                                                        # oxlint
npx vitest run --config fe/desktop/vite.config.ts --root .       # main test suite
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/knowledge-base be/ai/server/data-protection
make test-unit-be                                                # server unit tests without end-to-end files
make test-unit-fe                                                # app unit tests without end-to-end files
```

- Tests sit next to the code (`*.test.ts`, `*.e2e.test.ts`). End-to-end tests start isolated fixture servers and fake
  engines. They never need real accounts or real patient data.
- Run the suite on **Node.js 24+**. On older versions, test files that import `node:sqlite` fail to load.
- The full suite has more than 33,000 tests and takes a long time on a laptop. A small number of tests are known to fail
  or to depend on timing in this snapshot (see §11).
- A semantic-retrieval evaluation runs only when a local Ollama is available:
  ```sh
  KNOWLEDGE_EMBED_URL=http://127.0.0.1:11434/api/embed KNOWLEDGE_EMBED_MODEL=nomic-embed-text \
  npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/knowledge-base/semantic-eval.integration.test.ts
  ```

## 11. Limitations and known issues

- **Not production-ready, and not for real patient data.** It has not been validated for clinical use, and it carries no
  regulatory certification or compliance claim.
- **Patient-identifier removal is best-effort.** It misses identifiers in shapes its patterns do not know, for example
  a name in running text with no label. It is not a reason to approve a hosted provider for patient records.
- **Chat is not de-identified.** Conversations are controlled only by the `conversations` allowance, which is
  unrestricted unless an administrator sets it.
- **Data protection covers AI engine traffic only.** Voice, dictation, transcription, image generation, web search,
  MCP servers, app connectors and support reports send data without passing through it.
- **What an agent CLI does after a turn starts** (its own history and its tools' network calls) is outside the server's
  control.
- **Enforcement needs a protected installation.** On a developer checkout, or any install whose code its own user can
  modify, the policy can only restrict, and the app says so. A same-user process can change files the app relies on.
- **A loopback endpoint that forwards elsewhere** (for example a local proxy) counts as local unless the administrator
  pins engine endpoints.
- **Knowledge Base retrieval** prefers precision over recall. It can still send a passage that is not relevant, and it
  can miss a synonym. Semantic thresholds are calibrated for `nomic-embed-text` only. `nomic-embed-text` does not match
  Arabic questions to English text.
- **Knowledge Base formats**: plain text, Markdown and CSV only.
- **Search previews** can show an internal note that is added when a message is retried.
- **Tests:** a room image-steering end-to-end test fails in this snapshot, and some end-to-end tests depend on timing
  when the machine is heavily loaded.
- **Content stored on this computer** is kept as written: conversations, Knowledge Base files, and server and event logs that include message and tool text.
- **Usage analytics** are off. The web app sends anonymous product analytics to PostHog only after you turn them on in
  **Settings → General → Usage analytics**. See [analytics](devops/docs/agent-app/analytics.md).

## 12. Security and patient-data protection

- **Local-only by default.** The server listens on `127.0.0.1`. Without an administrator policy, Knowledge Base text is
  sent only to a local engine: an OpenAI-compatible endpoint on a loopback address whose model is not cloud-served.
- **Hosted providers need explicit approval.** A hosted engine may receive Knowledge Base text only when the
  organisation's data-protection owner lists and approves it in the administrator file
  `/etc/clinicle-intelligence/data-protection.json`, which needs administrator rights to write. No screen or API in the
  app can approve a provider. An existing but invalid or untrusted policy file makes everything local-only.
- **Refusal before sending.** Every chat turn, steer, keep-warm ping, background text job and Knowledge Base answer is
  checked against the policy before anything leaves the server. A refusal is shown to the user.
- **Audit without content.** Each decision is written to `<data dir>/audit/ai-outbound.jsonl` with the time, purpose,
  engine, local or hosted, sent or refused, character count and a policy fingerprint. It never records content. Because
  same-user programs can edit that file, chain checkpoints are also written to the operating-system log.
- **Not a security boundary on a shared user account.** The server, the agents and their tools run as the same
  operating-system user. Real enforcement needs the app installed by an administrator, with code its user cannot
  modify, or agents run as a separate user.
- **Shared clinic server.** Once a second person can sign in, conversations become private to whoever started them (the owner, admins and the platform admin cannot read them), departments become walls, programs on the computer lose owner trust, and new conversations start at Ask with nothing above Auto unless the owner allows it. The platform admin never sees content, but that is enforced in the app: anyone with a shell on the server can read the data files. See [Clinic accounts and roles](devops/docs/agent-app/self-hosting.md#clinic-accounts-and-roles).
- **Separate platform admin address (optional).** With `OMB_PLATFORM_PORT` set, a platform admin cannot sign in or be served on the clinic's address, and clinic accounts cannot on the platform address. A sign-in on the wrong address gets the same answer as a wrong password. The platform address answers only what the support page needs. Cookies are shared between ports of one host name, so reach the two by different host names or in separate browser profiles.
- **Always-on activity log.** On a clinic server, sign-ins, account and role changes, password resets, ownership handovers, exports and conversation deletes are recorded by person, never with a password, a title or message text.
- **Use synthetic data only** when evaluating this version.

Full details: [data protection](devops/docs/agent-app/data-protection.md). To report a vulnerability, see
[SECURITY.md](SECURITY.md).

## License and attribution

[Apache License 2.0](LICENSE), except `be/ai/enterprise/`, which is source-available under its
[own license](be/ai/enterprise/LICENSE). Details are in [LICENSING.md](LICENSING.md), and third-party notices are in
[NOTICE](NOTICE).

Clinicle Intelligence is built on [OpenMausBot](https://github.com/milind-soni/OpenMausBot) by Milind Soni and its
contributors, under Apache 2.0. Vendored components keep their upstream licences, recorded in
[`devops/third_party/`](devops/third_party/). Clinicle Intelligence is not affiliated with, endorsed by or associated
with Anthropic, OpenAI or xAI. "Claude", "Codex" and "Grok" are trademarks of their respective owners.

<div align="center">
<br>
<img src="devops/docs/agent-app/assets/brand/logo/clinicle-mark.svg" alt="Clinicle" width="40">
<br>
<sub><b>Connecting health. Empowering lives.</b></sub>
</div>
