"""Rows the platform only writes after talking to SQL Server or a model, or while a turn runs, written straight into
agent-platform.db for the Slice 5d tests (contract and crosslang). Synthetic values only."""

from __future__ import annotations

import hashlib
import json
import sqlite3
from typing import Any

NOW = 1_790_000_000_000


def compact(value: object) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def principal(ws: str, email: str | None, *, admin: bool = False) -> dict[str, Any]:
    """A principal as the server stores it; the id is person-key.ts personKey."""
    if email is None:
        return {"workspaceId": ws, "kind": "owner", "id": "owner", "email": None, "admin": True}
    digest = hashlib.sha256(f"email:{email}".encode()).digest()
    import base64

    key = "p_" + base64.urlsafe_b64encode(digest).decode().rstrip("=")[:22]
    return {"workspaceId": ws, "kind": "person", "id": key, "email": email, "admin": admin}


def insert(db: sqlite3.Connection, table: str, **row: object) -> None:
    columns = ", ".join(row)
    marks = ", ".join("?" for _ in row)
    db.execute(f"INSERT INTO {table} ({columns}) VALUES ({marks})", tuple(row.values()))  # noqa: S608


def workspace_of(db: sqlite3.Connection) -> str:
    return str(db.execute("SELECT value FROM platform_meta WHERE key = 'workspace_id'").fetchone()[0])


def objects_of(extra: bool = False) -> list[dict[str, object]]:
    columns: list[dict[str, object]] = [
        {"name": "Day", "type": "date", "nullable": False},
        {"name": "Ward", "type": "nvarchar", "nullable": True, "maxLength": 40},
    ]
    if extra:
        columns.append({"name": "Lifts", "type": "int", "nullable": False, "precision": 10, "scale": 0})
    return [{"name": "dbo.vw_Activity", "type": "view", "columns": columns}]


def analytics_rows(db: sqlite3.Connection, ws: str, connector: str, restricted: str) -> None:
    """Snapshots, profiles (one on a restricted connection), proposals and analytics history."""
    for number, (snapshot, owner, extra) in enumerate(
        [("snap_a", connector, True), ("snap_b", connector, False), ("snap_r", restricted, True)]
    ):
        objects = objects_of(extra)
        insert(
            db, "schema_snapshots", id=snapshot, workspace_id=ws, connector_id=owner, fingerprint=f"f{number}" * 8,
            objects_json=compact(objects), object_count=len(objects), taken_by="owner", taken_at=NOW + number,
        )  # fmt: skip
        for column, profile in (
            (
                "Ward",
                {"column": "Ward", "strategy": "values", "topValues": [{"value": "ICU \u2014 \u0639", "count": 3}]},
            ),
            ("Day", {"column": "Day", "strategy": "range", "min": "2026-01-01", "max": None, "note": "old"}),
            ("Lifts", {"column": "Lifts", "strategy": "schema_only", "nullRate": 0.5, "distinct": 12.0}),
        ):
            insert(
                db, "column_profiles", snapshot_id=snapshot, object_name="dbo.vw_Activity", column_name=column,
                workspace_id=ws, strategy="values", profile_json=compact(profile), sample_method="top",
                profiled_by="owner", profiled_at=NOW,
            )  # fmt: skip
    insert(
        db, "catalog_proposals", id="prop_1", workspace_id=ws, snapshot_id="snap_a", connector_id=connector,
        object_name="dbo.vw_Activity", status="pending",
        payload_json=compact({"objectDescription": "Synthetic activity", "columns": [{"name": "Ward"}]}),
        provenance_json=compact({"model": "stub", "evidenceHash": "e1"}), created_at=NOW,
    )  # fmt: skip
    for number, (status, outcome, run) in enumerate(
        [("answered", "answered", "ask_1"), ("refused", None, None), ("failed", "", "")]
    ):
        insert(
            db, "analytics_queries", id=f"q_{number}", workspace_id=ws, bot_id="bot-x", conversation_key="ui:c1",
            principal_id="owner", question_hash="0" * 16, status=status, planner="deterministic",
            plan_json=None, mapping_set_id=None, semantic_version=None, bot_version=1, sql_hash=None,
            row_count=number, duration_ms=12, detail="synthetic", created_at=NOW + number, outcome=outcome,
            run_id=run, model=None, prompt_version=None,
        )  # fmt: skip


