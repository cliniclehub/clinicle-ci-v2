"""The deliberate bugs test_semantic_replay.py puts into a copy of the semantic package, one at a time; each must make
some function case or some recording differ from what Node did. Each bug is (name, file, text, replacement), and each
text must occur exactly once in its file, so a bug that no longer applies fails loudly instead of passing."""

# ruff: noqa: E501  (each bug is one line: the exact text and its replacement)

from __future__ import annotations

from typing import Final

_SAVER: Final = "checkpoint.py"
_ASK: Final = "analytics_graph.py"
_ONB: Final = "onboarding_graph.py"
_REG: Final = "registry.py"
_READ: Final = "interpret.py"
_INDEX: Final = "retrieval.py"
_PROFILE: Final = "profiling.py"

# fmt: off
_BUGS: Final[tuple[tuple[str, str, str, str], ...]] = (
    # The checkpoint saver.
    ("compact does nothing", _SAVER, "        if latest is None:\n            return\n", "        if True:\n            return\n"),
    ("compact drops the latest too", _SAVER, '"DELETE FROM graph_checkpoints_py WHERE workspace_id = ? AND thread_id = ? AND checkpoint_id < ?"', '"DELETE FROM graph_checkpoints_py WHERE workspace_id = ? AND thread_id = ? AND checkpoint_id <= ?"'),
    ("a deleted thread keeps its checkpoints", _SAVER, '            self._platform.run("DELETE FROM graph_checkpoints_py WHERE workspace_id = ? AND thread_id = ?", *keys)\n', ''),
    ("the oldest checkpoint is resumed", _SAVER, '"ORDER BY checkpoint_id DESC LIMIT 1", *keys,\n            )  # fmt: skip\n        return', '"ORDER BY checkpoint_id LIMIT 1", *keys,\n            )  # fmt: skip\n        return'),
    ("a special write is kept as first written", _SAVER, "'IGNORE' if index >= 0 else 'REPLACE'", "'IGNORE'"),
    ("pending writes are lost", _SAVER, "            pending_writes=pending,", "            pending_writes=[],"),
    ("every write takes its position", _SAVER, "WRITES_IDX_MAP.get(channel, index)", "index"),
    # The analytics graph.
    ("checkpoints saved after every node", _ASK, 'durability="exit"', 'durability="sync"'),
    ("an ended question keeps its checkpoint", _ASK, "            await self._checkpointer.adelete_thread(run_id)\n            failed =", "            failed ="),
    ("a waiting question is not compacted", _ASK, "                self._checkpointer.compact(run_id)\n", ""),
    ("a failed question keeps its checkpoint", _ASK, "            with contextlib.suppress(Exception):  # the failure being raised is the one to report\n                await self._checkpointer.adelete_thread(run_id)\n", ""),
    ("a question waits the onboarding's days", _ASK, "ANALYTICS_WAIT_DAYS * 86_400_000", "90 * 86_400_000"),
    ("anyone resumes a question", _ASK, 'not owner or not same(owner["id"], principal["id"])', "not owner"),
    ("the run taken after the grants", _ASK, '        self._runs.update(run_id, {"status": "running"})\n        try:\n', '        try:\n'),
    ("a refused resume leaves the run running", _ASK, '            self._runs.update(run_id, {"status": waiting_as})\n', ''),
    ("a resume without a grant", _ASK, '            if not js_truthy(prop(grants, "sql")):\n', '            if grants is None:\n'),
    ("three repairs", _ASK, "MAX_REPAIRS: Final = 2", "MAX_REPAIRS: Final = 3"),
    ("a deterministic plan repaired", _ASK, 'same(prop(state["plan"], "planner"), "ollama") and ', ''),
    ("the model asked first", _ASK, 'if same(settings["planner"], "auto") and not state["inferring"] and not state["feedback"]', 'if same(settings["planner"], "never")'),
    ("a question not masked before the cut", _ASK, 'js_slice(js_trim(self._held(given["question"])), 0, 1000)', 'js_slice(js_trim(given["question"]), 0, 999)'),
    ("a compile error not masked", _ASK, '"feedback": [js_slice(self._held(str(error)), 0, 300)]', '"feedback": [js_slice(str(error), 0, 300)]'),
    ("a weak keyword match withholds", _ASK, 'hit["score"] >= 15', 'hit["score"] >= 1'),
    ("an unused defined word ignored", _ASK, '                return {"memory": {**memory_now, "concern": concept["name"], "understood": understood(concept)}}\n', '                return {"memory": {**memory_now, "reused": True}}\n'),
    ("any example hit suggests", _ASK, 'elif kind == "example" and hit["authoritative"] and how != "exact":', 'elif kind == "example":'),
    ("seven suggestions", _ASK, "[:6]}", "[:7]}"),
    ("an example answers for a word with no source", _ASK, 'example = None if "understood" in memory else', "example = None if False else"),
    ("a changed metric still runs", _ASK, "or js_json_dumps(metric_text(current)) != js_json_dumps(metric_text(used))", ""),
    ("readiness not asked again", _ASK, '        if not still["ready"]:\n', "        if False:\n"),
    ("a server failure called refused", _ASK, "error.status < 500", "error.status <= 500"),
    ("a negative count accepted", _ASK, "if number < 0 or not", "if not"),
    ("a part larger than the whole accepted", _ASK, "and numerator > denominator):", "and numerator > denominator + 1):"),
    ("a cut result not said", _ASK, '                run.caveats.append("The result was cut at the row limit.")\n', "                pass\n"),
    ("every answer an example", _ASK, 'if prop(plan, "planner") in ("example", "retrieval") or js_truthy(state["clarificationId"]):', "if True:"),
    ("an asker's example verified", _ASK, '"status": "verified" if self._may_explain(run.principal) else "candidate",', '"status": "verified",'),
    ("a similar question asked twice", _ASK, "shared / min(len(mine), len(theirs)) > 0.5", "shared / max(len(mine), len(theirs)) > 0.9"),
    ("twenty-one candidates", _ASK, "[:20]},", "[:21]},"),
    ("a skipped question waits", _ASK, 'if status in ("skipped", "cancelled", "expired"):', 'if status in ("cancelled", "expired"):'),
    ("the model's cost not added", _ASK, '            run.usage["promptTokens"] += nullish(prop(usage, "promptTokens"), 0)\n', ""),
    ("a change request asked of the data team", _ASK, '        if is_change_request(state["question"]):\n', "        if False:\n"),
    ("system principals ask the data team", _ASK, ' and run.principal["kind"] != "system"', ""),
    # The onboarding graph.
    ("steps saved only at the end", _ONB, 'durability="sync"', 'durability="exit"'),
    ("a failed run's checkpoint dropped", _ONB, '        failure = self._failures.pop(run_id, None)\n', '        failure = self._failures.pop(run_id, None)\n        self._checkpointer.delete_thread(run_id)\n'),
    ("a finished run keeps its checkpoint", _ONB, "                    await self._checkpointer.adelete_thread(run_id)\n                    self._audit", "                    self._audit"),
    ("a cancelled run keeps its checkpoint", _ONB, '            await self._checkpointer.adelete_thread(run_id)\n            self._audit.record({\n                "actor": actor, "action": "semantic.onboarding.cancel"', '            self._audit.record({\n                "actor": actor, "action": "semantic.onboarding.cancel"'),
    ("a waiting run is not compacted", _ONB, "                    self._checkpointer.compact(run_id)\n", ""),
    ("a run waits the analytics days", _ONB, "ONBOARDING_WAIT_DAYS * 86_400_000", "7 * 86_400_000"),
    ("an approval shown as a question", _ONB, '"status": "pending_approval" if approval else "needs_clarification",', '"status": "needs_clarification",'),
    ("three attempts whatever is asked", _ONB, 'max_attempts=self._attempts,', "max_attempts=3,"),
    ("a refusal retried", _ONB, "and error.status in (502, 503, 504)", "and error.status in (403, 502, 503, 504)"),
    ("a model timeout not passing", _ONB, '_PASSING: Final = ("unavailable", "timeout", "http")', '_PASSING: Final = ("unavailable", "http")'),
    ("a view refused fails the run", _ONB, "if error.status not in (403, 409, 422):", "if error.status not in (403, 409):"),
    ("a profile taken again", _ONB, '            if self._profiler.get(state["snapshotId"], obj):\n', "            if False:\n"),
    ("a known proposal's cost counted", _ONB, '                    if proposed["id"] not in known:\n', "                    if True:\n"),
    ("a skipped question asked again", _ONB, "            if self._clarifications.set_aside(asked):\n                continue\n", ""),
    ("the schema read again for ever", _ONB, ' and not state["rediscovered"]:', ":"),
    ("nothing readable completed", _ONB, '"completed" if state["present"] else "blocked"', '"completed"'),
    ("an unpublished definition published", _ONB, "if self._registry.approved(one) is not None]", "]"),
    ("a run that is not waiting moved", _ONB, '        if run["status"] not in ("needs_clarification", "pending_approval"):\n            return run\n', ""),
    ("a cancelled run retried", _ONB, '        if run["status"] != "failed":\n', '        if run["status"] not in ("failed", "cancelled"):\n'),
    ("advances do not take turns", _ONB, "            async with lock:\n                yield\n", "            yield\n"),
    ("the empty thread runs again", _ONB, "            return _initial()\n", '            raise RuntimeError("gone")\n'),
    # The registry.
    ("two of one approved", _REG, '"UPDATE semantic_definitions SET status = \'superseded\' "', '"UPDATE semantic_definitions SET status = status "'),
    ("four eyes unchecked", _REG, 'and row["created_by"] == principal_label(actor):', "and False:"),
    ("an older version decided", _REG, '        if not same(cast(Row, self._latest_row(definition_id))["version"], version):\n', "        if False:\n"),
    ("a decision outside a transaction", _REG, '        superseded: Json = None\n        with self._platform.transaction():\n', '        superseded: Json = None\n        if True:\n'),
    ("a draft catalog approved by publishing", _REG, "active = not drafting\n", "active = True\n"),
    ("publishing widens the audience", _REG, '{"everyone": False, "teams": [], "people": []}', '{"everyone": True, "teams": [], "people": []}'),
    ("the approver is the proposer", _REG, '{"proposers": [row["created_by"]]},', '{"proposers": [principal_label(actor)]},'),
    ("a tenant column unfenced", _REG, "            if tenant is not None:\n", "            if False:\n"),
    ("personal columns accepted", _REG, '        if decided["strategy"] == "schema_only":\n', "        if False:\n"),
    ("the same content a new version", _REG, 'and latest["body_hash"] == digest:', 'and latest["body_hash"] == "":'),
    ("a proposal beside an undecided one", _REG, 'undecided = latest is not None and latest["status"] in ("proposed", "pending_approval", "blocked")', "undecided = False"),
    ("a concept with no source proposed", _REG, '"status": "blocked" if js_truthy(prop(body, "missing")) else "proposed",', '"status": "proposed",'),
    ("a retyped column stays approved", _REG, "                elif column_signature(column) != was:\n", "                elif False:\n"),
    ("a dependency deprecated", _REG, "        if depends:\n", "        if False:\n"),
    ("a stale definition revalidated beside an approved one", _REG, "        if self._approved_row(definition_id) is not None:\n", "        if False:\n"),
    ("synonyms not matched", _REG, 'or any(to_lower(synonym) == wanted for synonym in body["synonyms"])', ""),
    ("the evidence uncut", _REG, 'nullish(prop(options, "evidence"), [])[:30]', 'nullish(prop(options, "evidence"), [])[:3]'),
    ("slugs of 61", _REG, '[:60] or "item"', '[:61] or "item"'),
    ("the second catalog taken", _REG, "return holding[0] if len(holding) == 1 else None", "return holding[0] if holding else None"),
    # Questions.
    ("an asked question not masked", "clarifications.py", "js_slice(self._held(asked_text), 0, 300) if", "js_slice(asked_text, 0, 300) if"),
    # Interpretation.
    ("an answer not masked", _READ, 'said = self._held(nullish(prop(given, "text"), ""))', 'said = nullish(prop(given, "text"), "")'),
    ("codes read after tidying", _READ, "return self._codes(request, given, said, context)", "return self._codes(request, given, text, context)"),
    ("an unseen value accepted", _READ, "            if unseen and seen:\n", "            if False:\n"),
    ("a filter not respelled", _READ, 'condition["values"] = [', 'condition["unused"] = ['),
    ("the number words always", _READ, "states = numbered if not any_holds(said) and any_holds(numbered) else said", "states = numbered if any_holds(numbered) else said"),
    ("a time column guessed", _READ, "        if not dated:\n            return None, None\n", "        if dated:\n            return {\"column\": dated[0], \"storedAs\": \"utc\", \"timezone\": \"UTC\"}, None\n        if not dated:\n            return None, None\n"),
    ("a sum of text", _READ, "            if not _NUMERIC.search(kind):\n", "            if False:\n"),
    ("a count with no filter", _READ, 'if aggregation and (aggregation != "count" or filters):', "if aggregation:"),
    ("the inner column kept", _READ, "        if not any(\n            other != name", "        if True or any(\n            other != name"),
    ("hours counted as minutes", _READ, '"hour": 3600,', '"hour": 60,'),
    ("a lookback of 31 days", _READ, 'nullish(prop(hint, "lookbackDays"), 30)', 'nullish(prop(hint, "lookbackDays"), 31)'),
    ("an astral first letter raised", _READ, "if not value or ord(value[0]) > 0xFFFF:", "if not value:"),
    ("a description cut at 999", _READ, '"description": js_slice(self._clean(nullish(prop(concept, "description"), text)), 0, 1000),', '"description": js_slice(self._clean(nullish(prop(concept, "description"), text)), 0, 999),'),
    ("the model's name ignored", _READ, 'nullish(prop(stated, "name"),', 'nullish(UNDEFINED,'),
    ("nine values shown the model", _READ, "top[:8]", "top[:9]"),
    # The index.
    ("a phrase scores as keywords", _INDEX, "exact = max(exact, 100 + 10 * useful)", "exact = max(exact, 10 * useful)"),
    ("an example's question not masked", _INDEX, 'question = self._held(given["question"])\n        key = pattern_key_of', 'question = given["question"]\n        key = pattern_key_of'),
    ("a document's version not masked", _INDEX, "({self._held(given['version'])})", "({given['version']})"),
    ("keywords unweighted", _INDEX, "return js_math_log(1 + len(rows) / (1 + frequency.get(token, 0)))", "return 1.0"),
    ("a superseded version authoritative", _INDEX, '            if not same(approved["version"], prop(ref, "version")):\n                return False\n', ""),
    ("a withdrawn metric live", _INDEX, "return self._metric_live(mapping_set, nullish(prop(ref, \"metricId\"), \"\"))", "return True"),
    ("a gone record still found", _INDEX, "                self._drop(row[\"doc_id\"])\n                continue\n", "                continue\n"),
    ("disagreeing examples settle", _INDEX, "if not usable or any(", "if not usable or False and any("),
    ("an example demoted", _INDEX, 'if existing["status"] == "candidate" and status == "verified":', 'if existing["status"] != status:'),
    ("an unauthorised review decides", _INDEX, 'status = row["status"] if not authorized else', 'status = row["status"] if False else'),
    ("passages of 801", _INDEX, "_DOCUMENT_CHUNK: Final = 800", "_DOCUMENT_CHUNK: Final = 801"),
    ("the old passages kept", _INDEX, '            self._drop(row["doc_id"])\n        chunks', '            pass\n        chunks'),
    ("a clarification authoritative", _INDEX, 'return False if request and request["status"] in _OPEN else None', 'return True if request and request["status"] in _OPEN else None'),
    # How a column may be profiled.
    ("health data sampled", _PROFILE, 'return _only("schema_only", "clinical details (health data): never sampled")', 'pass'),
    ("a person's name sampled", _PROFILE, 'return _only("schema_only", "a person\'s name")', 'pass'),
    ("long text categorical", _PROFILE, "nullish(length, 0) > 100", "nullish(length, 0) > 101"),
    ("restricted columns sampled", _PROFILE, 'if classification in ("confidential", "restricted"):', 'if classification == "restricted":'),
)
# fmt: on

MUTANTS: Final[dict[str, list[tuple[str, str, str]]]] = {name: [(file, text, new)] for name, file, text, new in _BUGS}
