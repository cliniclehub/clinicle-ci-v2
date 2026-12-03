"""TurnEngine multi-step tool loop, budgets, approval holds, and resume."""

from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

from app.intelligence_runtime import turn_engine
from app.intelligence_runtime.settings_resolution import ResolvedTurnSettings
from app.intelligence_runtime.turn_engine import TurnBudget, TurnEngine, TurnEvent
from app.v1.knowledge_base.model_provider import ModelCompletion, ModelToolCall
from app.v1.tool_approvals.model import ToolApproval


class ScriptedProvider:
    """Returns queued completions and records each call (messages snapshot + tools)."""

    def __init__(self, completions, on_call=None):
        self.completions = list(completions)
        self.calls = []
        self.on_call = on_call

    def complete(self, messages, *, model=None, tools=None):
        self.calls.append({"messages": list(messages), "tools": tools, "model": model})
        if self.on_call:
            self.on_call(len(self.calls))
        return self.completions.pop(0)


def _text(content="done"):
    return ModelCompletion(content=content, provider="scripted", model="m", stubbed=False)


def _calls(*calls):
    return ModelCompletion(
        content="",
        provider="scripted",
        model="m",
        stubbed=False,
        tool_calls=[ModelToolCall(id=cid, name=name, arguments=args) for cid, name, args in calls],
    )


def _agent(**overrides):
    data = {
        "id": uuid4(),
        "organization_id": uuid4(),
        "approval_level": "full",
        "knowledge_base_id": None,
        "access_config": {},
        "soul": "",
        "instructions": "",
        "reply_style": "default",
        "model_choice": "platform-default",
        "memory_enabled": True,
    }
    data.update(overrides)
    return SimpleNamespace(**data)


def _db(agent):
    db = MagicMock()
    q = MagicMock()
    q.filter.return_value = q
    q.first.return_value = agent
    db.query.return_value = q
    return db


@contextmanager
def _env(provider):
    resolved = ResolvedTurnSettings(model=None, provider=provider, use_org_budget=False)
    with patch(
        "app.intelligence_runtime.turn_engine.DataProtectionService.assert_model_egress_allowed"
    ), patch(
        "app.intelligence_runtime.turn_engine.resolve_turn_settings", return_value=resolved
    ):
        yield


def _drain(gen):
    events = []
    try:
        while True:
            events.append(next(gen))
    except StopIteration as stop:
        return events, stop.value


def _run(db, agent, text="hi", **kwargs):
    return _drain(
        TurnEngine.run(
            db,
            organization_id=agent.organization_id,
            user_id=uuid4(),
            user_text=text,
            agent_id=agent.id,
            stream=True,
            **kwargs,
        )
    )


def _types(events):
    return [e.type for e in events]


#---------------------------------
# Multi-step loop
#---------------------------------
def test_tool_loop_executes_tool_and_feeds_result_back():
    agent = _agent()
    provider = ScriptedProvider([_calls(("c1", "echo", {"text": "ping"})), _text("final answer")])
    with _env(provider):
        events, result = _run(_db(agent), agent)

    assert result.assistant_text == "final answer"
    assert result.steps == 2
    assert result.approval_required is False
    assert result.tool_calls[0]["name"] == "echo"
    assert result.tool_calls[0]["status"] == "ok"
    assert _types(events).index("tool_call") < _types(events).index("tool_result")
    assert _types(events).count("step_start") == 2

    first, second = provider.calls
    assert first["tools"] and {t["name"] for t in first["tools"]} >= {"echo", "http_webhook"}
    roles = [m.role for m in second["messages"]]
    assert roles[-2:] == ["assistant", "tool"]
    assert second["messages"][-2].tool_calls[0].id == "c1"
    assert second["messages"][-1].tool_call_id == "c1"
    assert "ping" in second["messages"][-1].content


def test_no_tool_calls_is_single_step():
    agent = _agent()
    provider = ScriptedProvider([_text("hello")])
    with _env(provider):
        events, result = _run(_db(agent), agent)
    assert result.steps == 1 and result.tool_calls == []
    assert "assistant_delta" in _types(events) and _types(events)[-1] == "turn_end"


