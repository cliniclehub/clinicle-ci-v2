from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional
from uuid import UUID

from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import BadRequestError, ConflictError, NotFoundError
from app.intelligence_runtime.agent_context import build_agent_context
from app.intelligence_runtime.approval_policy import (
    decide_tool_approval,
    normalize_approval_mode,
    tool_policy_for_agent,
)
from app.intelligence_runtime.prompt import build_system_prompt
from app.v1.agents.model import Agent, AgentRevision
from app.v1.agents.schema import (
    AgentCreate,
    AgentPromptPreview,
    AgentResponse,
    AgentRevisionResponse,
    AgentUpdate,
    AgentUsageResponse,
)

class_logger = get_logger(__name__)

_SCALAR_FIELDS = (
    "name",
    "title",
    "description",
    "instructions",
    "soul",
    "reply_style",
    "model_choice",
    "model_fallback",
    "approval_level",
    "visibility",
    "browser_enabled",
    "memory_enabled",
    "voice_enabled",
    "knowledge_base_id",
    "access_config",
    "is_active",
    "cwd",
)
#: Typed sections persisted as camelCase JSONB (validated by settings_schema models).
_SECTION_FIELDS = (
    "avatar",
    "computer",
    "mcp_servers",
    "connector_grants",
    "tool_scope",
    "outbound_policy",
    "chief_of_staff",
    "slack",
    "data_room",
)
_UPDATE_FIELDS = _SCALAR_FIELDS + _SECTION_FIELDS
_MAX_REVISIONS = 200


def _jsonable(value: Any) -> Any:
    if isinstance(value, UUID):
        return str(value)
    return value


def _snapshot(row: Any) -> Dict[str, Any]:
    return {field: _jsonable(getattr(row, field, None)) for field in _UPDATE_FIELDS}


def _section_value(payload_value: Any) -> Any:
    """Dump a validated section model to its stored camelCase JSON shape."""
    if hasattr(payload_value, "model_dump"):
        return payload_value.model_dump(by_alias=True, mode="json")
    if isinstance(payload_value, list):
        return [_section_value(v) for v in payload_value]
    return payload_value


