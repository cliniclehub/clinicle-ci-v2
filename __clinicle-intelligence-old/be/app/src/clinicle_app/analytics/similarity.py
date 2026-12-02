"""analytics/similarity.ts: planning with the catalog search index behind it (`planWithSimilarity`).

The index is a callback pair (`Index`): `search` answers what value-index.ts `search` answered (the matches, whether
vectors were used, the embedding model), and `suggest` takes each word kept as a suggested alias, in Node's order. A
replay answers `search` with the server's recorded result and records `suggest`; nothing is embedded or stored here.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from typing import Final, cast

from ..core.jscase import to_lower
from ..core.jscompat import UNDEFINED, js_len
from ..core.jssort import js_sort
from ..core.jsvalues import object_lookup
from .jsonish import Json, items
from .language import language_of, messages
from .planner import PlanContext, is_change_request, plan_question
from .resolver import normalize, resolve, stem

# shared/redact.ts HELD_SECRET_MASK: what Node writes where a value it holds was.
_MASK: Final = "\u2022" * 6


@dataclass
class Index:
    search: Callable[[list[str], Sequence[Json]], Json]
    suggest: Callable[[dict[str, object]], None]


def phrases_of(question: str, unexplained: Sequence[str]) -> list[str]:
    """Unexplained words as the phrases they came in: neighbours stay together, words apart stay apart."""
    wanted = set(unexplained)
    phrases: list[str] = []
    run: list[str] = []

    def end() -> None:
        if any(word != _MASK for word in run):
            phrases.append(" ".join(run))
        run.clear()

    # A masked value stays in its phrase as the mask (normalize would drop it); a phrase of nothing else is none.
    for at, part in enumerate(question.split(_MASK)):
        if at:
            run.append(_MASK)
        for word in (word for word in normalize(part).split(" ") if word):
            if word in wanted:
                run.append(word)
            else:
                end()
    end()
    return list(dict.fromkeys(phrases))[:4]


def _tokens(text: str) -> list[str]:
    return [stem(word) for word in normalize(text).split(" ") if word]


def spelling_relative(phrase: str, names: Sequence[str]) -> bool:
    """value-index.ts `spellingRelative`: the phrase begins a name the entry has, or is a longer form of one."""
    said = _tokens(phrase)
    # A word beside a masked value is not the whole of what was said, so it is offered, never read as a value.
    if len(said) != 1 or js_len(said[0]) < 4 or _MASK in phrase:
        return False
    word = said[0]
    return any(
        js_len(other) >= 4 and other != word and (other.startswith(word) or word.startswith(other))
        for name in names
        for other in _tokens(name)
    )


# value-index.ts PROFILES and UNMEASURED: a profile is read with `PROFILES[model.split(":")[0]]`, so a model named
# after an Object.prototype property ("constructor", "toString", "__proto__") finds a function or Object.prototype,
# whose `confident`, `margin` and `suggest` are undefined: never confident, never suggested by its vectors.
_PROFILES: Final[dict[str, object]] = {"qwen3-embedding": {"confident": 0.45, "margin": 0.05, "suggest": 0.42}}
_UNMEASURED: Final = {"confident": math.inf, "margin": 0, "suggest": 0.6}
_PROTOTYPE: Final = {"confident": UNDEFINED, "margin": UNDEFINED, "suggest": UNDEFINED}


def profile_for(model: str) -> dict[str, object]:
    key = model.split(":")[0]
    profile = _PROFILES.get(key)
    if isinstance(profile, dict):
        return cast(dict[str, object], profile)
    return cast(dict[str, object], _UNMEASURED if object_lookup({}, key) is UNDEFINED else _PROTOTYPE)


def _at_least(value: Json, bound: object) -> bool:
    """`value >= bound` for a similarity and a profile's threshold (false against undefined)."""
    if bound is UNDEFINED or value is None:
        return False
    return value >= bound


def _same_entry(a: Json, b: Json) -> bool:
    return a["mappingSetId"] == b["mappingSetId"] and a["kind"] == b["kind"] and a["ref"] == b["ref"]


def _with_aliases(catalogs: Sequence[Json], reads: Sequence[dict[str, Json]]) -> list[Json]:
    out: list[Json] = []
    for catalog in catalogs:
        mine = [read for read in reads if read["doc"]["mappingSetId"] == catalog["mappingSetId"]]
        if not mine:
            out.append(catalog)
            continue
        values: list[Json] = []
        for value in items(catalog["definition"].get("values")):
            added = [read["phrase"] for read in mine if read["doc"]["ref"] == value["id"]]
            values.append({**value, "aliases": [*value["aliases"], *added]} if added else value)
        out.append({**catalog, "definition": {**catalog["definition"], "values": values}})
    return out


