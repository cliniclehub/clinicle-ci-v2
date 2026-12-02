# Documents and speech in Clinicle Intelligence: integration plan

Status: draft for the user's decisions, 2026-11-26. Nothing is built yet.
Sources:
- Code map: `~/clinicle-intelligence-pr49-notes/integration-map.md` (by a research scout).
- Spot-checks of its key claims, done against `origin/migration/slice-5b-analytics` at `58ffd8a3`. Every claim checked
  matched the code, except item 13 below.
- The feature source: the placeholder app (`/home/clinicle/clinicle-placeholder`, build `95909f3`).

## Goal
Make the placeholder's two features part of this system. "Part of the system" means the same repo, the same settings,
auth, approvals, attachments, audit, UI, tests and compose stack. It does not mean a separate app that this one calls.
- **Documents.** Any bot, on any engine (including local Gemma on `openai-compat`), can make Word, Excel and PDF files
  and designed PowerPoint decks. The decks get the outline step and the coverage check.
- **Speech.** The composer mic dictates Arabic and English through the local STT pipeline:
  1. decode;
  2. VAD;
  3. per-stretch AR/EN language detection;
  4. Cohere Transcribe;
  5. repeat collapse;
  6. invented-phrase filter.

## Facts checked in the code (they shape the design)
1. Tool registration:
   - A local-Gemma bot has no shell and no working folder (`workspace.ts:16-17`).
   - Its only tools are MCP servers. The built-in **agents** server is always mounted and a turn fails without it
     (`drivers/chat-mcp-tools.ts:516`).
   - So new tools go into the agents catalog (`drivers/agents-catalog.ts`) behind a host flag, like `generate_image`
     (`agents-catalog.ts:992`). That makes them reach every engine.
2. Agents tools never show an approval card, on any engine:
   - `chat-mcp-tools.ts:733` sets `ask: false`;
   - `claude.ts:1088` pre-allows `mcp__agents`.
3. Files reach the chat through attachments (`attach_file` → `/api/internal/attach-file`). Store ceiling: 512 MiB by
   default, then a 507 error. Files are never deleted.
4. The mic already exists in the composer:
   - The browser records, trims silence and sends 16 kHz WAV to `POST /api/tts/transcribe`, which goes to Fish Audio
     (`routes/tts.ts:85-115`), a hosted service.
   - In a plain browser the mic is hidden (`fe/desktop/src/lib/desktop.ts`, `desktop-app-required`).
   - Clinic members (client scope) may not call `/api/tts/transcribe` (`request-auth.ts`: only voices, prepare and
     speak are allowed).
5. Data protection:
   - It knows only two purposes, `knowledge-base` and `conversation` (`data-protection/policy.ts:9`).
   - It treats only loopback addresses as local (`destination.ts:7`).
   - Speech and documents are outside it today.
6. The Python app `be/app`:
   - It is off unless `OMB_PYTHON_APP=1`.
   - It forwards only JSON or empty bodies (`python-app/groups.ts:9-11`).
   - It is not in the Docker image (`devops/deploy/Dockerfile`).
   - Its only dependencies are fastapi, uvicorn, httpx and ada-url.
7. `main` has no commits beyond `migration/slice-5b-analytics`, which is 24 commits ahead of `main` and not merged.

Correction to the map:
13. The map warns that a call times out after 300 s. The harness client already avoids that: it uses `node:http`, not
    fetch (`agents-client.ts:16-17`). Long deck renders are therefore bounded by the 10-minute MCP call timeout, which is
    configurable per bot.