def work_rows(db: sqlite3.Connection, ws: str, tool: str, people: list[str | None]) -> None:
    """For each person: a memory record, a finished run with steps and checkpoints, an action and a follow-up."""
    for number, email in enumerate(people):
        who = principal(ws, email, admin=email is None or email.startswith(("owner", "admin", "olive")))
        label = email or "owner"
        insert(
            db, "memory_records", id=f"mem_{number}", workspace_id=ws, memory_type="long_term", scope="user",
            owner_ref=who["id"], bot_id="bot-x", collection="", content=f"Synthetic note of {label} \U0001f3e5",
            content_hash=str(number), classification="internal", source_spaces_json="[]",
            provenance_json=compact({"threadId": f"t{number}", "n": 1.5}), confidence=1.0 if number else 0.25,
            status="active", supersedes_id=None, created_by=label, created_at=NOW, updated_at=NOW + number,
            expires_at=None if number else NOW * 2,
        )  # fmt: skip
        status = ("completed", "failed", "cancelled", "waiting_approval")[number % 4]
        insert(
            db, "workflow_runs", id=f"run_{number}", workspace_id=ws, orchestrator_bot_id="bot-x",
            requested_by=label, principal_json=compact(who), goal=f"Goal of {label}",
            pinned_json=compact({"bot-x": 1}), status=status, error="boom" if status == "failed" else None,
            created_at=NOW + number, updated_at=NOW + number,
        )  # fmt: skip
        for position, step in enumerate(("second", "first")):
            insert(
                db, "workflow_steps", run_id=f"run_{number}", step_id=step, position=1 - position,
                agent_bot_id="bot-x", kind="prepare_action", input_json="{}",
                depends_json=compact(["first"] if step == "second" else []),
                status="waiting_approval" if status == "waiting_approval" else "completed", attempts=1,
                lease_until=None, finding_id=None, action_id=None, error=f"step error of {label}",
                updated_at=NOW,
            )  # fmt: skip
        insert(db, "workflow_checkpoints", run_id=f"run_{number}", step_id=None, state="run.running",
               detail=f"detail of {label}", at=NOW)  # fmt: skip
        insert(
            db, "action_receipts", id=f"act_{number}", workspace_id=ws, run_id=None, step_id=None, bot_id="bot-x",
            tool_id=tool, status="done" if number % 2 else "awaiting_approval", summary=f"Summary of {label}",
            request_json=compact({"title": "t", "detail": "d"}), result_json=None, requested_by=label,
            principal_json=compact(who), decided_by=None, attempts=0, created_at=NOW + number,
            updated_at=NOW + number,
        )  # fmt: skip
        insert(db, "follow_ups", id=f"act_{number}", workspace_id=ws, title=f"Follow up for {label}", detail="d",
               created_for=label, status="open", created_at=NOW + number)  # fmt: skip


def space_row(db: sqlite3.Connection, ws: str, space: str, name: str, bot: str, *, archived: bool = False) -> None:
    insert(
        db, "knowledge_spaces", id=space, workspace_id=ws, name=name, description="Synthetic space",
        classification="internal", sources_json=compact([{"libraryBotId": bot, "documentIds": []}]),
        audience_json=compact({"everyone": True, "teams": [], "people": []}), created_by="owner",
        created_at=NOW, updated_at=NOW, archived_at=NOW if archived else None,
    )  # fmt: skip


def version_row(db: sqlite3.Connection, ws: str, bot: str, version: int, status: str, config_json: str) -> None:
    insert(
        db, "bot_config_versions", workspace_id=ws, bot_id=bot, version=version, status=status,
        config_json=config_json, config_hash="h" * 64, validation_json=None, validated_at=None, note="seeded",
        created_by="owner", created_at=NOW, published_by=None, published_at=None,
    )  # fmt: skip
