"""semantic/ambiguity.ts: deciding, without a model, where a person must be asked, with the two helpers it takes from
analytics/profiling.ts (`nameTokens`) and analytics/metadata-agent.ts (`selfDescribing`)."""

from __future__ import annotations

import hashlib
from typing import Final

from ...analytics.resolver import sql_object_key
from ...core.jscase import to_lower
from ...core.jscompat import js_join, js_len, js_to_string, js_trim, js_truthy, js_utf8
from ...core.jsregex import js_regex
from ..values import Json, nullish, prop

# Names of columns that say what kind or state a row is in: their codes decide which rows a metric counts.
_STATE_WORDS: Final = frozenset({
    "status", "state", "type", "kind", "code", "flag", "reason", "category", "class", "stage", "phase", "result",
    "outcome", "mode", "level", "tier", "channel", "direction", "priority", "step", "disposition", "resolution",
    "severity",
})  # fmt: skip
_TEMPORAL: Final = js_regex(r"^(?:date|datetime|datetime2|smalldatetime|datetimeoffset)$", "iu")
_JOINABLE: Final = js_regex(r"(?:id|key|code)$", "iu")
_VIEW_PREFIX: Final = js_regex(r"^(?:vw|v|ci)_?", "u")
_CAMEL: Final = js_regex(r"([a-z\d])([A-Z])", "gu")
_ACRONYM: Final = js_regex(r"([A-Z]+)([A-Z][a-z])", "gu")
_NOT_WORD: Final = js_regex(r"[^a-z0-9]+", "u")
_THREE_LETTERS: Final = js_regex(r"\p{L}{3}", "u")
_CODE: Final = js_regex(r"^[A-Z]{1,3}\d+$", "u")


def name_tokens(name: str) -> list[str]:
    spaced = _ACRONYM.sub(r"\1 \2", _CAMEL.sub(r"\1 \2", name))
    return [word for word in _NOT_WORD.split(to_lower(spaced)) if word]


def self_describing(value: str) -> bool:
    """A value that says what it is (`no_show`), unlike a code (`3`, `X1`) whose meaning a person must give."""
    return _THREE_LETTERS.search(value) is not None and _CODE.search(value) is None


def _known_values(catalog: Json, obj: str, column: str) -> set[str]:
    """Stored values of a column that already have an approved meaning."""
    known: set[str] = set()
    key, name = sql_object_key(obj), to_lower(column)
    for entry in nullish(prop(catalog, "statusMappings"), []):
        if sql_object_key(entry["object"]) == key and to_lower(entry["column"]) == name:
            known.update(value for value, label in entry["values"].items() if js_trim(label))
    for value in nullish(prop(catalog, "values"), []):
        if sql_object_key(value["object"]) == key and to_lower(value["column"]) == name:
            canonical = to_lower(value["canonical"])
            if any(to_lower(alias) != canonical for alias in value["aliases"]):
                known.add(value["canonical"])
    return known


