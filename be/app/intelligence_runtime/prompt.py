"""System prompt assembly shared by the turn engine and the Bot Settings prompt preview."""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

from app.intelligence_runtime.agent_context import AgentContext

Section = Dict[str, Any]

TOOLS_NOTE = (
    "Tools: you may call the provided tools when they help. "
    "Tools that change data may be held for human approval; "
    "if a tool is denied, answer without it."
)


def build_system_prompt(
    agent: Any,
    knowledge_context: str = "",
    agent_context: Optional[AgentContext] = None,
    *,
    has_tools: bool = False,
) -> Tuple[str, List[Section]]:
    """Return (prompt, sections). Sections let the UI show 'what the model sees'."""
    soul = ((getattr(agent, "soul", None) if agent is not None else "") or "").strip()
    instructions = ((getattr(agent, "instructions", None) if agent is not None else "") or "").strip()
    reply_style = (getattr(agent, "reply_style", None) if agent is not None else "default") or "default"
    name = (getattr(agent, "name", None) if agent is not None else None) or "a clinic intelligence agent"

    sections: List[Section] = [
        {"id": "role", "title": "Role", "content": f"You are {name}, a clinic intelligence agent."},
        {"id": "style", "title": "Reply style", "content": f"Reply style: {reply_style}."},
        {"id": "soul", "title": "Soul", "content": soul or "(none)"},
        {"id": "instructions", "title": "Instructions", "content": instructions or "(none)"},
        {"id": "knowledge", "title": "Knowledge context", "content": knowledge_context or "No excerpts."},
    ]
    if agent_context is not None and agent_context.memory_block:
        sections.append({"id": "memory", "title": "Memory", "content": agent_context.memory_block})
    if agent_context is not None and agent_context.skills_block:
        sections.append({"id": "skills", "title": "Skills", "content": agent_context.skills_block})
    if has_tools:
        sections.append({"id": "tools", "title": "Tools", "content": TOOLS_NOTE})

    lines: List[str] = []
    for section in sections:
        if section["id"] == "role":
            lines.append(section["content"])
        elif section["id"] == "style":
            lines.append(section["content"])
        elif section["id"] == "memory":
            lines.append("\nMemory (most relevant first):\n" + section["content"])
        elif section["id"] == "skills":
            lines.append(
                "\nSkills available (call skill_read with the slug to load the full procedure):\n"
                + section["content"]
            )
        elif section["id"] == "tools":
            lines.append("\n" + section["content"])
        else:
            lines.append(f"\n{section['title']}:\n{section['content']}")
    return "\n".join(lines), sections