## Where each part lives (recommended; decision D1)
| Part | Lives in | Why |
|---|---|---|
| Tool definitions and calls (`create_file`, `plan_presentation`, `design_presentation`, `run_python`) | Node: `drivers/agents-documents-tools.ts` (new, modelled on `agents-image-tools.ts`), wired into the catalog and `agents-call.ts` | Engine drivers and MCP proxies stay in Node for good (PLAN.md "Not planned for Python"). |
| `/api/internal/documents/*` handlers, attachment publishing, per-turn caps, the plan state per turn | Node, next to `/api/internal/attach-file` | Capability and thread checks live inline there. |
| Transcribe route, auth, data-protection check, audit row | Node (`routes/tts.ts`, generalised) | The front door stays in Node until Slice 8. The audit chain stays in Node (DECISIONS 31). |
| Settings schema, Settings panels, readiness flags | Node + `fe/desktop` | Same pattern as `imageGen`. |
| Composer mic, language switch, chat PDF preview | `fe/desktop` | Reuse `lib/fish-speech.ts` (recorder) and `pdfjs-dist` (already used by the Knowledge Base viewer). |
| **Heavy work: renderers, HTML→pptx, Chromium, LibreOffice, sandbox, VAD, LID, chunking, filters** | **Python source in `be/app/src/clinicle_app/documents/` and `.../speech/`**, run as two services in the same compose stack (`documents`, `speech`), plus a vLLM `stt` service | One Python codebase with the app the migration is building, with the same ruff, pyright and pytest rules. Chromium, LibreOffice and a GPU model can't run inside the Node process. They are packaged as their own images because `be/app` is not yet shipped or on by default. Once Slice 8 makes Python the front door, the same packages can be mounted as route groups with no rewrite. |

New dependencies (onnxruntime, av, soundfile, python-pptx, openpyxl, python-docx, reportlab, playwright) go into
optional extras (`clinicle-app[documents]`, `[speech]`). The core app keeps its four dependencies.

## Configurability (the user's rule: no hard-coding)
Every number, list, prompt, model and endpoint below has a default in code and is set per installation in `config.json`.
The Settings UI shows them, and the admin data-protection file may only tighten them. Per bot: an on/off switch for the
document tools, in the bot record like `toolScope`.

`documents` section:
- `enabled`, `engineUrl`;
- `maxFileBytes`, `maxFilesPerTurn`, `maxDesignsPerTurn` (default 3), `renderTimeoutMs`;
- `outline: required | offered | off`;
- coverage-check thresholds (`wordsNeeded` 0.5, `wordsWithNumbers` 1/3);
- `themes` (brand default plus a list);
- `fonts` (embedded fonts);
- `sandbox: { enabled, cpuSeconds, memoryMb, timeoutMs }`;
- `retentionDays` (D4).

`stt` section:
- `provider: local | fish | off`, `url`, `model`, `key` (write-only, env override);
- `languages` (default `["ar","en"]`), `defaultLanguage: auto | ar | en`;
- `maxClipSeconds`, `maxBytes`;
- VAD and LID thresholds (`lidMinS` 2, `lidShortS` 1, `lidSure` 6, `lidMaxS` 10);
- `phraseFilter: on | off`.

Files the admin can edit:
- **Prompts and wording** that the model sees: the system-prompt lines, the "No plan yet." refusal and the
  missing-point message. They ship as a bundled `documents` skill (`be/ai/skills/documents/`), which an imported skill
  can override. No tool text is hard-coded in TypeScript beyond the schema descriptions.
- **Lists:** the invented-phrase list, filler words and number words. They ship as default files in the service image
  and can be overridden by files under `<data>/speech/` and `<data>/documents/`. They are reloaded on change.
- **Engine choice for dictation** comes from the server's `stt` readiness, not from the OS. The current macOS→Apple,
  Windows/Linux→Fish, browser→none mapping is replaced.

## Defaults I chose (tell me to change any)
- **Branch.** `feature/documents-speech`, cut from `migration/slice-5b-analytics` as you asked. Nothing in this work
  depends on 5b, so the branch rebases onto `main` once 5b merges, and the PR targets `main`.
- **Approvals.** `create_file`, `plan_presentation` and `design_presentation` run without a card, like `attach_file`
  and `generate_image`. They only create a new private attachment in the asking thread.