def test_multiple_calls_in_one_step_all_get_tool_messages():
    agent = _agent()
    provider = ScriptedProvider(
        [_calls(("a", "echo", {"text": "1"}), ("b", "echo", {"text": "2"})), _text()]
    )
    with _env(provider):
        _events, result = _run(_db(agent), agent)
    tool_msgs = [m for m in provider.calls[1]["messages"] if m.role == "tool"]
    assert [m.tool_call_id for m in tool_msgs] == ["a", "b"]
    assert result.steps == 2


def test_unknown_tool_returns_error_to_model_and_continues():
    agent = _agent()
    provider = ScriptedProvider([_calls(("x", "does_not_exist", {})), _text("ok")])
    with _env(provider):
        _events, result = _run(_db(agent), agent)
    assert result.tool_calls[0]["status"] == "error"
    assert "not available" in provider.calls[1]["messages"][-1].content
    assert result.assistant_text == "ok"


def test_kb_tool_citations_are_merged_without_duplicates():
    kb = uuid4()
    agent = _agent(knowledge_base_id=kb)
    hit = SimpleNamespace(
        document_id=uuid4(), document_title="Doc", chunk_index=0, content="abc", score=0.5
    )
    search = SimpleNamespace(hits=[hit])
    provider = ScriptedProvider([_calls(("k", "kb_search", {"query": "abc"})), _text()])
    with _env(provider), patch(
        "app.v1.knowledge_base.services.KnowledgeBaseService.search", return_value=search
    ):
        _events, result = _run(_db(agent), agent)
    assert len(result.citations) == 1
    assert result.tool_calls[0]["status"] == "ok"


def test_denied_tool_policy_blocks_exposure_and_execution():
    agent = _agent(access_config={"toolPolicy": {"deny": ["memory_write"]}})
    provider = ScriptedProvider([_calls(("m", "memory_write", {"title": "t", "content": "c"})), _text()])
    with _env(provider), patch("app.v1.memory.services.MemoryService.create") as create:
        _events, result = _run(_db(agent), agent)
    assert "memory_write" not in {t["name"] for t in provider.calls[0]["tools"]}
    assert result.tool_calls[0]["status"] == "error"
    create.assert_not_called()


#---------------------------------
# Budgets
#---------------------------------
def test_turn_budget_from_access_clamps_to_hard_caps():
    budget = TurnBudget.from_access(
        {"turnBudget": {"maxSteps": 999, "maxToolCalls": 0, "maxSeconds": "bad"}}
    )
    assert budget.max_steps == turn_engine.HARD_MAX_STEPS
    assert budget.max_tool_calls == turn_engine.DEFAULT_MAX_TOOL_CALLS
    assert budget.max_seconds == turn_engine.DEFAULT_MAX_SECONDS
    assert TurnBudget.from_access(None) == TurnBudget()


def test_max_steps_budget_forces_final_answer_without_tools():
    agent = _agent(access_config={"turnBudget": {"maxSteps": 2}})
    provider = ScriptedProvider(
        [
            _calls(("1", "echo", {"text": "a"})),
            _calls(("2", "echo", {"text": "b"})),
            _text("wrapped up"),
        ]
    )
    with _env(provider):
        events, result = _run(_db(agent), agent)
    assert result.budget_exhausted is True
    assert result.assistant_text == "wrapped up"
    assert result.steps == 2
    exceeded = [e for e in events if e.type == "budget_exceeded"]
    assert exceeded and exceeded[0].data["reason"] == "max_steps"
    final_call = provider.calls[-1]
    assert final_call["tools"] is None
    assert "budget" in final_call["messages"][-1].content.lower()


def test_max_tool_calls_budget_rejects_extra_calls():
    agent = _agent(access_config={"turnBudget": {"maxToolCalls": 1}})
    provider = ScriptedProvider(
        [_calls(("a", "echo", {"text": "1"}), ("b", "echo", {"text": "2"})), _text("fin")]
    )
    with _env(provider):
        events, result = _run(_db(agent), agent)
    statuses = [c["status"] for c in result.tool_calls]
    assert statuses == ["ok", "error"]
    assert result.budget_exhausted is True
    assert [e.data["reason"] for e in events if e.type == "budget_exceeded"] == ["max_tool_calls"]


