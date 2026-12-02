# Documents and speech: improvement plan

Draft, 2026-11-26, on branch `fix/documents-speech`.

It is based on a three-part study:
- Live documents test on local Gemma: 8 requests and 1 edit.
- Dictation measured through the app: 440 clips and 32 long clips.
- Research.

Notes and screenshots are in `~/clinicle-intelligence-pr49-notes/study/`. I re-checked the main claims in the code before writing this.

Rules for this plan:
- Small changes in the code we already have.
- No new services.
- Every new number is a setting with a default.
- Each change gets a test written first.

## Already done on this branch (not yet checked live)
- **Exact edits.** A new `get_file_spec` tool gives the model the exact input of a file it made earlier, so an edit changes only what was asked. The stored input is deleted with its file, so it never outlives it.
- **No invented facts.** All four document skills now say that facts come only from the user, the conversation or attached files. Example figures are allowed only when asked for, and they are marked in the file.

## Phase 1: things that are broken (small; do first)

| # | Problem (observed) | Fix | Size |
|---|---|---|---|
| D1 | A designed deck that needs a second design pass ends the turn: "At most 4 image(s)". Each pass attaches 4 review images, the chat keeps them, and Gemma's server accepts 4 per request. | Cap review images per **turn** instead of per call. Add a setting `maxReviewImagesPerTurn` (default 4, to match the engine). Passes beyond the cap get the text result only. | S |
| D2 | Almost every `create_file` call fails once. Gemma nests a block's fields, e.g. `{"type":"callout","callout":{...}}`. Each failure costs 10–30 s. | The engine accepts that shape by unwrapping it, and reads a document's `content` as its `blocks` (also seen). Add one example line to the skill. | S |
| D3 | The first `design_presentation` call is refused with a generic "arguments don't fit". This costs about 45 s per deck. | Name the failing field in the refusal. | XS |
| S1 | Long English dictation loses about a third of the words: 412 of 662 words kept with 30-second chunks. | Send each stretch of speech as its own chunk, merging only very short ones: 603 of 662 words kept. Arabic is unchanged. The chunk size is already a setting. | S |
| S2 | Typing while dictating throws the transcript away, with no message. | Add the transcript to the draft where it now stands, instead of cancelling. | XS |
| S3 | A failed upload loses up to 5 minutes of recorded audio. | Keep the last recording in memory and offer "Try again". | S |
| S4 | One failed or runaway chunk drops the rest of the clip. Example: 15 of 18 words lost. | Retry that chunk once. A runaway chunk is retried split at its pauses. | S |
| S5 | Tags such as `###` and `غير_واضح` reach the text. | Add them to the invented-phrase list. This is a list change, not code. | XS |

## Phase 2: quality (small, clearly visible)

| # | Problem (observed) | Fix | Size |
|---|---|---|---|
| D4 | Stat arrows show good or bad, not the direction of the change (e.g. "▲ -2%"). | The arrow follows the sign; the colour follows good or bad. | XS |
| D5 | Large numbers in tables lose their separators ("2430"). | Format numeric columns with separators. Leave IDs and phone numbers alone. | S |
| D6 | Excel: spacer rows show the text "null", and total rows are not bold. | Treat "null" as an empty cell. Add an optional `total` row style. | S |
| D7 | Letters have no letterhead or signature block; handouts leave half the page empty; short notices get a cover; the theme gets pinned. | Short recipes in the skills for a letter, a handout and a notice. Covers only for documents of 3 or more pages. Do not set the theme unless asked. | XS |
| D8 | Deck defects pass the checks: overlapping cards, an element running off the slide. | The deck check also reports overlapping boxes and boxes past the slide edge. The model already fixes reported problems. | M |
| S6 | While transcribing, the mic looks the same as while recording. Empty results show nothing. A network error says "couldn't start". There is no warning before the 5-minute cap. | Add a "Transcribing…" state, a "Nothing was heard" note, the right error text, and a warning shortly before the cap. | S |
| S7 | Repeated two- and three-word phrases are not collapsed. | Extend the repeat collapse to short phrases. | S |

## Phase 3: later, only if Phases 1–2 are not enough
- **Fact check for documents:** report numbers, phone numbers and doses that appear in the output but not in the request or the files. The deck coverage check already has the number matching to reuse. Size M.
- **Live text while speaking:** send each phrase, cut at a pause, as soon as the speaker pauses. The current speed is p50 0.23 s per clip, so this gives feedback, not speed. Size M.
- **Dialects:** WER is MSA 6, Saudi 19, Jordanian 29, Egyptian 39, Gulf 49. This is the model's limit, and no small change fixes it. First record about 50 real clinic clips from staff to know the real accuracy on medical speech.

## Not proposed (over-engineering for now)
- Patch- or diff-style edits: weak models do better rewriting the whole spec, which `get_file_spec` now supports.
- A Gamma-style text-amount mode.
- Streaming through vLLM's realtime API, which does not support Cohere.
- A number-normalisation engine (NeMo).
- A second model to review the first model's work.

## Order and checks
1. Phase 1 in one PR, with D1 first, since it crashes turns. Check each item live on the review instance: the same 8 document requests, and the long-English and failure cases.
2. Phase 2 in a second PR.
3. Phase 3 only if you choose.
