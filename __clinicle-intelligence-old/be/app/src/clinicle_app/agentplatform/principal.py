"""agent-platform/principal.ts: who belongs to which team, and whether an audience includes a principal."""

from __future__ import annotations

from typing import Final, cast

from ..core.jscompat import js_truthy
from .values import Json, includes, prop, same

OWNER_ENTRY: Final = "owner"

# A decision asks for the principal's groups once per candidate it weighs, of one list: read its members once.
_last: tuple[list[Json], Json, list[Json], frozenset[Json]] | None = None


def _membership(principal: Json, teams: list[Json]) -> tuple[list[Json], frozenset[Json]]:
    global _last
    email = prop(principal, "email")
    last = _last
    if last is not None and last[0] is teams and same(last[1], email):
        return last[2], last[3]
    mine = [prop(team, "id") for team in teams if includes(prop(team, "members"), email)] if js_truthy(email) else []
    hashable = frozenset(team for team in mine if isinstance(team, str))
    _last = (teams, email, mine, hashable)
    return mine, hashable


def teams_of(principal: Json, teams: list[Json]) -> list[Json]:
    """`teamsOf`: the ids of the teams whose members list the principal's e-mail address, in the teams' order."""
    return _membership(principal, teams)[0]


def audience_includes(audience: Json, principal: Json, teams: list[Json]) -> bool:
    """`audienceIncludes`."""
    if js_truthy(prop(audience, "everyone")):
        return True
    kind = prop(principal, "kind")
    if same(kind, "system"):
        return False
    people = cast(list[Json], prop(audience, "people"))
    if same(kind, "owner") and includes(people, OWNER_ENTRY):
        return True
    email = prop(principal, "email")
    if js_truthy(email) and includes(people, email):
        return True
    mine, strings = _membership(principal, teams)
    return any(
        team in strings if isinstance(team, str) else includes(mine, team)
        for team in cast(list[Json], prop(audience, "teams"))
    )