def test_max_seconds_budget_stops_loop():
    agent = _agent(access_config={"turnBudget": {"maxSeconds": 5}})
    clock = {"t": 0.0}

    def advance(call_number):
        clock["t"] += 10.0

    provider = ScriptedProvider([_calls(("a", "echo", {"text": "1"})), _text("late")], on_call=advance)
    with _env(provider), patch.object(turn_engine, "_monotonic", lambda: clock["t"]):
        events, result = _run(_db(agent), agent)
    assert result.budget_exhausted is True
    assert [e.data["reason"] for e in events if e.type == "budget_exceeded"] == ["max_seconds"]


#---------------------------------
# Approval holds
#---------------------------------
def _hold_turn(agent, calls, db=None):
    db = db or _db(agent)
    provider = ScriptedProvider([_calls(*calls), _text("after approval")])
    with _env(provider):
        events, result = _run(db, agent)
    approvals = [c.args[0] for c in db.add.call_args_list if isinstance(c.args[0], ToolApproval)]
    return db, provider, events, result, approvals


def test_ask_mode_holds_write_tool_and_does_not_execute():
    agent = _agent(approval_level="ask")
    with patch("app.v1.memory.services.MemoryService.create") as create:
        db, provider, events, result, approvals = _hold_turn(
            agent, [("m1", "memory_write", {"title": "T", "content": "C"})]
        )
    create.assert_not_called()
    assert result.approval_required is True
    assert len(approvals) == 1 and result.approval_ids == [str(approvals[0].id)]
    held = approvals[0]
    assert held.tool_name == "memory_write" and held.risk == "write" and held.status == "pending"
    assert held.turn_state["pendingCalls"][0]["id"] == "m1"
    assert result.tool_calls[0]["status"] == "pending_approval"
    approval_event = next(e for e in events if e.type == "approval_required")
    assert approval_event.data["approvalId"] == str(held.id)
    assert len(provider.calls) == 1
    db.flush.assert_called()


def test_legacy_require_approval_alias_behaves_like_ask():
    agent = _agent(approval_level="require_approval")
    _db_, _p, _e, result, approvals = _hold_turn(
        agent, [("m1", "memory_write", {"title": "T", "content": "C"})]
    )
    assert result.approval_required is True and len(approvals) == 1


def test_read_tools_run_without_approval_in_ask_mode():
    agent = _agent(approval_level="ask")
    provider = ScriptedProvider([_calls(("e", "echo", {"text": "x"})), _text()])
    with _env(provider):
        _events, result = _run(_db(agent), agent)
    assert result.approval_required is False


def test_edits_mode_auto_runs_writes_but_holds_external():
    agent = _agent(approval_level="edits")
    entry = SimpleNamespace(id=uuid4(), title="T")
    provider = ScriptedProvider(
        [
            _calls(
                ("w", "memory_write", {"title": "T", "content": "C"}),
                ("h", "http_webhook", {"url": "https://example.com"}),
            ),
        ]
    )
    db = _db(agent)
    with _env(provider), patch("app.v1.memory.services.MemoryService.create", return_value=entry) as create:
        _events, result = _run(db, agent)
    create.assert_called_once()
    assert result.approval_required is True
    statuses = {c["name"]: c["status"] for c in result.tool_calls}
    assert statuses == {"memory_write": "ok", "http_webhook": "pending_approval"}
    held = [c.args[0] for c in db.add.call_args_list if isinstance(c.args[0], ToolApproval)][0]
    # memory_write already executed: only the held call remains pending.
    assert [c["id"] for c in held.turn_state["pendingCalls"]] == ["h"]
    tool_msgs = [m for m in held.turn_state["messages"] if m["role"] == "tool"]
    assert [m["toolCallId"] for m in tool_msgs] == ["w"]


def test_full_mode_never_holds():
    agent = _agent(approval_level="full")
    entry = SimpleNamespace(id=uuid4(), title="T")
    provider = ScriptedProvider(
        [_calls(("h", "http_webhook", {"url": "https://example.com"})), _text("sent")]
    )
    with _env(provider):
        _events, result = _run(_db(agent), agent)
    assert result.approval_required is False and result.assistant_text == "sent"


