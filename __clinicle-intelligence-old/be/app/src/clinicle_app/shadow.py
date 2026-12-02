"""Shadow comparisons (Slice 3 of devops/docs/system_docs/python-backend-migration-analysis.md): the Node server sends a
library's input and its own answer, this app computes the same with its port, and says only whether they agree and
which part differed. Nothing here is ever served; the Node server always uses its own answer.

The text arrives as the Node server's held-secret scrub left it (the values never leave Node), with whether the scrub
changed it. Redaction runs that scrub first, so for de-identification a text the scrub changed counts one secret, as
`masked !== text` does in deidentify.ts. (This takes for granted that redacting the scrubbed text never gives back the
original, which would need a held secret to read like a redaction mask.)

The router (Slice 3b) is shown as data: the request, every model call the Node server's router made with the reply it
got, and its decision (or that the model never named a specialist). The port decides from the same replies, in order,
and never asks a model: it differs on "calls" when it would ask more or fewer times, "prompts" when a prompt or token
budget it would send is not byte for byte the server's, and "decision" when it decides otherwise. A request a held
secret was in is never sent (the server counts it skipped). Routes are replayed one at a time, with one router, so the
documents' index changes in the order they were compared; one that arrives during a replay is refused at once (503
busy, which the server counts as dropped), never queued.

Only the server itself may ask: the principal it signs for these is its own (`s1.`, a prefix its forwarding never
signs), loopback with service trust. De-identify and redact comparisons run off the event loop, TEXT_AT_ONCE of each.

Knowledge Base chunking (Slice 3c-1) is shown a file's name and text and the passages the server cut (`text`), or a
PDF's page texts and the passages and pages it cut (`pages`); it differs on "passages" or "pages". Chunking holds no
state, but it is CPU work under one interpreter lock: at most CHUNKING_AT_ONCE run at a time, and one more is refused
at once (503 busy, counted dropped by the server), so a burst of large files cannot outlast the server's timeout.

Knowledge Base ranking (Slice 3c-2a) is shown a teammate's brief (`brief`: the question, the masking and the documents
as ranked, and the brief written) or a Data Room search (`search`: the query, masking, limit and documents, and the
hits); it differs on "brief" or "hits". An answer's retrieval stage (Slice 3c-2b, `answer`) is shown with what the
model and the embeddings returned (parts, translations, cached flags, similarity rows, which parts got a second look),
and the port recomputes what was searched and found from them; it differs on "superseded", "evidence", "parts",
"requests", "lexical", "pool", "rank", "rows" or "followUps". It runs one at a time (RANKING_AT_ONCE), and like
Node it keeps each document's prepared passages while they are unchanged, prepared once for comparisons that need them
at the same time.

Routine schedules and due dates (Slice 3d-1) are shown as data: a schedule function's input, the zone Intl named and
Date's own offset at the call's instant, and its answer (`schedule`), or the due functions' projected routines and runs
(`due`; never a prompt). They are answered on the event loop. Cron schedules (Slice 3d-2: cleanSchedule and
nextOccurrence of one, normalizeCronSchedule, and the server's own previews, nextCronRuns) run croner's search, which
can walk a thousand years (up to 65 ms here for a search Node finishes): they are compared off the event loop, two at a
time (CRON_AT_ONCE), one more refused at once (503 busy, counted dropped by the server). They differ on "schedule",
"error", "next" or "runs". An input the port cannot know is answered `skipped`, which the server counts, and is not
compared: "zone" (the server's tz or ICU is not that of the app's zone rules, the zone is outside those
rules, or Date's offset is not the zone's), "domain" (a date outside the rules' years, or near two changes V8's Date
cache cannot tell apart), "input" (a schedule cleanSchedule would not return, which the server never asks about and
which may search without end, or a cron schedule latestIntervalOccurrence is never asked of), "depth" (arrays nested
past what the port joins, or a cron answer that says Node ran out of stack, "Maximum call stack size exceeded"; both
search to the year 3000 in a loop, so a long search is no longer one of those) and
"date" (a cron expression croner reads as one date, with V8's Date.parse, which is not ported). A cron call shows no
local time (it runs in its own timezone), so a TZ Intl does not resolve skips none of them.

A whole Knowledge Base answer (Slice 4 step b1, library `answer`) is shown as data: the question, the documents, the
masking, whether parts are answered one by one and whether there is a ranking (and a `cached`), every model, `cached`
and `rank` call the server's answerFromKnowledge made in order with what each returned (a passage list as its SHA-256
digest), and the answer or that a reply never parsed. The port answers from the same results, in order, and asks no
model: it differs on "calls" when it would make more, fewer or other calls, "prompts" when a prompt is not byte for
byte the server's, "rank" when what it would ask `cached` or `rank` is not, and "answer" when it answers otherwise.
One at a time (ANSWERING_AT_ONCE), beside rank's: both may be shadowed for the same answer, and then both are sent at
once, needing the same documents prepared.

The routine scheduler's decisions (Slice 7a, library `tick`: the recovery at a restart, the startup runs, each tick)
are shown as segments, the synchronous stretches between a tick's awaits, each with the routines and runs it read
(projected: scheduling fields and run states, never a prompt, name or text), the answers its callbacks gave and what it
did (routine-tick-shadow.ts). The port (routines/scheduler.py) replays each segment and differs on "calls", "pause",
"routines", "runs", "launch" or "returned". Skipped: "thrown" (the server's decision failed part way), "detached" (its
loop went on over rows the manager no longer held), "clock" (a fresh read of the clock decides a branch), "zone",
"domain", "date", "depth" and "shape". Off the event loop, TICK_AT_ONCE at a time.

The agent platform's analytics engine (Slice 5 step b, library `analytics`) is shown as data: a planning (`plan`: the
question, the granted catalogs, the previous plan, the instant, the planner mode and zone, any hint or repair
feedback, and every local-model, catalog search and alias-suggestion call it made in order, with what each returned:
for the local model, every attempt it sent and the reply's content), a compiled plan (`compile`) or an answer's
wording (`render`: the plan, catalog, compiled plan without the parameters render never reads, and rows). The port
(analytics/) replays it from those calls and asks no model: compare_analytics names the parts that differ
(analytics/replay.py), or why it cannot know the answer ("zone", "domain", "depth"), which the server counts as
skipped. Off the event loop, four at a time (ANALYTICS_AT_ONCE: one question shows its plannings, compilings and answer
back to back), one more refused as busy.

The SQL guard (Slice 5a, library `sql`) is shown the statement, the policy as the guard reads it (the approved objects
with their columns and row filters, the row limit, the bound parameters) and its answer; the port answers the same
statement, and it differs on "decision" (one accepts, the other refuses), "reason" (both refuse, in other words), or
the accepted answer's "sql", "objects", "columns" or "parameters". A statement a held secret was in, however T-SQL
escaped it, is never sent (the server counts it skipped). The guard reads at most 20,000 UTF-16 units, which takes up
to about 50 ms here: compared off the event loop, SQL_AT_ONCE at a time. Up to SQL_WAITING more wait for a slot, each
for at most SQL_WAIT_S, and one past them, or past its wait, is refused (503 busy, counted dropped by the server).

The agent platform's grants (Slice 5 step c, library `grants`) are shown as data: an authorizer decision (`evaluate`,
`invokable`) or the Access Map's view (`accessMap`) with every read it made and what each answered, a configuration
(`configHash`) or a discovery (`fingerprint`), and Node's answer. The port (agentplatform/) recomputes it from those
reads and reads no store: compare_grants names the parts that differ, or answers "collation" (skipped) when an order it
needs is Node's collation and no ICU here gives it (core/jscollate.py). Off the event loop, GRANTS_AT_ONCE at a time and
one body past GRANTS_LARGE_BYTES.

The data-protection policy (library `policy`) is shown each read the server's policy reader makes (`read`: what the
administrator file's trust check gave, with its text when trusted, whether it was the override, the enforcing code's
protection, the data-folder file's state and text, and the restriction an earlier read kept) with the policy, change and
kept restriction it gave; and each decision its guard makes (`decide`: the policy, purpose and instance, the instance's
entry as only its driver, display name and URL, and the model) with what destinationOf and decide answered; and each
recording its guard authorizes (`speech`: the policy, and every hop the audio takes as an instance and such an entry)
with what each hop got, the instance the audit row names and the decision given. The port (dataprotection/policy.py,
destination.py) recomputes them and reads no file: it differs on "policy", "fingerprint", "change", "kept",
"destination", "decision" or "instance". Off the event loop, POLICY_AT_ONCE at a time, one more refused as busy.

Webhook admission, app-event batches and wait settling (library `admit`) are shown as data: what each decision read
(a trigger's switches and filters, the delivery and rate times, an automation's counters, a wait's kind and times, the
probes' verdicts; every id a small number) and, in order, each callback it asked with the answer and each attempt, save
or post it made. The port (automation/) replays it and differs on "calls", "result", "rate", "merge", "triggers",
"cursor", "failures", "threw" or "waits"; one the server's own decision failed in a way it does not show is skipped
("thrown"). Off the event loop, ADMIT_AT_ONCE at a time.
"""

