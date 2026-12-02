# Chief routing driven live on the demo workspace

2026-11-19, branch `claude/charming-sutherland-9ca880` at `b0438a4`, on a copy of the Allure demo workspace
(`~/.clinicle-demo` copied to an owner-only folder without its lease, socket, log and session files; the copy was
deleted afterwards). The branch's own server ran on port 8977 with the demo's settings unchanged: the Chief
"Clinicle Intelligence" and eight specialists on the local Ollama instance `qwen2.5:7b-instruct` (loaded as
`qwen2.5:7b-instruct-omb-32k`), `features.autoRecall` off, `features.chiefRouting` unset (so `local`). Questions were
sent with the control CLI as the demo owner into the Chief's existing conversation, one at a time, each awaited to
settlement. Machine load average 6–8 throughout (other sessions were running). Timings are wall-clock from send to
settlement.

| # | Line to the Chief | Router decision (server log) | What happened | Wall |
|---|---|---|---|---|
| 1 | What do we charge for a no-show? | `single → Appointments Desk (2 calls, 10,427 ms)` | "Sent to Appointments Desk" chip; the Desk consulted its database view, found no charge and suggested checking the policies; "Appointments Desk replied"; the Chief resumed once and answered from that report | 78 s |
| 2 | Give me a morning briefing: appointments by status, items to reorder, and our average feedback score. | `single → Appointments Desk (1 call, 615 ms)` | one hand-off; the Desk answered the appointments-by-status part correctly (one each: Booked, No-show, Converted, Completed, Cancelled, matching `demo-questions.md`); the Chief's resume turn wrote the briefing and said the other two parts were not available | 33 s |
| 3 | What is the VAT on a no-show fee? | `none (1 call, 1,040 ms); the model turn runs instead` | the Chief's own model turn then **wrote** `[agents_coordinate_bots {"bot_ids": ["…Finance Analyst…"], …}]` as text and said it would check with the Finance Analyst; no tool was called, nothing was sent (the digest row: "no tool activity observed in this turn") | 17 s |
| 4 | What do we charge for a no-show? again, with `features.chiefRouting` set to `off` through `PATCH /api/config` | no router line | the Chief's model turn echoed the earlier Appointments Desk report from its context as its answer; no tool was called, nothing was sent | 23 s |

