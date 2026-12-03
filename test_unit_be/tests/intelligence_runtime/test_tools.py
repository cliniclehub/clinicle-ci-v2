"""Tool registry: capability gating, KB/memory/webhook tools."""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

from app.intelligence_runtime.tools import (
    ToolContext,
    get_tool,
    run_tool,
    tools_for_context,
)


def _names(specs):
    return {spec.name for spec in specs}


def test_tools_for_context_gates_kb_and_memory():
    ctx = ToolContext(knowledge_base_id=None, memory_enabled=False)
    names = _names(tools_for_context(ctx))
    assert "kb_search" not in names
    assert "memory_read" not in names and "memory_write" not in names
    assert {"echo", "http_webhook"} <= names

    ctx = ToolContext(knowledge_base_id=uuid4(), memory_enabled=True)
    names = _names(tools_for_context(ctx))
    assert {"kb_search", "memory_read", "memory_write"} <= names


def test_tools_without_agent_are_read_only():
    ctx = ToolContext(knowledge_base_id=uuid4(), memory_enabled=True)
    names = _names(tools_for_context(ctx, has_agent=False))
    assert "memory_write" not in names and "http_webhook" not in names
    assert "kb_search" in names


def test_risk_levels():
    assert get_tool("kb_search").risk == "read"
    assert get_tool("memory_write").risk == "write"
    assert get_tool("http_webhook").risk == "external"


def test_kb_search_tool_returns_hits_and_citations():
    org, kb = uuid4(), uuid4()
    hit = SimpleNamespace(
        document_id=uuid4(), document_title="Doc", chunk_index=0, content="x" * 900, score=0.9
    )
    with patch(
        "app.v1.knowledge_base.services.KnowledgeBaseService.search",
        return_value=SimpleNamespace(hits=[hit]),
    ) as search:
        result = run_tool(
            "kb_search",
            {"query": "flu", "limit": 99},
            ToolContext(db=MagicMock(), organization_id=org, knowledge_base_id=kb),
        )
    assert result["ok"] is True
    assert len(result["hits"][0]["content"]) == 500
    assert result["citations"] == result["hits"]
    assert search.call_args.kwargs["limit"] == 10


def test_kb_search_requires_kb_and_query():
    ctx = ToolContext(db=MagicMock(), organization_id=uuid4(), knowledge_base_id=None)
    assert run_tool("kb_search", {"query": "x"}, ctx)["ok"] is False
    ctx.knowledge_base_id = uuid4()
    assert run_tool("kb_search", {"query": "  "}, ctx)["ok"] is False


def test_memory_write_and_read_tools():
    org, user = uuid4(), uuid4()
    now = datetime.now(timezone.utc)
    entry = SimpleNamespace(
        id=uuid4(), title="T", content="body", tags=["a"], created_at=now, topic=None, scope="org", agent_id=None
    )
    ctx = ToolContext(db=MagicMock(), organization_id=org, user_id=user, memory_enabled=True)
    with patch("app.v1.memory.services.MemoryService.create", return_value=entry) as create:
        written = run_tool(
            "memory_write", {"title": "T", "content": "body", "tags": ["a", 1]}, ctx
        )
    assert written == {"ok": True, "id": str(entry.id), "title": "T", "scope": "org"}
    assert create.call_args.args[3].tags == ["a", "1"]

    with patch("app.v1.memory.services.MemoryService.search", return_value=[entry]):
        read = run_tool("memory_read", {"query": "T"}, ctx)
    assert read["ok"] is True and read["entries"][0]["title"] == "T"


def test_memory_tools_respect_disabled_flag_and_validation():
    ctx = ToolContext(db=MagicMock(), organization_id=uuid4(), user_id=uuid4(), memory_enabled=False)
    assert run_tool("memory_read", {}, ctx)["ok"] is False
    assert run_tool("memory_write", {"title": "t", "content": "c"}, ctx)["ok"] is False
    ctx.memory_enabled = True
    assert run_tool("memory_write", {"title": "", "content": "c"}, ctx)["ok"] is False


def test_http_webhook_is_stubbed_and_validates_url():
    ok = run_tool("http_webhook", {"url": "https://example.com/hook", "method": "post"})
    assert ok["ok"] is True and ok["stubbed"] is True and ok["delivered"] is False
    assert run_tool("http_webhook", {"url": "ftp://x"})["ok"] is False
    assert run_tool("http_webhook", {"url": "https://x.io", "method": "DELETE"})["ok"] is False


def test_run_tool_swallows_handler_errors_without_leaking_details():
    db = MagicMock()
    ctx = ToolContext(db=db, organization_id=uuid4(), knowledge_base_id=uuid4())
    with patch(
        "app.v1.knowledge_base.services.KnowledgeBaseService.search",
        side_effect=RuntimeError("secret sql detail"),
    ):
        result = run_tool("kb_search", {"query": "x"}, ctx)
    assert result["ok"] is False
    assert "secret" not in result["error"]
    db.rollback.assert_called_once()