from __future__ import annotations

import asyncio
import hashlib
import math
import threading
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Final, cast

from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.types import Receive, Scope, Send

from .agentplatform import replay as grants_replay
from .agentplatform import sqlguard
from .analytics import replay as analytics_replay
from .automation import app_events as automation_app_events
from .automation import waits as automation_waits
from .automation import webhooks as automation_webhooks
from .chiefrouter.passages import passages_for_brief
from .chiefrouter.router import InvalidKnowledgeReply, Router, RouteRequest, habits_from
from .core import jstime
from .core.js_response import JsJSONResponse
from .core.jscompat import UNDEFINED, JsonSyntaxError, is_js_number, js_json_dumps, js_json_loads, js_truthy
from .core.principal import is_server_call
from .core.redact import redact_secrets_in_text
from .dataprotection import policy as policy_port
from .dataprotection.deidentify import deidentify
from .dataprotection.destination import destination_of
from .knowledgebase.answer import InvalidKnowledgeReply as InvalidAnswerReply
from .knowledgebase.answer import Ranking, answer_from_knowledge
from .knowledgebase.chunks import chunk, page_passages
from .knowledgebase.ranking import data_room_search
from .knowledgebase.retrieval import retrieval_trace
from .routines import cron_schedule, croner, intervals, scheduler, schedules
from .routines import due as routine_due

SHADOW_PATH: Final = "/internal/shadow/{library}"
# The tz and ICU versions of this app's zone rules and tables: the server's handshake gives its own (sidecar.py).
ZONE_RULES: Final[tuple[str | None, str | None]] = (jstime.TZ_VERSION, jstime.ICU_VERSION)
SHADOW_LIBRARIES: Final = (
    "deidentify",
    "redact",
    "route",
    "chunk",
    "rank",
    "schedule",
    "due",
    "answer",
    "tick",
    "analytics",
    "sql",
    "grants",
    "policy",
    "admit",
)
# Libraries the server sends as data rather than as one text.
_STRUCTURED: Final = frozenset({"route", "chunk", "rank", "answer", "analytics", "sql", "grants"})
# Structured too, but each comparison is a few arithmetic steps: answered on the event loop, as they come.
_INLINE: Final = frozenset({"schedule", "due"})
# Structured too, each compared off the event loop in slots of its own.
_OWN_SLOTS: Final = frozenset({"tick", "policy", "admit"})
_BODY_MAX: Final = 1024 * 1024
# The server sends up to 8 MB of a structured input (a routed question's documents, a 2 M-character file).
_STRUCTURED_BODY_MAX: Final = 16 * 1024 * 1024
_INVALID_REPLY: Final = "InvalidKnowledgeReply"
# Chunk (or rank) comparisons at once: more only share the interpreter lock, and each holds a body of up to 16 MB.
CHUNKING_AT_ONCE: Final = 2
# Rank comparisons at once: a large library's first comparison prepares every passage (about 13 s for a library of
# 7.3 M characters, near the 8 MB cap), so two such at once would share the interpreter lock past the server's 30 s
# timeout; later ones reuse the prepared passages (see ranking.py).
RANKING_AT_ONCE: Final = 1
# Answer comparisons at once: as rank's, in a slot of their own, since one answer may show both and the server sends
# the two back to back. They then need the same documents prepared: ranking.py prepares each one once, and the other
# comparison waits for it (`_in_flight`), so the pair takes about as long as one (13.3 s each, cold, for the library
# above, where it took 26.3 s each preparing it twice side by side).
ANSWERING_AT_ONCE: Final = 1
# De-identify and redact comparisons at once, each library in slots of its own, off the event loop: de-identifying the
# largest text the server sends (256 KB) takes about 0.5 s here, redacting it 0.06 s (security review of the
# coexistence layer). Two, as for chunks: more only share the interpreter lock; one more is refused at once (503 busy,
# counted dropped by the server).
TEXT_AT_ONCE: Final = 2
# Analytics comparisons at once (Slice 5 step b): one question the semantic graph answers shows each planning it made
# (without the model, with it, with a hint, after a repair), each compiling and the answer back to back; a comparison
# takes about a millisecond for the clinic catalogs (12,300 in 10 s), more for a catalog of thousands of values.
ANALYTICS_AT_ONCE: Final = 4
# Grants comparisons at once (Slice 5 step c), off the event loop: the server shows a decision for every turn, roster
# entry and simulation, in bursts, of a few kilobytes each (a decision replays in about 0.13 ms, a map view of 50 bots
# in 0.7 ms). A body past GRANTS_LARGE_BYTES waits for no small slot: it takes the one large slot or is refused as busy.
# The costliest per byte is a fingerprint, which sorts its names through ICU: 1 s for 7.6 MB (100,000 columns), near
# the server's 8 MB cap; a decision over 1,500 candidates in 40 groups of 1,000 (3.3 MB) takes 0.08 s. One at a time,
# the largest stays far inside the server's 30 s timeout and never holds the small slots.
GRANTS_AT_ONCE: Final = 4
GRANTS_LARGE_BYTES: Final = 1024 * 1024
# The parts of an answer comparison, in the order they are named.
ANSWER_PARTS: Final = ("calls", "prompts", "rank", "answer")
_CALL_KINDS: Final = frozenset({"generate", "cached", "rank"})
# Cron comparisons at once: two, as the server shows a schedule's cleanSchedule and then loadSchedule's together (one
# slot dropped the second of nearly every pair). A search holds the interpreter lock while it runs. The longest Node
# finishes (no run to the year 3000 through 31 nearest weekdays in three months a year, 6,813 calls deep) takes 65 ms
# here; the longest at all (every month, 23,357 calls, 0.21 s) is one Node runs out of stack on, so it is skipped before
# any search. While such searches run, a 1 ms sleep on the event loop took 14 ms (19 at most) with one and 26 (45) with
# two, against 1.3 ms idle; with the 65 ms searches the shadow actually runs, a stall lasts no longer than they do.
CRON_AT_ONCE: Final = 2
# SQL guard comparisons at once. They hold the interpreter lock while they run: the longest (20,000 units of nested
# parentheses around one SELECT) takes 50 ms. While such comparisons run, a 1 ms sleep on the event loop took 13 ms
# (17 at most) with one, 25 (41) with two and 92 (265) with eight, against 1.1 ms idle. The server sends a mapping
# set's templates back to back, up to eight at once (its in-flight budget): the rest wait for a slot.
SQL_AT_ONCE: Final = 2
# SQL guard comparisons that may wait for a slot, and for how long: eight of the longest take 0.2 s in two slots.
SQL_WAITING: Final = 8
SQL_WAIT_S: Final = 2.0
_SLOT_POLL_S: Final = 0.002
# The cron functions the server shows outside cleanSchedule and nextOccurrence (routine-shadow.ts).
_CRON_FNS: Final = frozenset({"normalizeCronSchedule", "nextCronRuns"})
# Tick comparisons at once (Slice 7a), off the event loop: most replay in well under a millisecond (median 0.14 ms,
# p95 1.7 ms over the parity corpus), but a tick over MAX_RUNS runs took up to 70 ms, and each cron schedule it advances
# runs croner's search (up to 65 ms, above): on the event loop that would stall every other request. Four: the server
# shows ticks in bursts (its startup runs and first tick together; a tick, then the ones its runs' events start), and
# with two the end-to-end check dropped 33 of 1,329; one more is refused at once (503 busy, counted dropped).
TICK_AT_ONCE: Final = 4
# The parts of a tick comparison, in the order they are named.
TICK_PARTS: Final = ("calls", "pause", "routines", "runs", "launch", "returned")
# Admit comparisons at once, off the event loop (a webhook payload of up to 256 KiB is walked by every filter field): as
# many as the server sends at once, since webhook deliveries arrive in bursts and each comparison takes well under 1 ms.
ADMIT_AT_ONCE: Final = 8
ADMIT_PARTS: Final = ("calls", "result", "rate", "merge", "triggers", "cursor", "failures", "threw", "waits")
_ADMIT_RESULTS: Final = ("receipt", "admitted", "failed", "threw")
# Policy comparisons at once, off the event loop: a decision takes microseconds, but a read parses the policy files'
# text (up to 256 K units), and the server shows a read and a decision for every model call it audits.
POLICY_AT_ONCE: Final = 4
# V8's message when it runs out of stack (a RangeError). The server's cron search no longer can (it is a loop,
# routine-schedule.ts), so an answer that says so is kept apart: how much stack Node had is not known here.
STACK_OVERFLOW: Final = "Maximum call stack size exceeded"
# nextOccurrence's local-time zone, which a cron schedule never reads (it runs in its own timezone).
_NO_LOCAL_ZONE: Final = jstime.zone("UTC")