def detect(given: Json) -> Json:
    """`detect(input)`: the proposals and findings of one view."""
    obj, profiles, catalog = given["object"], given["profiles"], given["catalog"]
    key = sql_object_key(obj["name"])
    mapped = next((entry for entry in nullish(prop(catalog, "objects"), []) if sql_object_key(entry["name"]) == key),
                  None)  # fmt: skip
    proposal = nullish(prop(given, "proposal"), None)
    value = prop(proposal, "value")
    described = {to_lower(column["name"]): column for column in nullish(prop(value, "columns"), [])}
    candidates: list[Json] = nullish(prop(value, "candidateMetrics"), [])
    referenced = {to_lower(metric["filterColumn"]) for metric in candidates if js_truthy(prop(metric, "filterColumn"))}
    findings: list[Json] = []
    proposals: list[Json] = []

    def propose(column: str | None, concept: str, rest: dict[str, Json]) -> None:
        text = "|".join([given["tenantId"], given["connectorId"], key, to_lower(column or ""), to_lower(concept),
                         given["fingerprint"]])  # fmt: skip
        proposals.append({
            "id": f"sp_{hashlib.sha256(js_utf8(text)).hexdigest()[:24]}", "tenantId": given["tenantId"],
            "sourceId": given["connectorId"], "object": obj["name"], "schemaFingerprint": given["fingerprint"],
            "columnName": column, "proposedConcept": concept, "evidenceReferences": given["evidence"],
            "inferenceConfidence": None, "resolvedBy": None, "modelVersion": nullish(prop(proposal, "model"), None),
            "runId": given["runId"], "createdAt": given["now"], **rest,
        })  # fmt: skip

    for column in obj["columns"]:
        name = column["name"]
        lowered = to_lower(name)
        profile = next((entry for entry in profiles if to_lower(entry["column"]) == lowered), None)
        model = described.get(lowered)
        tokens = name_tokens(name)
        values = [entry for entry in nullish(prop(profile, "topValues"), []) if entry["value"] != "(null)"]
        state_like = any(token in _STATE_WORDS for token in tokens)
        opaque = [entry for entry in values if not self_describing(entry["value"])]
        profiled_code = js_truthy(prop(profile, "coded"))
        matters = state_like or lowered in referenced
        coded = (
            to_lower(column["type"]) != "bit"
            and 0 < len(values) <= 30
            and (matters if profiled_code else len(opaque) > 0 and matters)
        )
        known = _known_values(catalog, obj["name"], name)
        unknown = [entry for entry in (values if profiled_code else opaque) if entry["value"] not in known]
        description = prop(model, "description")
        if coded and unknown:
            view, shown = js_to_string(obj["name"]), js_to_string(name)
            findings.append({
                "type": "coded_values", "subject": f"{view}.{shown}",
                "question": f"What does {shown} = {js_to_string(unknown[0]['value'])} mean in {view}?"
                if len(unknown) == 1 else f"What do the values of {shown} mean in {view}?",
                "why": f"{shown} holds {js_join([entry['value'] for entry in unknown][:12], ', ')}. Any count or "
                "rate that depends on it cannot be defined until someone says what each one stands for.",
                "options": [],
                "context": {"connectorId": given["connectorId"], "object": obj["name"], "column": name,
                            "values": unknown[:30], "evidence": given["evidence"]},
            })  # fmt: skip
            propose(name, name, {
                "description": nullish(description, ""), "candidateMeanings": [],
                "evidenceSufficiency": "insufficient", "ambiguityType": "coded_values",
                "missingInformation": [f"the meaning of {shown} = {js_to_string(entry['value'])}"
                                       for entry in unknown][:30],
                "requiresClarification": True, "validationStatus": "unresolved",
            })  # fmt: skip
            continue
        own_description = prop(column, "description")
        # Structure and a profile say what a column holds, not what the business calls it: sufficient only where a
        # description came with the database.
        if js_truthy(own_description):
            sufficiency = "sufficient"
        elif profile is not None and prop(profile, "strategy") != "schema_only":
            sufficiency = "partial"
        else:
            sufficiency = "insufficient"
        propose(name, name, {
            "description": nullish(description, nullish(own_description, "")),
            "candidateMeanings": nullish(prop(model, "synonyms"), []), "evidenceSufficiency": sufficiency,
            "ambiguityType": None, "missingInformation": [], "requiresClarification": False,
            "validationStatus": "valid" if model is not None or js_truthy(own_description) else "unresolved",
            **({"resolvedBy": "catalog"} if coded and not unknown else {}),
        })  # fmt: skip

    view = js_to_string(obj["name"])
    # Which date is "when it happened", and how it is stored: every period a question names is cut by it.
    dated = [column for column in obj["columns"] if _TEMPORAL.search(column["type"])]
    if dated and not js_truthy(prop(mapped, "time")):
        names = [column["name"] for column in dated]
        findings.append({
            "type": "time_basis", "subject": f"{view} time",
            "question": f"Is {js_to_string(names[0])} the date a row of {view} counts on, and is it stored in UTC or "
            "in local time?" if len(dated) == 1
            else f"Which date places a row of {view} in time: {js_join(names, ', ')}?",
            "why": "A question about yesterday or last month counts the rows whose date falls in that period. The "
            "wrong column, or the wrong time zone, moves rows from one day to another.",
            "options": [{"id": entry, "label": entry, "consequence": f"Periods are cut by {js_to_string(entry)}."}
                        for entry in names[:8]],
            "context": {"connectorId": given["connectorId"], "object": obj["name"], "candidates": names,
                        "evidence": given["evidence"]},
        })  # fmt: skip
        propose(None, f"{view} time basis", {
            "description": "", "candidateMeanings": list(names), "evidenceSufficiency": "insufficient",
            "ambiguityType": "time_basis",
            "missingInformation": ["the column that places a row in time",
                                   "whether it is stored in UTC or local time, and the time zone"],
            "requiresClarification": True, "validationStatus": "unresolved",
        })  # fmt: skip

    # Rows that repeat their own identifier: COUNT(*) and a count of distinct things then differ.
    repeated = [profile for profile in profiles if profile["strategy"] == "identifier"
                and nullish(prop(profile, "duplicates"), 0) > 0 and profile["sampled"] > 0]  # fmt: skip
    last = _VIEW_PREFIX.sub("", key.split(".")[-1], count=1)
    named = (profile for profile in repeated
             if any(len(token) > 2 and token in last for token in name_tokens(profile["column"])))  # fmt: skip
    own = next(named, None)
    if (
        own is None
        and len(repeated) == 1
        and obj["columns"]
        and (to_lower(obj["columns"][0]["name"]) == to_lower(repeated[0]["column"]))
    ):
        own = repeated[0]
    if own is not None and not js_truthy(prop(mapped, "grain")):
        column_name = js_to_string(own["column"])
        words = [token for token in name_tokens(own["column"])
                 if token not in ("id", "key", "code", "no", "number")]  # fmt: skip
        findings.append({
            "type": "deduplication", "subject": f"{view}.{column_name}",
            "question": f"Does one row of {view} stand for one {' '.join(words) or 'thing'}, or can the same "
            f"{column_name} appear on several rows?",
            "why": f"{js_to_string(own['duplicates'])} of {js_to_string(own['sampled'])} sampled rows share their "
            f"{column_name} with another row. Counting rows and counting distinct {column_name} values give different "
            "numbers.",
            "options": [
                {"id": "row", "label": "One row is one of them", "consequence": "Counts count rows."},
                {"id": "distinct", "label": f"The same {column_name} repeats",
                 "consequence": f"Counts must count distinct {column_name} values."},
            ],
            "context": {"connectorId": given["connectorId"], "object": obj["name"], "column": own["column"],
                        "evidence": given["evidence"]},
        })  # fmt: skip
        propose(own["column"], f"{view} row", {
            "description": "", "candidateMeanings": ["one row per value", "values repeat"],
            "evidenceSufficiency": "insufficient", "ambiguityType": "deduplication",
            "missingInformation": ["whether one row is one thing"], "requiresClarification": True,
            "validationStatus": "unresolved",
        })  # fmt: skip

    # A metric the model suggested but the evidence cannot support is a question, at most three per view.
    approved = {to_lower(metric["name"]) for metric in nullish(prop(catalog, "metrics"), [])}
    unsure = [metric for metric in candidates if js_truthy(prop(metric, "needsClarification"))
              and to_lower(metric["name"]) not in approved]  # fmt: skip
    for metric in unsure[:3]:
        of = prop(metric, "column")
        filtered = prop(metric, "filterColumn")
        shape = js_to_string(metric["aggregation"]) + (f" of {js_to_string(of)}" if js_truthy(of) else " of rows")
        if js_truthy(filtered):
            shape += f" where {js_to_string(filtered)} is {js_join(metric['filterValues'], ' or ')}"
        doubt = js_to_string(metric["needsClarification"])
        findings.append({
            "type": "metric_definition", "subject": f"{view}: {js_to_string(metric['name'])}",
            "question": f'Do you use a metric called "{js_to_string(metric["name"])}" on {view}, and how is it '
            "calculated?",
            "why": f"It was suggested as {shape}, but the evidence does not support that: {doubt}",
            "options": [],
            "context": {"connectorId": given["connectorId"], "object": obj["name"], "evidence": given["evidence"]},
        })  # fmt: skip
        propose(None, metric["name"], {
            "description": metric["description"], "candidateMeanings": [shape], "evidenceSufficiency": "insufficient",
            "ambiguityType": "metric_definition", "missingInformation": [metric["needsClarification"]],
            "requiresClarification": True, "validationStatus": "unresolved",
        })  # fmt: skip
    return {"proposals": proposals, "findings": findings}


def relationship_candidates(objects: list[Json]) -> list[Json]:
    """Columns that could join two views: an identifier with the same name and type on both. Candidates only."""
    by_column: dict[str, list[tuple[str, str]]] = {}
    for obj in objects:
        for column in obj["columns"]:
            if not _JOINABLE.search(column["name"]) or js_len(column["name"]) < 3:
                continue
            by_column.setdefault(to_lower(column["name"]), []).append((obj["name"], to_lower(column["type"])))
    found: list[Json] = []
    for column, holders in by_column.items():
        for first, (name, kind) in enumerate(holders):
            found.extend({"from": name, "to": other, "column": column}
                         for other, other_kind in holders[first + 1:] if other_kind == kind)  # fmt: skip
    return found[:200]
