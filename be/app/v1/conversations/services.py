from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, Generator, List, Optional, Sequence
from uuid import UUID

from sqlalchemy import func
from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import NotFoundError, ValidationError
from app.intelligence_runtime.turn_engine import TurnEngine, TurnEvent, TurnResult
from app.v1.agents.model import Agent
from app.v1.conversations.model import Conversation, ConversationMessage
from app.v1.conversations.room_routing import RoomMember, decide_responders
from app.v1.conversations.schema import (
    ConversationCreate,
    ConversationDetailResponse,
    ConversationMessageCreate,
    ConversationMessageResponse,
    ConversationResponse,
    ConversationUpdate,
    MessageSearchResponse,
)
from app.v1.data_protection.services import DataProtectionService
from app.v1.intelligence_insights.schema import UsageEventCreate
from app.v1.intelligence_insights.services import InsightsService

class_logger = get_logger(__name__)


def _as_uuid_list(raw: Any) -> List[UUID]:
    if not raw:
        return []
    out: List[UUID] = []
    for item in raw:
        try:
            out.append(item if isinstance(item, UUID) else UUID(str(item)))
        except (TypeError, ValueError):
            continue
    return list(dict.fromkeys(out))


class ConversationService:
    @staticmethod
    def create(
        db: Session, organization_id: UUID, user_id: UUID, payload: ConversationCreate
    ) -> ConversationResponse:
        participants = _as_uuid_list(payload.participant_agent_ids)
        if payload.agent_id and payload.agent_id not in participants:
            participants = [payload.agent_id, *participants]
        ConversationService._assert_agents(db, organization_id, participants)
        if payload.channel_hook_id:
            ConversationService._assert_channel_hook(db, organization_id, payload.channel_hook_id)

        row = Conversation(
            organization_id=organization_id,
            title=payload.title,
            agent_id=payload.agent_id or (participants[0] if participants else None),
            knowledge_base_id=payload.knowledge_base_id,
            mode=payload.mode,
            participant_agent_ids=[str(a) for a in participants],
            routing_mode=payload.routing_mode,
            channel_hook_id=payload.channel_hook_id,
            room_settings=payload.room_settings or {},
            created_by=user_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return ConversationService._to_conversation(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[ConversationResponse]:
        rows = (
            db.query(Conversation)
            .filter(Conversation.organization_id == organization_id)
            .order_by(Conversation.updated_at.desc())
            .all()
        )
        return [ConversationService._to_conversation(row) for row in rows]

    @staticmethod
    def update(
        db: Session, organization_id: UUID, conversation_id: UUID, payload: ConversationUpdate
    ) -> ConversationResponse:
        row = ConversationService._get_or_404(db, organization_id, conversation_id)
        data = payload.model_dump(exclude_unset=True)
        if "title" in data and data["title"] is not None:
            row.title = data["title"].strip() or row.title
        if "agent_id" in data:
            if data["agent_id"] is not None:
                ConversationService._assert_agents(db, organization_id, [data["agent_id"]])
            row.agent_id = data["agent_id"]
        if "knowledge_base_id" in data:
            row.knowledge_base_id = data["knowledge_base_id"]
        if "participant_agent_ids" in data and data["participant_agent_ids"] is not None:
            participants = _as_uuid_list(data["participant_agent_ids"])
            ConversationService._assert_agents(db, organization_id, participants)
            if row.mode == "room" and len(participants) < 2:
                raise ValidationError("room mode requires at least two participants")
            row.participant_agent_ids = [str(a) for a in participants]
        if "routing_mode" in data and data["routing_mode"] is not None:
            row.routing_mode = data["routing_mode"]
        if "channel_hook_id" in data:
            if data["channel_hook_id"] is not None:
                ConversationService._assert_channel_hook(db, organization_id, data["channel_hook_id"])
            row.channel_hook_id = data["channel_hook_id"]
        if "room_settings" in data and data["room_settings"] is not None:
            row.room_settings = data["room_settings"]
        if "status" in data and data["status"] is not None:
            row.status = data["status"]
        db.commit()
        db.refresh(row)
        return ConversationService._to_conversation(row)

    @staticmethod
    def get_detail(
        db: Session,
        organization_id: UUID,
        conversation_id: UUID,
        *,
        after_id: Optional[int] = None,
        pinned_only: bool = False,
    ) -> ConversationDetailResponse:
        row = ConversationService._get_or_404(db, organization_id, conversation_id)
        query = db.query(ConversationMessage).filter(
            ConversationMessage.organization_id == organization_id,
            ConversationMessage.conversation_id == conversation_id,
        )
        if after_id is not None:
            query = query.filter(ConversationMessage.id > after_id)
        if pinned_only:
            query = query.filter(ConversationMessage.pinned.is_(True))
        messages = query.order_by(ConversationMessage.id.asc()).limit(500).all()
        return ConversationDetailResponse(
            conversation=ConversationService._to_conversation(row),
            messages=[ConversationService._to_message(m) for m in messages],
            queue=[],
        )

    @staticmethod
    def search_messages(
        db: Session,
        organization_id: UUID,
        conversation_id: UUID,
        query: str,
        *,
        limit: int = 50,
    ) -> MessageSearchResponse:
        ConversationService._get_or_404(db, organization_id, conversation_id)
        needle = (query or "").strip()
        if not needle:
            return MessageSearchResponse(query=needle, messages=[], total=0)
        pattern = f"%{needle}%"
        base = db.query(ConversationMessage).filter(
            ConversationMessage.organization_id == organization_id,
            ConversationMessage.conversation_id == conversation_id,
            ConversationMessage.content.ilike(pattern),
        )
        total = base.count()
        rows = base.order_by(ConversationMessage.id.desc()).limit(min(max(limit, 1), 100)).all()
        rows.reverse()
        return MessageSearchResponse(
            query=needle,
            messages=[ConversationService._to_message(m) for m in rows],
            total=total,
        )

    @staticmethod
    def set_pin(
        db: Session,
        organization_id: UUID,
        conversation_id: UUID,
        message_id: int,
        pinned: bool,
    ) -> ConversationMessageResponse:
        ConversationService._get_or_404(db, organization_id, conversation_id)
        msg = (
            db.query(ConversationMessage)
            .filter(
                ConversationMessage.id == message_id,
                ConversationMessage.conversation_id == conversation_id,
                ConversationMessage.organization_id == organization_id,
            )
            .first()
        )
        if not msg:
            raise NotFoundError("Message not found")
        msg.pinned = bool(pinned)
        db.commit()
        db.refresh(msg)
        return ConversationService._to_message(msg)

    @staticmethod
    def ensure_exists(db: Session, organization_id: UUID, conversation_id: UUID) -> None:
        ConversationService._get_or_404(db, organization_id, conversation_id)

    @staticmethod
    def delete(db: Session, organization_id: UUID, conversation_id: UUID) -> None:
        row = ConversationService._get_or_404(db, organization_id, conversation_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def post_message(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        conversation_id: UUID,
        payload: ConversationMessageCreate,
    ) -> ConversationDetailResponse:
        conversation = ConversationService._get_or_404(db, organization_id, conversation_id)
        user_msg = ConversationService._save_user_message(
            db, organization_id, user_id, conversation, payload.content
        )
        decision = ConversationService._route(db, organization_id, conversation, payload)
        for agent_id in decision.agent_ids:
            turn = TurnEngine.run(
                db,
                organization_id=organization_id,
                user_id=user_id,
                user_text=user_msg.content,
                agent_id=agent_id,
                knowledge_base_id=conversation.knowledge_base_id,
                conversation_id=conversation.id,
                stream=False,
            )
            assistant = ConversationService._save_assistant_turn(
                db,
                organization_id,
                user_id,
                conversation,
                user_msg.content,
                turn,
                agent_id=agent_id,
                route_reason=decision.reason,
            )
            if payload.deliver_outbound:
                ConversationService._maybe_deliver(
                    db, organization_id, user_id, conversation, assistant
                )
        ConversationService._advance_cursor(db, conversation, decision.agent_ids, decision.reason)
        return ConversationService.get_detail(db, organization_id, conversation.id)

    #---------------------------------
    # Streaming (SSE) turn
    #---------------------------------
    @staticmethod
    def post_message_stream(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        conversation_id: UUID,
        payload: ConversationMessageCreate,
    ) -> Generator[TurnEvent, None, None]:
        """Persist the user message, stream room/direct turns, then persist replies."""
        method_logger = class_logger.get_method_logger("post_message_stream")
        conversation = ConversationService._get_or_404(db, organization_id, conversation_id)
        user_msg = ConversationService._save_user_message(
            db, organization_id, user_id, conversation, payload.content
        )
        yield TurnEvent(
            "user_message",
            {"id": user_msg.id, "content": user_msg.content, "conversationId": str(conversation.id)},
        )

        decision = ConversationService._route(db, organization_id, conversation, payload)
        yield TurnEvent(
            "room_route",
            {
                "reason": decision.reason,
                "agentIds": [str(a) for a in decision.agent_ids],
                "queue": decision.queue,
            },
        )

        ok = True
        for index, agent_id in enumerate(decision.agent_ids):
            queue = [
                {
                    **entry,
                    "state": "running"
                    if entry.get("agentId") == str(agent_id)
                    else ("done" if i < index else entry.get("state")),
                }
                for i, entry in enumerate(decision.queue)
            ]
            yield TurnEvent(
                "room_queue",
                {"queue": queue, "agentId": str(agent_id), "position": index + 1},
            )
            turn: Optional[TurnResult] = None
            try:
                gen = TurnEngine.run(
                    db,
                    organization_id=organization_id,
                    user_id=user_id,
                    user_text=user_msg.content,
                    agent_id=agent_id,
                    knowledge_base_id=conversation.knowledge_base_id,
                    conversation_id=conversation.id,
                    stream=True,
                )
                try:
                    while True:
                        event = next(gen)
                        # Tag streamed events with the speaking agent for the FE.
                        if isinstance(event.data, dict) and "agentId" not in event.data:
                            event.data = {**event.data, "agentId": str(agent_id)}
                        yield event
                except StopIteration as stop:
                    turn = stop.value
            except Exception:  # noqa: BLE001
                method_logger.error(
                    "Streaming turn failed",
                    extra={"conversation_id": str(conversation_id), "agent_id": str(agent_id)},
                    exc_info=True,
                )
                db.rollback()
                yield TurnEvent(
                    "error",
                    {"message": "The assistant could not complete this turn.", "agentId": str(agent_id)},
                )
                ok = False
                break

            if turn is None:
                ok = False
                break

            assistant_msg = ConversationService._save_assistant_turn(
                db,
                organization_id,
                user_id,
                conversation,
                user_msg.content,
                turn,
                agent_id=agent_id,
                route_reason=decision.reason,
            )
            if payload.deliver_outbound:
                ConversationService._maybe_deliver(
                    db, organization_id, user_id, conversation, assistant_msg
                )
            yield TurnEvent(
                "assistant_saved",
                {
                    "id": assistant_msg.id,
                    "agentId": str(agent_id),
                    "approvalRequired": turn.approval_required,
                    "approvalIds": turn.approval_ids,
                },
            )

        ConversationService._advance_cursor(db, conversation, decision.agent_ids, decision.reason)
        yield TurnEvent("done", {"ok": ok})

    #---------------------------------
    # Routing / outbound helpers
    #---------------------------------
    @staticmethod
    def _route(
        db: Session,
        organization_id: UUID,
        conversation: Conversation,
        payload: ConversationMessageCreate,
    ):
        participants = _as_uuid_list(conversation.participant_agent_ids)
        members = ConversationService._load_members(db, organization_id, participants, conversation.agent_id)
        return decide_responders(
            mode=getattr(conversation, "mode", None) or "direct",
            routing_mode=getattr(conversation, "routing_mode", None) or "mention",
            primary_agent_id=conversation.agent_id,
            participant_ids=participants,
            members=members,
            message_text=payload.content,
            explicit_targets=payload.target_agent_ids,
            mention_picks=payload.mention_picks,
            turn_cursor=int(getattr(conversation, "turn_cursor", 0) or 0),
        )

    @staticmethod
    def _load_members(
        db: Session,
        organization_id: UUID,
        participant_ids: Sequence[UUID],
        primary: Optional[UUID],
    ) -> List[RoomMember]:
        ids = list(dict.fromkeys([*participant_ids, *([primary] if primary else [])]))
        if not ids:
            return []
        rows = (
            db.query(Agent)
            .filter(Agent.organization_id == organization_id, Agent.id.in_(ids))
            .all()
        )
        by_id = {r.id: r for r in rows}
        return [
            RoomMember(id=agent_id, name=by_id[agent_id].name, title=by_id[agent_id].title)
            for agent_id in ids
            if agent_id in by_id
        ]

    @staticmethod
    def _advance_cursor(
        db: Session,
        conversation: Conversation,
        agent_ids: Sequence[UUID],
        reason: str,
    ) -> None:
        if (getattr(conversation, "routing_mode", None) or "") != "round_robin":
            return
        if reason != "round_robin" or not agent_ids:
            return
        participants = _as_uuid_list(conversation.participant_agent_ids)
        if not participants:
            return
        try:
            index = participants.index(agent_ids[0])
        except ValueError:
            index = int(conversation.turn_cursor or 0)
        conversation.turn_cursor = (index + 1) % len(participants)
        db.commit()

    @staticmethod
    def _maybe_deliver(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        conversation: Conversation,
        message: ConversationMessage,
    ) -> None:
        try:
            from app.v1.channels.services import ChannelService

            ChannelService.deliver_for_conversation(
                db,
                organization_id,
                user_id,
                conversation,
                message.content,
                message_id=message.id,
                agent_id=message.agent_id,
            )
        except Exception:  # noqa: BLE001 - outbound must not fail the chat turn
            class_logger.get_method_logger("_maybe_deliver").warning(
                "Outbound delivery failed",
                extra={"conversation_id": str(conversation.id)},
                exc_info=True,
            )

    #---------------------------------
    # Persistence helpers
    #---------------------------------
    @staticmethod
    def _save_user_message(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        conversation: Conversation,
        content: str,
    ) -> ConversationMessage:
        protected = DataProtectionService.protect_text(
            db,
            organization_id,
            text=content,
            purpose="conversation",
            actor_user_id=user_id,
            resource_type="conversation",
            resource_id=conversation.id,
            commit=False,
        )
        user_msg = ConversationMessage(
            conversation_id=conversation.id,
            organization_id=organization_id,
            role="user",
            content=protected.text,
            citations=[],
            tool_calls=[],
            agent_id=None,
            pinned=False,
            metadata_={},
            created_by=user_id,
        )
        db.add(user_msg)
        db.commit()
        db.refresh(user_msg)
        return user_msg

    @staticmethod
    def _save_assistant_turn(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        conversation: Conversation,
        user_text: str,
        turn: TurnResult,
        *,
        agent_id: Optional[UUID] = None,
        route_reason: Optional[str] = None,
    ) -> ConversationMessage:
        assistant_msg = ConversationMessage(
            conversation_id=conversation.id,
            organization_id=organization_id,
            role="assistant",
            content=turn.assistant_text,
            citations=turn.citations,
            tool_calls=turn.tool_calls,
            agent_id=agent_id or conversation.agent_id,
            pinned=False,
            metadata_={"routeReason": route_reason} if route_reason else {},
            created_by=None,
        )
        db.add(assistant_msg)
        conversation.title = conversation.title or "Conversation"
        if conversation.title == "New conversation":
            conversation.title = user_text[:80]
        conversation.updated_at = datetime.now(timezone.utc)
        db.commit()
        db.refresh(assistant_msg)

        InsightsService.record_usage(
            db,
            organization_id,
            UsageEventCreate(
                event_type="conversation.message",
                resource_type="conversation",
                resource_id=conversation.id,
                metadata={
                    "stubbed": turn.stubbed,
                    "provider": turn.provider,
                    "approvalRequired": turn.approval_required,
                    "steps": turn.steps,
                    "budgetExhausted": turn.budget_exhausted,
                    "agentId": str(agent_id) if agent_id else None,
                    "routeReason": route_reason,
                    "mode": getattr(conversation, "mode", "direct"),
                },
            ),
            actor_user_id=user_id,
        )
        InsightsService.record_trace(
            db,
            organization_id,
            trace_type="conversation.reply",
            resource_type="conversation",
            resource_id=conversation.id,
            detail={
                "provider": turn.provider,
                "stubbed": turn.stubbed,
                "toolCalls": turn.tool_calls,
                "steps": turn.steps,
                "agentId": str(agent_id) if agent_id else None,
                "routeReason": route_reason,
            },
        )
        return assistant_msg

    @staticmethod
    def _assert_agents(db: Session, organization_id: UUID, agent_ids: Sequence[UUID]) -> None:
        if not agent_ids:
            return
        count = (
            db.query(func.count(Agent.id))
            .filter(Agent.organization_id == organization_id, Agent.id.in_(list(agent_ids)))
            .scalar()
        )
        if int(count or 0) != len(set(agent_ids)):
            raise NotFoundError("One or more agents were not found in this organization")

    @staticmethod
    def _assert_channel_hook(db: Session, organization_id: UUID, hook_id: UUID) -> None:
        from app.v1.channels.model import ChannelHook

        exists = (
            db.query(ChannelHook.id)
            .filter(ChannelHook.id == hook_id, ChannelHook.organization_id == organization_id)
            .first()
        )
        if not exists:
            raise NotFoundError("Channel hook not found")

    @staticmethod
    def _get_or_404(db: Session, organization_id: UUID, conversation_id: UUID) -> Conversation:
        row = (
            db.query(Conversation)
            .filter(
                Conversation.id == conversation_id,
                Conversation.organization_id == organization_id,
            )
            .first()
        )
        if not row:
            raise NotFoundError("Conversation not found")
        return row

    @staticmethod
    def _to_conversation(row: Conversation) -> ConversationResponse:
        return ConversationResponse(
            id=row.id,
            organization_id=row.organization_id,
            title=row.title,
            agent_id=row.agent_id,
            knowledge_base_id=row.knowledge_base_id,
            status=row.status,
            mode=getattr(row, "mode", None) or "direct",
            participant_agent_ids=_as_uuid_list(getattr(row, "participant_agent_ids", None)),
            routing_mode=getattr(row, "routing_mode", None) or "mention",
            turn_cursor=int(getattr(row, "turn_cursor", 0) or 0),
            channel_hook_id=getattr(row, "channel_hook_id", None),
            room_settings=getattr(row, "room_settings", None) or {},
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    @staticmethod
    def _to_message(row: ConversationMessage) -> ConversationMessageResponse:
        meta = getattr(row, "metadata_", None)
        if meta is None:
            meta = getattr(row, "metadata", None) or {}
        return ConversationMessageResponse(
            id=row.id,
            conversation_id=row.conversation_id,
            organization_id=row.organization_id,
            role=row.role,
            content=row.content,
            citations=row.citations or [],
            tool_calls=row.tool_calls or [],
            agent_id=getattr(row, "agent_id", None),
            pinned=bool(getattr(row, "pinned", False)),
            metadata=meta if isinstance(meta, dict) else {},
            created_by=row.created_by,
            created_at=row.created_at,
        )