def plan_with_similarity(context: PlanContext, index: Index | None) -> dict[str, object]:
    """similarity.ts `planWithSimilarity`."""
    first = plan_question(context)
    if index is None or not context.catalogs or first["status"] == "clarify" or is_change_request(context.question):
        return first
    if first["status"] == "planned" and first["planner"] != "ollama":
        unexplained = first.get("ignored", [])
    else:
        unexplained = resolve(context.question, context.catalogs).unexplained
    phrases = phrases_of(context.question, unexplained)  # pyright: ignore[reportArgumentType]
    if not phrases:
        return first
    found = index.search(phrases, context.catalogs)
    if not found["matches"]:
        return {**first, "similarity": found["vectors"]}
    profile = profile_for(found["model"]) if found["model"] else None
    settled: set[str] = set()
    if first["status"] == "planned":
        plan: Json = first["plan"]
        settled.add(f"metric|{plan['metric']}")
        settled.update(f"value|{one['valueId']}" for one in plan["filters"] if "valueId" in one)
        if plan.get("groupBy"):
            settled.add(f"column|{to_lower(plan['groupBy'])}")

    def open_(hit: Json) -> bool:
        doc = hit["doc"]
        column = doc.get("column")
        target = to_lower(column if column is not None else "") if doc["kind"] == "column" else doc["ref"]
        return f"{doc['kind']}|{target}" not in settled

    reads: list[dict[str, Json]] = []
    choices: list[dict[str, Json]] = []
    for match in found["matches"]:
        phrase, hits = match["phrase"], match["hits"]
        by_vector = js_sort([hit for hit in hits if hit["vector"] is not None], lambda a, b: b["vector"] - a["vector"])
        values = [hit for hit in by_vector if hit["doc"]["kind"] == "value"]
        best = values[0] if values else None
        following = next((hit for hit in values if best is not None and not _same_entry(hit["doc"], best["doc"])), None)
        if by_vector and not open_(by_vector[0]):
            continue
        top_vector = by_vector[0]["vector"] if by_vector else 0
        near = [
            hit
            for hit in hits
            if open_(hit)
            and (
                (
                    profile is not None
                    and hit["vector"] is not None
                    and _at_least(hit["vector"], profile["suggest"])
                    and hit["vector"] >= top_vector - 0.06
                )
                or (first["status"] != "planned" and hit["keyword"] >= 1)
            )
        ][:3]
        confident = (
            profile is not None
            and best is not None
            and by_vector[0] is best
            and _at_least(best["vector"], profile["confident"])
        )
        relatives = [
            hit for hit in near if hit["doc"]["kind"] == "value" and spelling_relative(phrase, hit["doc"]["names"])
        ]
        margin = profile["margin"] if profile is not None and profile["margin"] is not UNDEFINED else math.inf
        alone = best is not None and (
            best["vector"] - (following["vector"] if following is not None else 0) >= margin  # type: ignore[operator]
            or (len(relatives) == 1 and _same_entry(relatives[0]["doc"], best["doc"]))
        )
        if confident and alone and best is not None and spelling_relative(phrase, best["doc"]["names"]):
            reads.append({"doc": best["doc"], "phrase": phrase, "score": best["vector"]})
            continue
        if near:
            choices.append({"phrase": phrase, "hits": near})

    if reads:
        second = plan_question(replace(context, catalogs=_with_aliases(context.catalogs, reads)))
        filtered: set[object] = set()
        if second["status"] == "planned":
            filtered = {one["valueId"] for one in second["plan"]["filters"] if "valueId" in one}  # type: ignore[index]
        used = [read for read in reads if read["doc"]["ref"] in filtered]
        if second["status"] == "planned" and used:
            for read in used:
                index.suggest({"doc": read["doc"], "phrase": read["phrase"], "score": read["score"], "how": "read"})
            interpreted = [
                {
                    "said": read["phrase"],
                    "as": read["doc"]["label"],
                    "column": read["doc"].get("column") if read["doc"].get("column") is not None else "",
                    "score": read["score"],
                }
                for read in used
            ]
            return {**second, "similarity": found["vectors"], "interpreted": interpreted}
        for read in reads:
            choices.append(
                {
                    "phrase": read["phrase"],
                    "hits": [{"doc": read["doc"], "vector": read["score"], "keyword": 0, "fused": 0}],
                }
            )
    if choices:
        for choice in choices:
            index.suggest(
                {
                    "doc": choice["hits"][0]["doc"],
                    "phrase": choice["phrase"],
                    "score": choice["hits"][0]["vector"],
                    "how": "offered",
                }
            )
        options = list(dict.fromkeys(hit["doc"]["label"] for choice in choices for hit in choice["hits"]))[:6]
        question = messages(language_of(context.question)).closest_values([choice["phrase"] for choice in choices])
        return {"status": "clarify", "question": question, "options": options, "similarity": found["vectors"]}
    return {**first, "similarity": found["vectors"]}
