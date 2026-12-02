"""The deliberate bugs test_semantic_parity.py puts into a copy of the semantic package, one at a time (`zod.py` edits
go into a copy of the shared zod port that only the copy uses); each must make some case of the corpus differ from
Node's own answer. Each bug is (file, text, replacement), and each text must occur exactly once in its file, so a bug
that no longer applies fails loudly instead of passing."""

# ruff: noqa: E501  (each bug is one line: the exact text and its replacement)

from __future__ import annotations

from typing import Final

_STORE: Final = "store.py"
_RUNS: Final = "runs.py"
_ROLES: Final = "roles.py"
_SCHEMAS: Final = "schemas.py"
_CLR: Final = "clarifications.py"
_READY: Final = "readiness.py"
_AMBIGUITY: Final = "ambiguity.py"
_ZOD: Final = "zod.py"

_BUGS: Final[tuple[tuple[str, str, str, str], ...]] = (
    ("lone surrogates bound as they are", _STORE, 'js_utf8(value).decode("utf-8") if isinstance(value, str)', 'value if isinstance(value, str)'),
    ("a failed transaction committed", _STORE, 'self._db.execute("ROLLBACK")', 'self._db.execute("COMMIT")'),
    ("an empty e-mail read as none", _STORE, 'return cast(str, nullish(prop(principal, "email"), prop(principal, "id")))', 'return cast(str, prop(principal, "email") or prop(principal, "id"))'),
    ("run list capped at 500", _RUNS, 'nullish(prop(wanted, "limit"), 50), 200)', 'nullish(prop(wanted, "limit"), 50), 500)'),
    ("a summary replaced, not merged", _RUNS, '{**cast(dict[str, Json], js_json_loads(row["summary_json"])), **summary}', 'summary'),
    ("a null error keeps the old one", _RUNS, 'if error is not UNDEFINED:', 'if js_truthy(error):'),
    ("a null expiry keeps the old one", _RUNS, 'row["expires_at"] if expires is UNDEFINED else expires', 'nullish(expires, row["expires_at"])'),
    ("an empty idempotency key reused", _RUNS, '        if js_truthy(key):\n', '        if key is not UNDEFINED:\n'),
    ("milliseconds rounded to even", _RUNS, 'max(js_round(ms), 0)', 'max(round(ms), 0)'),
    ("finished runs kept 90 days", _RUNS, 'RUN_RETENTION_DAYS: Final = 180', 'RUN_RETENTION_DAYS: Final = 90'),
    ("blocked runs never removed", _RUNS, "'cancelled', 'expired', 'blocked') AND updated_at < ?", "'cancelled', 'expired') AND updated_at < ?"),
    ("running runs never expire", _RUNS, "\"'pending_approval', 'running') AND expires_at", "\"'pending_approval') AND expires_at"),
    ("runs listed oldest first", _RUNS, 'ORDER BY created_at DESC, rowid DESC LIMIT ?', 'ORDER BY created_at, rowid LIMIT ?'),
    ("an admin approves although approvers are named", _ROLES, '            if _listed(roles["approvers"]):\n', '            if _listed(roles["approvers"]) and not admin:\n'),
    ("a system principal may explain", _ROLES, 'or same(\n            prop(principal, "kind"), "system"\n        ):', 'or same(\n            prop(principal, "kind"), "nobody"\n        ):'),
    ("team membership ignored", _ROLES, 'teams = list(self._teams())', 'teams: list[Json] = []'),
    ("an approver may not explain", _ROLES, 'return "approver" if audience_includes(roles["approvers"], principal, self._membership()) else None\n\n    def can', 'return None\n\n    def can'),
    ("another workspace's admin saves roles", _ROLES, 'if not js_truthy(prop(actor, "admin")) or not same(prop(actor, "workspaceId"), self._platform.workspace_id):', 'if not js_truthy(prop(actor, "admin")):'),
    ("e-mail case kept", _SCHEMAS, 'zod.Overwrite(to_lower), ', ''),
    ("repeated people kept", _SCHEMAS, '"people": _unique(_list(_PERSON, 500)),', '"people": _list(_PERSON, 500),'),
    ("a value allowed with is_null", _SCHEMAS, 'return rule["op"] not in _NO_VALUE or not rule["values"]', 'return True'),
    ("a state both before and after", _SCHEMAS, 'return not any(value in rule["to"] for value in rule["from"])', 'return True'),
    ("two dots in an address", _SCHEMAS, 'r"(?:[A-Za-z0-9_\'+\\-]+\\.)*[A-Za-z0-9_\'+\\-]*', 'r"(?:[A-Za-z0-9_\'+\\-]*\\.)*[A-Za-z0-9_\'+\\-]*'),
    ("a transition's count default left out", _SCHEMAS, '"count": zod.Default(zod.Enum(("transitions", "entities")), lambda: "transitions"),', '"count": _opt(zod.Enum(("transitions", "entities"))),'),
    ("a transform runs despite issues", _ZOD, 'if all(issue.fields.get("code") == "unrecognized_keys" for issue in result.issues):', 'if isinstance(result.value, list):'),
    ("a record key unchecked", _ZOD, 'if self.key.run(Payload(name)).issues:', 'if not name:'),
    ("a refinement stops the next", _ZOD, 'payload.issues.append(Issue({"code": "custom"}, True,', 'payload.issues.append(Issue({"code": "custom"}, False,'),
    ("a number read as a boolean", _ZOD, 'return payload if isinstance(payload.value, bool) else _invalid_type(payload, "boolean")', 'return payload if isinstance(payload.value, int) else _invalid_type(payload, "boolean")'),
    ("the dedupe key without the column", _CLR, ', to_lower(nullish(prop(context, "column"), "")),', ','),
    ("the first five asked questions kept", _CLR, '[-5:]', '[:5]'),
    ("a subject cut before it is masked", _CLR, 'js_slice(self._held(given["subject"]), 0, 300)', 'self._held(js_slice(given["subject"], 0, 300))'),
    ("a question cut by code points", _CLR, 'js_slice(given["question"], 0, 600)', 'given["question"][:600]'),
    ("the newest run takes the question", _CLR, '"run_id = COALESCE(run_id, ?), updated_at', '"run_id = COALESCE(?, run_id), updated_at'),
    ("the same words are a new answer", _CLR, '"(idempotency_key = ? OR (content_hash = ? AND status = \'accepted\'))', '"(idempotency_key = ? OR (content_hash = ? AND status = \'none\'))'),
    ("the key is part of the content", _CLR, 'if name != "idempotencyKey"}', 'if name}'),
    ("a person is their own rival", _CLR, 'for one in standing if one["actor"] != label)', 'for one in standing)'),
    ("a skip closes an answered conflict", _CLR, 'if request["status"] in ("open", "answered"):', 'if request["status"] != "skipped":'),
    ("asking an owner reopens", _CLR, 'self._set_status(request_id, request["status"], assigned_to=', 'self._set_status(request_id, "open", assigned_to='),
    ("the earlier answer wins the merge", _CLR, 'merged = {**partial, **content, "text"', 'merged = {**content, **partial, "text"'),
    ("a merged text not masked", _CLR, 'js_slice(self._held(js_join(words, " ")), 0, 4000)', 'js_slice(js_join(words, " "), 0, 4000)'),
    ("the check's follow-up ignored", _CLR, '            if js_truthy(prop(checked, "followUp")):\n', '            if False:\n'),
    ("a concept carries the source", _CLR, '*([] if kind == "concept" else source)', '*source'),
    ("an own earlier answer stands", _CLR, 'for one in standing if one["actor"] == label):', 'for one in standing if False):'),
    ("the partial answer kept", _CLR, 'if name not in ("partial", "followUp")}', 'if name}'),
    ("one approval resolves", _CLR, 'elif states and all(', 'elif states and any('),
    ("a blocked definition keeps it waiting", _CLR, 'status in ("approved", "blocked", "superseded")', 'status in ("approved", "superseded")'),
    ("calculations decided first", _CLR, 'key=lambda definition: definition["kind"] != "concept")', 'key=lambda definition: definition["kind"] == "concept")'),
    ("decisions outside a transaction", _CLR, '        with self._platform.transaction():\n            definitions = [\n', '        if True:\n            definitions = [\n'),
    ("other proposals not withdrawn", _CLR, "\"UPDATE semantic_definitions SET status = 'rejected', decided_by", "\"UPDATE semantic_definitions SET status = status, decided_by"),
    ("a pending question cancelled", _CLR, 'if row["status"] in _ACTIVE and row["status"] != "pending_approval":', 'if row["status"] in _ACTIVE:'),
    ("set-aside questions expire", _CLR, "AND status = 'open' \"", "AND status IN ('open', 'skipped') \""),
    ("pending questions counted", _CLR, "\"AND status IN ('open', 'answered', 'conflict')\",", "\"AND status IN ('open', 'answered', 'conflict', 'pending_approval')\","),
    ("set aside for ever", _CLR, '"AND expires_at > ? LIMIT 1",', '"AND expires_at > ? - 99999999999 LIMIT 1",'),
    ("waiting for approval reads as blocked", _READY, 'waiting for a data owner\'s approval.", "pending_approval")', 'waiting for a data owner\'s approval.")'),
    ("the newest version's status first", _READY, 'status = nullish(prop(lapsed, "status"), nullish(prop(latest, "status"), "missing"))', 'status = nullish(prop(latest, "status"), nullish(prop(lapsed, "status"), "missing"))'),
    ("signature names compared by case", _READY, 'for key in js_keys(signature) if to_lower(key) == lowered)', 'for key in js_keys(signature) if key == wanted)'),
    ("a rate's parts unchecked", _READY, 'if not own["ready"] or metric["aggregation"] != "ratio":', 'if True:'),
    ("the time column always read", _READY, 'if timed and js_truthy(times) else []', 'if js_truthy(times) else []'),
    ("tie breakers unchecked", _READY, ', *nullish(prop(rule, "tieBreakers"), [])]', ']'),
    ("recorded types compared by case", _READY, 'to_lower(recorded) != to_lower(column["type"])', 'recorded != column["type"]'),
    ("bit columns asked about", _AMBIGUITY, 'to_lower(column["type"]) != "bit"', 'to_lower(column["type"]) != "none"'),
    ("31 codes asked about", _AMBIGUITY, '0 < len(values) <= 30', '0 < len(values) <= 31'),
    ("a filtered column ignored", _AMBIGUITY, 'matters = state_like or lowered in referenced', 'matters = state_like'),
    ("acronyms not split", _AMBIGUITY, 'spaced = _ACRONYM.sub(r"\\1 \\2", _CAMEL.sub(r"\\1 \\2", name))', 'spaced = _CAMEL.sub(r"\\1 \\2", name)'),
    ("only ASCII words describe", _AMBIGUITY, 'js_regex(r"\\p{L}{3}", "u")', 'js_regex(r"[A-Za-z]{3}", "u")'),
    ("date types matched by case", _AMBIGUITY, '(?:date|datetime|datetime2|smalldatetime|datetimeoffset)$", "iu")', '(?:date|datetime|datetime2|smalldatetime|datetimeoffset)$", "u")'),
    ("any repeated identifier", _AMBIGUITY, '    own = next(named, None)\n', '    own = next(iter(repeated), None)\n'),
    ("four metric questions", _AMBIGUITY, 'for metric in unsure[:3]:', 'for metric in unsure[:4]:'),
    ("a blank label is a meaning", _AMBIGUITY, 'if js_trim(label))', 'if label)'),
    ("two-letter joins", _AMBIGUITY, 'js_len(column["name"]) < 3', 'js_len(column["name"]) < 2'),
    ("every join candidate kept", _AMBIGUITY, 'return found[:200]', 'return found'),
)  # fmt: skip

MUTANTS: Final[dict[str, list[tuple[str, str, str]]]] = {name: [(file, text, new)] for name, file, text, new in _BUGS}
