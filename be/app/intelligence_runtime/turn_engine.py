"""Agent turn engine — behavioral port of legacy Node turns (Python-only).

A turn is a bounded loop: the model may request tools, tools execute (or are held
for human approval per the agent's approval mode), results are fed back, and the
loop continues until the model answers or a budget is exhausted.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, Generator, List, Optional, Tuple
from uuid import UUID, uuid4

from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import AuthorizationError
from app.intelligence_runtime.agent_context import build_agent_context
from app.intelligence_runtime.approval_policy import (
    DECISION_ALLOW,
    DECISION_DENY,
    MODE_ASK,
    MODE_MANUAL_ONLY,
    decide_tool_approval,
    is_tool_allowed,
    normalize_approval_mode,
    tool_policy_for_agent,
)
from app.intelligence_runtime.prompt import build_system_prompt
from app.intelligence_runtime.settings_resolution import resolve_turn_settings
from app.intelligence_runtime.providers import with_fallbacks
from app.intelligence_runtime.tools import (
    MAX_TOOL_RESULT_CHARS,
    ToolContext,
    ToolSpec,
    run_tool,
    tools_for_context,
)
from app.v1.agents.model import Agent
from app.v1.data_protection.services import DataProtectionService
from app.v1.knowledge_base.model_provider import (
    ModelCompletion,
    ModelMessage,
    ModelProvider,
    ModelToolCall,
    StubModelProvider,
)
from app.v1.knowledge_base.services import KnowledgeBaseService
from app.v1.tool_approvals.model import ToolApproval

class_logger = get_logger(__name__)

DEFAULT_MAX_STEPS = 6
HARD_MAX_STEPS = 12
DEFAULT_MAX_TOOL_CALLS = 12
HARD_MAX_TOOL_CALLS = 40
DEFAULT_MAX_SECONDS = 90.0
HARD_MAX_SECONDS = 300.0

STATUS_OK = "ok"
STATUS_ERROR = "error"
STATUS_DENIED = "denied"
STATUS_PENDING = "pending_approval"

_monotonic = time.monotonic


@dataclass
class TurnEvent:
    type: str
    data: Dict[str, Any] = field(default_factory=dict)

    def to_sse(self) -> str:
        return f"event: {self.type}\ndata: {json.dumps(self.data, default=str)}\n\n"


@dataclass
class TurnResult:
    assistant_text: str
    citations: List[Dict[str, Any]]
    approval_required: bool
    tool_calls: List[Dict[str, Any]]
    provider: str
    stubbed: bool
    steps: int = 0
    budget_exhausted: bool = False
    approval_ids: List[str] = field(default_factory=list)


@dataclass
class TurnBudget:
    """Per-turn limits (steps = model round-trips). Clamped to hard caps."""

    max_steps: int = DEFAULT_MAX_STEPS
    max_tool_calls: int = DEFAULT_MAX_TOOL_CALLS
    max_seconds: float = DEFAULT_MAX_SECONDS

    @staticmethod
    def _clamp(value: Any, default: float, hard: float) -> float:
        try:
            number = float(value)
        except (TypeError, ValueError):
            return default
        if number < 1:
            return default
        return min(number, hard)

    @classmethod
    def from_access(cls, access_config: Any) -> "TurnBudget":
        raw = access_config.get("turnBudget") if isinstance(access_config, dict) else None
        if not isinstance(raw, dict):
            return cls()
        return cls(
            max_steps=int(cls._clamp(raw.get("maxSteps"), DEFAULT_MAX_STEPS, HARD_MAX_STEPS)),
            max_tool_calls=int(
                cls._clamp(raw.get("maxToolCalls"), DEFAULT_MAX_TOOL_CALLS, HARD_MAX_TOOL_CALLS)
            ),
            max_seconds=cls._clamp(raw.get("maxSeconds"), DEFAULT_MAX_SECONDS, HARD_MAX_SECONDS),
        )

    @classmethod
    def from_org_defaults(
        cls,
        *,
        max_tool_steps: Optional[int] = None,
        max_turn_seconds: Optional[int] = None,
    ) -> "TurnBudget":
        """Org bot-defaults limits when the agent has no access_config.turnBudget."""
        return cls(
            max_steps=int(cls._clamp(max_tool_steps, DEFAULT_MAX_STEPS, HARD_MAX_STEPS)),
            max_tool_calls=int(cls._clamp(max_tool_steps, DEFAULT_MAX_TOOL_CALLS, HARD_MAX_TOOL_CALLS)),
            max_seconds=cls._clamp(max_turn_seconds, DEFAULT_MAX_SECONDS, HARD_MAX_SECONDS),
        )


@dataclass
class TurnState:
    """Resumable loop state (JSON-serializable for approval holds)."""

    messages: List[ModelMessage]
    knowledge_base_id: Optional[str] = None
    pending_calls: List[ModelToolCall] = field(default_factory=list)
    steps: int = 0
    tool_calls_used: int = 0
    tool_log: List[Dict[str, Any]] = field(default_factory=list)
    citations: List[Dict[str, Any]] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "messages": [_message_to_dict(m) for m in self.messages],
            "knowledgeBaseId": self.knowledge_base_id,
            "pendingCalls": [_call_to_dict(c) for c in self.pending_calls],
            "steps": self.steps,
            "toolCallsUsed": self.tool_calls_used,
            "toolLog": self.tool_log,
            "citations": self.citations,
        }

    @classmethod
    def from_dict(cls, raw: Dict[str, Any]) -> "TurnState":
        return cls(
            messages=[_message_from_dict(m) for m in raw.get("messages", [])],
            knowledge_base_id=raw.get("knowledgeBaseId"),
            pending_calls=[_call_from_dict(c) for c in raw.get("pendingCalls", [])],
            steps=int(raw.get("steps", 0)),
            tool_calls_used=int(raw.get("toolCallsUsed", 0)),
            tool_log=list(raw.get("toolLog", [])),
            citations=list(raw.get("citations", [])),
        )


def _call_to_dict(call: ModelToolCall) -> Dict[str, Any]:
    return {"id": call.id, "name": call.name, "arguments": call.arguments}


def _call_from_dict(raw: Dict[str, Any]) -> ModelToolCall:
    args = raw.get("arguments")
    return ModelToolCall(
        id=str(raw.get("id") or uuid4()),
        name=str(raw.get("name") or ""),
        arguments=args if isinstance(args, dict) else {},
    )


def _message_to_dict(message: ModelMessage) -> Dict[str, Any]:
    return {
        "role": message.role,
        "content": message.content,
        "toolCalls": [_call_to_dict(c) for c in message.tool_calls],
        "toolCallId": message.tool_call_id,
        "name": message.name,
    }


def _message_from_dict(raw: Dict[str, Any]) -> ModelMessage:
    return ModelMessage(
        role=str(raw.get("role") or "user"),
        content=str(raw.get("content") or ""),
        tool_calls=[_call_from_dict(c) for c in raw.get("toolCalls", [])],
        tool_call_id=raw.get("toolCallId"),
        name=raw.get("name"),
    )


@dataclass
class _Runtime:
    """Everything the loop needs that is not part of resumable state."""

    db: Session
    organization_id: UUID
    user_id: UUID
    agent: Optional[Agent]
    conversation_id: Optional[UUID]
    mode: str
    policy: Dict[str, Any]
    budget: TurnBudget
    tool_ctx: ToolContext
    tools: Dict[str, ToolSpec]
    provider: ModelProvider
    model: Optional[str]
    started: float = field(default_factory=lambda: _monotonic())

    def elapsed(self) -> float:
        return _monotonic() - self.started


def _truncate(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _preview(value: Any, limit: int = 400) -> str:
    try:
        rendered = json.dumps(value, default=str)
    except (TypeError, ValueError):
        rendered = str(value)
    return _truncate(rendered, limit)


def _tool_message_content(result: Dict[str, Any]) -> str:
    # Citations are surfaced to the UI; the model already sees the hits.
    payload = {k: v for k, v in result.items() if k != "citations"}
    return _truncate(json.dumps(payload, default=str), MAX_TOOL_RESULT_CHARS)


def _merge_citations(state: TurnState, new_items: Any) -> None:
    if not isinstance(new_items, list):
        return
    seen = {(c.get("documentId"), c.get("chunkIndex")) for c in state.citations}
    for item in new_items:
        if not isinstance(item, dict):
            continue
        key = (item.get("documentId"), item.get("chunkIndex"))
        if key not in seen:
            seen.add(key)
            state.citations.append(item)


def _upsert_log(state: TurnState, entry: Dict[str, Any]) -> None:
    for index, existing in enumerate(state.tool_log):
        if existing.get("id") == entry.get("id"):
            state.tool_log[index] = {**existing, **entry}
            return
    state.tool_log.append(entry)


class TurnEngine:
    """Runs one user→assistant turn with a bounded tool loop and approval gating."""

    #---------------------------------
    # Public API
    #---------------------------------
    @staticmethod
    def run(
        db: Session,
        *,
        organization_id: UUID,
        user_id: UUID,
        user_text: str,
        agent_id: Optional[UUID] = None,
        knowledge_base_id: Optional[UUID] = None,
        conversation_id: Optional[UUID] = None,
        stream: bool = False,
    ) -> TurnResult | Generator[TurnEvent, None, TurnResult]:
        gen = TurnEngine._run_streaming(
            db,
            organization_id=organization_id,
            user_id=user_id,
            user_text=user_text,
            agent_id=agent_id,
            knowledge_base_id=knowledge_base_id,
            conversation_id=conversation_id,
        )
        return gen if stream else TurnEngine._collect(gen)

    @staticmethod
    def resume(
        db: Session,
        *,
        approval: ToolApproval,
        approved: bool,
        acting_user_id: UUID,
        stream: bool = False,
    ) -> TurnResult | Generator[TurnEvent, None, TurnResult]:
        """Continue a turn that was held for approval (executes or denies the held call)."""
        gen = TurnEngine._resume_streaming(
            db, approval=approval, approved=approved, acting_user_id=acting_user_id
        )
        return gen if stream else TurnEngine._collect(gen)

    @staticmethod
    def _collect(gen: Generator[TurnEvent, None, TurnResult]) -> TurnResult:
        try:
            while True:
                next(gen)
        except StopIteration as stop:
            result = stop.value
        assert result is not None
        return result

    #---------------------------------
    # Turn start
    #---------------------------------
    @staticmethod
    def _run_streaming(
        db: Session,
        *,
        organization_id: UUID,
        user_id: UUID,
        user_text: str,
        agent_id: Optional[UUID],
        knowledge_base_id: Optional[UUID],
        conversation_id: Optional[UUID] = None,
    ) -> Generator[TurnEvent, None, TurnResult]:
        yield TurnEvent("turn_start", {"organizationId": str(organization_id)})

        agent = TurnEngine._load_agent(db, organization_id, agent_id)
        mode = normalize_approval_mode(agent.approval_level if agent else None)

        if mode == MODE_MANUAL_ONLY:
            yield TurnEvent(
                "approval_required",
                {
                    "reason": "Agent is set to manual_only",
                    "approvalLevel": agent.approval_level if agent else MODE_MANUAL_ONLY,
                },
            )
            result = TurnResult(
                assistant_text="This agent requires manual handling before a reply can be generated.",
                citations=[],
                approval_required=True,
                tool_calls=[],
                provider="runtime",
                stubbed=True,
            )
            yield TurnEvent("assistant_message", {"content": result.assistant_text})
            yield TurnEvent("turn_end", {"approvalRequired": True})
            return result

        kb_id = knowledge_base_id or (agent.knowledge_base_id if agent else None)
        rt = TurnEngine._build_runtime(
            db,
            organization_id=organization_id,
            user_id=user_id,
            agent=agent,
            kb_id=kb_id,
            conversation_id=conversation_id,
            mode=mode,
        )

        state = TurnState(messages=[], knowledge_base_id=str(kb_id) if kb_id else None)
        knowledge_context = ""
        if kb_id:
            search = KnowledgeBaseService.search(db, organization_id, kb_id, user_text, limit=5)
            state.citations = [
                {
                    "documentId": str(hit.document_id),
                    "documentTitle": hit.document_title,
                    "chunkIndex": hit.chunk_index,
                    "content": hit.content[:500],
                    "score": hit.score,
                }
                for hit in search.hits
            ]
            knowledge_context = "\n\n".join(hit.content for hit in search.hits)
            yield TurnEvent("citations", {"citations": state.citations})

        agent_ctx = build_agent_context(db, organization_id, agent, user_text)
        if agent_ctx.memory_entry_ids or agent_ctx.skill_slugs:
            yield TurnEvent(
                "agent_context",
                {
                    "memoryEntryIds": agent_ctx.memory_entry_ids,
                    "skillSlugs": agent_ctx.skill_slugs,
                },
            )

        access = agent.access_config if agent and isinstance(agent.access_config, dict) else {}
        if access.get("autoEcho"):
            echo_args = {"text": user_text[:200]}
            echo_result = run_tool("echo", echo_args, rt.tool_ctx)
            state.tool_log.append(
                {
                    "id": f"auto-{uuid4().hex[:8]}",
                    "name": "echo",
                    "arguments": echo_args,
                    "risk": "read",
                    "status": STATUS_OK,
                    "ok": bool(echo_result.get("ok")),
                    "resultPreview": _preview(echo_result),
                }
            )
            yield TurnEvent("tool_result", {"name": "echo", "result": echo_result})

        system_prompt, _sections = build_system_prompt(
            agent, knowledge_context, agent_ctx, has_tools=bool(rt.tools)
        )
        state.messages = [
            ModelMessage(role="system", content=system_prompt),
            ModelMessage(role="user", content=user_text),
        ]
        yield TurnEvent("model_start", {"model": rt.model or "platform-default"})
        return (yield from TurnEngine._drive(rt, state))

    @staticmethod
    def _resume_streaming(
        db: Session,
        *,
        approval: ToolApproval,
        approved: bool,
        acting_user_id: UUID,
    ) -> Generator[TurnEvent, None, TurnResult]:
        yield TurnEvent(
            "turn_start",
            {
                "organizationId": str(approval.organization_id),
                "resumed": True,
                "approvalId": str(approval.id),
            },
        )
        state = TurnState.from_dict(approval.turn_state if isinstance(approval.turn_state, dict) else {})
        agent = TurnEngine._load_agent(db, approval.organization_id, approval.agent_id)
        mode = normalize_approval_mode(agent.approval_level if agent else None)
        kb_id = UUID(state.knowledge_base_id) if state.knowledge_base_id else None
        rt = TurnEngine._build_runtime(
            db,
            organization_id=approval.organization_id,
            user_id=acting_user_id,
            agent=agent,
            kb_id=kb_id,
            conversation_id=approval.conversation_id,
            mode=mode,
        )
        yield TurnEvent("model_start", {"model": rt.model or "platform-default"})

        if state.pending_calls:
            held = state.pending_calls[0]
            _outcome, tool_result = yield from TurnEngine._handle_call(
                rt, state, held, approved=approved
            )
            state.pending_calls.pop(0)
            approval.result = tool_result
        return (yield from TurnEngine._drive(rt, state))

    #---------------------------------
    # Runtime assembly
    #---------------------------------
    @staticmethod
    def _load_agent(db: Session, organization_id: UUID, agent_id: Optional[UUID]) -> Optional[Agent]:
        if not agent_id:
            return None
        return (
            db.query(Agent)
            .filter(Agent.id == agent_id, Agent.organization_id == organization_id)
            .first()
        )

    @staticmethod
    def _build_runtime(
        db: Session,
        *,
        organization_id: UUID,
        user_id: UUID,
        agent: Optional[Agent],
        kb_id: Optional[UUID],
        conversation_id: Optional[UUID],
        mode: str,
    ) -> _Runtime:
        access = agent.access_config if agent and isinstance(agent.access_config, dict) else {}
        policy = tool_policy_for_agent(agent) if agent else {}
        tool_ctx = ToolContext(
            db=db,
            organization_id=organization_id,
            user_id=user_id,
            agent_id=agent.id if agent else None,
            knowledge_base_id=kb_id,
            conversation_id=conversation_id,
            memory_enabled=bool(getattr(agent, "memory_enabled", True)) if agent else True,
            browser_enabled=bool(getattr(agent, "browser_enabled", False)) if agent else False,
        )
        tools = {
            spec.name: spec
            for spec in tools_for_context(tool_ctx, has_agent=agent is not None)
            if is_tool_allowed(spec.name, policy)
        }

        egress_allowed = True
        try:
            DataProtectionService.assert_model_egress_allowed(db, organization_id, "conversation")
        except AuthorizationError:
            egress_allowed = False

        resolved = resolve_turn_settings(
            db,
            organization_id,
            agent_model_choice=agent.model_choice if agent else None,
            access_config=access,
            egress_allowed=egress_allowed,
        )
        if not egress_allowed:
            provider: ModelProvider = StubModelProvider()
        else:
            provider = with_fallbacks(db, organization_id, agent, resolved.provider)

        if isinstance(access, dict) and isinstance(access.get("turnBudget"), dict):
            budget = TurnBudget.from_access(access)
        elif resolved.use_org_budget:
            budget = TurnBudget.from_org_defaults(
                max_tool_steps=resolved.max_tool_steps,
                max_turn_seconds=resolved.max_turn_seconds,
            )
        else:
            budget = TurnBudget()

        model = resolved.model

        return _Runtime(
            db=db,
            organization_id=organization_id,
            user_id=user_id,
            agent=agent,
            conversation_id=conversation_id,
            mode=mode or MODE_ASK,
            policy=policy,
            budget=budget,
            tool_ctx=tool_ctx,
            tools=tools,
            provider=provider,
            model=model,
        )

    #---------------------------------
    # Tool loop
    #---------------------------------
    @staticmethod
    def _budget_reason(rt: _Runtime, state: TurnState) -> Optional[str]:
        if state.steps >= rt.budget.max_steps:
            return "max_steps"
        if state.tool_calls_used >= rt.budget.max_tool_calls:
            return "max_tool_calls"
        if rt.elapsed() >= rt.budget.max_seconds:
            return "max_seconds"
        return None

    @staticmethod
    def _drive(rt: _Runtime, state: TurnState) -> Generator[TurnEvent, None, TurnResult]:
        """Run tool calls + model steps until a final answer, a hold, or a budget stop."""
        exhausted = False
        completion: Optional[ModelCompletion] = None
        schemas = [spec.model_schema() for spec in rt.tools.values()]

        while True:
            while state.pending_calls:
                call = state.pending_calls[0]
                outcome, _result = yield from TurnEngine._handle_call(rt, state, call)
                if outcome == "held":
                    return TurnEngine._held_result(state)
                state.pending_calls.pop(0)

            reason = TurnEngine._budget_reason(rt, state)
            if reason:
                exhausted = True
                yield TurnEvent(
                    "budget_exceeded",
                    {
                        "reason": reason,
                        "steps": state.steps,
                        "toolCalls": state.tool_calls_used,
                    },
                )
                final_messages = state.messages + [
                    ModelMessage(
                        role="user",
                        content=(
                            "Tool budget reached. Provide your final answer now using "
                            "what you have; do not call more tools."
                        ),
                    )
                ]
                completion = rt.provider.complete(final_messages, model=rt.model)
                break

            state.steps += 1
            yield TurnEvent("step_start", {"step": state.steps})
            completion = rt.provider.complete(
                state.messages, model=rt.model, tools=schemas or None
            )
            if not completion.tool_calls:
                break
            state.messages.append(
                ModelMessage(
                    role="assistant",
                    content=completion.content or "",
                    tool_calls=list(completion.tool_calls),
                )
            )
            state.pending_calls = list(completion.tool_calls)

        return (yield from TurnEngine._finish(state, completion, exhausted))

    @staticmethod
    def _handle_call(
        rt: _Runtime,
        state: TurnState,
        call: ModelToolCall,
        *,
        approved: Optional[bool] = None,
    ) -> Generator[TurnEvent, None, Tuple[str, Optional[Dict[str, Any]]]]:
        """Execute, deny, or hold one tool call. Returns (outcome, tool_result)."""
        spec = rt.tools.get(call.name)
        risk = spec.risk if spec else "read"
        entry: Dict[str, Any] = {
            "id": call.id,
            "name": call.name,
            "arguments": call.arguments,
            "risk": risk,
        }

        result: Dict[str, Any]
        status: str
        if spec is None:
            result, status = {"ok": False, "error": f"Tool '{call.name}' is not available"}, STATUS_ERROR
        elif state.tool_calls_used >= rt.budget.max_tool_calls:
            result, status = {"ok": False, "error": "Tool call budget exceeded"}, STATUS_ERROR
        elif approved is False:
            result, status = {"ok": False, "denied": True, "error": "Denied by a human reviewer"}, STATUS_DENIED
        else:
            decision = decide_tool_approval(rt.mode, call.name, risk, rt.policy)
            if decision == DECISION_DENY:
                result, status = {"ok": False, "denied": True, "error": "Denied by agent tool policy"}, STATUS_DENIED
            elif decision == DECISION_ALLOW or approved is True:
                yield TurnEvent(
                    "tool_call",
                    {"id": call.id, "name": call.name, "arguments": call.arguments, "risk": risk},
                )
                result = run_tool(call.name, call.arguments, rt.tool_ctx)
                state.tool_calls_used += 1
                status = STATUS_OK if result.get("ok") else STATUS_ERROR
                _merge_citations(state, result.get("citations"))
            else:
                approval_id = TurnEngine._hold(rt, state, call, risk, entry)
                yield TurnEvent(
                    "approval_required",
                    {
                        "approvalId": str(approval_id),
                        "toolName": call.name,
                        "arguments": call.arguments,
                        "risk": risk,
                        "reason": f"Approval mode '{rt.mode}' requires approval for {risk} tools",
                    },
                )
                return "held", None

        entry.update(
            {"status": status, "ok": bool(result.get("ok")), "resultPreview": _preview(result)}
        )
        _upsert_log(state, entry)
        state.messages.append(
            ModelMessage(
                role="tool",
                content=_tool_message_content(result),
                tool_call_id=call.id,
                name=call.name,
            )
        )
        yield TurnEvent(
            "tool_result",
            {
                "id": call.id,
                "name": call.name,
                "ok": bool(result.get("ok")),
                "status": status,
                "result": result,
            },
        )
        return "done", result

    @staticmethod
    def _hold(
        rt: _Runtime,
        state: TurnState,
        call: ModelToolCall,
        risk: str,
        entry: Dict[str, Any],
    ) -> UUID:
        approval_id = uuid4()
        entry.update({"status": STATUS_PENDING, "approvalId": str(approval_id)})
        _upsert_log(state, entry)
        approval = ToolApproval(
            id=approval_id,
            organization_id=rt.organization_id,
            agent_id=rt.agent.id if rt.agent else None,
            conversation_id=rt.conversation_id,
            requested_by=rt.user_id,
            tool_name=call.name,
            tool_args=call.arguments,
            risk=risk,
            status="pending",
            turn_state=state.to_dict(),
        )
        rt.db.add(approval)
        rt.db.flush()
        class_logger.get_method_logger("_hold").info(
            "Tool call held for approval",
            extra={"approval_id": str(approval_id), "tool": call.name, "risk": risk},
        )
        return approval_id

    #---------------------------------
    # Results
    #---------------------------------
    @staticmethod
    def _held_result(state: TurnState) -> TurnResult:
        pending = [e for e in state.tool_log if e.get("status") == STATUS_PENDING]
        names = ", ".join(f"`{e.get('name')}`" for e in pending) or "a tool"
        return TurnResult(
            assistant_text=f"Waiting for approval to run {names}.",
            citations=state.citations,
            approval_required=True,
            tool_calls=state.tool_log,
            provider="runtime",
            stubbed=False,
            steps=state.steps,
            approval_ids=[str(e["approvalId"]) for e in pending if e.get("approvalId")],
        )

    @staticmethod
    def _finish(
        state: TurnState,
        completion: Optional[ModelCompletion],
        exhausted: bool,
    ) -> Generator[TurnEvent, None, TurnResult]:
        assert completion is not None
        text = completion.content or ""

        # Pseudo-stream the final text in chunks for SSE consumers.
        chunk_size = 80
        for i in range(0, len(text), chunk_size):
            yield TurnEvent("assistant_delta", {"content": text[i : i + chunk_size]})

        result = TurnResult(
            assistant_text=text,
            citations=state.citations,
            approval_required=False,
            tool_calls=state.tool_log,
            provider=completion.provider,
            stubbed=completion.stubbed,
            steps=state.steps,
            budget_exhausted=exhausted,
        )
        yield TurnEvent(
            "assistant_message",
            {
                "content": result.assistant_text,
                "citations": state.citations,
                "toolCalls": state.tool_log,
                "provider": completion.provider,
                "stubbed": completion.stubbed,
            },
        )
        yield TurnEvent(
            "turn_end",
            {
                "approvalRequired": False,
                "stubbed": completion.stubbed,
                "steps": state.steps,
                "budgetExhausted": exhausted,
            },
        )
        return result


def apply_approval_decision(
    approval: ToolApproval, *, approved: bool, user_id: UUID, note: Optional[str]
) -> None:
    """Stamp a decision on the approval row (caller commits)."""
    approval.status = "approved" if approved else "denied"
    approval.decided_by = user_id
    approval.decided_at = datetime.now(timezone.utc)
    approval.decision_note = note
