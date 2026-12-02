"""The `grants` shadow's comparison (agent-platform/grants-shadow.ts is the Node side).

Node shows a decision (`evaluate`, `invokable`) or the Access Map's view (`accessMap`) with every read it made, first
asks only, in order, projected; the port answers its own reads from that record. A read the port makes that Node
did not, or reads in another order, differ on "calls"; then "grants" and "view" (evaluate), "invokable", or "view"
(the map). `configHash` differs on "hash", `fingerprint` on "fingerprint". Every answer is compared as the JSON text
JavaScript would print. An order that needs Node's collation when none is here is answered skipped ("collation").
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Final, cast

from ..core.jscollate import CollationUnavailable
from ..core.jscompat import UNDEFINED, js_json_dumps
from . import access_map, discovery, registry
from .authorization import Authorizer
from .values import Json

KINDS: Final = ("evaluate", "invokable", "accessMap", "configHash", "fingerprint")


class Malformed(ValueError):
    """The body is not what the server sends for `grants`."""


class _NotRead(Exception):
    """The port read what Node's computation did not."""


class _Recorded:
    """Reads answered from what Node's computation read, each read noted the first time it is made."""

    def __init__(self, calls: list[Json]) -> None:
        self.answers: dict[str, Json] = {}
        self.theirs: list[str] = []
        for call in calls:
            one = cast(dict[str, Json], call) if isinstance(call, dict) else {}
            if not isinstance(one.get("source"), str) or not isinstance(one.get("args"), list):
                raise Malformed("each call must have a source and its arguments")
            key = cast(str, js_json_dumps([one["source"], one["args"]]))
            self.answers[key] = one.get("answer", UNDEFINED)
            self.theirs.append(key)
        self.ours: list[str] = []
        self._read: set[str] = set()

    def read(self, source: str, *args: Json) -> Json:
        key = cast(str, js_json_dumps([source, list(args)]))
        if key not in self.answers:
            raise _NotRead
        if key not in self._read:
            self._read.add(key)
            self.ours.append(key)
        return self.answers[key]

    def same_reads(self) -> bool:
        return self.ours == self.theirs


class _Sources(_Recorded):
    def __init__(self, fields: Mapping[str, Json]) -> None:
        super().__init__(cast(list[Json], fields.get("calls")))
        self.workspace_id = fields.get("workspaceId", UNDEFINED)
        self.has_usable = fields.get("usable") is True
        self.has_own_only = fields.get("ownOnly") is True
        self.has_denied = fields.get("denied") is True
        self.has_granted = fields.get("granted") is True

    def published(self, bot_id: Json) -> Json:
        return self.read("published", bot_id)

    def configured_bots(self) -> list[Json]:
        return cast(list[Json], self.read("configuredBots"))

    def pinned(self, bot_id: Json, version: Json) -> Json:
        return self.read("pinned", bot_id, version)

    def bot_name(self, bot_id: Json) -> Json:
        return self.read("botName", bot_id)

    def teams(self) -> list[Json]:
        return cast(list[Json], self.read("teams"))

    def space(self, space_id: Json) -> Json:
        return self.read("space", space_id)

    def approved_mapping_set(self, set_id: Json) -> Json:
        return self.read("approvedMappingSet", set_id)

    def connector(self, connector_id: Json) -> Json:
        return self.read("connector", connector_id)

    def tool(self, tool_id: Json) -> Json:
        return self.read("tool", tool_id)

    def usable(self, principal: Json, bot_id: Json) -> Json:
        return self.read("usable", bot_id)

    def own_only(self) -> Json:
        return self.read("ownOnly")

    def denied(self, principal: Json, kind: str, item_id: Json) -> Json:
        return self.read("denied", kind, item_id)

    def granted(self, principal: Json, kind: str, item_id: Json) -> Json:
        return self.read("granted", kind, item_id)


class _MapReads(_Recorded):
    def teams(self) -> list[Json]:
        return cast(list[Json], self.read("teams"))

    def bots(self) -> list[Json]:
        return cast(list[Json], self.read("bots"))

    def people(self) -> list[Json]:
        return cast(list[Json], self.read("people"))

    def publication(self, bot_id: Json) -> Json:
        return self.read("publication", bot_id)

    def config(self, bot_id: Json) -> Json:
        return self.read("config", bot_id)

    def has_draft(self, bot_id: Json) -> Json:
        return self.read("hasDraft", bot_id)

    def ranked(self) -> list[Json]:
        return cast(list[Json], self.read("ranked"))

    def layout(self) -> list[Json]:
        return cast(list[Json], self.read("layout"))


def _text(value: Json) -> str | None:
    return js_json_dumps(value)


def _evaluate(fields: Mapping[str, Json], output: Json) -> list[str]:
    sources = _Sources(fields)
    authorizer = Authorizer(sources)
    principal, bot_id = fields.get("principal"), fields.get("botId", UNDEFINED)
    try:
        if fields["kind"] == "invokable":
            ours: Json = authorizer.invokable(principal, bot_id)
        else:
            ours = authorizer.evaluate(principal, bot_id, fields.get("pinned", UNDEFINED))
    except _NotRead:
        return ["calls"]
    differs = [] if sources.same_reads() else ["calls"]
    if fields["kind"] == "invokable":
        return differs + ([] if _text(ours) == _text(output) else ["invokable"])
    theirs = cast(dict[str, Json], output) if isinstance(output, dict) else {}
    for part in ("grants", "view"):
        if _text(ours[part]) != _text(theirs.get(part, UNDEFINED)):
            differs.append(part)
    return differs


def _access_map(fields: Mapping[str, Json], output: Json) -> list[str]:
    reads = _MapReads(cast(list[Json], fields.get("calls")))
    try:
        ours = access_map.view_of(reads)
    except _NotRead:
        return ["calls"]
    return ([] if reads.same_reads() else ["calls"]) + ([] if _text(ours) == _text(output) else ["view"])


def compare(asked: Mapping[str, Json]) -> tuple[list[str], str | None]:
    """The parts of the server's answer the port does not agree with, or why it cannot know it."""
    fields, output = asked.get("input"), asked.get("output", UNDEFINED)
    if not isinstance(fields, dict):
        raise Malformed("input must be an object")
    shown = cast(dict[str, Json], fields)
    kind = shown.get("kind")
    if kind not in KINDS:
        raise Malformed("input.kind must name a grants computation")
    if kind in ("evaluate", "invokable", "accessMap") and not isinstance(shown.get("calls"), list):
        raise Malformed("input.calls must be a list")
    try:
        if kind == "accessMap":
            return _access_map(shown, output), None
        if kind == "configHash":
            return ([] if registry.config_hash(shown.get("config")) == output else ["hash"]), None
        if kind == "fingerprint":
            objects = shown.get("objects")
            if not isinstance(objects, list):
                raise Malformed("input.objects must be a list")
            return ([] if discovery.fingerprint(cast(list[Json], objects)) == output else ["fingerprint"]), None
        return _evaluate(shown, output), None
    except CollationUnavailable:
        return [], "collation"