Row = dict[str, object]


class MalformedShadow(ValueError):
    """The body is not what the server sends for this library."""


class _Exhausted(Exception):
    """The port asked the model once more than the server's router did."""


def compare(library: str, text: str, held_changed: bool, output: object) -> list[str]:
    """The parts of the Node server's answer this app's port does not agree with (none: a match)."""
    if library == "redact":
        return [] if redact_secrets_in_text(text) == output else ["text"]
    ours = deidentify(text)
    found = cast(dict[str, int], ours["found"])
    if held_changed and "secret" not in found:
        found = {"secret": 1, **found}
    theirs: Mapping[str, object] = cast(Mapping[str, object], output) if isinstance(output, dict) else {}
    differs: list[str] = []
    if ours["text"] != theirs.get("text"):
        differs.append("text")
    if js_json_dumps(found) != js_json_dumps(theirs.get("found")):
        differs.append("found")
    return differs


def _strings(value: object, what: str) -> None:
    if not isinstance(value, str):
        raise MalformedShadow(f"{what} must be a string")


def _calls(output: Mapping[str, object]) -> list[tuple[str, int, str]]:
    raw = output.get("calls")
    if not isinstance(raw, list):
        raise MalformedShadow("output.calls must be a list")
    calls: list[tuple[str, int, str]] = []
    for call in cast(list[object], raw):
        if not isinstance(call, dict):
            raise MalformedShadow("each call must be an object")
        one = cast(dict[str, object], call)
        prompt, budget, reply = one.get("prompt"), one.get("maxOutputTokens"), one.get("reply")
        _strings(prompt, "a call's prompt")
        _strings(reply, "a call's reply")
        if not isinstance(budget, int) or isinstance(budget, bool):
            raise MalformedShadow("a call's maxOutputTokens must be a whole number")
        calls.append((cast(str, prompt), budget, cast(str, reply)))
    return calls


def compare_route(router: Router, asked: Mapping[str, object]) -> list[str]:
    """The parts of the server's routing the port does not agree with, deciding from the server's own replies."""
    request, output = asked.get("input"), asked.get("output")
    if not isinstance(request, dict) or not isinstance(output, dict):
        raise MalformedShadow("input and output must be objects")
    fields, answer = cast(dict[str, object], request), cast(dict[str, object], output)
    calls = _calls(answer)
    question, candidates, history = fields.get("question"), fields.get("candidates"), fields.get("history")
    _strings(question, "input.question")
    if not isinstance(candidates, list) or not isinstance(history, list):
        raise MalformedShadow("input.candidates and input.history must be lists")
    notes = fields.get("notes", "")
    _strings(notes, "input.notes")
    habits = fields.get("habits")
    if habits is not None and not isinstance(habits, dict):
        raise MalformedShadow("input.habits must be an object")
    theirs = answer.get("decision")
    if theirs is None and answer.get("error") != _INVALID_REPLY:
        raise MalformedShadow("output must hold a decision or the error")

    sent: list[tuple[str, int]] = []

    def generate(prompt: str, max_output_tokens: int) -> str:
        sent.append((prompt, max_output_tokens))
        if len(sent) > len(calls):
            raise _Exhausted
        return calls[len(sent) - 1][2]

    ours: object
    try:
        ours = router.route(
            RouteRequest(
                question=cast(str, question),
                candidates=cast(list[dict[str, object]], candidates),
                history=cast(list[dict[str, object]], history),
                generate=generate,
                habits=habits_from(cast(dict[str, object] | None, habits)),
                notes=cast(str, notes),
            )
        )
    except InvalidKnowledgeReply:
        ours = _INVALID_REPLY
    except _Exhausted:
        ours = None
    differs: list[str] = []
    if len(sent) != len(calls):
        differs.append("calls")
    if any(prompt != call[0] or budget != call[1] for (prompt, budget), call in zip(sent, calls, strict=False)):
        differs.append("prompts")
    expected = _INVALID_REPLY if theirs is None else js_json_dumps(theirs)
    got = ours if ours is None or ours == _INVALID_REPLY else js_json_dumps(ours)
    if got != expected:
        differs.append("decision")
    return differs


def compare_chunk(asked: Mapping[str, object]) -> list[str]:
    """The parts of the server's chunking the port does not agree with."""
    request, output = asked.get("input"), asked.get("output")
    if not isinstance(request, dict) or not isinstance(output, dict):
        raise MalformedShadow("input and output must be objects")
    fields, answer = cast(dict[str, object], request), cast(dict[str, object], output)
    kind, name = fields.get("kind"), fields.get("name")
    _strings(name, "input.name")
    if kind == "text":
        text, balanced = fields.get("text"), fields.get("balanced")
        _strings(text, "input.text")
        if not isinstance(balanced, bool):
            raise MalformedShadow("input.balanced must be a boolean")
        ours = chunk(cast(str, name), cast(str, text), balanced=balanced)
        return [] if js_json_dumps(ours) == js_json_dumps(answer.get("passages")) else ["passages"]
    if kind == "pages":
        texts = fields.get("texts")
        if not isinstance(texts, list) or not all(isinstance(one, str) for one in cast(list[object], texts)):
            raise MalformedShadow("input.texts must be a list of strings")
        passages, pages = page_passages(cast(str, name), cast(list[str], texts))
        differs: list[str] = []
        if js_json_dumps(passages) != js_json_dumps(answer.get("passages")):
            differs.append("passages")
        if js_json_dumps(pages) != js_json_dumps(answer.get("pages")):
            differs.append("pages")
        return differs
    raise MalformedShadow("input.kind must be text or pages")


def _documents(value: object) -> list[dict[str, object]]:
    if not isinstance(value, list):
        raise MalformedShadow("input.documents must be a list")
    documents: list[dict[str, object]] = []
    for document in cast(list[object], value):
        if not isinstance(document, dict):
            raise MalformedShadow("each document must be an object")
        one = cast(dict[str, object], document)
        passages = one.get("passages")
        _strings(one.get("id"), "a document's id")
        _strings(one.get("name"), "a document's name")
        if not isinstance(passages, list) or not all(isinstance(text, str) for text in cast(list[object], passages)):
            raise MalformedShadow("a document's passages must be a list of strings")
        documents.append(one)
    return documents


def compare_rank(asked: Mapping[str, object]) -> list[str]:
    """The parts of the server's ranking the port does not agree with."""
    request, output = asked.get("input"), asked.get("output")
    if not isinstance(request, dict) or not isinstance(output, dict):
        raise MalformedShadow("input and output must be objects")
    fields, answer = cast(dict[str, object], request), cast(dict[str, object], output)
    kind, hosted = fields.get("kind"), fields.get("hosted")
    if not isinstance(hosted, bool):
        raise MalformedShadow("input.hosted must be a boolean")
    documents = _documents(fields.get("documents"))
    if kind == "brief":
        question = fields.get("question")
        _strings(question, "input.question")
        ours = passages_for_brief(cast(str, question), documents, hosted)
        return [] if ours == answer.get("brief") else ["brief"]
    if kind == "search":
        query, limit = fields.get("query"), fields.get("limit")
        _strings(query, "input.query")
        if limit is not None and not is_js_number(limit):
            raise MalformedShadow("input.limit must be a number or null")
        hits = data_room_search(cast(str, query), documents, hosted, cast(float | None, limit))
        return [] if js_json_dumps(hits) == js_json_dumps(answer.get("hits")) else ["hits"]
    if kind == "answer":
        return _compare_answer(fields, documents, hosted, answer)
    raise MalformedShadow("input.kind must be brief, search or answer")


# The answer trace's parts, as the comparison names them, and the field of the trace each one is.
_ANSWER_PARTS: Final = (
    ("superseded", "superseded"),
    ("evidence", "hasEvidence"),
    ("requests", "requests"),
    ("lexical", "lexical"),
    ("pool", "pool"),
    ("rank", "rankQueries"),
    ("rows", "rows"),
    ("followUps", "followUps"),
)


def _compare_answer(
    fields: Mapping[str, object], documents: list[dict[str, object]], hosted: bool, answer: Mapping[str, object]
) -> list[str]:
    """The answer's retrieval stage (Slice 3c-2b), recomputed from what the model and the embeddings returned."""
    question, parts, translated = fields.get("question"), fields.get("parts"), fields.get("translated")
    ranking, follow_ups = fields.get("ranking"), fields.get("followUps")
    _strings(question, "input.question")
    if not isinstance(parts, list) or not all(isinstance(part, str) for part in cast(list[object], parts)):
        raise MalformedShadow("input.parts must be a list of strings")
    if translated is not None and not isinstance(translated, list):
        raise MalformedShadow("input.translated must be a list or null")
    if not isinstance(ranking, bool):
        raise MalformedShadow("input.ranking must be a boolean")
    if not isinstance(follow_ups, list) or not all(
        is_js_number(index) and float(cast(float, index)).is_integer() for index in cast(list[object], follow_ups)
    ):
        raise MalformedShadow("input.followUps must be a list of part indexes")
    indexes = [int(cast(float, index)) for index in cast(list[object], follow_ups)]
    ours = retrieval_trace(
        cast(str, question), documents, hosted, cast(list[str], parts), cast("list[object] | None", translated),
        fields.get("cached"), fields.get("ranked"), ranking, indexes,
    )  # fmt: skip
    mine = cast(Mapping[str, object], ours)
    differs: list[str] = []
    for name, key in _ANSWER_PARTS:
        if js_json_dumps(mine.get(key)) != js_json_dumps(answer.get(key)):
            differs.append(name)
        if (
            key == "hasEvidence"
            and not mine.get("hasEvidence")
            and js_json_dumps(mine.get("questionParts")) != js_json_dumps(cast(list[str], parts))
        ):
            differs.append("parts")  # without evidence the parts are the question's own, not the model's
    return differs


