# Delegation loops: findings and plan

Status: built on `fix/delegation-loops` (`Runtime.admit`, `runtime/runtime.ts`; D5 in `index.ts`). Telling the person when a limit fires is not built.

## The problem
In the clinic test team (a Chief of Staff and 5 departments with 3 bots each), bots keep handing work to each other.
On 2026-11-16 one request to the Chief went like this:
- The Chief correctly sent 3 parts to 3 bots.
- Those bots then passed pieces on to their colleagues, and the colleagues passed them on again.
- In all: 16 hand-offs at depth 4, 46 turns and about 2.56M input tokens. The final summary took about 16 minutes.
- The same bots were given work several times: Insurance Verification 4 times, Patient Intake 3 and Medical Coder 3.

## What the tests show (on `main`, scripted fake engine)
| Shape | Bounded? | Guard |
|---|---|---|
| Requester asks the same teammate again (consult) in new words each time it is woken | **No**, 300 rounds | none |
| Requester re-assigns work with `rework=true` each round | **No**: 60 rounds (121 turns) in 65 s; 108 turns with identical wording | none |
| Same, in a room through `coordinate_bots` | **No**: 51 turns in 32 s | none |
| Re-assigning work without `rework` | Yes, at round 2 | `ALREADY_COMPLETED`, `runtime-coordinator.ts:258` |
| B hands back to A, or A → B → C → A | Yes | ancestor rule, `runtime/runtime.ts:206` |
| One-way notices bouncing between two bots | Yes, after 4 hops | depth limit |
| @mentions between bots in a room | Yes, after 3 hops, with no notice to anyone | `MAX_GROUP_HOPS` |
| Two branches given the same task | The work is done twice | nothing compares across branches |

## Causes
1. **`renew()` resets the counters** (`runtime/runtime.ts:722`, called at about lines 509 and 673). It sets a root's requests, executions and wakes back to 0 whenever a child settles, and whenever a turn ends waiting. In a ping-pong that happens every round, so the per-root budgets (64 requests, 96 executions) never fill.
2. **The repeat guard covers only `work` without `rework`.** Consult skips it, and `rework=true` skips it. The refusal text itself suggests `rework=true` as the way to send again.
3. **Everything else is prompt wording** ("rework only for concrete corrections", "never retry more than twice"). Small local models follow such wording least.

## Plan (to be confirmed)
1. **A per-request cap that never renews.** It counts rounds (one per requester turn) of hand-offs, consults and reworks from one bot to the same teammate: 3 per request, and no total cap. A new message from the person starts a new count.
2. **Curb the cascade.** A bot working on delegated work may consult a colleague, but hands work on only within a small limit. A bot already working on this request is reused instead of opening a new thread.
3. **Tell the person when a limit fires**, in their chat, and the same for the room @mention stop.
4. **Change the refusal text** so it no longer points to `rework=true`.

Before building, we also test on the local model (llama.cpp, nemotron-3.5-super-vl):
- the cascade;
- whether the Chief routes plain questions to the right bot when the person doesn't say "delegate".

## Results on the local model (the 2026-11-16 request)
| Build | Hand-offs | Outcome |
|---|---|---|
| First run (before any fix) | 93-111 | not finished after 20 minutes |
| 172046a (round cap, cross-parent work rule) | 103 (53 consults) | not finished; the cap never fired because the pairs were all distinct |
| b389ed7 (D1 to D3) | 17 | finished in about 7 minutes, all 3 parts in the combined answer |

## Final rules (all in `Runtime.admit`)
- **Round cap:** 3 rounds (requester turns) per requester-to-assignee pair per request; never renewed; no total cap.
- **One job per bot per request:** work to a bot another branch already has work for is refused, completed jobs included; a consult or notice is refused only while that job is still running. Same-parent requests are allowed.
- **A consult hands nothing on** (except the notice back to its sender); a one-way notice falls under the per-job cap.
- **A delegated job involves at most 2 other teammates.**
- **A delegated turn cannot call `message_person`;** it answers its requester, who talks to the person.
- **A rework in the same words of a request a teammate already answered is refused** (`Runtime.admit`): the result stands, and a correction must say what to correct. A failed or cancelled request may be sent again as it was. Added after a 7B Chief, resumed with three reports, handed the same three requests out again with `rework` (2026-11-19).
