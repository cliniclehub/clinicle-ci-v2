"""A list naming several teammates' subjects, handed out clause by clause: a port of
be/ai/server/chief-router/clauses.ts."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Final

from ..core.jscompat import js_trim
from ..core.jsregex import js_regex
from .tokens import routing_terms

REFERS_BACK: Final = js_regex(
    "\\b(?:it|its|they|them|their|these|those|that|same|su|sus|eso|esto|ello)\\b|(?<!\\p{L})(?:\u0630\u0644\u0643|\u0647\u0630\u0627|\u0647\u0630\u0647|\u062a\u0644\u0643)(?!\\p{L})",
    "iu",
)
_SEPARATOR: Final = js_regex("\\s*[,;\u060c\u061b]\\s*|\\s+(?=(?:and|y|\u0648)\\s+)", "iu")
_CONJUNCTION: Final = js_regex("^(?:and|y|\u0648)\\s+", "iu")
_LEAD_IN: Final = js_regex("^([^,;\u060c\u061b:\uff1a]{1,80}[:\uff1a])\\s*(\\S[\\s\\S]*)$", "u")

Owner = tuple[str, frozenset[str]]  # a bot, and the subject words it holds that the others in its group do not


def list_items(line: str) -> tuple[str, list[str]]:
    """The lead-in and the items of a list."""
    text = js_trim(line)
    match = _LEAD_IN.search(text)
    lead = js_trim(match[1]) if match else ""
    rest = match[2] if match else text
    items: list[str] = []
    for raw in _SEPARATOR.split(rest):
        piece = js_trim(_CONJUNCTION.sub("", raw, count=1))
        if not piece:
            continue
        if items and REFERS_BACK.search(piece):
            return lead, [rest]
        if items and not routing_terms(piece):
            items[-1] += f" {piece}"
        else:
            items.append(piece)
    return lead, items


def clauses_for(line: str, owners: Sequence[Owner]) -> list[dict[str, str]] | None:
    """Each bot's own clauses of a list, with the lead-in, when at least two bots get a part of the line and not all
    of it; None means every bot gets the whole line."""
    lead, items = list_items(line)
    if len(items) < 2 or len(owners) < 2:
        return None
    named: list[set[str]] = []
    for item in items:
        words = routing_terms(item)
        named.append({bot for bot, terms in owners if any(word in terms for word in words)})
    clauses: list[dict[str, str]] = []
    for bot, _ in owners:
        own = [item for index, item in enumerate(items) if bot in named[index]]
        if own and len(own) < len(items):
            clauses.append({"botId": bot, "text": " ".join(part for part in (lead, ", ".join(own)) if part)})
    return clauses if len(clauses) >= 2 else None