def _input_output(asked: Mapping[str, object]) -> tuple[dict[str, object], dict[str, object]]:
    request, output = asked.get("input"), asked.get("output")
    if not isinstance(request, dict) or not isinstance(output, dict):
        raise MalformedShadow("input and output must be objects")
    return cast(dict[str, object], request), cast(dict[str, object], output)


def _instant(value: object, what: str) -> float:
    if not is_js_number(value):
        raise MalformedShadow(f"{what} must be a number")
    return float(cast(float, value))


class _Unknowable(Exception):
    """The port cannot know the server's answer, for this reason: the comparison is skipped."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _sorted_keys(value: object) -> object:
    if isinstance(value, dict):
        fields = cast(dict[str, object], value)
        return {key: _sorted_keys(fields[key]) for key in sorted(fields)}
    if isinstance(value, list):
        return [_sorted_keys(item) for item in cast(list[object], value)]
    return value


def _as_cleaned(schedule: Mapping[str, object]) -> bool:
    """Whether cleanSchedule could have returned `schedule`. It gives back its own answers unchanged, so this is whether
    cleaning it changes nothing. The server asks the next run only of such schedules; another one (an interval of 0 or
    1e-300 minutes) can search without end, in either runtime."""
    try:
        cleaned = schedules.clean_schedule(schedule, 0)
    except schedules.RoutineScheduleError:
        return False
    return js_json_dumps(_sorted_keys(cleaned)) == js_json_dumps(_sorted_keys(schedule))


def _local_span(fn: str, schedule: Mapping[str, object], instant: float) -> tuple[float, float] | None:
    """The instants a call reads in local time, give or take a day: a daily schedule's next nine days; an interval's
    grid (with days, a window or an end) for nine days and three intervals on from its first candidate, or back from
    its ceiling. None for a schedule read without local time. `schedule` is one cleanSchedule could return."""
    day = jstime.MS_PER_DAY
    kind = schedule.get("type")
    if kind == "daily":
        return instant - day, instant + 10 * day
    if kind != "interval" or not intervals.interval_has_restrictions(schedule):
        return None
    reach = intervals.INTERVAL_RESTRICTION_SEARCH_MS + 3 * cast(float, schedule["everyMinutes"]) * 60_000
    if fn == "nextOccurrence":
        first = intervals.next_aligned_interval(schedule, instant)
        return None if first is None else (first - day, first + reach)
    ends_at = schedule.get("endsAt")
    ceiling = instant if ends_at is None else min(instant, cast(float, ends_at))
    return ceiling - reach, ceiling + day


def _local_zone(fields: Mapping[str, object], instant: float, zone_rules_match: bool) -> jstime.Zone:
    """The zone the server's Date was in. Unknowable when Node's zone rules are not this app's, when Intl named a zone
    the rules lack, or when Date's own offset at the call's instant (`offsetMs`) is not the named zone's: with TZ set
    to an id only ICU knows (PST, JST, IST) Intl names the zone while Date stays in UTC."""
    zone_name, offset = fields.get("zone"), fields.get("offsetMs")
    _strings(zone_name, "input.zone")
    if not is_js_number(offset):
        raise MalformedShadow("input.offsetMs must be a number")
    if not zone_rules_match:
        raise _Unknowable("zone")
    where = jstime.zone(cast(str, zone_name))
    start = jstime.time_clip(instant)
    if start is None:
        raise _Unknowable("domain")
    if jstime.offset_at(where, start) != offset:
        raise _Unknowable("zone")
    return where


def is_cron(asked: Mapping[str, object]) -> bool:
    """Whether a schedule comparison is of a cron schedule, and so goes off the event loop: a cron function, or
    cleanSchedule, nextOccurrence or latestIntervalOccurrence of a cron schedule."""
    fields = asked.get("input")
    if not isinstance(fields, dict):
        return False
    shown = cast(dict[str, object], fields)
    fn = shown.get("fn")
    if not isinstance(fn, str):
        return False
    if fn in _CRON_FNS:
        return True
    schedule = {
        "cleanSchedule": shown.get("value"),
        "nextOccurrence": shown.get("schedule"),
        "latestIntervalOccurrence": shown.get("schedule"),
    }.get(fn)
    return isinstance(schedule, dict) and cast(dict[str, object], schedule).get("type") == "cron"


def _overflowed(answer: Mapping[str, object]) -> bool:
    """Whether Node's answer is that it ran out of stack, as each cron function shows it: its error's message
    (cleanSchedule's RoutineScheduleError keeps V8's; a toTZ that failed would quote it after "Original error: ")."""
    error = answer.get("error")
    return isinstance(error, str) and STACK_OVERFLOW in error


def _compare_cron(fields: Mapping[str, object], answer: Mapping[str, object], zone_rules_match: bool) -> list[str]:
    """A cron call (Slice 3d-2), in the schedule's own timezone: Node's rules must be this app's. Local time (the zone
    and offset shown with other schedules) is never read."""
    fn = fields.get("fn")
    if fn == "latestIntervalOccurrence":
        raise _Unknowable("input")  # the server asks it only of interval schedules: not searched
    if not zone_rules_match:
        raise _Unknowable("zone")
    if _overflowed(answer):
        raise _Unknowable("depth")  # Node ran out of stack, which is not known here
    after = _instant(fields.get("after"), "input.after")
    ours: dict[str, object]
    try:
        if fn == "cleanSchedule":
            ours = {"schedule": schedules.clean_schedule(fields.get("value"), after)}
        elif fn == "normalizeCronSchedule":
            ours = {"schedule": cron_schedule.normalize_cron_schedule(fields.get("value"), after)}
        elif fn == "nextCronRuns":
            ours = {"runs": cron_schedule.next_cron_runs(fields.get("schedule"), after, fields.get("count"))}
        else:
            schedule = cast(dict[str, object], fields.get("schedule"))
            ours = {"next": schedules.next_occurrence(schedule, after, _NO_LOCAL_ZONE)}
    except schedules.RoutineScheduleError as error:
        ours = {"error": str(error)}
    except croner.JsError as error:
        ours = {"error": error.message}
    if js_json_dumps(ours) == js_json_dumps(answer):
        return []
    if fn == "nextOccurrence":
        return ["next"]  # the server shows nextOccurrence only when it answered
    return ["error" if "error" in ours or "error" in answer else "runs" if fn == "nextCronRuns" else "schedule"]


def compare_schedule(asked: Mapping[str, object], *, zone_rules_match: bool = True) -> tuple[list[str], str | None]:
    """Routine schedules (Slices 3d-1 and 3d-2): the parts the port does not agree with, or why it cannot know the
    answer. `zone_rules_match`: whether the server's tz and ICU versions are those of the app's zone rules."""
    fields, answer = _input_output(asked)
    fn = fields.get("fn")
    try:
        if is_cron(asked):
            return _compare_cron(fields, answer, zone_rules_match), None
        if fn == "cleanSchedule":
            try:
                ours: dict[str, object] = {
                    "schedule": schedules.clean_schedule(
                        fields.get("value"), _instant(fields.get("after"), "input.after")
                    )
                }
            except schedules.RoutineScheduleError as error:
                ours = {"error": str(error)}
            part = "error" if "error" in ours or "error" in answer else "schedule"
            return ([] if js_json_dumps(ours) == js_json_dumps(answer) else [part]), None
        if fn not in ("nextOccurrence", "latestIntervalOccurrence"):
            raise MalformedShadow(
                "input.fn must be cleanSchedule, nextOccurrence, latestIntervalOccurrence, normalizeCronSchedule or"
                " nextCronRuns"
            )
        schedule = fields.get("schedule")
        if not isinstance(schedule, dict):
            raise MalformedShadow("input.schedule must be an object")
        rows = cast(dict[str, object], schedule)
        instant = _instant(fields.get("after" if fn == "nextOccurrence" else "at"), "input.after or input.at")
        where = _local_zone(fields, instant, zone_rules_match)
        if not _as_cleaned(rows):
            return [], "input"
        span = _local_span(fn, rows, instant)
        if span is not None and jstime.near_short_pair(where, *span):
            return [], "domain"  # where Node's own Date may not answer ICU's offset (jstime.short_pair_windows)
        if fn == "nextOccurrence":
            next_run = schedules.next_occurrence(rows, instant, where)
            return ([] if js_json_dumps(next_run) == js_json_dumps(answer.get("next")) else ["next"]), None
        latest = intervals.latest_interval_occurrence(rows, instant, where)
        return ([] if js_json_dumps(latest) == js_json_dumps(answer.get("latest")) else ["latest"]), None
    except _Unknowable as unknowable:
        return [], unknowable.reason
    except jstime.UnknownZone:
        return [], "zone"
    except jstime.DomainError:
        return [], "domain"
    except croner.OnceUnknowable:
        return [], "date"
    except RecursionError:  # arrays nested deeper than the port joins them (_coerce.TooDeep)
        return [], "depth"


def compare_due(asked: Mapping[str, object]) -> tuple[list[str], str | None]:
    """Routine due dates (Slice 3d-1): the projected routines and runs, recomputed."""
    fields, answer = _input_output(asked)
    fn = fields.get("fn")
    routines, runs = fields.get("routines"), fields.get("runs")
    if not isinstance(routines, list) or not isinstance(runs, list):
        raise MalformedShadow("input.routines and input.runs must be lists")
    rows = cast(list[dict[str, object]], routines)
    started = cast(list[dict[str, object]], runs)
    now = _instant(fields.get("now"), "input.now")
    if fn == "wakeHoldOf":
        ours: object = routine_due.wake_hold_of(
            rows, started, now, _instant(fields.get("horizonMs"), "input.horizonMs")
        )
        key = "hold"
    elif fn == "nextDueOf":
        ours, key = routine_due.next_due_of(rows, started, now), "due"
    elif fn == "schedulerDueOf":
        checks_from = _instant(fields.get("checksFrom"), "input.checksFrom")
        ours = routine_due.scheduler_due_of(
            rows, started, now, checks_from, lambda routine: routine.get("skip") is True
        )
        key = "due"
    else:
        raise MalformedShadow("input.fn must be wakeHoldOf, nextDueOf or schedulerDueOf")
    return ([] if js_json_dumps(ours) == js_json_dumps(answer.get(key)) else ["due"]), None


class _TickLocal:
    """A tick segment's local time (Slice 7a): the zone the server's Date was in at the tick's instant, checked as a
    schedule comparison checks it (_local_zone), and each call's span against the pairs of close changes; cron and
    the schedules that read no local time are answered without a zone."""

    def __init__(self, fields: Mapping[str, object], instant: float, zone_rules_match: bool) -> None:
        self._fields = fields
        self._instant = instant
        self._match = zone_rules_match
        self._where: jstime.Zone | None = None

    def _zone(self) -> jstime.Zone:
        if self._where is None:
            if not isinstance(self._fields.get("zone"), str):
                raise _Unknowable("zone")  # a TZ Intl does not resolve
            self._where = _local_zone(self._fields, self._instant, self._match)
        return self._where

    def _around(self, low: float, high: float) -> jstime.Zone:
        where = self._zone()
        if jstime.near_short_pair(where, low, high):
            raise _Unknowable("domain")
        return where

    def _for(self, fn: str, schedule: Mapping[str, object], instant: float) -> jstime.Zone:
        span = _local_span(fn, schedule, instant)
        return _NO_LOCAL_ZONE if span is None else self._around(*span)

    def next_occurrence(self, schedule: Mapping[str, object], after: float) -> float | None:
        if schedule.get("type") == "cron":
            return schedules.next_occurrence(schedule, after, _NO_LOCAL_ZONE)
        return schedules.next_occurrence(schedule, after, self._for("nextOccurrence", schedule, after))

    def latest(self, schedule: Mapping[str, object], at: float) -> float | None:
        where = self._for("latestIntervalOccurrence", schedule, at)
        return intervals.latest_interval_occurrence(schedule, at, where)

    def allows(self, schedule: Mapping[str, object], at: float) -> bool:
        local = js_truthy(schedule.get("weekdays")) or js_truthy(schedule.get("window"))
        where = self._around(at - jstime.MS_PER_DAY, at + jstime.MS_PER_DAY) if local else _NO_LOCAL_ZONE
        return intervals.interval_allows_occurrence(schedule, at, where)

    def same_day(self, left: float, right: float) -> bool:
        where = self._around(min(left, right) - jstime.MS_PER_DAY, max(left, right) + jstime.MS_PER_DAY)
        return intervals.is_same_local_day(left, right, where)


def _segments(fields: Mapping[str, object], answer: Mapping[str, object]) -> list[tuple[Row, Row]]:
    shown, done = fields.get("segments"), answer.get("segments")
    if not isinstance(shown, list) or not isinstance(done, list):
        raise MalformedShadow("input.segments and output.segments must be lists")
    pairs = list(zip(cast(list[object], shown), cast(list[object], done), strict=False))
    if len(cast(list[object], shown)) != len(cast(list[object], done)) or not all(
        isinstance(one, dict) and isinstance(other, dict) for one, other in pairs
    ):
        raise MalformedShadow("each segment shown must be an object, with what it did")
    return cast(list[tuple[Row, Row]], pairs)


def compare_tick(asked: Mapping[str, object], *, zone_rules_match: bool = True) -> tuple[list[str], str | None]:
    """The routine scheduler's decisions (Slice 7a): each segment replayed by the port from the server's projection
    and answers, and its calls, pause and rows compared with the server's."""
    fields, answer = _input_output(asked)
    if answer.get("threw"):
        return [], "thrown"  # the server's own decision failed part way (a save, a schedule that threw)
    if answer.get("detached"):
        return [], "detached"  # its loop went on over routines or runs the manager no longer held
    pairs = _segments(fields, answer)
    fn = fields.get("fn")
    if fn not in ("tick", "recover", "startup"):
        raise MalformedShadow("input.fn must be tick, recover or startup")
    now = fields.get("now")
    if now is not None and not is_js_number(now):
        raise MalformedShadow("input.now must be a number")
    booted_at = _instant(fields.get("bootedAt"), "input.bootedAt")
    options = frozenset(cast(list[str], fields.get("options") or []))
    startup = cast("Mapping[str, object] | None", fields.get("startup"))
    routines: dict[int, Row] = {}
    runs: dict[int, Row] = {}
    routine_order: list[int] = []
    run_order: list[int] = []
    differs: set[str] = set()
    try:
        for index, (shown, done) in enumerate(pairs):
            routines, routine_order = scheduler.apply_rows(
                routines, routine_order, cast(Row, shown["routines"]), whole=not index
            )
            runs, run_order = scheduler.apply_rows(runs, run_order, cast(Row, shown["runs"]), whole=not index)
            clock = cast("list[float] | None", shown["clock"])
            instant = float(cast(float, now)) if now is not None else math.nan if clock is None else float(clock[0])
            segment = scheduler.Segment(
                fn=cast(str, fn), now=cast("float | None", now), booted_at=booted_at, options=options, startup=startup,
                segment=shown, routines=scheduler.copied(routines, routine_order),
                runs=scheduler.copied(runs, run_order), calls=cast(list[object], done["calls"]),
                local=_TickLocal(shown, instant, zone_rules_match),
            )  # fmt: skip
            after_routines, after_routine_order = scheduler.apply_rows(
                routines, routine_order, cast(Row, done["routines"])
            )
            after_runs, after_run_order = scheduler.apply_rows(runs, run_order, cast(Row, done["runs"]))
            try:
                segment.run()
            except scheduler.Diverged:
                differs.add("calls")
            else:
                if len(segment.calls) != len(cast(list[object], done["calls"])):
                    differs.add("calls")
                if not scheduler.same_value(_sorted_keys(segment.pause), _sorted_keys(done.get("pause"))):
                    differs.add("pause")
                if scheduler.rows_differ(
                    segment.routines, after_routines, after_routine_order, lambda row: cast(int, row["key"])
                ):
                    differs.add("routines")
                if scheduler.rows_differ(segment.runs, after_runs, after_run_order, segment.key):
                    differs.add("runs")
                if not scheduler.same_value(segment.launch, done.get("launch")):
                    differs.add("launch")
                if (
                    fn == "startup"
                    and segment.returned is not UNDEFINED
                    and not scheduler.same_value(segment.returned, answer.get("returned"))
                ):
                    differs.add("returned")
            routines, routine_order, runs, run_order = after_routines, after_routine_order, after_runs, after_run_order
    except (scheduler.Unknowable, _Unknowable) as unknowable:
        return [], unknowable.reason
    except jstime.UnknownZone:
        return [], "zone"
    except jstime.DomainError:
        return [], "domain"
    except croner.OnceUnknowable:
        return [], "date"
    except RecursionError:
        return [], "depth"
    except (KeyError, TypeError) as error:
        raise MalformedShadow(f"a segment is not what the server sends ({type(error).__name__})") from error
    return [part for part in TICK_PARTS if part in differs], None


