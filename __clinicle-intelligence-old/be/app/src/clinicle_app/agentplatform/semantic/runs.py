"""semantic/runs.ts: the index of semantic workflow runs, one row per onboarding run or question."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from typing import Final, cast

from ...core.jscompat import UNDEFINED, js_json_dumps, js_json_loads, js_round, js_truthy
from ..values import Json, nullish, prop
from .store import PlatformStore, Row, now_ms, principal_label

ANALYTICS_WAIT_DAYS: Final = 7
"""A question that waits for the data team is kept this long for its asker to resume."""
ONBOARDING_WAIT_DAYS: Final = 90
RUN_RETENTION_DAYS: Final = 180


def _empty_metrics() -> dict[str, Json]:
    return {"nodes": {}, "modelCalls": 0, "promptTokens": 0, "outputTokens": 0}


def _metrics(row: Row) -> dict[str, Json]:
    return {**_empty_metrics(), **cast(dict[str, Json], js_json_loads(row["metrics_json"]))}


def _view(row: Row) -> Json:
    return {
        "id": row["id"], "kind": row["kind"], "status": row["status"], "requestedBy": row["requested_by"],
        "connectorId": row["connector_id"], "objects": js_json_loads(row["objects_json"]),
        "mappingSetId": row["mapping_set_id"], "step": row["step"], "summary": js_json_loads(row["summary_json"]),
        "error": js_json_loads(row["error_json"]) if js_truthy(row["error_json"]) else None, "metrics": _metrics(row),
        "createdAt": row["created_at"], "updatedAt": row["updated_at"], "expiresAt": row["expires_at"],
    }  # fmt: skip


class RunStore:
    def __init__(
        self,
        platform: PlatformStore,
        now: Callable[[], int] = now_ms,
        new_uuid: Callable[[], object] = uuid.uuid4,
    ) -> None:
        self._platform, self._now, self._uuid = platform, now, new_uuid
        self._ws = platform.workspace_id

    def _row(self, run_id: str) -> Row | None:
        return self._platform.get("SELECT * FROM semantic_runs WHERE workspace_id = ? AND id = ?", self._ws, run_id)

    def get(self, run_id: str) -> Json:
        row = self._row(run_id)
        return None if row is None else _view(row)

    def actor_of(self, run_id: str) -> Json:
        row = self._row(run_id)
        return None if row is None else js_json_loads(row["actor_json"])

    def list(self, wanted: Json = None) -> list[Json]:
        wanted = wanted or {}
        kind, requested_by = prop(wanted, "kind"), prop(wanted, "requestedBy")
        sql = "SELECT * FROM semantic_runs WHERE workspace_id = ?"
        params: list[object] = [self._ws]
        if js_truthy(kind):
            sql += " AND kind = ?"
            params.append(kind)
        if js_truthy(requested_by):
            sql += " AND requested_by = ?"
            params.append(requested_by)
        params.append(min(nullish(prop(wanted, "limit"), 50), 200))
        return [
            _view(row) for row in self._platform.all(sql + " ORDER BY created_at DESC, rowid DESC LIMIT ?", *params)
        ]

    def create(self, given: Json) -> Json:
        """A new run, or the one already started under the same idempotency key."""
        key = prop(given, "idempotencyKey")
        if js_truthy(key):
            existing = self._platform.get(
                "SELECT * FROM semantic_runs WHERE workspace_id = ? AND idempotency_key = ?", self._ws, key
            )
            if existing is not None:
                return {"run": _view(existing), "created": False}
        run_id = f"{'onb' if given['kind'] == 'onboarding' else 'ask'}_{self._uuid()}"
        self._platform.run(
            "INSERT INTO semantic_runs (id, workspace_id, kind, status, requested_by, actor_json, connector_id, "
            "objects_json, mapping_set_id, idempotency_key, created_at, updated_at) "
            "VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?)",
            run_id, self._ws, given["kind"], principal_label(given["actor"]), js_json_dumps(given["actor"]),
            nullish(prop(given, "connectorId"), None), js_json_dumps(nullish(prop(given, "objects"), [])),
            nullish(prop(given, "mappingSetId"), None), nullish(key, None), self._now(), self._now(),
        )  # fmt: skip
        return {"run": self.get(run_id), "created": True}

    def update(self, run_id: str, fields: Json) -> None:
        row = self._row(run_id)
        if row is None:
            return
        summary, error = prop(fields, "summary"), prop(fields, "error")
        error_json: Json = row["error_json"]
        if error is not UNDEFINED:
            error_json = js_json_dumps(error) if js_truthy(error) else None
        expires, mapping_set = prop(fields, "expiresAt"), prop(fields, "mappingSetId")
        self._platform.run(
            "UPDATE semantic_runs SET status = ?, step = ?, summary_json = ?, error_json = ?, expires_at = ?, "
            "mapping_set_id = ?, updated_at = ? WHERE workspace_id = ? AND id = ?",
            nullish(prop(fields, "status"), row["status"]), nullish(prop(fields, "step"), row["step"]),
            js_json_dumps({**cast(dict[str, Json], js_json_loads(row["summary_json"])), **summary})
            if js_truthy(summary) else row["summary_json"],
            error_json, row["expires_at"] if expires is UNDEFINED else expires,
            row["mapping_set_id"] if mapping_set is UNDEFINED else mapping_set, self._now(), self._ws, run_id,
        )  # fmt: skip

    def measure(self, run_id: str, node: str, ms: float, model: Json = None) -> None:
        """Adds what one node took, and what the model cost inside it."""
        row = self._row(run_id)
        if row is None:
            return
        metrics = _metrics(row)
        nodes = cast(dict[str, Json], metrics["nodes"])
        nodes[node] = nullish(nodes.get(node), 0) + max(js_round(ms), 0)
        if js_truthy(model):
            metrics["modelCalls"] += model["calls"]
            metrics["promptTokens"] += model["promptTokens"]
            metrics["outputTokens"] += model["outputTokens"]
        self._platform.run(
            "UPDATE semantic_runs SET metrics_json = ?, step = ? WHERE workspace_id = ? AND id = ?",
            js_json_dumps(metrics), node, self._ws, run_id,
        )  # fmt: skip

    def sweep(self) -> Json:
        """Runs that waited past their date, and finished runs past retention. Answers the threads whose checkpoints
        can go."""
        expired = [
            row["id"]
            for row in self._platform.all(
                "SELECT id FROM semantic_runs WHERE workspace_id = ? AND status IN ('needs_clarification', "
                "'pending_approval', 'running') AND expires_at IS NOT NULL AND expires_at < ?",
                self._ws, self._now(),
            )
        ]  # fmt: skip
        for run_id in expired:
            self._platform.run(
                "UPDATE semantic_runs SET status = 'expired', updated_at = ? WHERE workspace_id = ? AND id = ?",
                self._now(), self._ws, run_id,
            )  # fmt: skip
        cutoff = self._now() - RUN_RETENTION_DAYS * 86_400_000
        removed = [
            row["id"]
            for row in self._platform.all(
                "SELECT id FROM semantic_runs WHERE workspace_id = ? AND status IN ('completed', 'failed', "
                "'cancelled', 'expired', 'blocked') AND updated_at < ?",
                self._ws, cutoff,
            )
        ]  # fmt: skip
        for run_id in removed:
            self._platform.run("DELETE FROM semantic_runs WHERE workspace_id = ? AND id = ?", self._ws, run_id)
        return {"expired": expired, "removed": removed}