def test_custom_mode_always_ask_list_holds_read_tool():
    agent = _agent(
        approval_level="custom", access_config={"toolPolicy": {"alwaysAsk": ["echo"]}}
    )
    _db_, _p, _e, result, approvals = _hold_turn(agent, [("e", "echo", {"text": "x"})])
    assert result.approval_required is True and approvals[0].tool_name == "echo"


#---------------------------------
# Resume
#---------------------------------
def test_resume_approved_executes_tool_and_finishes_turn():
    agent = _agent(approval_level="ask")
    db, _provider, _events, _result, approvals = _hold_turn(
        agent, [("m1", "memory_write", {"title": "T", "content": "C"})]
    )
    held = approvals[0]
    entry = SimpleNamespace(id=uuid4(), title="T")
    provider = ScriptedProvider([_text("saved it")])
    user_id = uuid4()
    with _env(provider), patch(
        "app.v1.memory.services.MemoryService.create", return_value=entry
    ) as create:
        result = TurnEngine.resume(db, approval=held, approved=True, acting_user_id=user_id)

    create.assert_called_once()
    assert create.call_args.args[2] == user_id
    assert result.assistant_text == "saved it"
    assert result.approval_required is False
    assert held.result["ok"] is True
    assert result.tool_calls[0]["status"] == "ok"
    tool_msg = provider.calls[0]["messages"][-1]
    assert tool_msg.role == "tool" and tool_msg.tool_call_id == "m1"
    assert "ok" in tool_msg.content


def test_resume_denied_skips_execution_and_tells_model():
    agent = _agent(approval_level="ask")
    db, _provider, _events, _result, approvals = _hold_turn(
        agent, [("m1", "memory_write", {"title": "T", "content": "C"})]
    )
    held = approvals[0]
    provider = ScriptedProvider([_text("understood, not saving")])
    with _env(provider), patch("app.v1.memory.services.MemoryService.create") as create:
        result = TurnEngine.resume(db, approval=held, approved=False, acting_user_id=uuid4())
    create.assert_not_called()
    assert result.tool_calls[0]["status"] == "denied"
    assert "Denied" in provider.calls[0]["messages"][-1].content
    assert result.assistant_text == "understood, not saving"


def test_resume_continues_remaining_calls_and_can_hold_again():
    agent = _agent(approval_level="ask")
    db, _provider, _events, _result, approvals = _hold_turn(
        agent,
        [
            ("m1", "memory_write", {"title": "T", "content": "C"}),
            ("m2", "memory_write", {"title": "T2", "content": "C2"}),
        ],
    )
    first = approvals[0]
    assert [c["id"] for c in first.turn_state["pendingCalls"]] == ["m1", "m2"]

    entry = SimpleNamespace(id=uuid4(), title="T")
    provider = ScriptedProvider([])
    with _env(provider), patch("app.v1.memory.services.MemoryService.create", return_value=entry):
        result = TurnEngine.resume(db, approval=first, approved=True, acting_user_id=uuid4())

    # m2 needs its own approval, so the turn pauses again without calling the model.
    assert result.approval_required is True
    assert provider.calls == []
    new_approvals = [c.args[0] for c in db.add.call_args_list if isinstance(c.args[0], ToolApproval)]
    assert len(new_approvals) == 2 and new_approvals[1].turn_state["pendingCalls"][0]["id"] == "m2"
    statuses = {c["id"]: c["status"] for c in result.tool_calls}
    assert statuses == {"m1": "ok", "m2": "pending_approval"}


def test_resume_respects_budget_carried_in_state():
    agent = _agent(approval_level="ask", access_config={"turnBudget": {"maxSteps": 1}})
    db, _provider, _events, _result, approvals = _hold_turn(
        agent, [("m1", "memory_write", {"title": "T", "content": "C"})]
    )
    provider = ScriptedProvider([_text("wrap up")])
    entry = SimpleNamespace(id=uuid4(), title="T")
    with _env(provider), patch("app.v1.memory.services.MemoryService.create", return_value=entry):
        result = TurnEngine.resume(db, approval=approvals[0], approved=True, acting_user_id=uuid4())
    assert result.budget_exhausted is True
    assert provider.calls[0]["tools"] is None


def test_turn_event_sse_format():
    event = TurnEvent("tool_call", {"name": "echo"})
    assert event.to_sse() == 'event: tool_call\ndata: {"name": "echo"}\n\n'
