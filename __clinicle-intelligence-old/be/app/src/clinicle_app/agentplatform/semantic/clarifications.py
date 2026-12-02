"""semantic/clarifications.ts: questions the system needs a person to answer, and the answers as they were given.

The registry and the interpreter are taken as protocols (registry.py and interpret.py answer them). Nothing is
awaited inside a transaction, and an answer is judged against the request as it was read before the interpreter was
awaited, as in the TypeScript.
"""

from __future__ import annotations

import hashlib
import uuid
from collections.abc import Awaitable, Callable
from typing import Final, Protocol, cast

from ...analytics import zod
from ...core.jscase import to_lower
from ...core.jscompat import UNDEFINED, js_join, js_json_dumps, js_json_loads, js_slice, js_trim, js_truthy, js_utf8
from ..values import Json, nullish, prop
from .roles import SemanticRoles
from .schemas import ANSWER, problems
from .store import Audit, PlatformError, PlatformStore, Row, now_ms, principal_label

AMBIGUITY_TYPES: Final = (
    "unknown_term", "coded_values", "metric_definition", "denominator", "event_definition", "time_basis",
    "deduplication", "missing_source", "conflict", "relationship", "calculation_rule",
)  # fmt: skip
_ACTIVE: Final = ("open", "answered", "pending_approval", "conflict")
_ACTIVE_MARKS: Final = ", ".join("?" for _ in _ACTIVE)
SKIP_DAYS: Final = 30
"""How long "I don't know" or "skip for now" keeps a question from being asked again."""
OPEN_DAYS: Final = 90
_UNREADABLE: Final = "This question is about a connection that can no longer be read."


class Registry(Protocol):
    def get(self, definition_id: str) -> Json: ...
    def propose(self, kind: str, body: Json, actor: Json, options: Json) -> Json: ...
    def decide(self, definition_id: str, version: Json, approve: bool, actor: Json, comment: str) -> Json: ...


class Interpreter(Protocol):
    async def read(self, request: Json, given: Json, context: Json) -> Json: ...


CheckTransition = Callable[[str, str, Json, Json, str], Awaitable[Json]]


def _hex(text: str) -> str:
    return hashlib.sha256(js_utf8(text)).hexdigest()


def _loads(text: str) -> Json:
    return js_json_loads(text)


def _answer_view(row: Row) -> Json:
    return {
        "id": row["id"], "requestId": row["request_id"], "kind": row["kind"], "text": row["answer_text"],
        "input": _loads(row["input_json"]), "actor": row["actor"], "actorRole": row["actor_role"],
        "extracted": _loads(row["extracted_json"]), "validation": _loads(row["validation_json"]),
        "status": row["status"], "createdAt": row["created_at"],
    }  # fmt: skip


def _key_of(given: Json) -> str:
    context = prop(given, "context")
    parts = [
        given["ambiguityType"], to_lower(js_trim(given["subject"])), nullish(prop(context, "connectorId"), ""),
        to_lower(nullish(prop(context, "object"), "")), to_lower(nullish(prop(context, "column"), "")),
    ]  # fmt: skip
    return _hex(js_join(parts, "|"))[:32]


