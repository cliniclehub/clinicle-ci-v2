"""Built-in skill catalog (hosted equivalent of desktop native skill folders)."""

from __future__ import annotations

from typing import Any, Dict, List

BUILTIN_SKILLS: List[Dict[str, Any]] = [
    {
        "slug": "clinic-handoff",
        "name": "Clinic handoff",
        "description": "Summarize shift handoff notes for the next clinician.",
        "content": (
            "# Clinic handoff\n\n"
            "When asked for a handoff:\n"
            "1. List open tasks and blockers.\n"
            "2. Call out PHI carefully; prefer de-identified summaries.\n"
            "3. End with the next recommended action.\n"
        ),
    },
    {
        "slug": "kb-citation",
        "name": "Cite knowledge base",
        "description": "Answer with explicit document citations from the knowledge base.",
        "content": (
            "# Cite knowledge base\n\n"
            "Use kb_search before answering factual clinic questions.\n"
            "Quote short excerpts and name the document title for each claim.\n"
        ),
    },
    {
        "slug": "memory-tidy",
        "name": "Memory tidy",
        "description": "Prompt the agent to compact and organize durable memory.",
        "content": (
            "# Memory tidy\n\n"
            "Prefer memory_journal for ephemeral notes and memory_write for durable facts.\n"
            "Keep one topic per entry; avoid duplicating existing memory_read hits.\n"
        ),
    },
    {
        "slug": "meeting-notes",
        "name": "Meeting notes",
        "description": "Structure meeting notes into summary, decisions, and action items.",
        "content": (
            "# Meeting notes\n\n"
            "Produce: Summary, Decisions, Action items (owner + due), Open questions.\n"
            "Do not invent attendees or decisions that were not stated.\n"
        ),
    },
    {
        "slug": "task-board",
        "name": "Task board sync",
        "description": "Create and update org task-board items from chat todos.",
        "content": (
            "# Task board sync\n\n"
            "Use todo_write / todo_update for board items.\n"
            "Statuses: todo, in_progress, blocked, done.\n"
        ),
    },
]


def list_builtins() -> List[Dict[str, Any]]:
    return [
        {
            "slug": item["slug"],
            "name": item["name"],
            "description": item["description"],
            "origin": "builtin",
        }
        for item in BUILTIN_SKILLS
    ]


def get_builtin(slug: str) -> Dict[str, Any] | None:
    cleaned = (slug or "").strip().lower()
    for item in BUILTIN_SKILLS:
        if item["slug"] == cleaned:
            return dict(item)
    return None
