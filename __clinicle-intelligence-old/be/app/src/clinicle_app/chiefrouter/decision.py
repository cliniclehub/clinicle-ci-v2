"""What the Chief's harness does with a routing decision: a port of be/ai/server/chief-router/decision.ts."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Final, cast

from ..core.jscompat import js_trim
from ..core.jsregex import js_regex

FAN_OUT: Final = 4
_QUESTION_MARK: Final = js_regex("[?\u061f]\\s*$", "u")
_QUESTION_WORD: Final = js_regex(
    "^\\s*(?:\u00bf\\s*)?(?:what|which|who|whom|whose|when|where|how|why|is|are|was|were|does|do|did|can|could|may|might|must|will|would|should|qu\u00e9|cu\u00e1l|qui\u00e9n|cu\u00e1ndo|d\u00f3nde|c\u00f3mo|por qu\u00e9|cu\u00e1nto|cu\u00e1nta|cu\u00e1ntos|cu\u00e1ntas|\u0647\u0644|\u0645\u0646|\u0645\u062a\u0649|\u0643\u0645|\u0643\u064a\u0641|\u0645\u0627\u0630\u0627|\u0645\u0627|\u0623\u064a\u0646|\u0644\u0645\u0627\u0630\u0627)(?!\\p{L})",  # noqa: E501
    "iu",
)


def looks_like_question(text: str) -> bool:
    """A question is consulted; an instruction is work."""
    line = js_trim(text)
    return bool(_QUESTION_MARK.search(line) or _QUESTION_WORD.search(line))


def planned_handoffs(decision: Mapping[str, object], question: str) -> list[dict[str, object]]:
    kind = decision["kind"]
    if kind == "single":
        return [{"botIds": [decision["botId"]], "message": question, "consult": looks_like_question(question)}]
    if kind == "parts":
        by_bot: dict[str, list[str]] = {}
        for part in cast(list[dict[str, object]], decision["parts"]):
            bot = part["botId"]
            if not bot:
                continue
            by_bot.setdefault(cast(str, bot), []).append(cast(str, part["question"]))
        return [
            {"botIds": [bot], "message": " ".join(parts), "consult": all(looks_like_question(part) for part in parts)}
            for bot, parts in by_bot.items()
        ]
    if kind == "choose":
        bots = cast(list[str], decision["botIds"])[:FAN_OUT]
        if not bots:
            return []
        briefs = {
            clause["botId"]: clause["text"]
            for clause in cast(list[dict[str, str]], decision.get("clauses") or [])
            if clause["botId"] in bots
        }
        planned: dict[str, object] = {"botIds": bots, "message": question, "consult": True}
        if briefs:
            planned["briefs"] = briefs
        return [planned]
    return []