class Clarifications:
    def __init__(
        self,
        platform: PlatformStore,
        audit: Audit,
        roles: SemanticRoles,
        registry: Registry,
        interpreter: Interpreter,
        context: Callable[[Json, Json], Json],
        held: Callable[[str], str],
        check_transition: CheckTransition | None = None,
        evidence_for: Callable[[str, Json], list[Json]] | None = None,
        changed: Callable[[Json], None] | None = None,
        now: Callable[[], int] = now_ms,
        new_uuid: Callable[[], object] = uuid.uuid4,
    ) -> None:
        """`context`: what an answer may be about (None: the connection cannot be read). `held`: the Node server's
        scrub of held secrets. `check_transition` checks a transition rule against the data before it is proposed.
        `changed` is called when a request's state changes."""
        self._platform, self._audit, self._roles, self._registry = platform, audit, roles, registry
        self._interpreter, self._context, self._held = interpreter, context, held
        self._check_transition, self._evidence_for, self._changed = check_transition, evidence_for, changed
        self._now, self._uuid, self._ws = now, new_uuid, platform.workspace_id

    def _answers_of(self, request_id: str) -> list[Json]:
        rows = self._platform.all(
            "SELECT * FROM clarification_answers WHERE workspace_id = ? AND request_id = ? ORDER BY created_at, rowid",
            self._ws, request_id,
        )  # fmt: skip
        return [_answer_view(row) for row in rows]

    def _view(self, row: Row) -> Json:
        return {
            "id": row["id"], "subject": row["subject"], "conceptKey": row["concept_key"],
            "ambiguityType": row["ambiguity_type"], "question": row["question"], "why": row["why"],
            "options": _loads(row["options_json"]), "context": _loads(row["context_json"]), "status": row["status"],
            "runId": row["run_id"], "assignedTo": row["assigned_to"], "timesAsked": row["times_asked"],
            "createdBy": row["created_by"], "createdAt": row["created_at"], "updatedAt": row["updated_at"],
            "expiresAt": row["expires_at"], "answers": self._answers_of(row["id"]),
            "definitionIds": _loads(row["definition_ids_json"]),
        }  # fmt: skip

    def _row(self, request_id: str) -> Row | None:
        return self._platform.get(
            "SELECT * FROM clarification_requests WHERE workspace_id = ? AND id = ?", self._ws, request_id
        )

    def _required(self, request_id: str) -> Row:
        row = self._row(request_id)
        if row is None:
            raise PlatformError(404, "No such question.")
        return row

    def _set_status(
        self,
        request_id: str,
        status: str,
        *,
        expires_at: Json = UNDEFINED,
        assigned_to: Json = UNDEFINED,
        definition_ids: list[Json] | None = None,
    ) -> None:
        sql = "UPDATE clarification_requests SET status = ?, updated_at = ?"
        params: list[object] = [status, self._now()]
        if expires_at is not UNDEFINED:
            sql += ", expires_at = ?"
            params.append(expires_at)
        if assigned_to is not UNDEFINED:
            sql += ", assigned_to = ?"
            params.append(assigned_to)
        if definition_ids is not None:
            sql += ", definition_ids_json = ?"
            params.append(js_json_dumps(definition_ids))
        self._platform.run(sql + " WHERE workspace_id = ? AND id = ?", *params, self._ws, request_id)

    def _announce(self, request_id: str) -> None:
        row = self._row(request_id)
        if row is not None and self._changed is not None:
            self._changed(self._view(row))

    def _definitions(self, ids: list[Json]) -> list[Json]:
        found = (nullish(self._registry.get(definition_id), None) for definition_id in ids)
        return [definition for definition in found if definition is not None]

    def _follow(self, request_id: str) -> None:
        """A request follows the definitions proposed from its answer: all approved settles it; one rejected reopens
        it."""
        row = self._row(request_id)
        if row is None or row["status"] != "pending_approval":
            return
        ids = cast(list[Json], _loads(row["definition_ids_json"]))
        states = [nullish(prop(self._registry.get(one), "status"), "rejected") for one in ids]
        if any(status in ("rejected", "deprecated") for status in states):
            self._set_status(request_id, "open")
        elif states and all(status in ("approved", "blocked", "superseded") for status in states):
            self._set_status(request_id, "resolved", expires_at=None)
        else:
            return
        self._announce(request_id)

    def _propose_from(self, request: Json, answer_id: str, reading: Json, actor: Json, extra: list[Json]) -> list[Json]:
        """Proposes what was read from an accepted answer, each definition with the question and the answer as its
        evidence."""
        said: list[Json] = [
            {"kind": "clarification", "id": request["id"], "note": js_slice(request["question"], 0, 200)},
            {"kind": "answer", "id": answer_id, "note": f"by {principal_label(actor)}"},
        ]
        context = request["context"]
        definitions: list[Json] = []
        for draft in reading["drafts"]:
            # Each definition also points at the structure and the profile of the view it is about.
            body = draft["body"]
            connector_id = nullish(prop(body, "connectorId"), prop(context, "connectorId"))
            source: list[Json] = []
            if js_truthy(connector_id) and self._evidence_for is not None:
                about = nullish(prop(prop(body, "metric"), "object"),
                                nullish(prop(body, "object"), prop(context, "object")))  # fmt: skip
                source = nullish(self._evidence_for(connector_id, about), [])
            kind = draft["kind"]
            definitions.append(self._registry.propose(kind, body, actor, {
                "evidence": [*said, *([] if kind == "concept" else source), *(extra if kind == "metric" else [])],
                "sourceRef": answer_id, "submit": True,
            }))  # fmt: skip
        return definitions

    def get(self, request_id: str) -> Json:
        row = self._row(request_id)
        return None if row is None else self._view(row)

    def list(self, wanted: Json = None) -> list[Json]:
        wanted = wanted or {}
        status, run_id = prop(wanted, "status"), prop(wanted, "runId")
        if status is UNDEFINED:
            statuses: list[Json] = []
        else:
            statuses = cast(list[Json], status) if isinstance(status, list) else [status]
        sql = "SELECT * FROM clarification_requests WHERE workspace_id = ?"
        params: list[object] = [self._ws, *statuses]
        if statuses:
            sql += f" AND status IN ({', '.join('?' for _ in statuses)})"
        if js_truthy(run_id):
            sql += " AND run_id = ?"
            params.append(run_id)
        params.append(min(nullish(prop(wanted, "limit"), 200), 500))
        rows = self._platform.all(sql + " ORDER BY updated_at DESC, rowid DESC LIMIT ?", *params)
        return [self._view(row) for row in rows]

    def set_aside(self, given: Json) -> bool:
        """Whether this question was set aside ("not known", "skip for now") and is not due to be asked again yet."""
        return self._platform.get(
            "SELECT id FROM clarification_requests WHERE workspace_id = ? AND dedupe_key = ? AND status = 'skipped' "
            "AND expires_at > ? LIMIT 1",
            self._ws, _key_of(given), self._now(),
        ) is not None  # fmt: skip

    def open(self, given: Json, actor: Json) -> Json:
        """Asks a question, once. The same question about the same thing while one is still open is that question: it
        is returned, counted, and given the newest example of how the word was used. Asking writes no definition."""
        if prop(given, "ambiguityType") not in AMBIGUITY_TYPES:
            raise PlatformError(400, "Unknown kind of question.")
        dedupe = _key_of(given)
        # The subject is shown to the model and an asked question becomes an example: masked before they are cut.
        subject = js_slice(self._held(given["subject"]), 0, 300)
        asked_text = prop(given, "askedQuestion")
        asked = js_slice(self._held(asked_text), 0, 300) if js_truthy(asked_text) else None
        label = actor if isinstance(actor, str) else principal_label(actor)
        given_context: dict[str, Json] = nullish(prop(given, "context"), {})
        with self._platform.transaction():
            existing = self._platform.get(
                "SELECT * FROM clarification_requests WHERE workspace_id = ? AND dedupe_key = ? "  # noqa: S608
                f"AND status IN ({_ACTIVE_MARKS})",  # only question marks are interpolated
                self._ws, dedupe, *_ACTIVE,
            )  # fmt: skip
            if existing is not None:
                context = cast(dict[str, Json], _loads(existing["context_json"]))
                before = prop(context, "askedQuestions")
                if js_truthy(asked):
                    before = list(dict.fromkeys([*cast(list[str], nullish(before, [])), cast(str, asked)]))[-5:]
                if js_truthy(before):
                    context = {**context, "askedQuestions": before}
                self._platform.run(
                    "UPDATE clarification_requests SET times_asked = times_asked + 1, context_json = ?, "
                    "run_id = COALESCE(run_id, ?), updated_at = ? WHERE workspace_id = ? AND id = ?",
                    js_json_dumps(context), nullish(prop(given, "runId"), None), self._now(), self._ws, existing["id"],
                )  # fmt: skip
                request_id, created = cast(str, existing["id"]), False
            else:
                request_id, created = f"clr_{self._uuid()}", True
                context = {**given_context, **({"askedQuestions": [asked]} if js_truthy(asked) else {})}
                self._platform.run(
                    "INSERT INTO clarification_requests (id, workspace_id, dedupe_key, subject, concept_key, "
                    "ambiguity_type, question, why, options_json, context_json, status, run_id, created_by, "
                    "created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)",
                    request_id, self._ws, dedupe, subject, nullish(prop(given, "conceptKey"), None),
                    given["ambiguityType"], js_slice(given["question"], 0, 600), js_slice(given["why"], 0, 400),
                    js_json_dumps(nullish(prop(given, "options"), [])[:12]), js_json_dumps(context),
                    nullish(prop(given, "runId"), None), label, self._now(), self._now(),
                    self._now() + OPEN_DAYS * 86_400_000,
                )  # fmt: skip
        if created:
            self._audit.record({
                "actor": actor, "action": "semantic.clarification.open", "targetKind": "clarification",
                "targetId": request_id, "outcome": "allowed",
                "detail": {"type": given["ambiguityType"], "subject": js_slice(subject, 0, 80),
                           "run": nullish(prop(given, "runId"), None)},
            })  # fmt: skip
        return {"request": self._view(self._required(request_id)), "created": created}

    async def answer(self, request_id: str, given_input: object, actor: Json) -> Json:
        """A person's answer. It is kept as given, read into definitions where it states one, and those are sent for
        approval; nothing becomes knowledge here. The same answer again is the answer already recorded; a different one
        while an earlier one awaits approval is recorded as conflicting; "I don't know" and "skip" set the question
        aside; "ask a data owner" leaves it open."""
        role = self._roles.require(actor, "answer", {"kind": "clarification", "id": request_id})
        parsed = zod.safe_parse(ANSWER, given_input)
        if parsed.issues:
            raise PlatformError(400, "The answer is not in the expected shape.", problems(parsed))
        given = cast(dict[str, Json], parsed.value)
        request = self._view(self._required(request_id))
        content = {name: value for name, value in given.items() if name != "idempotencyKey"}
        digest = _hex(cast(str, js_json_dumps(content)))
        label = principal_label(actor)
        key = nullish(prop(given, "idempotencyKey"), f"{label}:{digest[:40]}")
        # The same key, or the same words from anyone while that answer still stands: it is that answer, not a new one.
        earlier = self._platform.get(
            "SELECT * FROM clarification_answers WHERE workspace_id = ? AND request_id = ? AND "
            "(idempotency_key = ? OR (content_hash = ? AND status = 'accepted')) ORDER BY created_at LIMIT 1",
            self._ws, request_id, key, digest,
        )  # fmt: skip
        if earlier is not None:
            return {"request": request, "answer": _answer_view(earlier),
                    "definitions": self._definitions(request["definitionIds"]), "duplicate": True}  # fmt: skip
        if request["status"] not in ("open", "answered", "conflict", "pending_approval"):
            raise PlatformError(
                409,
                f"This question is already {request['status']}. To change what was decided, propose a correction to "
                "the definition.",
            )
        kind = given["kind"]
        text: str = nullish(prop(given, "text"), "")

        def save(status: str, extracted: list[Json], validation: Json) -> Json:
            answer_id = f"ans_{self._uuid()}"
            self._platform.run(
                "INSERT INTO clarification_answers (id, workspace_id, request_id, kind, answer_text, input_json, "
                "content_hash, idempotency_key, actor, actor_role, extracted_json, validation_json, status, "
                "created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                answer_id, self._ws, request_id, kind, text, js_json_dumps(content), digest, key, label, role,
                js_json_dumps(extracted), js_json_dumps(validation), status, self._now(),
            )  # fmt: skip
            row = self._platform.get(
                "SELECT * FROM clarification_answers WHERE workspace_id = ? AND id = ?", self._ws, answer_id
            )
            return _answer_view(cast(Row, row))

        def done(answer: Json, definitions: list[Json] | None = None) -> Json:
            definitions = definitions or []
            self._audit.record({
                "actor": actor, "action": "semantic.clarification.answer", "targetKind": "clarification",
                "targetId": request_id, "outcome": "allowed",
                "detail": {"answer": answer["id"], "kind": kind, "status": answer["status"],
                           "validation": answer["validation"]["status"],
                           "definitions": [definition["id"] for definition in definitions]},
            })  # fmt: skip
            self._announce(request_id)
            return {"request": self._view(self._required(request_id)), "answer": answer, "definitions": definitions,
                    "duplicate": False}  # fmt: skip

        if kind in ("unknown", "skip"):
            answer = save("accepted", [], {"status": "valid", "issues": []})
            if request["status"] in ("open", "answered"):
                self._set_status(request_id, "skipped", expires_at=self._now() + SKIP_DAYS * 86_400_000)
            return done(answer)
        if kind == "ask_owner":
            answer = save("accepted", [], {"status": "valid", "issues": []})
            handed_to = js_slice(self._held(text) or "a data owner", 0, 200)
            self._set_status(request_id, request["status"], assigned_to=handed_to)
            return done(answer)

        # An earlier answer from someone else is still waiting for a decision: this one differs, so neither is acted on
        # further until a reviewer picks. (The same person answering again is revising their own answer.)
        standing = [
            one for one in request["answers"]
            if one["status"] == "accepted" and one["kind"] in ("definition", "option")
            and one["validation"]["status"] == "valid"
        ]  # fmt: skip
        rival = next((one for one in standing if one["actor"] != label), None)
        if rival is not None and request["status"] in ("pending_approval", "conflict"):
            issue = f"{rival['actor']} already answered this differently. A reviewer must choose which answer stands."
            answer = save("conflicting", [], {"status": "conflict", "issues": [issue]})
            self._set_status(request_id, "conflict")
            self._audit.record({
                "actor": actor, "action": "semantic.clarification.conflict", "targetKind": "clarification",
                "targetId": request_id, "outcome": "allowed", "detail": {"answer": answer["id"], "rival": rival["id"]},
            })  # fmt: skip
            return done(answer)

        context = self._context(request, actor)
        if not js_truthy(context):
            raise PlatformError(409, _UNREADABLE)
        # What an earlier, incomplete answer already said still counts: the follow-up only has to add what was missing.
        partial = prop(request["context"], "partial")
        # An answer that says everything by itself replaces the incomplete one before it; only one that does not is read
        # together with it.
        merged: dict[str, Json] = content
        reading = await self._interpreter.read(request, content, context)
        if js_truthy(partial) and reading["status"] != "valid":
            words = [part for part in (prop(partial, "text"), text) if js_truthy(part)]
            merged = {**partial, **content, "text": js_slice(self._held(js_join(words, " ")), 0, 4000)}
            before, after = prop(partial, "metric"), prop(content, "metric")
            if js_truthy(before) or js_truthy(after):
                merged["metric"] = {**(before if js_truthy(before) else {}), **(after if js_truthy(after) else {})}
            reading = await self._interpreter.read(request, merged, context)
        extra: list[Json] = []
        transition = prop(reading, "transition")
        if reading["status"] == "valid" and js_truthy(transition) and self._check_transition is not None:
            checked = await self._check_transition(
                context["connectorId"], transition["object"], transition["rule"], actor,
                nullish(prop(merged, "text"), ""),
            )  # fmt: skip
            if js_truthy(prop(checked, "evidence")):
                extra.append(checked["evidence"])
            reading["issues"].extend(checked["issues"])
            if js_truthy(prop(checked, "followUp")):
                reading["status"] = "incomplete"
                reading["followUp"] = checked["followUp"]
        extracted = [
            {"kind": draft["kind"], "summary": js_slice(draft["summary"], 0, 400)} for draft in reading["drafts"]
        ]
        if reading["status"] != "valid":
            follow_up = prop(reading, "followUp")
            validation = {"status": reading["status"], "issues": reading["issues"],
                          **({"followUp": follow_up} if js_truthy(follow_up) else {})}  # fmt: skip
            answer = save("accepted", extracted, validation)
            if reading["status"] == "incomplete":
                self._platform.run(
                    "UPDATE clarification_requests SET context_json = ?, updated_at = ? "
                    "WHERE workspace_id = ? AND id = ?",
                    js_json_dumps({**request["context"], "partial": merged, "followUp": follow_up}), self._now(),
                    self._ws, request_id,
                )  # fmt: skip
            return done(answer)
        with self._platform.transaction():
            for mine in (one for one in standing if one["actor"] == label):
                self._platform.run(
                    "UPDATE clarification_answers SET status = 'superseded' WHERE workspace_id = ? AND id = ?",
                    self._ws, mine["id"],
                )  # fmt: skip
            answer = save("accepted", extracted, {"status": "valid", "issues": reading["issues"]})
            definitions = self._propose_from(request, answer["id"], reading, actor, extra)
            kept = {name: value for name, value in request["context"].items() if name not in ("partial", "followUp")}
            self._platform.run(
                "UPDATE clarification_requests SET context_json = ? WHERE workspace_id = ? AND id = ?",
                js_json_dumps(kept), self._ws, request_id,
            )  # fmt: skip
            proposed = [definition["id"] for definition in definitions]
            self._set_status(request_id, "pending_approval", definition_ids=proposed, expires_at=None)
        self._follow(request_id)
        return done(answer, definitions)

    async def resolve_conflict(self, request_id: str, answer_id: str, actor: Json) -> Json:
        """A reviewer settles a conflict by choosing the answer that stands; the others are kept as they were given."""
        self._roles.require(actor, "approve", {"kind": "clarification", "id": request_id})
        request = self.get(request_id)
        chosen = None if request is None else next((one for one in request["answers"] if one["id"] == answer_id), None)
        if request is None or chosen is None:
            raise PlatformError(404, "No such answer to this question.")
        if request["status"] != "conflict":
            raise PlatformError(409, "This question has no conflict to settle.")
        context = self._context(request, actor)
        if not js_truthy(context):
            raise PlatformError(409, _UNREADABLE)
        reading = await self._interpreter.read(request, chosen["input"], context)
        if reading["status"] != "valid":
            why = nullish(prop(reading, "followUp"), js_join(reading["issues"], " "))
            raise PlatformError(422, f"That answer cannot be acted on: {why}")
        label = principal_label(actor)
        with self._platform.transaction():
            for other in request["answers"]:
                if other["id"] != answer_id and other["status"] != "superseded":
                    self._platform.run(
                        "UPDATE clarification_answers SET status = 'superseded' WHERE workspace_id = ? AND id = ?",
                        self._ws, other["id"],
                    )  # fmt: skip
            self._platform.run(
                "UPDATE clarification_answers SET status = 'accepted' WHERE workspace_id = ? AND id = ?",
                self._ws, answer_id,
            )  # fmt: skip
            # What the other answers proposed is withdrawn, so only the chosen reading awaits approval.
            for definition_id in request["definitionIds"]:
                definition = nullish(self._registry.get(definition_id), None)
                if definition is not None and definition["status"] in ("proposed", "pending_approval"):
                    self._platform.run(
                        "UPDATE semantic_definitions SET status = 'rejected', decided_by = ?, decided_at = ? "
                        "WHERE workspace_id = ? AND id = ? AND version = ?",
                        label, self._now(), self._ws, definition["id"], definition["version"],
                    )  # fmt: skip
            definitions = [
                self._registry.propose(draft["kind"], draft["body"], actor, {
                    "evidence": [
                        {"kind": "clarification", "id": request_id, "note": js_slice(request["question"], 0, 200)},
                        {"kind": "answer", "id": answer_id, "note": f"by {chosen['actor']}, chosen by {label}"},
                    ],
                    "sourceRef": answer_id, "submit": True,
                })
                for draft in reading["drafts"]
            ]  # fmt: skip
            self._set_status(request_id, "pending_approval",
                             definition_ids=[definition["id"] for definition in definitions])  # fmt: skip
        self._audit.record({
            "actor": actor, "action": "semantic.clarification.resolve_conflict", "targetKind": "clarification",
            "targetId": request_id, "outcome": "allowed", "detail": {"answer": answer_id},
        })  # fmt: skip
        self._announce(request_id)
        return self._view(self._required(request_id))

    def decide(self, request_id: str, approve: bool, actor: Json, comment: str = "") -> Json:
        """An approver's decision on everything proposed from a question's answer: one approval record per
        definition."""
        self._roles.require(actor, "approve", {"kind": "clarification", "id": request_id})
        row = self._required(request_id)
        ids = cast(list[Json], _loads(row["definition_ids_json"]))
        if row["status"] == "resolved" and approve:
            return {"request": self._view(row), "definitions": self._definitions(ids)}
        if row["status"] != "pending_approval":
            disagree = row["status"] == "conflict"
            raise PlatformError(409, "Two answers disagree. Choose which one stands first." if disagree
                                else "Nothing proposed from this question is waiting for a decision.")  # fmt: skip
        # Concepts first: a calculation is approved only once the word it calculates is.
        order = sorted(self._definitions(ids), key=lambda definition: definition["kind"] != "concept")
        with self._platform.transaction():
            definitions = [
                self._registry.decide(definition["id"], definition["version"], approve, actor, comment)
                if definition["status"] in ("proposed", "pending_approval") else definition
                for definition in order
            ]  # fmt: skip
        self._follow(request_id)
        return {"request": self._view(self._required(request_id)), "definitions": definitions}

    def cancel(self, request_id: str, actor: Json) -> Json:
        self._roles.require(actor, "answer", {"kind": "clarification", "id": request_id})
        row = self._required(request_id)
        if row["status"] in _ACTIVE and row["status"] != "pending_approval":
            self._set_status(request_id, "cancelled")
            self._audit.record({
                "actor": actor, "action": "semantic.clarification.cancel", "targetKind": "clarification",
                "targetId": request_id, "outcome": "allowed",
            })  # fmt: skip
            self._announce(request_id)
        return self._view(self._required(request_id))

    def definition_changed(self, definition_id: str) -> None:
        """Called when a definition changes state."""
        rows = self._platform.all(
            "SELECT id FROM clarification_requests WHERE workspace_id = ? AND status = 'pending_approval' "
            "AND definition_ids_json LIKE ?",
            self._ws, f'%"{definition_id}"%',
        )  # fmt: skip
        for row in rows:
            self._follow(row["id"])

    def sweep(self) -> int:
        """Closes open questions past their date."""
        expired = self._platform.all(
            "SELECT id FROM clarification_requests WHERE workspace_id = ? AND status = 'open' "
            "AND expires_at IS NOT NULL AND expires_at < ?",
            self._ws, self._now(),
        )  # fmt: skip
        for row in expired:
            self._set_status(row["id"], "expired")
            self._announce(row["id"])
        return len(expired)

    def counts(self) -> int:
        row = self._platform.get(
            "SELECT COUNT(*) AS n FROM clarification_requests WHERE workspace_id = ? "
            "AND status IN ('open', 'answered', 'conflict')",
            self._ws,
        )  # fmt: skip
        return int(nullish(prop(row, "n"), 0))