def _admit_webhook(fields: Mapping[str, object], answer: Mapping[str, object], differs: set[str]) -> None:
    try:
        ours = automation_webhooks.admit(fields, cast(list[object], answer["calls"]))
    except scheduler.Diverged:
        differs.add("calls")
        return
    if not scheduler.same_value(
        {key: ours[key] for key in _ADMIT_RESULTS if key in ours},
        {key: answer[key] for key in _ADMIT_RESULTS if key in answer},
    ):
        differs.add("result")
    if not scheduler.same_value(ours["rate"], answer.get("rate")):
        differs.add("rate")


def _admit_app(fields: Mapping[str, object], answer: Mapping[str, object], differs: set[str]) -> None:
    try:
        ours, merge_differs = automation_app_events.receive(fields, answer)
    except scheduler.Diverged:
        differs.add("calls")
        return
    if merge_differs:
        differs.add("merge")
    for part in ("triggers", "cursor", "failures", "threw"):
        if not scheduler.same_value(ours.get(part), answer.get(part)):
            differs.add(part)


def _admit_wait(fields: Mapping[str, object], answer: Mapping[str, object], differs: set[str]) -> None:
    try:
        ours = automation_waits.settle(fields, answer)
    except scheduler.Diverged:
        differs.add("calls")
        return
    if not ours["finished"]:
        differs.add("calls")
    if not scheduler.same_value(ours["waits"], answer.get("waits")):
        differs.add("waits")