class AgentService:
    #---------------------------------
    # CRUD
    #---------------------------------
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: UUID, payload: AgentCreate) -> AgentResponse:
        row = Agent(
            organization_id=organization_id,
            name=payload.name,
            title=payload.title,
            description=payload.description,
            instructions=payload.instructions or "",
            soul=payload.soul or "",
            reply_style=payload.reply_style,
            model_choice=payload.model_choice,
            model_fallback=payload.model_fallback or [],
            approval_level=payload.approval_level,
            visibility=payload.visibility,
            browser_enabled=payload.browser_enabled,
            memory_enabled=payload.memory_enabled,
            voice_enabled=payload.voice_enabled,
            knowledge_base_id=payload.knowledge_base_id,
            access_config=payload.access_config or {},
            is_active=payload.is_active,
            cwd=payload.cwd,
            created_by=user_id,
        )
        for field in _SECTION_FIELDS:
            setattr(row, field, _section_value(getattr(payload, field)))
        try:
            db.add(row)
            db.flush()
            AgentService._record_revision(db, row, user_id, "create", list(_UPDATE_FIELDS), {}, _snapshot(row))
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(f"An agent named '{payload.name}' already exists") from exc
        return AgentService._to_response(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[AgentResponse]:
        rows = (
            db.query(Agent)
            .filter(Agent.organization_id == organization_id)
            .order_by(Agent.name.asc())
            .all()
        )
        return [AgentService._to_response(row) for row in rows]

    @staticmethod
    def get(db: Session, organization_id: UUID, agent_id: UUID) -> AgentResponse:
        return AgentService._to_response(AgentService._get_or_404(db, organization_id, agent_id))

    @staticmethod
    def update(
        db: Session,
        organization_id: UUID,
        agent_id: UUID,
        payload: AgentUpdate,
        user_id: Optional[UUID] = None,
    ) -> AgentResponse:
        row = AgentService._get_or_404(db, organization_id, agent_id)
        data = payload.model_dump(exclude_unset=True)
        before = _snapshot(row)
        for field in _SCALAR_FIELDS:
            if field in data:
                setattr(row, field, data[field])
        for field in _SECTION_FIELDS:
            if field in data and data[field] is not None:
                setattr(row, field, _section_value(getattr(payload, field)))
        after = _snapshot(row)
        changed = [f for f in _UPDATE_FIELDS if before.get(f) != after.get(f)]
        try:
            if changed:
                AgentService._record_revision(db, row, user_id, "update", changed, before, after)
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("An agent with that name already exists") from exc
        return AgentService._to_response(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, agent_id: UUID) -> None:
        row = AgentService._get_or_404(db, organization_id, agent_id)
        db.delete(row)
        db.commit()

    #---------------------------------
    # History (changes / undo / rollback)
    #---------------------------------
    @staticmethod
    def list_revisions(
        db: Session, organization_id: UUID, agent_id: UUID, limit: int = 50
    ) -> List[AgentRevisionResponse]:
        AgentService._get_or_404(db, organization_id, agent_id)
        rows = (
            db.query(AgentRevision)
            .filter(AgentRevision.agent_id == agent_id, AgentRevision.organization_id == organization_id)
            .order_by(AgentRevision.id.desc())
            .limit(max(1, min(limit, _MAX_REVISIONS)))
            .all()
        )
        return [AgentService._revision_response(r) for r in rows]

    @staticmethod
    def restore_revision(
        db: Session,
        organization_id: UUID,
        agent_id: UUID,
        revision_id: int,
        user_id: Optional[UUID],
        target: str = "before",
    ) -> AgentResponse:
        """Undo one change (target='before') or roll the changed fields to that point ('after')."""
        if target not in ("before", "after"):
            raise BadRequestError("target must be 'before' or 'after'")
        row = AgentService._get_or_404(db, organization_id, agent_id)
        revision = (
            db.query(AgentRevision)
            .filter(
                AgentRevision.id == revision_id,
                AgentRevision.agent_id == agent_id,
                AgentRevision.organization_id == organization_id,
            )
            .first()
        )
        if not revision:
            raise NotFoundError("Revision not found")
        state = revision.before_state if target == "before" else revision.after_state
        if not isinstance(state, dict) or not state:
            raise BadRequestError("This revision has no restorable state for that target")
        before = _snapshot(row)
        restored: List[str] = []
        for field in revision.changed_fields or []:
            if field in state and field in _UPDATE_FIELDS and field != "name":
                value = state[field]
                if field == "knowledge_base_id" and value:
                    value = UUID(str(value))
                setattr(row, field, value)
                restored.append(field)
        after = _snapshot(row)
        changed = [f for f in restored if before.get(f) != after.get(f)]
        if changed:
            AgentService._record_revision(db, row, user_id, "restore", changed, before, after)
        db.commit()
        db.refresh(row)
        return AgentService._to_response(row)

    #---------------------------------
    # Overview: prompt preview + usage
    #---------------------------------
    @staticmethod
    def prompt_preview(db: Session, organization_id: UUID, agent_id: UUID) -> AgentPromptPreview:
        """Show what the model sees for this agent (no model call, no side effects)."""
        from app.intelligence_runtime.tools import ToolContext, tools_for_context

        row = AgentService._get_or_404(db, organization_id, agent_id)
        policy = tool_policy_for_agent(row)
        mode = normalize_approval_mode(row.approval_level)
        ctx = ToolContext(
            db=db,
            organization_id=organization_id,
            agent_id=row.id,
            knowledge_base_id=row.knowledge_base_id,
            memory_enabled=bool(row.memory_enabled),
            browser_enabled=bool(row.browser_enabled),
        )
        agent_ctx = build_agent_context(db, organization_id, row, "")
        tools = []
        for spec in tools_for_context(ctx, has_agent=True):
            decision = decide_tool_approval(mode, spec.name, spec.risk, policy)
            if decision == "deny":
                continue
            tools.append(
                {"name": spec.name, "description": spec.description, "risk": spec.risk, "approval": decision}
            )
        prompt, sections = build_system_prompt(row, "", agent_ctx, has_tools=bool(tools))
        access = row.access_config if isinstance(row.access_config, dict) else {}
        notes: List[str] = []
        if mode == "manual_only":
            notes.append("manual_only: every turn is held for a human; no model call is made.")
        if row.browser_enabled and not any(t["name"].startswith("browser_") for t in tools):
            notes.append("Browser is enabled for this agent but browser tools are off on this deployment.")
        return AgentPromptPreview(
            system_prompt=prompt,
            sections=sections,
            tools=tools,
            approval_mode=mode,
            model=row.model_choice,
            limits=access.get("turnBudget") if isinstance(access.get("turnBudget"), dict) else {},
            notes=notes,
        )

    @staticmethod
    def usage(db: Session, organization_id: UUID, agent_id: UUID, window_days: int = 30) -> AgentUsageResponse:
        from app.v1.conversations.model import Conversation, ConversationMessage
        from app.v1.intelligence_insights.model import IntelligenceUsageEvent

        AgentService._get_or_404(db, organization_id, agent_id)
        window_days = max(1, min(window_days, 365))
        since = datetime.now(timezone.utc) - timedelta(days=window_days)
        conv_ids = db.query(Conversation.id).filter(
            Conversation.organization_id == organization_id, Conversation.agent_id == agent_id
        )
        conversations = conv_ids.count()
        messages = (
            db.query(func.count(ConversationMessage.id))
            .filter(
                ConversationMessage.organization_id == organization_id,
                ConversationMessage.conversation_id.in_(conv_ids.subquery()),
                ConversationMessage.created_at >= since,
            )
            .scalar()
            or 0
        )
        tool_rows = (
            db.query(ConversationMessage.tool_calls)
            .filter(
                ConversationMessage.organization_id == organization_id,
                ConversationMessage.conversation_id.in_(conv_ids.subquery()),
                ConversationMessage.role == "assistant",
                ConversationMessage.created_at >= since,
            )
            .limit(2000)
            .all()
        )
        tool_calls = sum(len(r[0]) for r in tool_rows if isinstance(r[0], list))
        by_type = dict(
            db.query(IntelligenceUsageEvent.event_type, func.count(IntelligenceUsageEvent.id))
            .filter(
                IntelligenceUsageEvent.organization_id == organization_id,
                IntelligenceUsageEvent.resource_type == "conversation",
                IntelligenceUsageEvent.resource_id.in_(conv_ids.subquery()),
                IntelligenceUsageEvent.created_at >= since,
            )
            .group_by(IntelligenceUsageEvent.event_type)
            .all()
        )
        last_active = (
            db.query(func.max(ConversationMessage.created_at))
            .filter(
                ConversationMessage.organization_id == organization_id,
                ConversationMessage.conversation_id.in_(conv_ids.subquery()),
            )
            .scalar()
        )
        return AgentUsageResponse(
            agent_id=agent_id,
            window_days=window_days,
            conversations=conversations,
            messages=int(messages),
            tool_calls=tool_calls,
            by_event_type={k: int(v) for k, v in by_type.items()},
            last_active_at=last_active,
        )

    #---------------------------------
    # Internals
    #---------------------------------
    @staticmethod
    def _record_revision(
        db: Session,
        row: Agent,
        user_id: Optional[UUID],
        action: str,
        changed: List[str],
        before: Dict[str, Any],
        after: Dict[str, Any],
    ) -> None:
        db.add(
            AgentRevision(
                organization_id=row.organization_id,
                agent_id=row.id,
                changed_by=user_id,
                action=action,
                changed_fields=changed,
                before_state={k: before.get(k) for k in changed if k in before},
                after_state={k: after.get(k) for k in changed if k in after},
            )
        )

    @staticmethod
    def _get_or_404(db: Session, organization_id: UUID, agent_id: UUID) -> Agent:
        row = (
            db.query(Agent)
            .filter(Agent.id == agent_id, Agent.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Agent not found")
        return row

    @staticmethod
    def _revision_response(row: AgentRevision) -> AgentRevisionResponse:
        return AgentRevisionResponse(
            id=row.id,
            agent_id=row.agent_id,
            changed_by=row.changed_by,
            action=row.action,
            changed_fields=list(row.changed_fields or []),
            before_state=row.before_state or {},
            after_state=row.after_state or {},
            created_at=row.created_at,
        )

    @staticmethod
    def _to_response(row: Agent) -> AgentResponse:
        fallback = row.model_fallback if isinstance(row.model_fallback, list) else []
        access: Dict[str, Any] = row.access_config if isinstance(row.access_config, dict) else {}

        def section(name: str, default: Any) -> Any:
            value = getattr(row, name, None)
            return value if value is not None else default

        return AgentResponse(
            id=row.id,
            organization_id=row.organization_id,
            name=row.name,
            title=getattr(row, "title", None),
            description=row.description,
            instructions=row.instructions or "",
            soul=getattr(row, "soul", None) or "",
            reply_style=getattr(row, "reply_style", None) or "default",
            model_choice=row.model_choice,
            model_fallback=fallback,
            # Normalize legacy aliases (e.g. require_approval → ask) on read.
            approval_level=normalize_approval_mode(row.approval_level),
            visibility=getattr(row, "visibility", None) or "everyone",
            browser_enabled=bool(getattr(row, "browser_enabled", False)),
            memory_enabled=bool(getattr(row, "memory_enabled", True)),
            voice_enabled=bool(getattr(row, "voice_enabled", False)),
            knowledge_base_id=getattr(row, "knowledge_base_id", None),
            access_config=access,
            is_active=row.is_active,
            avatar=section("avatar", {}),
            computer=section("computer", {}),
            cwd=getattr(row, "cwd", None),
            mcp_servers=section("mcp_servers", []),
            connector_grants=section("connector_grants", []),
            tool_scope=section("tool_scope", {}),
            outbound_policy=section("outbound_policy", {}),
            chief_of_staff=section("chief_of_staff", {}),
            slack=section("slack", {}),
            data_room=section("data_room", {}),
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