Runtime rows for #1 (read from the copy's `runtime.db`): the root `40419352…` (Chief, `work`, `completed`) and one child
`32c21505…` (Appointments Desk, `consult`, `completed`, `done`, 23 s in the teammate's turn). The server log holds one
`chief-router:` line per routed turn and none for #4.

## What this shows

- **The whole path works live on the 7B model**: the harness decides, the hand-off goes through the normal
  coordinate-bots route (the person sees the usual chips), the teammate answers on its own engine, and the Chief resumes
  once with the report. In #1 and #2 the person got an answer that came from a specialist; with routing off (#4), and
  when the router abstained (#3), the same model produced the failure this work set out to remove: a reply that
  describes a hand-off it never made.
- **Routing quality depends on what the roster says about each bot.** The demo's bots have a short `title`
  ("Bookings, no-shows, slots and channels") and an empty `description`. The router scores a question on a bot's name
  and description plus its Knowledge Base passages; with one word of evidence per bot it cannot tell a near-tie
  (#3: "VAT" for Finance Analyst, "no-show" for Appointments Desk, neither strong) and it sends a policy question
  to the bot whose title names "no-shows" (#1) rather than to Clinic Policies, whose one no-show passage shares too few
  words with the question to count as document evidence (the rule needs four shared words, or two in the file name and
  two in the text). V1 measured its 94 % on specialists with one-sentence descriptions; the demo seed gives none.
  Giving each demo specialist a description is the cheapest improvement and lives in `demo-workspace.ts`.
- **An imperative list is not split.** The router divides a line into parts at question words ("What …? And how …?");
  "Give me a briefing: A, B, and C" is one part, so it went to the single best teammate (#2). Splitting such lists, or
  fanning out to every teammate with its own named subject, is an INVESTIGATE item for the router; V1 has the same
  limit.
- **PR #33's `knowledge_base` tool was not exercised** here: no routed question reached Clinic Policies.

## Reproduce

```sh
pnpm demo start                                    # or a copy of ~/.clinicle-demo on other ports, as above
OPENMAUSBOT_URL=http://127.0.0.1:8899 OPENMAUSBOT_TOKEN=<owner session> \
  node --experimental-strip-types devops/scripts/agent-app/control-omb.ts send --bot <chief id> --text "What do we charge for a no-show?"
node --experimental-strip-types devops/scripts/agent-app/control-omb.ts wait --bot <chief id> --timeout 300
grep chief-router ~/.clinicle-demo/demo-server.log
```

## Second drive: the same questions once the specialists have descriptions

Branch at `3dac1f7` (main `0f1eebf` merged in), with `demo-workspace.ts` giving each specialist a one-sentence
`description` beside its title (the Chief's own specialist list uses the same sentence). A fresh copy of the demo was
synced with the changed seed, and each question ran in a fresh conversation of the Chief through the headless `run`
verb, which waits for the whole job. Same model, same machine (load average 5–6).

| # | Line to the Chief | Router decision | What happened | Wall |
|---|---|---|---|---|
| 1 | What do we charge for a no-show? | `single → Clinic Policies (1 call, 749 ms)` | Clinic Policies answered from its library ("a no-show costs 150 SAR … from allure-booking-and-cancellation.md"); the Chief resumed once: "a no-show costs 150 SAR. This information comes directly from @Clinic Policies." The answer `demo-questions.md` expects, from the bot it expects. | 34 s |
| 2 | Give me a morning briefing: appointments by status, items to reorder, and our average feedback score. | `choose → Appointments Desk, Patient Experience (0 calls, 8 ms)` | two consultations at once, decided without the model; Patient Experience replied (with the appointments-by-status table, correct), Appointments Desk's own turn failed in its tool loop ("announced another action without tool progress after a nudge", four data tool calls, one failed SQL); the Chief's resume turn then returned an empty response from the provider, so the person saw an error row | 170 s |
| 3 | What is the VAT on a no-show fee? | `single → Finance Analyst (2 calls, 1,153 ms)` | the brief carried a passage from the Finance Analyst's own ZATCA guideline; the Analyst wrote an answer from it, then ran `data_sql` twice and made no further progress for five minutes; the Chief was still waiting when the server was stopped | > 240 s (stopped) |

Compared with the first drive: #1 is now right, #2 fans out to two of its three subjects instead of one (the third,
Inventory Manager, scored lowest of the three and the near-tie rule takes two), and #3 is a decision instead of an
abstention. The failures that remain are in the specialists' and the Chief's own model turns on the 7B model (a tool
loop without progress, an empty reply), which routing neither causes nor cures. Three-way fan-out is the next router
improvement to consider; the stall in #3 is V2's stall watchdog territory.

## Third drive: the briefing once the router fans out to every named subject

The two-way near-tie rule widened to up to four named subjects (`namedSubjects` in `chief-router/router.ts`), the
described specialists, a fresh copy of the demo, a fresh conversation, the same model.

| Line to the Chief | Router decision | What happened | Wall |
|---|---|---|---|
| Give me a morning briefing: appointments by status, items to reorder, and our average feedback score. | `choose → Appointments Desk, Patient Experience, Inventory Manager (0 calls, 152 ms)` | three "Sent to" chips at once; all three specialists replied (Appointments Desk with the status counts, Inventory Manager after loading its two stock views, Patient Experience with the status counts too); the Chief resumed once with the three reports and its model turn returned an empty response from the provider, so the person saw an error row | 129 s |

Two findings, neither about the router's decision:

- **Each teammate gets the whole line.** A fan-out consults every named bot with the full request, so Patient Experience
  spent its turn on the appointments part and Inventory Manager promised a feedback score. Handing each bot only the
  clause that names its subject would cut the teammates' work and shorten the reports the Chief must digest; the
  router would need to split a list on its commas and conjunctions and attribute each clause, as it does for question
  parts today. INVESTIGATE.
- **The 7B Chief's resume turn with several reports returns an empty reply** (the second time: the two-report
  briefing of the second drive did the same). That turn is V2's ordinary resume with the harness-written reports, and
  the provider answered nothing; V2 ends the root as `provider_error` without a retry. A single retry of an empty
  provider reply on a resume turn, or a shorter report envelope for small models, is the follow-up. The single-report
  resumes (first and second drive, question 1) answered fine.

## Fourth drive: the briefing with the empty-reply retry in the driver

The OpenAI-compatible driver now asks a model on this machine once more when a turn's final reply is empty
(`drivers/openai-chat.ts`, `EMPTY_REPLY_RETRIES`), the described specialists, the four-way fan-out, a fresh copy and
conversation, the same model.

| Line to the Chief | Router decision | What happened | Wall |
|---|---|---|---|
| Give me a morning briefing: appointments by status, items to reorder, and our average feedback score. | `choose → Appointments Desk, Patient Experience, Inventory Manager (0 calls, 160 ms)` | all three replied; the Chief's first resume turn did not come back empty this time but called `coordinate_bots` itself and sent the same three teammates the same work again (the runtime admitted it as a second round within PR #27's caps; Patient Experience's second turn failed on a SQL call); the Chief's second resume wrote the briefing: the five appointment statuses one each, the average feedback score 7.8, the five items below their reorder level, every figure the demo script expects | 214 s (root `completed`, 3 executions) |

So the person got the whole briefing from the local model, with correct numbers, in one request. Two notes:

- **The empty reply did not recur**, so the retry is proven by its driver tests (a local model answers nothing then
  answers; nothing twice fails; a hosted provider fails at once), not yet by a live repeat of the failure.
- **The 7B Chief's resume turn re-sent the work it had just received answers for.** The runtime's per-request caps
  bounded it (one extra round, three more specialist turns, about 90 s), and the final answer was right; telling a
  small model on a resume turn that its teammates' reports are final and not to hand the same work out again is a
  prompt refinement for the resume envelope (V2's `runtime/envelope.ts`), not a routing change.

## Fifth drive: the briefing with the resume envelope saying the reports are final

The settled-resume paragraph (`runtime/envelope.ts`) now says "The reports are final: never hand the same work out
again, to these teammates or to others; a rework names one mistake in one result and nothing more." Same setup as the
fourth drive.

| Line to the Chief | Router decision | What happened | Wall |
|---|---|---|---|
| Give me a morning briefing: appointments by status, items to reorder, and our average feedback score. | `choose → Appointments Desk, Patient Experience, Inventory Manager (0 calls, 149 ms)` | the three replied (Patient Experience's turn failed on a SQL call); the Chief's first resume **still called `coordinate_bots` and sent the same three the same work**, all three second turns failed on SQL calls; the Chief's second resume wrote the briefing with the right figures (five statuses, the five items below reorder level, 7.8) followed by a muddled trailer repeating the second round's failures | 157 s (root `completed`, 3 executions, 6 children) |

**The sentence did not change the 7B model's behaviour.** The person still got the correct briefing, bounded by the
runtime's caps as before, but with a contradictory tail. Prompt wording is the cheap part; the dependable fix is in the
harness: the runtime already refuses a repeated hand-off with the same brief to the same teammate under the same
parent unless `rework` is set, and the small model sets `rework` on its re-send. Refusing a `rework` whose brief is
word-for-word the request that teammate just answered (the correction has to say what to correct) would stop the
second round at the source; that is a change to `Runtime.admit` (`runtime/runtime.ts`, PR #27's territory) and the
next follow-up. The sentence stays, as it costs nothing and states the rule a capable model follows.

## Sixth drive: the briefing once the runtime refuses a word-for-word rework

`Runtime.admit` (`runtime/runtime.ts`) now refuses a `rework` whose brief is word-for-word a request the same
teammate already completed for the same requester: "already answered this exact request and its result stands; use
it. A rework must say what to correct, in different words, and nothing was sent." A failed or cancelled request may
still be sent again as it was, and a rework in other words runs under PR #27's caps as before. Same setup as the fifth
drive (described specialists, four-way fan-out, the driver's empty-reply retry, the final-reports envelope, a fresh
copy and conversation, the same 7B model).

| Line to the Chief | Router decision | What happened | Wall |
|---|---|---|---|
| Give me a morning briefing: appointments by status, items to reorder, and our average feedback score. | `choose → Appointments Desk, Patient Experience, Inventory Manager (0 calls, 152 ms)` | three chips at once; Patient Experience replied; Appointments Desk counted the five statuses right with one SQL call, then spent its turn trying to hand the other two parts to the Inventory Manager (nine `coordinate_bots` calls, each refused because a consulted teammate answers itself, two `post_to_room` failures) and ended failed; Inventory Manager loaded its stock views, then failed loading a feedback view that does not exist; the Chief resumed once, **made no tool call at all**, and wrote the briefing in that one turn: the five items below their reorder level and the 7.8 feedback score right, the appointments part given as three sample rows instead of the counts, which only the Desk's failed turn had computed | 171 s (root `completed`, 2 executions, 3 children) |

What this shows:

- **No second round** this time: two executions of the root and three children, against three and six in the fourth
  and fifth drives. But the Chief's resume turn did not try to re-send either (its digest: "no tool activity observed
  in this turn"), so the new refusal was not exercised live; one drive of a 7B model is one sample, and the earlier
  drives re-sent on two of three resumes. The guard rests on its tests: `runtime/runtime.test.ts` (the same words
  with `rework` are refused once the first run completed, other words run), `scenarios.test.ts` S02,
  `handoffs.test.ts` (a same-words rework ping-pong stops at the first repeat; one that changes its words stops at
  the pair limit), `runtime-coordinator.test.ts` and `direct-coordination.e2e.test.ts`.
- **Each consulted teammate still gets the whole line**, and this time it cost the answer: the Desk had the one figure
  the Chief needed, then burnt its turn on hand-offs of parts it does not own (a consult may not delegate), and the
  figure left with the failed turn. Handing each fanned-out teammate only the clause that names its subject is now the
  most valuable router step, ahead of anything about the models' own turns.

## Seventh drive: the briefing once each teammate gets only its own clause

The router now cuts a list at its commas and conjunctions and hands each chosen teammate the lead-in plus the clauses
that name the subject words it alone holds (`chief-router/clauses.ts`), in the same one coordinate call, each brief with
its own library passages. Same setup as the sixth drive, on the branch with V2 main `9f4c6c6` merged in (which brings
the peer's governed SQL agent platform, PR #37).

| Line to the Chief | Router decision | What happened | Wall |
|---|---|---|---|
| Give me a morning briefing: appointments by status, items to reorder, and our average feedback score. | `choose → Appointments Desk, Patient Experience, Inventory Manager (0 calls, 145 ms)` | three chips at once, each teammate with its own brief: the Desk got "Give me a morning briefing: appointments by status" and answered the five statuses, one each, from one SQL call; Patient Experience got "… our average feedback score." and answered 7.8; the Inventory Manager got "… items to reorder" and failed on its first `data_load`: the copy's server, now on main's governed SQL path, told it that an admin must turn on Live SQL queries for this bot with the SQL Server connection and its approved views; the Chief resumed once, made no tool call, and wrote the briefing: the five statuses right, 7.8 right, and the reorder part reported plainly as blocked on database permissions | 98 s (root `completed`, 2 executions, 3 children) |

What this shows:

- **One clause each works live.** Every teammate's brief was its own clause with the lead-in (the runtime rows hold the
  three briefs), none spent its turn on another's part, and the whole request settled in 98 s against 157–214 s for
  the whole-line drives. The Desk, which in the sixth drive burnt its turn on nine refused hand-offs of the parts it
  did not own, answered in one SQL call. The Chief's resume with three one-part reports was a clean briefing with no
  re-send and no muddled trailer.
- **The missing third figure is not routing's doing.** The Inventory Manager's `data_load` worked in the sixth drive on
  the branch before the merge with main; on the merged tree the server migrated the demo's SQL Server connections
  (`sqlserver-connections.json` → `.migrated`) and a bot now needs Live SQL queries turned on with an approved
  connection before it may load a view. The Appointments Desk still answered from data its bot already held. The
  demo seed (`demo-workspace.ts`, `pnpm demo connect-sql`) will need to grant each data bot the new configuration;
  that is the peer's governed-SQL territory and is recorded as a follow-up, not changed here.
- **Reproduce the briefs:** the children rows of the root in the copy's `runtime.db` (`testing/handoff-rows.ts`,
  `readHandoffs`) carry each teammate's `text`.