def compare_admit(asked: Mapping[str, object]) -> tuple[list[str], str | None]:
    fields, answer = _input_output(asked)
    if answer.get("threw") == "other":
        return [], "thrown"
    kinds = {"webhook": _admit_webhook, "app": _admit_app, "wait": _admit_wait}
    compare_kind = kinds.get(cast(str, fields.get("kind")))
    if compare_kind is None:
        raise MalformedShadow("input.kind must be webhook, app or wait")
    differs: set[str] = set()
    try:
        compare_kind(fields, answer, differs)
    except scheduler.Unknowable as unknowable:
        return [], unknowable.reason
    except RecursionError:
        return [], "depth"
    except (KeyError, TypeError, IndexError) as error:
        raise MalformedShadow(f"an admit decision is not what the server sends ({type(error).__name__})") from error
    return [part for part in ADMIT_PARTS if part in differs], None


def compare_sql(asked: Mapping[str, object]) -> list[str]:
    """The SQL guard (Slice 5a): the parts of the server's answer the port does not agree with."""
    request, output = _input_output(asked)
    try:
        ours = sqlguard.guard_answer(request)
    except sqlguard.MalformedPolicy as error:
        raise MalformedShadow(str(error)) from error
    return sqlguard.differing_parts(ours, output)


def passages_digest(passages: list[str]) -> str:
    """A passage list as the server sends it for an answer: SHA-256 of its JSON (answer.ts `digest`)."""
    return hashlib.sha256(cast(str, js_json_dumps(passages)).encode("utf-8")).hexdigest()


def _answer_calls(value: object) -> list[dict[str, object]]:
    if not isinstance(value, list):
        raise MalformedShadow("input.calls must be a list")
    calls: list[dict[str, object]] = []
    for call in cast(list[object], value):
        if not isinstance(call, dict):
            raise MalformedShadow("each call must be an object")
        one = cast(dict[str, object], call)
        kind = one.get("kind")
        if kind not in _CALL_KINDS:
            raise MalformedShadow("a call's kind must be generate, cached or rank")
        if kind == "generate":
            _strings(one.get("prompt"), "a call's prompt")
            _strings(one.get("reply"), "a call's reply")
        else:
            _strings(one.get("passages"), "a call's passages digest")
        if kind == "rank":
            queries = one.get("queries")
            if not isinstance(queries, list) or not all(
                isinstance(query, str) for query in cast(list[object], queries)
            ):
                raise MalformedShadow("a rank call's queries must be a list of strings")
        calls.append(one)
    return calls


def _shown_object(value: object, what: str, keys: Mapping[str, type | tuple[type, ...]]) -> dict[str, object]:
    if not isinstance(value, dict):
        raise MalformedShadow(f"{what} must be an object")
    shown = cast(dict[str, object], value)
    for key, kind in keys.items():
        if key in shown and not isinstance(shown[key], kind):
            raise MalformedShadow(f"{what}.{key} is not what the server sends")
    return shown


def _same_json(left: object, right: object) -> bool:
    return js_json_dumps(left) == js_json_dumps(right)


def compare_policy(asked: Mapping[str, object]) -> list[str]:
    """The parts of a policy read (the policy, its fingerprint, the change it reports and the restriction it keeps),
    of a decision (what destinationOf and decide answered) or of a recording's decision over its hops
    (authorizeSpeech) the port does not agree with."""
    fields, answer = _input_output(asked)
    kind = fields.get("kind")
    if kind == "read":
        administrator = _shown_object(
            fields.get("administrator"), "input.administrator", {"trusted": bool, "content": str, "reason": str}
        )
        code = _shown_object(fields.get("code"), "input.code", {"protected": bool, "reason": str})
        file = _shown_object(fields.get("file"), "input.file", {"state": str, "content": str})
        kept, overridden = fields.get("kept"), fields.get("overridden")
        if not isinstance(overridden, bool) or (kept is not None and not isinstance(kept, dict)):
            raise MalformedShadow("input.overridden must be a boolean and input.kept an object or null")
        setting = fields.get("conversationsSetting")
        if setting is not None and not isinstance(setting, str):
            raise MalformedShadow("input.conversationsSetting must be a string when it is sent")
        theirs = _shown_object(answer.get("policy"), "output.policy", {"fingerprint": str})
        policy, change, kept_after = policy_port.read_policy(
            administrator, overridden, code, file, cast("dict[str, object] | None", kept), setting
        )
        differs: list[str] = []
        if not _same_json({**policy, "fingerprint": UNDEFINED}, {**theirs, "fingerprint": UNDEFINED}):
            differs.append("policy")
        if policy["fingerprint"] != theirs.get("fingerprint"):
            differs.append("fingerprint")
        if not _same_json(change, answer.get("change")):
            differs.append("change")
        if not _same_json(kept_after, answer.get("kept")):
            differs.append("kept")
        return differs
    if kind == "decide":
        policy = _shown_policy(fields)
        configured = destination_of(fields.get("entry", UNDEFINED), fields.get("model", UNDEFINED))
        decision = policy_port.decide(policy, fields.get("purpose"), fields.get("instanceId"), configured)
        parts = (("destination", configured, "configured"), ("decision", decision, "decision"))
        return [part for part, ours, key in parts if not _same_json(ours, answer.get(key))]
    if kind == "speech":
        return _compare_speech(fields, answer)
    raise MalformedShadow("input.kind must be read, decide or speech")


def _shown_policy(fields: Mapping[str, object]) -> dict[str, object]:
    return _shown_object(fields.get("policy"), "input.policy", {"approvedInstances": list, "pinned": list})


def _compare_speech(fields: Mapping[str, object], answer: Mapping[str, object]) -> list[str]:
    """The parts of a recording's decision the port does not agree with: a hop's destination, a hop's decision or the
    one given, or the instance the audit row names."""
    policy = _shown_policy(fields)
    shown = fields.get("hops")
    hops = cast(list[object], shown) if isinstance(shown, list) else []
    if not hops or not all(isinstance(hop, dict) for hop in hops):
        raise MalformedShadow("input.hops must be a list of objects, one at least")
    asked = [cast(dict[str, object], hop) for hop in hops]
    configured = [destination_of(hop.get("entry", UNDEFINED)) for hop in asked]
    named = [(hop.get("instanceId"), one) for hop, one in zip(asked, configured, strict=True)]
    decisions, instance_id, decision = policy_port.authorize_speech(policy, named)
    answered = answer.get("hops")
    theirs = [
        cast(dict[str, object], hop) if isinstance(hop, dict) else {}
        for hop in (cast(list[object], answered) if isinstance(answered, list) else [])
    ]
    differs: list[str] = []
    if not _same_json(configured, [hop.get("configured") for hop in theirs]):
        differs.append("destination")
    ours = [decisions, decision]
    if not _same_json(ours, [[hop.get("decision") for hop in theirs], answer.get("decision")]):
        differs.append("decision")
    if not _same_json(instance_id, answer.get("instanceId", UNDEFINED)):
        differs.append("instance")
    return differs


def compare_analytics(asked: Mapping[str, object], *, zone_rules_match: bool = True) -> tuple[list[str], str | None]:
    """The parts of the server's planning, compiling or wording the port does not agree with (analytics/replay.py), or
    why it cannot know them."""
    try:
        return analytics_replay.compare(asked, zone_rules_match=zone_rules_match)
    except analytics_replay.Malformed as error:
        raise MalformedShadow(str(error)) from error