- **Retention.** Review images (slide PNGs) are passed to the model and never saved as attachments, so they don't fill
  the 512 MiB store.
- **Preview.**
  - Office files also get a PDF rendition, and the chat preview shows it with pdf.js.
  - If LibreOffice fails, the download is still offered.
- **Browser dictation.** On, when the server reports STT ready. It needs HTTPS or localhost; the tenant stack's Caddy
  already serves HTTPS.
- **Members.** `/api/speech/transcribe` is allowed for client scope. Audio is never written to disk.
- **Tool budget.** The 4 new tools count toward the 128-tool limit. Only `create_file` and `design_presentation` are
  "hot" in bridge mode.
- **GPU.** The `stt` vLLM service uses `--kv-cache-memory-bytes`, not a utilization fraction (WSL misreads free
  memory). It starts only after an `nvidia-smi` check.

## Build steps (each step: test-first, an adversarial review per commit, then my own verification)
| # | Step | Model |
|---|---|---|
| 0 | Checkpoint: branch, record the decisions | me |
| 1 | `documents` and `stt` config schemas, readiness flags, Settings panels, locale strings (en and ar) | Sonnet |
| 2 | `clinicle_app.documents`: port the placeholder's renderers, HTML→pptx, fonts, deckplan, sandbox runner; service entry plus Dockerfile; port its tests | Sonnet |
| 3 | Agents tools plus `/api/internal/documents/*`: attachment publishing, caps, outline state per turn, review images through `passthrough`, the text-only fallback; the `documents` skill; goldens updated on purpose | **Opus** (what reaches engines, approvals) |
| 4 | Chat preview: PDF through pdf.js, Office through its PDF rendition | Sonnet |
| 5 | `clinicle_app.speech`: port the pipeline (decode, VAD, LID, chunking, collapse, filter); service plus Dockerfile; LID model fetch pinned by sha256 | Sonnet |
| 6 | Transcribe route: `local` provider, client scope, data-protection purpose and audit row (D3); composer "server" engine, browser mic, Auto/AR/EN switch | **Opus** (auth, PHI) |
| 7 | Compose: `documents`, `speech`, `stt` services (no published ports, healthchecks, chat never waits on them); e2e with a service down | Sonnet |

Verification:
- Live tests run against the existing local STT (:8651) and a throwaway documents container on a free port.
- The full suite runs once, before the merge you approve.
- PHI-relevant parts (steps 3 and 6) are flagged for your review as PHI reviewer.

## Coordination with the migration agent
- The other agent's open slices touch `index.ts`, `python-app/*` and data protection (6a is the audit verifier).
- This work adds to `index.ts` only in the internal block and the agents host flags.
- Adding a data-protection purpose changes audit rows. Slice 6a's Python verifier must accept the new purpose, so that
  change goes in a small separate commit the 6a author can pick up.

## Decisions for the user
- D1: where the heavy Python code lives (above).
- D2: `run_python` approval.
- D3: speech under data protection.
- D4: retention of documents made from restricted data. Default chosen: swept after `RESTRICTED_DATA_DAYS` (7), and
  configurable through `documents.retentionDays`.
- D5: build method (multi-agent workflows or not).

The answers are recorded below once given.

## Decisions (answers, the user, 2026-11-26)
- D1: be/app + own containers: source in `be/app/src/clinicle_app/{documents,speech}`, run as `documents` and
  `speech` services in the compose stack; Node owns tools, auth, attachments, settings, UI.
- D2: run_python: sandbox only, no approval card (the sandbox must stand on its own: no network, read-only root,
  non-root, CPU/memory/time limits, configurable).
- D3: new `speech` data-protection purpose, local-only by default; admin file can pin the STT origin as local; Fish
  refused under local-only; an audit row per transcription; separate commit for Slice 6a's verifier.
- D4: default kept (sweep after `RESTRICTED_DATA_DAYS`, configurable).
- D5: multi-agent workflows (design-spec, then build-step per step).
