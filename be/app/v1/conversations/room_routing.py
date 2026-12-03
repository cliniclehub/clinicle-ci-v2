"""Multi-agent room turn routing (ported from legacy room-mentions + room-queue)."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import List, Optional, Sequence
from uuid import UUID

ROUTING_MODES = ("mention", "round_robin", "all", "primary")
MENTION_PICKS_MAX = 20

# Single-token @handles for parse helpers; multi-word names are resolved via member catalog.
_MENTION_TOKEN_RE = re.compile(r"(?<![\w@])@([A-Za-z0-9][\w.-]{0,79})")


@dataclass(frozen=True)
class RoomMember:
    id: UUID
    name: str
    title: Optional[str] = None


@dataclass(frozen=True)
class RoomRouteDecision:
    """Who should answer this turn, and why."""

    agent_ids: List[UUID]
    reason: str  # mention | round_robin | all | primary | explicit | fallback
    queue: List[dict]


def parse_mention_names(text: str) -> List[str]:
    """Return single-token @mention handles in order (case-preserving first hit)."""
    seen = set()
    names: List[str] = []
    for match in _MENTION_TOKEN_RE.finditer(text or ""):
        name = match.group(1).strip()
        key = name.lower()
        if not name or key in seen:
            continue
        seen.add(key)
        names.append(name)
    return names


def resolve_mentions(
    text: str,
    members: Sequence[RoomMember],
    picked: Optional[Sequence[UUID]] = None,
) -> List[UUID]:
    """Match @names to room members. ``picked`` disambiguates shared names."""
    if not text or not members:
        return []
    candidates = sorted(
        [m for m in members if (m.name or "").strip()],
        key=lambda m: len(m.name.strip()),
        reverse=True,
    )
    picked_set = {p for p in (picked or [])}
    found: List[UUID] = []
    seen: set[UUID] = set()
    lower = text

    at = lower.find("@")
    while at != -1:
        if at > 0 and (lower[at - 1].isalnum() or lower[at - 1] in {"_", "@"}):
            at = lower.find("@", at + 1)
            continue
        hit: Optional[RoomMember] = None
        for member in candidates:
            name = member.name.strip()
            end = at + 1 + len(name)
            if lower[at + 1 : end].lower() != name.lower():
                continue
            if end < len(lower) and (lower[end].isalnum() or lower[end] in {"_", "-"}):
                continue
            sharing = [m for m in candidates if m.name.strip().lower() == name.lower()]
            if len(sharing) > 1:
                chosen = [m for m in sharing if m.id in picked_set]
                hit = chosen[0] if chosen else sharing[0]
            else:
                hit = member
            break
        if hit and hit.id not in seen:
            seen.add(hit.id)
            found.append(hit.id)
        at = lower.find("@", at + 1)
    return found


def build_queue(agent_ids: Sequence[UUID], running_index: int = 0) -> List[dict]:
    """Sequential room queue: one running, rest queued (legacy room-queue shape)."""
    entries: List[dict] = []
    total = len(agent_ids)
    for index, agent_id in enumerate(agent_ids):
        state = "running" if index == running_index else "queued"
        waiting_for = None
        if state == "queued" and index > 0:
            waiting_for = str(agent_ids[index - 1])
        entries.append(
            {
                "agentId": str(agent_id),
                "state": state,
                "position": index + 1,
                "of": total,
                **({"waitingForAgentId": waiting_for} if waiting_for else {}),
            }
        )
    return entries


def decide_responders(
    *,
    mode: str,
    routing_mode: str,
    primary_agent_id: Optional[UUID],
    participant_ids: Sequence[UUID],
    members: Sequence[RoomMember],
    message_text: str,
    explicit_targets: Optional[Sequence[UUID]] = None,
    mention_picks: Optional[Sequence[UUID]] = None,
    turn_cursor: int = 0,
) -> RoomRouteDecision:
    """Pick which agents answer a user message in a conversation/room."""
    participants = list(dict.fromkeys([*participant_ids]))
    if primary_agent_id and primary_agent_id not in participants:
        participants.insert(0, primary_agent_id)

    if mode != "room" or len(participants) <= 1:
        chosen = [primary_agent_id] if primary_agent_id else participants[:1]
        chosen = [a for a in chosen if a]
        return RoomRouteDecision(
            agent_ids=chosen,
            reason="primary" if chosen else "fallback",
            queue=build_queue(chosen),
        )

    member_ids = {m.id for m in members}
    allowed = [a for a in participants if a in member_ids] or participants

    if explicit_targets:
        targets = [a for a in explicit_targets if a in allowed]
        if targets:
            return RoomRouteDecision(
                agent_ids=list(dict.fromkeys(targets)),
                reason="explicit",
                queue=build_queue(list(dict.fromkeys(targets))),
            )

    mentioned = resolve_mentions(message_text, members, mention_picks)
    mentioned = [a for a in mentioned if a in allowed]
    if mentioned:
        return RoomRouteDecision(
            agent_ids=mentioned,
            reason="mention",
            queue=build_queue(mentioned),
        )

    routing = routing_mode if routing_mode in ROUTING_MODES else "mention"

    if routing == "all":
        return RoomRouteDecision(agent_ids=allowed, reason="all", queue=build_queue(allowed))

    if routing == "round_robin" and allowed:
        index = turn_cursor % len(allowed)
        chosen = [allowed[index]]
        return RoomRouteDecision(agent_ids=chosen, reason="round_robin", queue=build_queue(chosen))

    # mention (no hits) and primary fall back to the primary / first participant
    if primary_agent_id and primary_agent_id in allowed:
        chosen = [primary_agent_id]
    else:
        chosen = allowed[:1]
    return RoomRouteDecision(agent_ids=chosen, reason="primary", queue=build_queue(chosen))