def compare_grants(asked: Mapping[str, object]) -> tuple[list[str], str | None]:
    """The parts of the server's decision, view, configuration hash or fingerprint the port does not agree with
    (agentplatform/replay.py), or "collation" when the server's collation is not here."""
    try:
        return grants_replay.compare(asked)
    except grants_replay.Malformed as error:
        raise MalformedShadow(str(error)) from error


def compare_answer(asked: Mapping[str, object]) -> list[str]:
    """The parts of the server's answer the port does not agree with, answering from the server's own calls."""
    request, output = asked.get("input"), asked.get("output")
    if not isinstance(request, dict) or not isinstance(output, dict):
        raise MalformedShadow("input and output must be objects")
    fields, theirs = cast(dict[str, object], request), cast(dict[str, object], output)
    question = fields.get("question")
    _strings(question, "input.question")
    documents = _documents(fields.get("documents"))
    flags = {name: fields.get(name) for name in ("individual", "hosted", "ranking", "cached")}
    if not all(isinstance(flag, bool) for flag in flags.values()):
        raise MalformedShadow("input.individual, hosted, ranking and cached must be booleans")
    calls = _answer_calls(fields.get("calls"))
    if "answer" not in theirs and theirs.get("error") != _INVALID_REPLY:
        raise MalformedShadow("output must hold the answer or the error")

    differs: set[str] = set()
    taken = 0

    def take(kind: str) -> dict[str, object]:
        nonlocal taken
        if taken >= len(calls) or calls[taken]["kind"] != kind:
            differs.add("calls")
            raise _Exhausted
        taken += 1
        return calls[taken - 1]

    def generate(prompt: str) -> object:
        call = take("generate")
        if prompt != call["prompt"]:
            differs.add("prompts")
        return call["reply"]

    def cached(passages: list[str]) -> object:
        call = take("cached")
        if passages_digest(passages) != call["passages"]:
            differs.add("rank")
        return call.get("output")

    def rank(queries: list[object], passages: list[str]) -> object:
        call = take("rank")
        if js_json_dumps(queries) != js_json_dumps(call["queries"]) or passages_digest(passages) != call["passages"]:
            differs.add("rank")
        return call.get("output")

    ranking = Ranking(rank, cached if flags["cached"] else None) if flags["ranking"] else None
    ours: str | None
    try:
        answer = answer_from_knowledge(
            cast(str, question),
            documents,
            generate,
            ranking,
            cast(bool, flags["individual"]),
            cast(bool, flags["hosted"]),
        )
        ours = js_json_dumps(answer)
    except InvalidAnswerReply:
        ours = _INVALID_REPLY
    except _Exhausted:
        ours = None
    if taken != len(calls):
        differs.add("calls")
    if ours != (js_json_dumps(theirs["answer"]) if "answer" in theirs else _INVALID_REPLY):
        differs.add("answer")
    return [part for part in ANSWER_PARTS if part in differs]


