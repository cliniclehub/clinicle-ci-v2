"""Built-in tool registry for the Python agent runtime."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import urlparse
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.intelligence_runtime.browser.policy import browser_feature_enabled
from app.intelligence_runtime.approval_policy import (
    RISK_EXTERNAL,
    RISK_READ,
    RISK_WRITE,
)

class_logger = get_logger(__name__)

MAX_TOOL_RESULT_CHARS = 4000


@dataclass
class ToolContext:
    """Request-scoped context handed to tool handlers (tenant isolation lives here)."""

    db: Optional[Session] = None
    organization_id: Optional[UUID] = None
    user_id: Optional[UUID] = None
    agent_id: Optional[UUID] = None
    knowledge_base_id: Optional[UUID] = None
    conversation_id: Optional[UUID] = None
    memory_enabled: bool = True
    browser_enabled: bool = False


ToolHandler = Callable[[Dict[str, Any], ToolContext], Dict[str, Any]]


@dataclass
class ToolSpec:
    name: str
    description: str
    handler: ToolHandler
    risk: str = RISK_READ
    parameters: Optional[Dict[str, Any]] = None
    #: Capability gate: "kb" needs a knowledge base, "memory" needs agent memory enabled.
    requires: Optional[str] = None

    def model_schema(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "parameters": self.parameters or {"type": "object", "properties": {}},
        }


def _echo(args: Dict[str, Any], _ctx: ToolContext) -> Dict[str, Any]:
    return {"ok": True, "echo": args.get("text", "")}


def _list_capabilities(_args: Dict[str, Any], _ctx: ToolContext) -> Dict[str, Any]:
    return {
        "ok": True,
        "tools": [spec.name for spec in TOOL_REGISTRY],
    }


def _clamp_limit(value: Any, default: int, maximum: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(1, min(number, maximum))


def _kb_search(args: Dict[str, Any], ctx: ToolContext) -> Dict[str, Any]:
    from app.v1.knowledge_base.services import KnowledgeBaseService

    query = str(args.get("query") or "").strip()
    if not query:
        return {"ok": False, "error": "query is required"}
    if ctx.db is None or ctx.organization_id is None or ctx.knowledge_base_id is None:
        return {"ok": False, "error": "No knowledge base is attached to this conversation"}
    limit = _clamp_limit(args.get("limit"), 5, 10)
    search = KnowledgeBaseService.search(
        ctx.db, ctx.organization_id, ctx.knowledge_base_id, query, limit=limit
    )
    hits = [
        {
            "documentId": str(hit.document_id),
            "documentTitle": hit.document_title,
            "chunkIndex": hit.chunk_index,
            "content": hit.content[:500],
            "score": hit.score,
        }
        for hit in search.hits
    ]
    return {"ok": True, "hits": hits, "citations": hits}


def _memory_read(args: Dict[str, Any], ctx: ToolContext) -> Dict[str, Any]:
    from app.v1.memory.services import MemoryService

    if not ctx.memory_enabled:
        return {"ok": False, "error": "Memory is disabled for this agent"}
    if ctx.db is None or ctx.organization_id is None:
        return {"ok": False, "error": "Memory is unavailable"}
    limit = _clamp_limit(args.get("limit"), 5, 20)
    rows = MemoryService.search(
        ctx.db,
        ctx.organization_id,
        str(args.get("query") or ""),
        limit=limit,
        agent_id=ctx.agent_id,
    )
    return {
        "ok": True,
        "entries": [
            {
                "id": str(row.id),
                "title": row.title,
                "content": row.content[:1000],
                "tags": row.tags,
                "topic": row.topic,
                "scope": "agent" if row.agent_id else "org",
            }
            for row in rows
        ],
    }


def _memory_write(args: Dict[str, Any], ctx: ToolContext) -> Dict[str, Any]:
    from app.v1.memory.schema import MemoryCreate
    from app.v1.memory.services import MemoryService

    if not ctx.memory_enabled:
        return {"ok": False, "error": "Memory is disabled for this agent"}
    if ctx.db is None or ctx.organization_id is None or ctx.user_id is None:
        return {"ok": False, "error": "Memory is unavailable"}
    title = str(args.get("title") or "").strip()
    content = str(args.get("content") or "").strip()
    if not title or not content:
        return {"ok": False, "error": "title and content are required"}
    tags = args.get("tags")
    tag_list = [str(tag) for tag in tags][:20] if isinstance(tags, list) else []
    scope = str(args.get("scope") or "org").lower()
    kind = str(args.get("kind") or "note").lower()
    topic = str(args.get("topic") or "").strip() or None
    entry = MemoryService.create(
        ctx.db,
        ctx.organization_id,
        ctx.user_id,
        MemoryCreate(
            title=title[:255],
            content=content[:100000],
            tags=tag_list,
            agent_id=ctx.agent_id if scope == "agent" else None,
            kind=kind if kind in ("note", "topic", "journal") else "note",
            topic=topic,
        ),
    )
    return {"ok": True, "id": str(entry.id), "title": entry.title, "scope": scope}


def _skill_list(_args: Dict[str, Any], ctx: ToolContext) -> Dict[str, Any]:
    from app.v1.skills.services import SkillService

    if ctx.db is None or ctx.organization_id is None or ctx.agent_id is None:
        return {"ok": False, "error": "Skills are unavailable"}
    skills = SkillService.live_skills_for_agent(ctx.db, ctx.organization_id, ctx.agent_id)
    return {
        "ok": True,
        "skills": [
            {"slug": sk.slug, "name": sk.name, "description": sk.description or ""} for sk in skills[:50]
        ],
    }


def _skill_read(args: Dict[str, Any], ctx: ToolContext) -> Dict[str, Any]:
    from app.v1.skills.services import SkillService

    slug = str(args.get("slug") or "").strip()
    if not slug:
        return {"ok": False, "error": "slug is required"}
    if ctx.db is None or ctx.organization_id is None or ctx.agent_id is None:
        return {"ok": False, "error": "Skills are unavailable"}
    skill = SkillService.find_live_skill(ctx.db, ctx.organization_id, ctx.agent_id, slug)
    if skill is None:
        return {"ok": False, "error": f"Skill '{slug}' is not enabled for this agent"}
    return {"ok": True, "slug": skill.slug, "name": skill.name, "content": (skill.content or "")[:12000]}


def _memory_journal(args: Dict[str, Any], ctx: ToolContext) -> Dict[str, Any]:
    from app.v1.memory.schema import MemoryJournalCreate
    from app.v1.memory.services import MemoryService

    if not ctx.memory_enabled:
        return {"ok": False, "error": "Memory is disabled for this agent"}
    if ctx.db is None or ctx.organization_id is None:
        return {"ok": False, "error": "Memory is unavailable"}
    content = str(args.get("content") or "").strip()
    if not content:
        return {"ok": False, "error": "content is required"}
    entry = MemoryService.append_journal(
        ctx.db,
        ctx.organization_id,
        ctx.user_id,
        MemoryJournalCreate(
            content=content[:20000],
            agent_id=ctx.agent_id,
            topic=str(args.get("topic") or "").strip() or None,
        ),
    )
    return {"ok": True, "id": str(entry.id), "title": entry.title}


def _http_webhook(args: Dict[str, Any], _ctx: ToolContext) -> Dict[str, Any]:
    """Webhook stub: validates the request and records intent; never performs egress."""
    url = str(args.get("url") or "").strip()
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return {"ok": False, "error": "url must be an absolute http(s) URL"}
    method = str(args.get("method") or "POST").upper()
    if method not in ("GET", "POST", "PUT", "PATCH"):
        return {"ok": False, "error": "unsupported method"}
    return {
        "ok": True,
        "stubbed": True,
        "delivered": False,
        "method": method,
        "url": url,
        "note": "Webhook delivery is stubbed in the hosted runtime.",
    }


def _todo_write(args: Dict[str, Any], ctx: ToolContext) -> Dict[str, Any]:
    from app.v1.task_board.schema import TaskCreate
    from app.v1.task_board.services import TaskBoardService

    if ctx.db is None or ctx.organization_id is None or ctx.user_id is None:
        return {"ok": False, "error": "Task board is unavailable"}
    title = str(args.get("title") or "").strip()
    if not title:
        return {"ok": False, "error": "title is required"}
    status = str(args.get("status") or "todo").strip().lower()
    if status not in {"todo", "in_progress", "blocked", "done"}:
        status = "todo"
    row = TaskBoardService.create(
        ctx.db,
        ctx.organization_id,
        ctx.user_id,
        TaskCreate(
            title=title[:255],
            description=str(args.get("description") or "").strip() or None,
            status=status,
            sort_order=int(args.get("sortOrder") or 0),
        ),
    )
    return {"ok": True, "id": str(row.id), "title": row.title, "status": row.status}


def _todo_update(args: Dict[str, Any], ctx: ToolContext) -> Dict[str, Any]:
    from app.v1.task_board.schema import TaskUpdate
    from app.v1.task_board.services import TaskBoardService

    if ctx.db is None or ctx.organization_id is None:
        return {"ok": False, "error": "Task board is unavailable"}
    task_id = str(args.get("id") or "").strip()
    if not task_id:
        return {"ok": False, "error": "id is required"}
    try:
        tid = UUID(task_id)
    except ValueError:
        return {"ok": False, "error": "id must be a UUID"}
    payload = TaskUpdate(
        title=str(args["title"]).strip()[:255] if args.get("title") else None,
        description=str(args.get("description")).strip() if args.get("description") is not None else None,
        status=str(args.get("status")).strip().lower() if args.get("status") else None,
        sort_order=int(args["sortOrder"]) if args.get("sortOrder") is not None else None,
    )
    row = TaskBoardService.update(ctx.db, ctx.organization_id, tid, payload)
    return {"ok": True, "id": str(row.id), "title": row.title, "status": row.status}


TOOL_REGISTRY: List[ToolSpec] = [
    ToolSpec(
        name="echo",
        description="Echo a text payload (smoke-test tool).",
        handler=_echo,
        risk=RISK_READ,
        parameters={
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
    ),
    ToolSpec(
        name="list_capabilities",
        description="List registered runtime tools.",
        handler=_list_capabilities,
        risk=RISK_READ,
    ),
    ToolSpec(
        name="kb_search",
        description="Search the attached knowledge base and return cited excerpts.",
        handler=_kb_search,
        risk=RISK_READ,
        requires="kb",
        parameters={
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 10},
            },
            "required": ["query"],
        },
    ),
    ToolSpec(
        name="memory_read",
        description="Search organization memory entries (empty query returns the latest).",
        handler=_memory_read,
        risk=RISK_READ,
        requires="memory",
        parameters={
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 20},
            },
        },
    ),
    ToolSpec(
        name="memory_write",
        description="Save a durable memory entry for the organization.",
        handler=_memory_write,
        risk=RISK_WRITE,
        requires="memory",
        parameters={
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "content": {"type": "string"},
                "tags": {"type": "array", "items": {"type": "string"}},
                "scope": {"type": "string", "enum": ["org", "agent"]},
                "kind": {"type": "string", "enum": ["note", "topic", "journal"]},
                "topic": {"type": "string"},
            },
            "required": ["title", "content"],
        },
    ),
    ToolSpec(
        name="memory_journal",
        description="Append a dated journal entry to this agent's memory.",
        handler=_memory_journal,
        risk=RISK_WRITE,
        requires="memory",
        parameters={
            "type": "object",
            "properties": {"content": {"type": "string"}, "topic": {"type": "string"}},
            "required": ["content"],
        },
    ),
    ToolSpec(
        name="skill_list",
        description="List the approved skills enabled for this agent.",
        handler=_skill_list,
        risk=RISK_READ,
        requires="skills",
    ),
    ToolSpec(
        name="skill_read",
        description="Load the full procedure of an enabled skill by slug.",
        handler=_skill_read,
        risk=RISK_READ,
        requires="skills",
        parameters={
            "type": "object",
            "properties": {"slug": {"type": "string"}},
            "required": ["slug"],
        },
    ),
    ToolSpec(
        name="http_webhook",
        description="Send an HTTP webhook (stubbed: records intent, no network egress).",
        handler=_http_webhook,
        risk=RISK_EXTERNAL,
        parameters={
            "type": "object",
            "properties": {
                "url": {"type": "string"},
                "method": {"type": "string", "enum": ["GET", "POST", "PUT", "PATCH"]},
                "body": {"type": "object"},
            },
            "required": ["url"],
        },
    ),
    ToolSpec(
        name="todo_write",
        description="Create a task-board item (agent todo sync).",
        handler=_todo_write,
        risk=RISK_WRITE,
        parameters={
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "description": {"type": "string"},
                "status": {"type": "string", "enum": ["todo", "in_progress", "blocked", "done"]},
                "sortOrder": {"type": "integer"},
            },
            "required": ["title"],
        },
    ),
    ToolSpec(
        name="todo_update",
        description="Update a task-board item by id.",
        handler=_todo_update,
        risk=RISK_WRITE,
        parameters={
            "type": "object",
            "properties": {
                "id": {"type": "string"},
                "title": {"type": "string"},
                "description": {"type": "string"},
                "status": {"type": "string", "enum": ["todo", "in_progress", "blocked", "done"]},
                "sortOrder": {"type": "integer"},
            },
            "required": ["id"],
        },
    ),
]


def _register_browser_tools() -> None:
    """Browser tools exist in the registry only; exposure is gated per agent + feature flag."""
    from app.intelligence_runtime.browser.tools import BROWSER_TOOL_DEFS

    for definition in BROWSER_TOOL_DEFS:
        TOOL_REGISTRY.append(
            ToolSpec(
                name=definition["name"],
                description=definition["description"],
                handler=definition["handler"],
                risk=definition["risk"],
                parameters=definition["parameters"],
                requires="browser",
            )
        )


_register_browser_tools()


def get_tool(name: str) -> Optional[ToolSpec]:
    for spec in TOOL_REGISTRY:
        if spec.name == name:
            return spec
    return None


def tools_for_context(ctx: ToolContext, *, has_agent: bool = True) -> List[ToolSpec]:
    """Tools the model may call in this context (capability-gated)."""
    specs: List[ToolSpec] = []
    for spec in TOOL_REGISTRY:
        if spec.requires == "kb" and ctx.knowledge_base_id is None:
            continue
        if spec.requires == "memory" and not ctx.memory_enabled:
            continue
        if spec.requires == "skills" and ctx.agent_id is None:
            continue
        if spec.requires == "browser" and not (ctx.browser_enabled and browser_feature_enabled()):
            continue
        if not has_agent and spec.risk != RISK_READ:
            continue
        specs.append(spec)
    return specs


def run_tool(
    name: str,
    args: Dict[str, Any] | None = None,
    ctx: Optional[ToolContext] = None,
) -> Dict[str, Any]:
    spec = get_tool(name)
    if spec is None:
        return {"ok": False, "error": f"Unknown tool: {name}"}
    try:
        return spec.handler(args or {}, ctx or ToolContext())
    except Exception:  # noqa: BLE001 - tool failures must not crash the turn
        class_logger.get_method_logger("run_tool").error(
            "Tool execution failed", extra={"tool": name}, exc_info=True
        )
        if ctx is not None and ctx.db is not None:
            try:
                ctx.db.rollback()
            except Exception:  # noqa: BLE001
                pass
        return {"ok": False, "error": f"Tool '{name}' failed"}
