# Decisions for the owner

**Added 2026-11-29: most of these are now answered, by the lead on your delegation.** Read
[Answers taken](#answers-taken) first; it also lists what is still yours.

Written 2026-11-27 for `main` `9a3a2679` (after PR #58). Every open question of
[CONTINUE.md list A](CONTINUE.md#a-questions-only-the-owner-can-answer) (A1 to A22) and the open ones found only
elsewhere (E1 to E5), in plain words. A15 is split into its plan questions (Q1 to Q11). When a question is answered,
record it in CONTINUE.md too.

F1 to F13 (CONTINUE A23) were added with the second merge train (`fix/held-spreadsheet-cells`, `feat/held-vault-rules`,
`feat/held-action-refusal`, `fix/sign-in-lockout`). They are about what those branches and today's server do with every
switch off. G1 and G2 (CONTINUE A24) were added with `feat/held-stored-data`, which answers the older questions about
search data stored before a value was held and text cut through one.
H1 to H3 (CONTINUE A25) were added on 2026-11-28 with the setup for new Python features
(`migration/py-ready-*`, not merged when written; how to use it: [FEATURES.md](../../be/app/FEATURES.md)).

Seven fix branches were about to be merged when this was written: `fix/held-layouts`, `fix/held-longest-first`,
`fix/held-platform-leftovers`, `fix/onnx-telemetry`, `fix/webhook-rotate-and-error-echo`, `fix/held-layout-inner` and
`fix/webhook-removed-bot`. **That merge** below means those seven. A copy without them still has what they fix.

**How to reply:** `accept all`, or `accept all except A11, Q2: ...` with your answer after the colon.

**What "accept all" does not do:** it turns nothing on; it is not a patient-data review (A3); it does not build or merge
anything (an answer that says "fix" or "separate" still needs the work, a review and tests); it deletes nothing without
asking you again (A16). Answering a question also
leaves the other conditions of [CONTINUE.md list B](CONTINUE.md#b-before-anything-is-turned-on) in place.

**Words used here.** *Today's server* is the current (Node) server. *The Python app* is its replacement, moved over one
part at a time. A *switch* turns one moved part on; all are off. A *held secret* is a saved password, key or one-time
code that must not leave today's server. *Synthetic data* is made-up patient data. It does not make a saved password,
key or one-time code fake. A *test secret* is a made-up one that opens nothing real.

<a id="answers-taken"></a>
## Answers taken (2026-11-28 and 29)

Added 2026-11-29. The page below is otherwise as written, apart from the lines marked **Since**. The branches it calls
not merged, "that merge" among them, are merged (PR #59 to #79).

You said, in substance: do what is right, fix everything, don't ask. So these are **the lead's answers, on the owner's
delegation** (DECISIONS 122 to 125), not your own; overrule any of them. Nothing was turned on. Answers about parts that
are switched off hold **for trials with synthetic data and test secrets only**. "Batch 1" (PR #84) and "batch 2"
(PR #85, `main` `b74efbc6`) are merged. What the fixes left:
[BLOCKERS, Open items](BLOCKERS.md#open-items-after-the-fix-all-batches-2026-11-29).

**Still yours**

- [A3](#a3), the patient-data review: not done.
- [Q5](#q5), GitHub billing.
- To confirm or overrule: [A2](#a2) (a library's MPL-2.0 licence was accepted), and the rule for very wide tables
  (DECISIONS 125): a table whose header is over 4,400 characters, or has a column name over 550, is left out of the
  Knowledge Base, so rows searchable before can stop being searchable at the next upload, edit or re-sync, with no
  message for Markdown and PDF.
- Answered 2026-11-29, [CONTINUE A26](CONTINUE.md#a-questions-only-the-owner-can-answer): the download of the model list
  and prices from a third party's repository is off unless switched on (DECISIONS 136).
- Answered in part 2026-11-29, [CONTINUE A28](CONTINUE.md#a-questions-only-the-owner-can-answer): both Compose setups
  build this code (DECISIONS 137), and announcements and the community team
  library are off unless switched on (DECISIONS 138, 139). Still open: the installer
  runs the upstream image, and other downloads from the same
  account remain.
- Answered 2026-11-29: usage analytics is off until a person turns it on (DECISIONS 140). The switch stays, and sends to
  a PostHog project that is not known to be ours. Found alongside and not changed
  ([BLOCKERS, Upstream sources](BLOCKERS.md#upstream-sources-2026-11-29)): `@devs` reports went to an outside address
  (answered below), and app icons are asked of Google. The switch's "See everything it sends" link still opens the upstream project's page.
- Answered 2026-11-29: `@devs` bug reports are off unless `OMB_BUG_REPORT_URL` names where they go; no built-in address
  (DECISIONS 141). Open, if you want reports: which address, and new wording for the "sent to" line.
- New, [CONTINUE A27](CONTINUE.md#a-questions-only-the-owner-can-answer): a saved-logins or mailbox file that cannot be
  read is replaced by the next save; old search vectors of removed files stay; and whether a Team Cloud export should
  carry credential files.

| Questions | Answer taken (lead, on the owner's delegation) | Done |
|---|---|---|
| A12 | Fix every bug in the numbered table, rows 32 and 33 included | Batches 1 and 2, some in part; each row's status is in the table |
| A8, A9 | Cancel the queued run (a started run finishes); refuse the move | Batch 1; a move is refused for a 503 (the app away), other failures are only logged |
| A13 | (3) yes; (1) and (2) wait for 5g | (3) in batch 1; (2) was built there too |
| A2 | Upgrade `orjson`, accept the MPL-2.0 licence | Batch 1; for you to confirm |
| F1, F2, F9 | Fix | Batch 2; F1 in part |
| F3 | Fix | Batch 1, in part (capitals, and a value split where it has no space, are still missed) |
| F4 | Refuse | Merged (PR #73) |
| F5 to F8, F10 | Accept as built | Nothing to build |
| F11 | Keep hiding as it is | Nothing to build |
| F12 | (1) and (2) yes, (3) accept, (4) no | (1) and (2) in batch 2 |
| F13 | (1) and (2) confirm, (3) yes | (3) in batch 2 |
| G1, G2 | Accept | Nothing to build |
| H1, H2 | Keep the data; notes is the first feature | Nothing to build |
| A4, A5, A6, A7, A17 | Yes (A7: confirm) | Switches stay off |
| A11 | Yes for synthetic trials; measure again before production | Switches stay off |
| A18, A20, A21, A22 | A18 only with test secrets and synthetic data; A20 accept and leave the switch off; A21 yes; A22 confirm | Switch stays off |
| A19 | No reply needed | Merged |
| A14 | Keep | Nothing to build |
| E1 | Team Cloud is not used, so the test is not run | |
| E2, E4 | E2 yes for trials; E4 yes for now | |
| E3 | The quality check is not run, so `knowledge-ask` stays off | |
| E5 | Refuse to serve while a search model is set; build 5i later if wanted | Waits for 5g |
| Q1 to Q4, Q6 | Q1 Python server and a small Node program; Q2 the private repository, naming who copies fixes; Q3 Docker and Linux first; Q4 an owner for each part; Q6 security fixes only, reviewed | |
| Q7 | No enterprise code is copied | |
| Q8, Q9, Q11 | Keep 3.13; Linux and macOS only; billing left out | |
| A10 | Not built; test secrets only | |
| A16 | Nothing is deleted | |

## Summary

"Now" rows are ordered by how much they hold back; "Later" starts with the risks that exist today.

| ID | When | Question | Recommended answer | Holds back |
|---|---|---|---|---|
| [A3](#a3) | Now | Review patient-data use? | I will review every switch and shadow before it touches real data; the two live features first | Every switch and every shadow before it touches real data; 2 features already live |
| [A10](#a10) | Now | Separate the Python app from the main server's computer account? | Yes, before production, real patient data or real secrets; until then, test secrets only | Production (all 14 route switches), and any run beside real secrets |
| [Q5](#q5) | Now | Fix GitHub billing so automatic tests run? | Yes (only you can) | Any automatic or Linux check |
| [A11](#a11) | Now | Accept the slower or heavier parts? | Yes for synthetic-data trials; measure again before production | 6 switches |
| [A17](#a17) | Now | Accept that automations pause while the Python app is down? | Yes | 3 switches |
| [E1](#e1) | Now | Test members' rights on a real Team Cloud first? | Yes, with synthetic data | 3 switches |
| [E4](#e4) | Now | Accept that very large exports fail in Python? | Yes for now | The same 3 report switches |
| [A9](#a9) | Now | If automations cannot be switched off during a move, refuse the move? | Yes, refuse it | 3 switches |
| [A18](#a18) | Now | Accept a gap of a few milliseconds in the secret check? | Yes, only with test secrets and synthetic data | Vectors switch |
| [A19](#a19) | Now | Fix a secret leak in today's search ranking? | Yes: that merge fixes it, so no reply is needed after it | Vectors switch, until that merge |
| [A20](#a20) | Now | Accept slower search for less main-server load? | Yes; leave the switch off until that load matters | Vectors switch |
| [A21](#a21) | Now | May large libraries stay with today's server? | Yes | Vectors switch |
| [A22](#a22) | Now | Confirm three differences from the design? | Confirm | Vectors switch |
| [A5](#a5) | Now | May the Python app hold scrambled webhook passwords? | Yes | Webhooks switch |
| [A6](#a6) | Now | May webhooks be stricter about secrets than today? | Yes | Webhooks switch |
| [A8](#a8) | Now | Pausing during incoming events leaves a run waiting. What then? | Cancel it; let a started run finish; fix first | App-events switch |
| [A7](#a7) | Now | May app automations be stricter than today? | Yes | App-events switch |
| [A4](#a4) | Now | May saved waits refuse text holding a secret? | Yes | Waits switch |
| [E2](#e2) | Now | Accept the limits of Knowledge Base writing in Python? | Yes for trials | Knowledge-write switch |
| [E3](#e3) | Now | Check answer quality before Python answers questions? | Yes, with synthetic data | Knowledge-ask switch |
| [F1](#f1) | Later | Make a proxy prove itself to the sign-in lockout? | Yes: one secret per install | Nothing; the lockout can be bypassed on the server's own computer |
| [F2](#f2) | Later | Stop writing a new key over one that cannot be read? | Yes | Nothing; saved logins can be lost |
| [F3](#f3) | Later | Hide a typed platform question that spaces a password differently? | Yes, fix it | Nothing; it reaches the chat model |
| [F4](#f4) | Later | Refuse a webhook action whose text was cut through a password? | Yes: built on `feat/held-stored-data` | Nothing; until it is merged the first part is sent |
| [F9](#f9) | Later | Count IPv6 networks, and each address written one way, in the lockout? | Yes, with F1 | Nothing; more guesses are possible |
| [F5](#f5) | Later | Leave other spellings of a password in webhook actions unchecked? | Yes, leave them | Nothing |
| [F6](#f6) | Later | Keep what the webhook check covers? | Keep | Nothing |
| [F7](#f7) | Later | Should a refused action stay refused? | Yes | Nothing |
| [F8](#f8) | Later | Leave follow-up actions unchecked? | Yes, leave them | Nothing |
| [F10](#f10) | Later | Accept three side effects of the sign-in lockout? | Accept | Nothing |
| [F11](#f11) | Later | Should hiding an ordinary-word password ignore capitals? | No: keep it as is | Nothing |
| [F12](#f12) | Later | Widen the rule against passwords of spaces and quote marks? | Yes for look-alikes and the mailbox notice | Nothing |
| [F13](#f13) | Later | Confirm how old ones of those passwords are treated? | Confirm; name the refused mailboxes | Nothing |
| [G1](#g1) | Later | Accept what the clean-up of stored search data leaves? | Accept it as best effort | Nothing |
| [G2](#g2) | Later | Accept the cut places still not covered? | Accept for now; fix any that shows a value | Nothing |
| [H1](#h1) | Later | Keep a disabled person's feature data? | Keep it | Nothing |
| [H2](#h2) | Later | Is "notes" the right first feature? | Yes | Nothing |
| [A12](#a12) | Later | Which known bugs to fix? | Data loss and secrets first | No switch by itself; several are live risks |
| [A13](#a13) | Later | Three choices for moving the agent platform | Yes to all three; the third before that step starts | Step 5g (postponed) |
| [A2](#a2) | Later | Allow one library's added licence to get its security fix? | Yes, if your licence rules allow MPL-2.0 | Step 5g |
| [E5](#e5) | Later | Search by meaning in the moved agent platform? | Refuse to serve while a search model is set; build it later if wanted | Step 5g |
| [Q3](#q3) | Later | How is the Python app shipped? | Docker and Linux first | Desktop and npm |
| [Q9](#q9) | Later | Support Windows servers? | No: Linux and macOS, unless needed | Windows |
| [Q1](#q1) | Later | Final shape of the product? | Python server plus a small permanent Node program | Slice 8 |
| [Q2](#q2) | Later | Which repository is home? | The private one; name who copies fixes across | Fixes drifting apart |
| [Q6](#q6) | Later | Keep taking fixes from the original open-source project? | Security fixes only, reviewed, during the move | Fixes drifting apart |
| [Q4](#q4) | Later | Rule for changing parts being moved? | Give each part an owner; change both versions, or wait | The two versions drifting apart |
| [Q7](#q7) | Later | The enterprise folder has its own licence | Do not copy it without the copyright holder's agreement | Moving that folder |
| [A16](#a16) | Later | Tidy up old branches and test leftovers? | Yes, after a check; ask me before deleting | Nothing |
| [A1](#no-action-needed) | No action | Build the vectors step? | Answered: you said build it | Nothing |
| [H3](#h3) | No action | May the Linux run use the memory your containers are using? | Answered: you said yes; it ran once | Nothing |
| [A14](#a14) | No action | One audit line differs after a cancelled question | Keep as is | Nothing |
| [Q8](#q8) | No action | Which Python version? | 3.13, as the code uses | Nothing |
| [Q11](#q11) | No action | Is billing part of this move? | No | Nothing |

For synthetic-data trials, these answers belong to one part each: waits A17, A4, A9; webhooks A17, A5, A6, A9; app
events A17, A7, A8, A9; vectors A18 to A22. Every trial also needs A10's rule: test secrets only. List B names further
conditions for some of them.
A Python feature (`feature-*`) has its own conditions in list B. In the server image only the notes starter was tried,
once, on arm64 (H3).

## Answer now (holds back switching something on)

<a id="a3"></a>
### A3. Will you do the patient-data (privacy) reviews?

- **Question:** you are the privacy reviewer. No review of yours is recorded. Will you review every switch and every
  shadow (a comparison-only switch) before it touches real patient data?
- **Already live, with no switch:** documents and speech (PR #33, and its improvements in PR #58, which asks for your
  review: stored document inputs, kept recordings, live speech, the number check). PR #33's speech and document library
  also wrote usage-tracking files and tried to reach the network (C21, seen on a Mac). That merge turns this off in the
  app, its tests and the speech, speech-to-text and documents container images; tried on a Mac only, and the images were
  not built. Files already written stay, and what would be sent is not checked.
- **Behind switches, named for review in list A or B:** `knowledge-read`, `knowledge-ask`, `platform-read`,
  `access-map-read`, `sqlserver-read`, `automation-webhooks`, `automation-app-events`, and the shadows `analytics`,
  `policy`, `admit`.
- **Not named there, but they need it too (they carry text or names):** `records`, `usage`, `traces`,
  `automation-read`, `automation-waits`, `knowledge-write` (files that may be patient documents), the vectors switch
  (passages of those files), the Slice 3, 4b1 and 7a shadows `deidentify`, `redact`, `route`, `chunk`, `rank`,
  `schedule`, `due`, `answer`, `tick`, and the shadows `sql` (statements) and `grants` (names, e-mail addresses).
  (`announcements` carries only public cards.)
- **Early parts:** Slices 3 and 4a to 4b2a were merged before you were named reviewer. No review of them is recorded;
  that does not mean they need none.
- **Why it matters:** these send or show patient text, names or clinic rows in new places.
- **Recommended:** review PR #33 and #58 first, then every switch and every shadow before it touches real data. Until
  then, synthetic data only (the README says this version is not approved for real patient data).
- **If unanswered:** every switch and shadow should stay on synthetic data; PR #33 and #58 stay live and unreviewed.
- **Source:** CONTINUE A3, B and C21; BLOCKERS, "Shadow inputs may hold patient text" and the note under the plan
  questions; DECISIONS 31, 41; pull request descriptions of #27, #33, #42, #49, #50, #54, #58. Checked in code:
  `python-app/groups.ts` (what `records` and `traces` read).

<a id="a10"></a>
### A10. Separate the Python app from the main server's computer account?

- **Question:** the Python app runs as the same computer user as today's server. Should it get its own account, or a
  locked box (sandbox), first?
- **Why it matters:** a faulty or hacked Python app could read saved passwords and their key, sign-in sessions and
  messages. This is true in a trial too: made-up patient data does not make real passwords, keys, sign-ins or one-time
  codes fake.
- **Recommended:** yes, before production, real patient data or any real secret. It is not built. Until it is, synthetic
  data is not enough: run the Python app only where every secret that computer account can read is a test one (a test
  machine or a separate account).
- **If unanswered:** nothing changes; no switch should be turned on in production, and the Python app should not run
  beside real secrets.
- **Source:** CONTINUE A10, C13; BLOCKERS Q14. Checked in code: `python-app/sidecar.ts` starts the app with no other
  user.

<a id="q5"></a>
### Q5. Restore GitHub's automatic tests? (part of A15)

- **Question:** will you fix the GitHub payment or raise its spending limit?
- **Why it matters:** the recent checks ran by hand on Macs. Since an early step (Slice 2a), this migration's work was
  checked on Linux only once, by hand and in part (2026-11-28, [H3](#h3)).
- **Recommended:** yes. Only you can change billing.
- **If unanswered:** no automatic or Linux check runs.
- **Source:** BLOCKERS Q5; CONTINUE C24. Checked on GitHub 2026-11-27: the latest job "was not started" because of
  failed payments or the spending limit.

<a id="a11"></a>
### A11. Accept the parts that are slower or heavier than the target?

- **Question:** the target is at most 10% slower and 25% more memory than today. Accept these misses for now?
- **Misses not yet accepted:** automation reading uses 37% to 104% more memory. Times for the slowest 1 request in 20,
  Python against today: Knowledge Base answers 35 against 10 ms in a test (about 3.5 times); saving to the Knowledge Base
  58 to 144 against 41 to 55 ms; platform reads 4.7 to 8.2 against 2.6 to 4.6 ms (small data).
- **Why it matters:** the plan says to settle this before those switches go on.
- **Recommended:** accept for synthetic-data trials, as you did for other timings; measure again on Linux before
  production.
- **If unanswered:** `automation-read`, `knowledge-ask`, `knowledge-write`, `platform-read`, `access-map-read` and
  `sqlserver-read` should stay off.
- **Source:** CONTINUE A11; DECISIONS 41; BLOCKERS 5d; plan, 4b2b and 4c2 status (figures from documents, not
  measured again).

<a id="a17"></a>
### A17. Accept that automations pause while the Python app is down?

- **Question:** with an automation switch on, nothing is checked, delivered or fetched while the Python app is stopped
  or restarting; changes and pages answer "unavailable". Screens can be one update behind. OK?
- **Why it matters:** today there is no second program that can be down. A saved follow-up is also lost if the app never
  comes back (open).
- **Recommended:** yes.
- **If unanswered:** the three automation-changing switches (`automation-waits`, `automation-webhooks`,
  `automation-app-events`) should stay off.
- **Source:** CONTINUE A17; DECISIONS 65, 76, 93; BLOCKERS 7d.

<a id="e1"></a>
### E1. Test members' rights on a real Team Cloud before the reports move?

- **Question:** who can see which record, usage and trace reports was never tested against a real Team Cloud. Provide
  one with synthetic data and test first?
- **Why it matters:** a mistake could show a team member another person's data.
- **Recommended:** yes.
- **If unanswered:** `records`, `usage` and `traces` should stay off wherever team members use the server.
- **Source:** CONTINUE B; BLOCKERS, slices 2a and 2c.

<a id="e4"></a>
### E4. Accept that very large exports fail in the Python version?

- **Question:** an export with more than about 400,000 different texts fails in Python, but works today. OK for now?
- **Why it matters:** a large clinic's export could stop working after the switch. Turning the switch off restores it.
- **Recommended:** yes for now; fix it if anyone needs exports that large.
- **If unanswered:** list B still names it as something to settle before the report switches go on.
- **Source:** CONTINUE B; BLOCKERS, Coexistence.

<a id="a9"></a>
### A9. If a move cannot switch automations off, should the move be refused?

- **Question:** during a move between computers, "switch automations off" may be asked while the Python app is down.
  For webhooks, app automations and saved waits (switching a wait off cancels it) it is then remembered only in memory.
  Is that enough?
- **Why it matters:** if the server stops first, they stay on and may run when they should not, possibly in two places.
- **Recommended:** refuse the move while the app is down, so you can retry. Needs a small change.
- **If unanswered:** `automation-waits`, `automation-webhooks` and `automation-app-events` should stay off.
- **Source:** CONTINUE A9; DECISIONS 65, 76, 93. Checked in code: for all three, the server
  waits 10 seconds, then `move-freeze.ts` only logs a warning and goes on. A temporary test for waits showed that a
  server stop then drops the cancel (`python-app/waits-owner.ts`, `close`).

<a id="a18"></a>
### A18. Accept a gap of a few milliseconds in the secret check?

- **Question:** the Python app asks today's server "may I send this?" before it sends text to the search model, and
  before it stores the result. A password saved, or a one-time code arriving, in the few milliseconds after "yes" still
  goes. OK?
- **Why it matters:** a held secret could reach the search model or its database. With real passwords, keys or one-time
  codes on the server that is a real leak, even when all patient data is made up. Today it is checked and sent in one
  step. Closing the gap means passing all the data through today's server. The "accepted" in DECISIONS 97 is the
  builder's, not yours.
- **Recommended:** yes only while every saved password, key and one-time code is a test one and patient data is
  synthetic. Decide again before the server holds a real secret or real patient data.
- **If unanswered:** the vectors switch (`OMB_PYTHON_VECTORS`) should stay off.
- **Source:** CONTINUE A18, C28; checked in code: `routes/knowledge-ask-bridge.ts` (`rankCheck`).

<a id="a19"></a>
### A19. Fix a secret leak in today's search ranking?

- **Question:** without that merge, if a password is saved while a search is being ranked, and the document had been cut
  in the middle of it, both halves are sent to the search model and stored. Fix it?
- **Why it matters:** without that merge it happens with every switch off.
- **Recommended:** yes. It is fixed by that merge (`fix/held-layouts`): once the password is saved, today's ranking
  stops before it sends or stores such a piece. The branch records that you asked for such gaps to be fixed. After the
  merge no reply is needed.
- **If unanswered:** nothing more is needed after that merge; without it the gap stays and the vectors switch should
  stay off.
- **Source:** CONTINUE A19, C27; DECISIONS 100 (on that branch). Checked in code: on `main` `9a3a2679`
  `routes/bot-knowledge.ts` gives the ranking no check between batches; on the branch (`d1ff264d`) and with the seven
  merged (`7a802d9a`) it hands `ollamaKnowledgeRanking` that check (read, and its tests run on the merged copy).

<a id="a20"></a>
### A20. Accept slower search in exchange for less load on the main server?

- **Question:** with the vectors switch, a question that needs 96 new passages takes about 217 ms (156 ms with only
  answering moved, 27 ms today), and preparing 960 passages takes 870 ms (about 250 today). The main server's processor
  work for these roughly halves. Accept?
- **Why it matters:** slower for users; measured on one machine against stand-in services.
- **Recommended:** accept, and leave the switch off until the main server's load is a real problem.
- **If unanswered:** the switch stays off.
- **Source:** CONTINUE A20; [plan, 4d2 status](../../devops/docs/system_docs/python-backend-migration-analysis.md#slice-4d2-status-merged-off-by-default).

<a id="a21"></a>
### A21. May large libraries stay with today's server?

- **Question:** if checking a library for secrets takes more than 10 ms, today's server prepares it itself, so a large
  library may never move. OK?
- **Why it matters:** the switch then helps large libraries less.
- **Recommended:** yes; it is the safe side.
- **If unanswered:** the switch should stay off.
- **Source:** CONTINUE A21; DECISIONS 98. Checked in code: `HELD_CHECK_MS = 10`.

<a id="a22"></a>
### A22. Confirm three differences from the written design?

- **Question:** (1) the app asks permission before every batch, not once per search; (2) text for preparation is handed
  over one batch at a time; (3) the end of one search may still be running when the same agent's next question starts.
  OK?
- **Why it matters:** (1) and (2) are stricter about secrets; (3) can make two searches overlap on the search model.
- **Recommended:** confirm all three.
- **If unanswered:** the switch should stay off.
- **Source:** CONTINUE A22; DECISIONS 97, 98.

<a id="a5"></a>
### A5. May the Python app hold the scrambled webhook passwords?

- **Question:** a webhook is a private web address other services call. The app keeps each one's password only in
  scrambled forms; the key stays with today's server. Is that within your rule "webhook keys stay in Node"?
- **Why it matters:** a faulty app could swap two webhooks' passwords. Because it runs under the same account, it could
  also read the key file (A10).
- **Recommended:** yes; A10 is the real protection.
- **If unanswered:** `automation-webhooks` should stay off.
- **Source:** CONTINUE A5; DECISIONS 74; BLOCKERS 7e. Checked in code: `automation/webhooks_store.py`.

<a id="a6"></a>
### A6. May webhooks be stricter about secrets than today?

- **Question:** with Python managing webhooks, previews hide held secrets, and a new webhook or delivery id containing
  one is refused. Today's server accepts them. OK?
- **Why it matters:** something accepted today could be refused after the switch.
- **Recommended:** yes.
- **If unanswered:** `automation-webhooks` should stay off.
- **Source:** CONTINUE A6; DECISIONS 75. Checked in code: `python-app/webhooks-owner.ts`.

<a id="a8"></a>
### A8. Pausing while events arrive can leave a run waiting. What should happen?

- **Question:** if you pause an app automation (or a move switches it off) while events are being processed, one run can
  still be queued afterwards. Cancel it? And one already started?
- **Why it matters:** a paused automation may still act. Today's server does not have this fault.
- **Recommended:** cancel the waiting run, as pausing does today; let a started run finish. Fix before switching on.
- **If unanswered:** the fault stays and `automation-app-events` should stay off.
- **Source:** CONTINUE A8; BLOCKERS, App events (1). Checked in code (read, not run):
  `python-app/app-triggers-owner.ts` does not cancel again after the batch.

<a id="a7"></a>
### A7. May app automations be stricter than today?

- **Question:** with Python managing automations that connected apps trigger, a new one containing a held secret, or
  settings nested more than 64 levels deep, is refused. Today's server accepts both. Confirm?
- **Why it matters:** something accepted today could be refused after the switch.
- **Recommended:** confirm.
- **If unanswered:** `automation-app-events` should stay off.
- **Source:** CONTINUE A7; DECISIONS 92. Checked in code: `python-app/app-triggers-owner.ts`.

<a id="a4"></a>
### A4. May saved waits refuse text holding a secret?

- **Question:** a "wait" is a saved "tell me when this happens". With Python managing them, a new one whose words
  contain a held secret is refused. Today's server accepts it. OK?
- **Why it matters:** some requests will be refused that work today.
- **Recommended:** yes.
- **If unanswered:** `automation-waits` should stay off.
- **Source:** CONTINUE A4; DECISIONS 64. Checked in code: `python-app/waits-owner.ts`.

<a id="e2"></a>
### E2. Accept the limits of saving to the Knowledge Base in Python?

- **Question:** while the app is down, saving answers "unavailable". Two worst-case PDFs at once take the app to about
  1 GiB of memory. A PDF with more than 16 MiB of text passages is refused (you already approved that limit). Accept
  the first two?
- **Why it matters:** an upload that works today may fail, and the server needs the memory.
- **Recommended:** yes for trials.
- **If unanswered:** `knowledge-write` should stay off.
- **Source:** CONTINUE B; DECISIONS 41, 46; BLOCKERS 4c2.

<a id="e3"></a>
### E3. Check answer quality before Python answers Knowledge Base questions?

- **Question:** a quality check on live demo models was to be defined and run before that step shipped. None is
  recorded. Do it before switching on?
- **Why it matters:** tests show the two versions match against stand-ins, not that live answers are good.
- **Recommended:** yes, on the demo services with synthetic data.
- **If unanswered:** `knowledge-ask` should stay off.
- **Source:** CONTINUE B; DECISIONS 23 (QK7); [4b2 spec](specs/slice-4b2-ask-bridge.md).

## Later

<a id="a12"></a>
### A12. Which known bugs in today's product should be fixed?

- **Question:** the move found bugs in the existing product
  ([numbered table](BLOCKERS.md#problems-found-in-existing-code-for-the-user-to-pick-2026-11-25)). Which should be fixed,
  and in what order? For row 38, in today's server or the Python version first?
- **Why it matters:** several lose data or expose secrets, with every switch off. It holds back no switch by itself,
  so answer it soon if you can.
- **Recommended order:**
  1. Data loss: rows 12 (a damaged waits file is read as empty and overwritten), 38 (a damaged automations file plus
     "sync" removes them all at the outside service; today's server first, then Python), 13 (a crash just after a
     wait ends loses its follow-up) and 42 (a saved-logins or browser key file that cannot be read is replaced, so what
     was saved under it can no longer be opened; that merge fixes the same fault for the webhook key only).
  2. Secrets: rows 37, 39, 40 and security items C1, C2, C4 and C21 from
     [list C](CONTINUE.md#c-security-items-still-open). That merge fixes row 40 (C6), and C4 as it was recorded. It turns off
     C21 (the speech and document library's usage-tracking files) in the app, its tests and three container images;
     this was tried on a Mac only. It fixes the others in part. Fix what is left:
     - Row 37 (C3): part of a secret can stay where another mask runs first (for example a webhook's own secret), or
       where two overlapping passwords with quote marks sit in some table rows.
     - C4 (also row 37): a secret inside a text that overlaps one running from a search model's fixed instruction into
       it is still sent, because both search-model paths mask the text before they add the instruction.
     - Row 39 (C5): a refused request's address is still cut short before the audit log masks it.
     - C1, secrets reaching document passages: among others, a password of only spaces and quote marks saved before (a
       new one is refused, DECISIONS 110), other spellings, and a value split further apart than the new search reads.
       That merge also leaves out a passage with a password in another spacing that holds or overlaps another saved
       password (`fix/held-layout-inner`; reviewed). Without
       `fix/held-spreadsheet-cells` the rest of one spaced differently (a tab) is still sent from a CSV title row, a Data
       Room spreadsheet cell or a file name; that branch leaves such a passage out and shows such a name masked.
     - C2, the agent platform: stored search vectors and text cut short before the secret was saved are fixed in part on
       `feat/held-stored-data` (not merged; best effort: [G1](#g1) and [G2](#g2) give the known cases it leaves, at
       least); other spellings (for example a typed question with one space where the password has two, which reaches the chat model),
       what the action webhook check does not cover (F4 to F6; a held value is otherwise refused, DECISIONS 109), and
       chat history cut before masking. Step 5g needs more masking first.
     - C21: the documents, speech and stt images were not built or run, the library still tracks when used outside the app
       and those images,
       and old files stay.
  3. Audit log reliability: rows 15 to 20, 29, 30. Leftover patient identifiers: rows 1, 5, 25. Database safety: rows
     24, 41.
  4. The rest when convenient. Rows 32 and 33 stay "later", as you decided. Rows 2, 31 and 34 to 36 are fixed.
- **If unanswered:** what is still open stays.
- **Source:** CONTINUE A12; DECISIONS 41. Checked in code on `main` `9a3a2679`: rows 12, 38 and 40, the Secret Vault
  part of row 37, and that nothing there sets C21's off-switch. Row 13 and the other rows are as recorded. What that
  merge fixes and leaves was read on the branches (`d1ff264d`, `74a27a71`, `b151d608`, `278edb65`, `6c22f0ce`), and
  checked again in the code of the seven merged together (`7a802d9a`): `webhooks.ts` seals a new key before it changes
  anything; the app and the `documents`, `speech` and `stt` images set `ORT_DISABLE_TELEMETRY=1`; both search-model
  paths still mask the text before adding the instruction; `host/agent-platform-host.ts` still cuts
  `conversation_context` to 2,000 characters; `vault-store.ts` and `browser-engine.ts` still replace an unreadable key.
- **Since:** answered: fix all. Built in batches 1 and 2, some rows in part; rows 32 and 33 are no
  longer "later", and the "not merged" notes above are out of date. Each row's status is in the numbered table.

<a id="a13"></a>
### A13. Three choices for moving the agent platform (step 5g)

- **Question:** when that step starts: (1) tie each already saved database password and tool key to its owner? (2) leave
  today's server's delivery record (`agent-platform-node.json` and its log) out of backups? Today it is included.
  (3) make the command-line tool refuse changes while the server is using the data (this changes the product)?
- **Why it matters:** without (1) old connections read as having no password. With the record in backups, restoring an
  old copy forgets later deliveries. Without (3) two writers can damage data.
- **Recommended:** yes to all three; (3) before 5g. The saved passwords the record names are already left out of backups.
  What a restore on a new server would need after (2) is not checked. You said earlier you would decide (1) and (2) when
  5g starts.
- **If unanswered:** nothing now; 5g is postponed.
- **Source:** CONTINUE A13; DECISIONS 41; plan, 5e status; [5 spec](specs/slice-5-agent-platform.md) QP4.
- **Since:** (3) was built in batch 1, and so was (2), with the fix that leaves the record and its log out of backups.
  (1) waits for 5g.

<a id="a2"></a>
### A2. Allow one library's added licence, to get its security fix?

- **Question:** the library `orjson` is held at an old version with a known weakness (its writing function does not limit
  how deeply data is nested). The fixed versions add the MPL-2.0 licence. Allow it and update?
- **Why it matters:** it is the licence condition against a security fix. No Docker image installs the library today, and
  tests check that a moved workflow run does not call the weak function.
- **Recommended:** allow it and update before 5g, if your licence rules accept MPL-2.0.
- **If unanswered:** the old version stays; nothing built on it should serve.
- **Source:** CONTINUE A2, C22; DECISIONS 83. Checked in code: `be/app/pyproject.toml`, `uv.lock`, the Dockerfiles.
- **Since:** upgraded to 3.13.0 in batch 1 and the licence accepted by the lead; yours to confirm.

<a id="e5"></a>
### E5. Does the moved agent platform need search by meaning?

- **Question:** the Python version searches by words only. If a search model is set up, either build meaning search
  (step 5i, postponed) or have Python refuse to serve. Which?
- **Why it matters:** otherwise search results could get worse without notice.
- **Recommended:** refuse to serve when a model is set; build 5i later if wanted.
- **If unanswered:** one of the two is still required before 5g.
- **Source:** DECISIONS 94; CONTINUE B, "Before building on what is not served".

Q1 to Q9 below are the rest of **A15**; full wording in
[plan section 10](../../devops/docs/system_docs/python-backend-migration-analysis.md#10-open-questions-and-blockers-your-decisions).

<a id="q3"></a>
### Q3. How should the Python app be shipped?

- **Why it matters:** it cannot simply ride inside today's npm package; the desktop app would need Python bundled.
- **Recommended:** Docker and Linux first; decide desktop and npm next.
- **If unanswered:** Slices 8 to 10, paused since 2026-11-28 (DECISIONS 119), are for Docker and Linux first
  (DECISIONS 113); the Python parts are not shipped in the desktop app or npm.

<a id="q9"></a>
### Q9. Must the Python version support Windows servers?

- **Why it matters:** Windows needs extra work and test machines.
- **Recommended:** Linux and macOS only, unless you need Windows.
- **If unanswered:** Windows stays unsupported and unverified for the Python app. Slices 8 to 10 do not wait for it
  (DECISIONS 113); they are paused since 2026-11-28 (DECISIONS 119).

<a id="q1"></a>
### Q1. What is the final shape?

- **Why it matters:** it decides how far the move goes.
- **Recommended:** a Python server plus a small permanent Node program for the parts that need Node. The work already
  assumes this.
- **If unanswered:** work continues on that assumption, unconfirmed.

<a id="q2"></a>
### Q2. Which repository is home?

- **Why it matters:** the work is in the private repository (`clinicle-intelligence-pr49`). The other one has changes it
  lacks: a local copy showed 4 (data room and tool approvals, 2026-11-19; not fetched again for this page).
- **Recommended:** keep the private one as home for the move, and name who brings fixes across, and how often.
- **If unanswered:** the two keep drifting apart.

<a id="q6"></a>
### Q6. Keep taking fixes from the original open-source project (OpenMausBot)?

- **Why it matters:** once parts are rewritten in Python, its fixes no longer apply directly.
- **Recommended:** during the move, security fixes only, each reviewed and made in both versions.
- **If unanswered:** no rule; fixes can be missed.

<a id="q4"></a>
### Q4. How may people change parts that are being moved?

- **Why it matters:** a change to only one version makes the two behave differently.
- **Recommended:** each moved part has an owner; a change updates both versions or waits.
- **If unanswered:** no rule.

<a id="q7"></a>
### Q7. The enterprise folder has its own licence. May it be rewritten in Python?

- **Why it matters:** a rewrite counts as derived work (`be/ai/enterprise` is not under the open licence).
- **Recommended:** do not, until the copyright holder agrees (or it is written fresh without copying). That part of the
  move has not started ([INVENTORY.md](INVENTORY.md), row 21).
- **If unanswered:** it is not moved.

<a id="a16"></a>
### A16. Tidy up?

- **Question:** delete the old branches and work folders ([STATUS.md](STATUS.md)) and the 10 `wip/*` branches; remove a
  leftover test collection `knowledge_test_1795048152977` from the local search database; have GitHub delete merged
  branches automatically?
- **Why it matters:** clutter only. Deleting cannot always be undone.
- **Recommended:** turn on automatic deletion; delete the rest only after someone checks they hold nothing needed, and
  ask you again first.
- **If unanswered:** they stay.
- **Source:** CONTINUE A16. Checked on GitHub 2026-11-27: 10 `wip/*` branches; automatic deletion is off. The test
  collection was recorded 2026-11-25 and not checked again.

## Added by the second merge train

<a id="f1"></a>
### F1. Should a proxy have to prove itself to the sign-in lockout?

- **Question:** should the server require a secret, made for each install, from its proxy before it believes the address
  the proxy names? Asked in chat; not answered yet.
- **Why it matters:** the lockout counts wrong passwords and codes for each address. A program on the server's own
  computer can write any address it likes (`X-Forwarded-For`) and get a new count each time, because the server cannot
  tell it from a proxy on the same computer. It can then keep guessing.
- **Recommended:** yes. The server keeps the secret in a file only its computer account can read; the proxies it writes
  or starts (`serve --domain`, the Docker and Podman setups, Fly) send it. Someone with their own proxy adds the same
  header, or sets an option to keep today's behaviour. It does not stop a program that can read the server's files.
  Needs a build, a review and tests.
- **If unanswered:** the bypass stays.
- **Source:** DECISIONS 112 (open item W3); CONTINUE C30; the pinned test in `auth-matrix.e2e.test.ts`. Checked in code:
  `request-auth.ts` `requestSource` believes the header from any program on the same computer.
- **Since:** built in batch 2, in part. A proxy that sends no secret now counts everyone as one; what changes on an
  upgrade, and what is left, is in DECISIONS 133 and BLOCKERS, Open items.

<a id="f2"></a>
### F2. Stop writing a new key over one that cannot be read?

- **Question:** when the file holding the key for saved logins, or for the browser's saved sign-in state, cannot be read
  or does not hold a key, the server writes a new one over it. Should it stop with an error instead? Asked in chat; not
  answered yet.
- **Why it matters:** what was saved under the old key can no longer be opened. This happens with every switch off.
- **Recommended:** yes: make a new key only when the file is missing; otherwise keep the file and refuse, as is already
  done for the webhook key. Needs a build, a review and tests.
- **If unanswered:** the fault stays.
- **Source:** BLOCKERS row 42; also in [A12](#a12). Checked in code: `vault-store.ts` `key()` and `browser-engine.ts`
  `browserEngineEncryptionKey`.
- **Since:** built in batch 2: only a missing key file gets a new key. A saved file (not the key) that cannot be read
  is still replaced by the next save (CONTINUE A27).

<a id="f3"></a>
### F3. Hide a typed platform question that spaces a password differently?

- **Question:** a question typed to the agent platform that writes a saved password with other spacing (one space or a
  tab where the password has two) is not hidden. Fix it?
- **Why it matters:** the password reaches the platform's chat model. This happens with every switch off.
- **Recommended:** yes, in today's server: look for the other spacing in typed questions too, with tests and a review.
  Not built.
- **If unanswered:** it stays.
- **Source:** CONTINUE C2 and C18. Checked with a made-up value on this train: `held-spellings.ts` `scrubTyped` hid it
  written exactly, not with one space or a tab.
- **Since:** built in batch 1, in part: matching is case-sensitive, and a value split where it has no space is not
  matched.

<a id="f4"></a>
### F4. Refuse a webhook action whose text was cut through a password?

- **Question:** an action's title is cut to 200 characters and its details to 4,000 when it is asked for. If the cut
  goes through a saved password, the part left is sent. Refuse that too?
- **Why it matters:** part of a password can leave the server.
- **Recommended:** yes: also refuse when a cut text ends with the first 6 or more characters of a saved value. Built on
  `feat/held-stored-data` (not merged): the action is refused and the refusal names the title or the details. A part of
  5 characters or fewer is still sent.
- **If unanswered:** once that branch is merged such an action is refused; until then the part left is sent.
- **Source:** DECISIONS 108, 109. Checked by tests: `agent-platform/held-actions.test.ts`.
- **Since:** merged (PR #73).

<a id="f5"></a>
### F5. Leave other spellings of a password in webhook actions unchecked?

- **Question:** a password written in other capitals or accents, encoded (for example base64), or split on purpose
  between the title and the details, is still sent. Is that acceptable?
- **Why it matters:** someone who means to can get a password out this way.
- **Recommended:** yes, leave it, in line with how hiding treats spellings today. A person approves each action before
  it is sent, and no check catches every encoding.
- **If unanswered:** they are sent.
- **Source:** DECISIONS 109.

<a id="f6"></a>
### F6. Keep what the webhook check covers?

- **Question:** keep three choices made while building? (1) The webhook's own address, signing secret and signature are
  not checked, so a saved value written in the address is sent. (2) The tool's name and the requester's e-mail are
  checked, so a saved word inside one blocks every action of that tool or person. (3) The whole message is checked too,
  so a saved password that is any piece of four or more characters of the message's own fixed field names and
  punctuation (for example `tool`, `load` or `tail`) blocks every webhook action, with no override. A message that
  holds no saved password is never blocked, so the cost is only that actions are not sent.
- **Why it matters:** (1) lets a saved value leave; (2) and (3) can stop actions that carry no secret a person typed.
- **Recommended:** keep all three. The address is the tool's own setting; (2) and (3) err on the safe side, and changing
  the password ends the blocking for later actions.
- **If unanswered:** it stays as built.
- **Source:** DECISIONS 109. Checked by tests: `agent-platform/held-actions.test.ts`.

<a id="f7"></a>
### F7. Should a refused action stay refused?

- **Question:** a refused action is never tried again, also after the password is removed from the Vault. It must be
  asked for again. Right?
- **Why it matters:** someone may expect it to go out once the cause is gone.
- **Recommended:** yes: what was refused should not leave later by itself.
- **If unanswered:** it stays refused.
- **Source:** DECISIONS 109.

<a id="f8"></a>
### F8. Leave follow-up actions unchecked?

- **Question:** a follow-up action is saved inside the app and is not sent anywhere, so it is not checked. Should it be
  refused too?
- **Why it matters:** a saved password can be written into a follow-up and stay there.
- **Recommended:** no change: nothing leaves the server.
- **If unanswered:** follow-ups are saved as written.
- **Source:** DECISIONS 109. Checked in code: `agent-platform/actions.ts` `perform`.

<a id="f9"></a>
### F9. Count IPv6 networks, and each address written one way, in the lockout?

- **Question:** every IPv6 address, and every way of writing one address (for example `::ffff:a.b.c.d`), gets its own
  count. Count an IPv6 network (a /64) as one, and write each address one way first?
- **Why it matters:** one computer often has a whole /64, so it can take a new count for each address. A real proxy
  writes an address one way; only a program on the server's own computer can choose the form.
- **Recommended:** yes, together with F1. Needs a build, a review and tests.
- **If unanswered:** each address keeps its own count.
- **Source:** DECISIONS 112 (also open); CONTINUE C30.
- **Since:** built in batch 2.

<a id="f10"></a>
### F10. Accept three side effects of the sign-in lockout?

- **Question:** (1) at most 10 sign-ins from one address are checked at once; the next waits 5 seconds, and a slow
  e-mail code send or Google or Microsoft answer holds one of the 10 until it ends. (2) A valid signature from a Cloud
  no longer clears the wrong signatures counted for its Admin's address. (3) The one-minute window is fixed, so about 19
  guesses can be judged around its end before the lock. Accept?
- **Why it matters:** (1) can delay people in a large clinic that shares one address; (2) a run of bad signatures stays
  counted; (3) is a little more than 10 a minute.
- **Recommended:** accept all three. They keep the limits and answers you had; change them only if someone is delayed.
- **If unanswered:** they stay as built.
- **Source:** DECISIONS 112.

<a id="f11"></a>
### F11. Should hiding an ordinary-word password ignore capitals?

- **Question:** you asked to keep hiding such a password "in any capitals" with no change to hiding. Hiding only
  matches the capitals it was saved in: with `Meadowlark` saved, `MEADOWLARK` in a chat or an answer is not hidden.
  Should hiding ignore capitals?
- **Why it matters:** the two parts of the answer cannot both hold for all text.
- **Recommended:** no: keep hiding as it is (what is built; the warning no longer promises any capitals). Ignoring
  capitals would also hide ordinary words more often in normal text. If you meant a change to hiding, say so.
- **If unanswered:** it stays as built.
- **Source:** DECISIONS 111. Checked by tests: `held-vault-rules.test.ts`.

<a id="f12"></a>
### F12. Widen the rule against passwords of spaces and quote marks?

- **Question:** (1) also refuse a value that has invisible characters or combining marks among its quote marks, or uses
  a backtick, `´` or `ʼ`? (2) Show the "please change it" notice for a saved mailbox password too (Settings > Email)?
  (3) Is it acceptable that a linked 1Password item can hold such a value? (4) Should API keys and MCP server values
  kept in settings be covered?
- **Why it matters:** a person may see only quote marks while the value is saved, or no one is asked to change it.
- **Recommended:** (1) yes, (2) yes, (3) accept: the app does not save it, (4) no, unless you want it. (1) and (2) need
  a build, a review and tests.
- **If unanswered:** all four stay as built.
- **Source:** DECISIONS 110; CONTINUE C1.

<a id="f13"></a>
### F13. Confirm how old ones of those passwords are treated?

- **Question:** confirm: (1) Knowledge Base passages are not all left out while such a value is saved (your answer was
  read as no); (2) Send to My Cloud refuses to send a saved one again, even unchanged, while the old database
  connections file still moves one on the same computer; (3) when a move to a Cloud refuses one mailbox, the others do
  move but the page says the e-mail did not. Name the refused addresses there?
- **Why it matters:** (1) such a value can still be pieced together across a cut; (2) and (3) can surprise whoever
  moves.
- **Recommended:** confirm (1) and (2); for (3), yes, name them (a small change).
- **If unanswered:** all stay as built.
- **Source:** DECISIONS 110. (3) was read in the code by the branch's review: `routes/cloud-connections.ts`.

## Added by `feat/held-stored-data`

<a id="g1"></a>
### G1. Accept what the clean-up of stored search data leaves?

- **Question:** you asked to delete the search entries built before a password was saved and build them again with it
  hidden. That is built (not merged) as a best-effort clean-up: once a minute, after a value is newly saved, it deletes
  the Knowledge Base's and the agent platform's stored search entries that it finds holding the value, and they are
  built again. In some entries it also finds one written with other spacing (a tab or two spaces), one cut between two
  entries (6 or more characters at an entry's start or end), or one split across table cells. It does not find every
  such case. At least these are kept:
  (1) one-time codes are not looked for; (2) an entry that holds only part of a password, because a phone number or a
  key inside it was already masked when the entry was made; (3) a catalog entry is not looked at for other spacing
  (read in the code, not tested); (4) a piece of 5 characters or fewer where a password was cut between two entries,
  and three rarer cuts not looked for (read in the code, not tested): a page number between the two parts, a password
  longer than one entry, and one across a spreadsheet's header cells; (5) where a password was cut inside a long cell of
  a CSV file, an Excel file or a Google Sheet, the entry with the rest of it (tried with made-up values); (6) a password
  split across the cells of a CSV file where the heading over a later part holds ";", and one that the cells part at a
  comma or "|" it starts or ends with, having none inside (tried with made-up values).
  These are the known cases, not a complete list: other cut or rewritten forms of a password may also be kept. Accept
  this as a best-effort clean-up?
- **Why it matters:** (1) a short string of digits would delete ordinary entries; the other cases keep a password, whole
  or in part, in the search database on the server's own computer. Nothing is sent from it.
- **Recommended:** accept it as a best-effort clean-up, with the cases above and any not yet found. The original
  documents hold the password anyway, and these copies stay on the same computer.
- **If unanswered:** it stays as built.
- **Source:** DECISIONS 107; CONTINUE C2. Checked by tests: `held-stored.test.ts`,
  `agent-platform/held-stored-data.test.ts`.

<a id="g2"></a>
### G2. Accept the cut places still not covered?

- **Question:** you asked to hide a password cut short when at least its first 6 characters sit where the text was cut.
  That is built (not merged) for the places DECISIONS 108 lists, among them an action's title and details as its webhook
  would send them (the action is refused, [F4](#f4)). DECISIONS 108 also lists places known not to be covered, for
  example a catalog value's text and filter values as the catalog shows them, a data-team question's texts, remembered
  texts, error texts and a connection's id. These are the known cases, at least: other places that cut a text may exist,
  and other cut or rewritten forms of a password may also be missed or kept. Accept for now?
- **Why it matters:** in those places the first part of a password saved after the text was cut can still be shown or
  sent.
- **Recommended:** accept for now, and fix any such place as soon as a test shows a password's part there.
- **If unanswered:** those places stay as they are today.
- **Source:** DECISIONS 108; CONTINUE C2.

## Added by the Python-feature setup

<a id="h1"></a>
### H1. Keep a disabled person's feature data?

- **Question:** when a person is disabled, should what a Python feature holds for them (today, their notes) be kept?
  Built (not merged): it is kept.
- **Why it matters:** it stays in the data folder and in backups. Clinic people are disabled, not deleted (only a
  platform support admin can be deleted). Deleting a feature's database by hand removes everyone's data, not one
  person's.
- **Recommended:** keep it, until there is a way to erase one person's data.
- **If unanswered:** it stays kept.
- **Source:** DECISIONS 115; [FEATURES.md](../../be/app/FEATURES.md).

<a id="h2"></a>
### H2. Is "notes" the right first feature?

- **Question:** the starter that developers copy is each person's own notes (`feature-notes`, off; it has no screen).
  Keep it, or should the first one be a real feature you name?
- **Why it matters:** the next features start as copies of it.
- **Recommended:** keep it: it needs no clinic data, no AI and no new dependency, and it goes through the route,
  per-person storage and backup. If you have a real first feature in mind, name it.
- **If unanswered:** notes stays, off.
- **Source:** DECISIONS 115.

<a id="h3"></a>
### H3. May the Linux run use the memory your containers are using?

- **Answered** 2026-11-28: "Yes, stop them". Five demo containers were stopped for the run and started again
  afterwards; the other containers were unchanged.
- **What ran:** Docker on an Apple Silicon Mac (Linux, arm64). Both images built, the server image's notes check passed,
  and part of the Python tests ran: 2,341 passed, 6 failed, 36 skipped.
- **Fixed since, shown by a second run (Linux, arm64):** the images' Node and the Python app now agree on text data,
  time zones and sort order (C32), and the audit test passes (C33). Again only part of
  the Python tests ran: 2,424 passed, 1 failed, 5 ended in errors, 10 were skipped.
- **Still open:** two test problems: one time-zone test fails on that Linux (C34), and the scheduled-time (cron)
  comparison did not finish, probably for lack of memory, not confirmed (C35). amd64, the automatic tests on GitHub,
  Team Cloud and Windows were not tried.
- **Source:** DECISIONS 118, 120, 121; [BLOCKERS](BLOCKERS.md#second-linux-run-2026-11-28);
  [CONTINUE.md list C](CONTINUE.md#c-security-items-still-open).

## No action needed

- **A1, build the vectors step (4d2):** **answered** 2026-11-27, "No, build it". Built, merged, off. Its follow-ups are
  A18 to A22 (DECISIONS 95; checked in code: `python-app/vectors.ts`).

<a id="a14"></a>

- **A14, one audit line:** when a question is cancelled mid-way, the Python path writes one audit line fewer than today.
  The missing line records a prompt that no model receives. **Recommended:** keep. If unanswered it stays; you can
  revisit it (DECISIONS 29).

<a id="q8"></a>

- **Q8, Python version:** the code uses 3.13 and asks for 3.12 or later. **Recommended:** keep. If unanswered it stays.

<a id="q11"></a>

- **Q11, billing:** it lives in a separate system. **Recommended:** leave it out of this move. If unanswered it stays
  out.
- **Already decided or covered:** Q10 (waiting workflows are ended with notice) and Q13 (you are the privacy reviewer)
  in DECISIONS 31; Q12 (speed targets) is A11; Q14 is A10.

## Questions the fix branches raise

These were on unmerged branches when this was written, and their wording may still change. That merge records them in
[CONTINUE.md list C](CONTINUE.md#c-security-items-still-open) (C1, C2, C21). They are **not** part of "accept all".

- `fix/held-layouts`: while a saved password made only of spaces and quote marks exists, should every Knowledge Base
  passage be left out of search and answers? Since 2026-11-27 no new one can be saved (DECISIONS 110); the rest of the
  question is [F13](#f13).
- `fix/held-platform-leftovers`: should search vectors stored before a value was saved be removed; should text cut short
  before then be treated; and should the hiding of respelled secrets be narrower or wider? The first two were answered
  on 2026-11-27 (remove and rebuild them; hide a cut part of 6 or more characters, DECISIONS 107 and 108) and are built
  on `feat/held-stored-data` as best effort; [G1](#g1) and [G2](#g2) give the known cases that leaves,
  at least. Its fourth question, whether an action webhook may keep sending exactly what was approved, was answered on 2026-11-27: one holding a saved secret
  is refused (DECISIONS 109). What that check covers is [F4](#f4) to [F8](#f8).
- `fix/onnx-telemetry`: the usage-tracking files written before the fix stay on the machines that ran the library.
  Deleting them is yours to decide.