@dataclass
class ShadowEndpoint:
    """POST /internal/shadow/<library>: only the Node server can ask (its signed principal), and only it does."""

    counts: dict[str, dict[str, int]] = field(
        default_factory=lambda: {name: {"compared": 0, "differed": 0} for name in SHADOW_LIBRARIES}
    )
    # One router, as the server has one: it keeps the documents' index between questions. Replays run one at a time
    # off the event loop; the lock is taken without waiting, so a route that arrives during a replay is refused at once
    # rather than held (with its body) past the server's timeout and replayed out of turn.
    router: Router = field(default_factory=Router)
    _routing: threading.Lock = field(default_factory=threading.Lock)
    _chunking: threading.BoundedSemaphore = field(default_factory=lambda: threading.BoundedSemaphore(CHUNKING_AT_ONCE))
    _ranking: threading.BoundedSemaphore = field(default_factory=lambda: threading.BoundedSemaphore(RANKING_AT_ONCE))
    _cron: threading.BoundedSemaphore = field(default_factory=lambda: threading.BoundedSemaphore(CRON_AT_ONCE))
    _ticking: threading.BoundedSemaphore = field(default_factory=lambda: threading.BoundedSemaphore(TICK_AT_ONCE))
    _admitting: threading.BoundedSemaphore = field(default_factory=lambda: threading.BoundedSemaphore(ADMIT_AT_ONCE))
    # The server's tz and ICU versions: local-time schedules are compared only while they are ZONE_RULES.
    zone_rules: tuple[str | None, str | None] = ZONE_RULES
    _answering: threading.BoundedSemaphore = field(
        default_factory=lambda: threading.BoundedSemaphore(ANSWERING_AT_ONCE)
    )
    _deidentifying: threading.BoundedSemaphore = field(default_factory=lambda: threading.BoundedSemaphore(TEXT_AT_ONCE))
    _redacting: threading.BoundedSemaphore = field(default_factory=lambda: threading.BoundedSemaphore(TEXT_AT_ONCE))
    _analysing: threading.BoundedSemaphore = field(
        default_factory=lambda: threading.BoundedSemaphore(ANALYTICS_AT_ONCE)
    )
    _sql: threading.BoundedSemaphore = field(default_factory=lambda: threading.BoundedSemaphore(SQL_AT_ONCE))
    _sql_waiting: int = 0
    _granting: threading.BoundedSemaphore = field(default_factory=lambda: threading.BoundedSemaphore(GRANTS_AT_ONCE))
    _granting_large: threading.Lock = field(default_factory=threading.Lock)
    _policing: threading.BoundedSemaphore = field(default_factory=lambda: threading.BoundedSemaphore(POLICY_AT_ONCE))

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        request = Request(scope, receive)
        library = cast(str, request.path_params.get("library", ""))
        response = await self._answer(request, library)
        await response(scope, receive, send)

    async def _answer(self, request: Request, library: str) -> JsJSONResponse:
        if not _from_the_server(request):
            return JsJSONResponse({"error": "only the server compares in shadow"}, status_code=403)
        if request.method != "POST":
            return JsJSONResponse({"error": "method not allowed"}, status_code=405)
        if library not in SHADOW_LIBRARIES:
            return JsJSONResponse({"error": f"no shadow for {library}"}, status_code=404)
        body = await _body_within(
            request, _STRUCTURED_BODY_MAX if library in _STRUCTURED | _INLINE | _OWN_SLOTS else _BODY_MAX
        )
        if body is None:
            return JsJSONResponse({"error": "too large"}, status_code=413)
        if library in _STRUCTURED:
            held = {
                "route": self._routing, "chunk": self._chunking, "rank": self._ranking, "answer": self._answering,
                "analytics": self._analysing,
                "sql": self._sql,
                "grants": self._granting_large if len(body) > GRANTS_LARGE_BYTES else self._granting,
            }[library]  # fmt: skip
            if not await self._admitted(library, held):
                return JsJSONResponse({"error": "busy"}, status_code=503)
            try:
                return await self._structured(request, library, body)
            finally:
                held.release()
        fields = _object(body)
        if isinstance(fields, JsJSONResponse):
            return fields
        if library == "tick":
            return await self._tick_compared(request, fields)
        if library == "admit":
            return await self._admit_compared(request, fields)
        if library == "policy":
            return await self._policy_compared(request, fields)
        if library in _INLINE:
            if library == "schedule" and is_cron(fields):
                return await self._cron_compared(request, fields)
            try:
                if library == "schedule":
                    differs, skipped = compare_schedule(fields, zone_rules_match=self.zone_rules == ZONE_RULES)
                else:
                    differs, skipped = compare_due(fields)
            except MalformedShadow as error:
                return JsJSONResponse({"error": str(error)}, status_code=400)
            except Exception:  # a fault in the port is a difference, never a crash of the app
                differs, skipped = ["raised"], None
            return self._scheduled("schedule" if library == "schedule" else "due", differs, skipped)
        text, held_changed = fields.get("text"), fields.get("heldChanged")
        if not isinstance(text, str) or not isinstance(held_changed, bool) or "output" not in fields:
            return JsJSONResponse({"error": "text, heldChanged and output are required"}, status_code=400)
        # Off the event loop, in the library's own slots: de-identifying 256 KB takes about half a second, which on the
        # loop would hold every other request (and the server's liveness ping) behind it.
        held = self._deidentifying if library == "deidentify" else self._redacting
        if not held.acquire(blocking=False):
            return JsJSONResponse({"error": "busy"}, status_code=503)
        try:
            if await request.is_disconnected():  # the server stopped waiting: nothing would read the answer
                return JsJSONResponse({"error": "the server stopped waiting"}, status_code=503)
            differs = await run_in_threadpool(compare, library, text, held_changed, fields["output"])
        finally:
            held.release()
        return self._counted(library, differs)

    async def _admitted(self, library: str, held: threading.Lock | threading.BoundedSemaphore) -> bool:
        """A slot taken at once, or for `sql` within SQL_WAIT_S while fewer than SQL_WAITING wait. The wait polls on the
        event loop rather than blocking a thread, so a request cancelled while it waits never takes a slot."""
        if held.acquire(blocking=False):
            return True
        if library != "sql" or self._sql_waiting >= SQL_WAITING:
            return False
        self._sql_waiting += 1
        try:
            deadline = time.monotonic() + SQL_WAIT_S
            while time.monotonic() < deadline:
                await asyncio.sleep(_SLOT_POLL_S)
                if held.acquire(blocking=False):
                    return True
            return False
        finally:
            self._sql_waiting -= 1

    async def _structured(self, request: Request, library: str, body: bytes) -> JsJSONResponse:
        """One route replay (the routing lock held), or chunk, rank or answer comparison (a slot held), off the event
        loop."""
        fields = _object(body)
        if isinstance(fields, JsJSONResponse):
            return fields
        if await request.is_disconnected():  # the server stopped waiting: nothing would read the answer
            return JsJSONResponse({"error": "the server stopped waiting"}, status_code=503)
        if library in ("analytics", "grants"):
            try:
                differs, skipped = await run_in_threadpool(
                    self._analytics_one if library == "analytics" else self._grants_one, fields
                )
            except MalformedShadow as error:
                return JsJSONResponse({"error": str(error)}, status_code=400)
            return self._scheduled(library, differs, skipped)
        try:
            compare_one = {
                "route": self._replay, "chunk": self._chunk, "rank": self._rank, "answer": self._answer_one,
                "sql": self._sql_one,
            }[library]  # fmt: skip
            differs = await run_in_threadpool(compare_one, fields)
        except MalformedShadow as error:
            return JsJSONResponse({"error": str(error)}, status_code=400)
        return self._counted(library, differs)

    async def _cron_compared(self, request: Request, fields: Mapping[str, object]) -> JsJSONResponse:
        """One cron comparison (a slot held), off the event loop."""
        if not self._cron.acquire(blocking=False):
            return JsJSONResponse({"error": "busy"}, status_code=503)
        try:
            if await request.is_disconnected():  # the server stopped waiting: nothing would read the answer
                return JsJSONResponse({"error": "the server stopped waiting"}, status_code=503)
            try:
                differs, skipped = await run_in_threadpool(self._cron_one, fields)
            except MalformedShadow as error:
                return JsJSONResponse({"error": str(error)}, status_code=400)
            return self._scheduled("schedule", differs, skipped)
        finally:
            self._cron.release()

    async def _tick_compared(self, request: Request, fields: Mapping[str, object]) -> JsJSONResponse:
        """One tick comparison (a slot held), off the event loop."""
        if not self._ticking.acquire(blocking=False):
            return JsJSONResponse({"error": "busy"}, status_code=503)
        try:
            if await request.is_disconnected():  # the server stopped waiting: nothing would read the answer
                return JsJSONResponse({"error": "the server stopped waiting"}, status_code=503)
            try:
                differs, skipped = await run_in_threadpool(self._tick_one, fields)
            except MalformedShadow as error:
                return JsJSONResponse({"error": str(error)}, status_code=400)
            return self._scheduled("tick", differs, skipped)
        finally:
            self._ticking.release()

    async def _admit_compared(self, request: Request, fields: Mapping[str, object]) -> JsJSONResponse:
        if not self._admitting.acquire(blocking=False):
            return JsJSONResponse({"error": "busy"}, status_code=503)
        try:
            if await request.is_disconnected():  # the server stopped waiting: nothing would read the answer
                return JsJSONResponse({"error": "the server stopped waiting"}, status_code=503)
            try:
                differs, skipped = await run_in_threadpool(self._admit_one, fields)
            except MalformedShadow as error:
                return JsJSONResponse({"error": str(error)}, status_code=400)
            return self._scheduled("admit", differs, skipped)
        finally:
            self._admitting.release()

    @staticmethod
    def _admit_one(fields: Mapping[str, object]) -> tuple[list[str], str | None]:
        try:
            return compare_admit(fields)
        except MalformedShadow:
            raise
        except Exception:  # a fault in the port is a difference, never a crash of the app
            return ["raised"], None

    async def _policy_compared(self, request: Request, fields: Mapping[str, object]) -> JsJSONResponse:
        if not self._policing.acquire(blocking=False):
            return JsJSONResponse({"error": "busy"}, status_code=503)
        try:
            if await request.is_disconnected():
                return JsJSONResponse({"error": "the server stopped waiting"}, status_code=503)
            try:
                differs = await run_in_threadpool(self._policy_one, fields)
            except MalformedShadow as error:
                return JsJSONResponse({"error": str(error)}, status_code=400)
            return self._counted("policy", differs)
        finally:
            self._policing.release()

    @staticmethod
    def _policy_one(fields: Mapping[str, object]) -> list[str]:
        try:
            return compare_policy(fields)
        except MalformedShadow:
            raise
        except Exception:  # a fault in the port is a difference, never a crash of the app
            return ["raised"]

    def _tick_one(self, fields: Mapping[str, object]) -> tuple[list[str], str | None]:
        try:
            return compare_tick(fields, zone_rules_match=self.zone_rules == ZONE_RULES)
        except MalformedShadow:
            raise
        except Exception:  # a fault in the port is a difference, never a crash of the app
            return ["raised"], None

    def _cron_one(self, fields: Mapping[str, object]) -> tuple[list[str], str | None]:
        try:
            return compare_schedule(fields, zone_rules_match=self.zone_rules == ZONE_RULES)
        except MalformedShadow:
            raise
        except Exception:  # a fault in the port is a difference, never a crash of the app
            return ["raised"], None

    def _scheduled(self, library: str, differs: list[str], skipped: str | None) -> JsJSONResponse:
        if skipped is not None:  # not known here: the server counts it skipped, and so it is not compared
            return JsJSONResponse({"match": True, "differs": [], "skipped": skipped})
        return self._counted(library, differs)

    def _counted(self, library: str, differs: list[str]) -> JsJSONResponse:
        tally = self.counts[library]
        tally["compared"] += 1
        if differs:
            tally["differed"] += 1
        return JsJSONResponse({"match": not differs, "differs": differs})

    def _replay(self, fields: Mapping[str, object]) -> list[str]:
        try:
            return compare_route(self.router, fields)
        except MalformedShadow:
            raise
        except Exception:  # a fault in the port is a difference, never a crash of the app
            return ["raised"]

    @staticmethod
    def _rank(fields: Mapping[str, object]) -> list[str]:
        try:
            return compare_rank(fields)
        except MalformedShadow:
            raise
        except Exception:  # a fault in the port is a difference, never a crash of the app
            return ["raised"]

    @staticmethod
    def _answer_one(fields: Mapping[str, object]) -> list[str]:
        try:
            return compare_answer(fields)
        except MalformedShadow:
            raise
        except Exception:  # a fault in the port is a difference, never a crash of the app
            return ["raised"]

    def _analytics_one(self, fields: Mapping[str, object]) -> tuple[list[str], str | None]:
        try:
            return compare_analytics(fields, zone_rules_match=self.zone_rules == ZONE_RULES)
        except MalformedShadow:
            raise
        except Exception:  # a fault in the port is a difference, never a crash of the app
            return ["raised"], None

    @staticmethod
    def _sql_one(fields: Mapping[str, object]) -> list[str]:
        try:
            return compare_sql(fields)
        except MalformedShadow:
            raise
        except Exception:  # a fault in the port is a difference, never a crash of the app
            return ["raised"]

    @staticmethod
    def _grants_one(fields: Mapping[str, object]) -> tuple[list[str], str | None]:
        try:
            return compare_grants(fields)
        except MalformedShadow:
            raise
        except Exception:  # a fault in the port is a difference, never a crash of the app
            return ["raised"], None

    @staticmethod
    def _chunk(fields: Mapping[str, object]) -> list[str]:
        try:
            return compare_chunk(fields)
        except MalformedShadow:
            raise
        except Exception:  # a fault in the port is a difference, never a crash of the app
            return ["raised"]


def _from_the_server(request: Request) -> bool:
    return is_server_call(getattr(request.state, "principal", None))


async def _body_within(request: Request, limit: int) -> bytes | None:
    """The body, read only until it passes `limit` bytes (then None)."""
    chunks: list[bytes] = []
    size = 0
    async for part in request.stream():
        size += len(part)
        if size > limit:
            return None
        chunks.append(part)
    return b"".join(chunks)


def _object(body: bytes) -> dict[str, object] | JsJSONResponse:
    """The body as a JSON object, or the 400 to answer."""
    try:
        asked = js_json_loads(body.decode("utf-8", "replace"))
    except JsonSyntaxError:
        return JsJSONResponse({"error": "expected JSON"}, status_code=400)
    if not isinstance(asked, dict):
        return JsJSONResponse({"error": "expected an object"}, status_code=400)
    return cast(dict[str, object], asked)
