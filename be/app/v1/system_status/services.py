from __future__ import annotations
from sqlalchemy import text
from sqlalchemy.orm import Session
from app.v1.system_status.schema import SystemStatusResponse

DOMAINS = [
    "knowledge_base", "data_protection", "agents", "automation", "insights",
    "conversations", "workflows", "memory", "teams", "org_graph", "orchestrator",
    "published_apps", "intelligence_files", "calendar_calls", "meetings",
    "task_board", "review_queue", "pending_edits", "worktrees",
]

class SystemStatusService:
    @staticmethod
    def get_status(db: Session) -> SystemStatusResponse:
        details: dict[str, str] = {}
        db_status = "ok"
        try:
            db.execute(text("SELECT 1"))
            details["postgres"] = "reachable"
        except Exception as exc:  # noqa: BLE001
            db_status = "error"
            details["postgres"] = str(exc)
        overall = "ok" if db_status == "ok" else "degraded"
        return SystemStatusResponse(status=overall, database=db_status, domains=DOMAINS, details=details)
