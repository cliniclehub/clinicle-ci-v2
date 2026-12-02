"""agent-platform/access-map.ts: the map's view from its reads, and its revision.

The bots are sorted by their lower-cased name, a NUL and their id, and the revision's bots, teams and people by id or
e-mail, all by UTF-16 code units as JavaScript's `<` compares strings; members and audiences as `[...values].sort()`
sorts them. Only `canonical` orders by collation.
"""

from __future__ import annotations

import hashlib
from collections.abc import Callable
from typing import Protocol, cast

from ..core.jscase import to_lower
from ..core.jscompat import UNDEFINED, js_to_string, js_truthy, utf16_key
from .registry import canonical
from .values import Json, includes, nullish, prop, same


class MapReads(Protocol):
    """access-map.ts MapReads."""

    def teams(self) -> list[Json]: ...
    def bots(self) -> list[Json]: ...
    def people(self) -> list[Json]: ...
    def publication(self, bot_id: Json) -> Json: ...
    def config(self, bot_id: Json) -> Json: ...
    def has_draft(self, bot_id: Json) -> Json: ...
    def ranked(self) -> list[Json]: ...
    def layout(self) -> list[Json]: ...


def js_default_sort(values: list[Json]) -> list[Json]:
    """`[...values].sort()`: by each value's string, in UTF-16 code units, undefined last."""
    defined = [value for value in values if value is not UNDEFINED]
    return [
        *sorted(defined, key=lambda value: utf16_key(js_to_string(value))),
        *(UNDEFINED for _ in range(len(values) - len(defined))),
    ]


def _by(key: Callable[[Json], str]) -> Callable[[Json], bytes]:
    return lambda item: utf16_key(key(item))


def sort_key(bot: Json) -> str:
    """The key the map sorts its bots by."""
    return f"{to_lower(cast(str, bot['name']))}\u0000{js_to_string(bot['id'])}"


def _without_missing_teams(access: Json, live: set[Json]) -> Json:
    return {**access, "teams": [team for team in access["teams"] if team in live]}


def _map_bot(reads: MapReads, bot: Json, live: set[Json]) -> dict[str, Json]:
    publication = reads.publication(bot["id"])
    config = reads.config(bot["id"])
    delegation: Json = prop(prop(config, "capabilities"), "delegation") if js_truthy(config) else UNDEFINED
    return {
        "id": bot["id"], "name": bot["name"], "description": prop(bot, "description"),
        "botType": nullish(prop(config, "botType"), None), "state": nullish(prop(publication, "state"), None),
        "version": nullish(prop(publication, "version"), None),
        "access": _without_missing_teams(config["access"], live) if js_truthy(config) else None,
        "knowledge": nullish(prop(prop(prop(config, "capabilities"), "rag"), "enabled"), False),
        "delegation": {"scope": nullish(prop(delegation, "scope"), "listed"), "agentIds": delegation["agentIds"]}
        if js_truthy(prop(delegation, "enabled")) else None,
        "hasDraft": reads.has_draft(bot["id"]),
    }  # fmt: skip


def _orchestrator_order(reads: MapReads, bots: list[dict[str, Json]]) -> list[Json]:
    orchestrators = [bot["id"] for bot in bots if same(bot["botType"], "orchestrator")]
    ranked = [bot_id for bot_id in reads.ranked() if includes(orchestrators, bot_id)]
    return [*ranked, *[bot_id for bot_id in orchestrators if not includes(ranked, bot_id)]]


def revision_text(parts: Json) -> str:
    """The canonical text the revision hashes."""

    def audience(access: Json) -> Json:
        if not js_truthy(access):
            return access
        return {
            "everyone": prop(access, "everyone"), "teams": js_default_sort(list(access["teams"])),
            "people": js_default_sort(list(access["people"])),
        }  # fmt: skip

    bots = sorted(parts["bots"], key=_by(lambda bot: cast(str, bot["id"])))
    teams = sorted(parts["teams"], key=_by(lambda team: cast(str, team["id"])))
    people = sorted(parts["people"], key=_by(lambda person: cast(str, person["email"])))
    return canonical({
        "bots": [{**bot, "access": audience(bot["access"])} for bot in bots],
        "teams": [{**team, "members": js_default_sort(list(team["members"]))} for team in teams],
        "people": people,
        "orchestratorOrder": parts["orchestratorOrder"],
    })  # fmt: skip


def revision_of(parts: Json) -> str:
    return hashlib.sha256(revision_text(parts).encode("utf-8")).hexdigest()[:32]


def view_of(reads: MapReads) -> dict[str, Json]:
    """`viewOf(reads)`: the Access Map's view."""
    listed = reads.teams()
    live = {team["id"] for team in listed}
    bots = sorted((_map_bot(reads, bot, live) for bot in reads.bots()), key=_by(sort_key))
    parts: dict[str, Json] = {
        "bots": bots, "teams": listed, "people": reads.people(), "orchestratorOrder": _orchestrator_order(reads, bots),
    }  # fmt: skip
    layout: dict[str, Json] = {}
    revision = revision_of(parts)
    for row in reads.layout():
        layout[js_to_string(row["node_key"])] = {"x": prop(row, "x"), "y": prop(row, "y")}
    return {"revision": revision, **parts, "layout": layout}
