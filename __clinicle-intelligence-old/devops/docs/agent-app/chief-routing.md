# Chief routing: a person's line reaches the right teammate on a small model

A Chief of Staff on a large hosted model reads the person's line, picks a teammate and calls `coordinate_bots`. A
small local model (qwen2.5 7B, qwen3 4B) reads the same roster and replies "I have assigned the task" without calling
anything: nothing is sent, nobody answers, and the person waits.

With Chief routing the harness decides the teammate before the Chief's model turn, hands the line on through the same
coordinate-bots path the model would have used, and ends the Chief's turn at once. The teammates answer, their reports
resume the Chief exactly as they do after a model-made hand-off, and the Chief's one model turn is the summary. When
the router finds nobody, the model turn runs as before.

## What the router does

It is the router of V1's per-person orchestrator (`be/ai/server/chief-router/router.ts`, from
`cliniclehub/Clinicle-Intelligence-V1` PRs #19, #25, #36), measured there at 94–97 % on labelled questions with the
same local models:

1. **Score** every reachable teammate by the subject words the question shares with its name and description
   (rarer words weigh more; a word every teammate shares weighs nothing) and by whether its own Knowledge Base holds a
   passage that clearly answers.
2. **Decide without a model when it can.** A line that names a subject of each of several teammates goes to each of
   them in one call, up to four ("Do I need an appointment for a blood test?" → Appointments and Lab results; "a
   briefing: appointments by status, items to reorder, and our feedback score" → three teammates). When that line is
   a list, each teammate gets the lead-in and only the clauses that name its own subject ("Give me a morning
   briefing: items to reorder" to the Inventory Manager), so none spends its turn on the others' parts; a clause
   nobody owns stays with the Chief, whose resume quotes the whole line, and a clause that refers back to an earlier
   one keeps the line whole. A follow-up ("And for children?") stays with the teammate this conversation asked
   before. A rule the person stated wins outright.
3. **Otherwise ask the Chief's own engine once**, with a shortlist of six and one JSON reply, `{"specialist": n}`. The
   question and every description are data on the prompt's last line, never instructions. A pick that no word of the
   question supports must be made again from a rotated shortlist, so an instruction planted in a description lands
   on different teammates and becomes an abstention.
4. **Compound questions** are split, and each part goes to its own teammate; a part nobody covers stays with the
   Chief's summary turn, whose brief quotes the whole request.

## What the person sees

The usual "Sent to @Teammate" chips (one per teammate when a line fans out), then the teammates' results, then the
Chief's one answer. The Chief's resume turn is told that the reports are final and that the same work is never handed
out again, which a small model otherwise tends to do; should it try anyway, the runtime refuses a rework that repeats
an answered request word for word (`runtime-contract.md`). A question is sent as a
consultation (the teammate answers from what it knows and acts on nothing); an instruction ("Book Sara for Monday") is
sent as work. Every cap and refusal of `coordinate_bots` applies: a teammate the Chief may not reach is never picked,
because the candidates are exactly the roster the Chief's prompt lists.

A teammate's model turn cannot search its own Knowledge Base, so the harness looks up the passages of its library that
match the question and quotes up to four of them in the brief, marked as data, masked as the Knowledge Base's Ask
masks them for that teammate's engine, and only when the data-protection policy lets that engine read the library.

## The setting

`features.chiefRouting` in `config.json`:

| Value | Meaning |
|---|---|
| `local` (default) | Route only when the Chief runs on a model on this machine or network (the same rule as the tool bridge). |
| `always` | Route on every engine. |
| `off` | Never. |

`OMB_CHIEF_ROUTING=0`, `local` or `1` wins over the saved setting. Each routed turn logs one line,
`chief-router: <decision> → <teammates> (<calls> call(s), <ms> ms)`, and one when it falls through to the model.

## Measuring it

```sh
node --experimental-strip-types be/ai/evals/routing/run-routing.ts --injection [--crowded] [--held-out]
OMB_EVAL_LIVE=1 OMB_EVAL_ROUTING_MODEL=qwen2.5:7b-instruct OMB_EVAL_OLLAMA_URL=http://127.0.0.1:11434 \
  node --experimental-strip-types be/ai/evals/routing/run-routing.ts --injection
```

The 69 labelled and 44 held-out questions, six synthetic specialists and 14 distractors are V1's. The deterministic
reference model gives 66/69 and 35/44 at six teammates; qwen2.5:7b-instruct gives 65/69 and 37/44. Hosted providers
are never called: the live run accepts only a loopback Ollama address.

`be/ai/server/chief-routing.e2e.test.ts` runs the whole path on the scripted fake engine: a Chief whose model only
ever says it assigned the work, routed to the teammates that answer.
