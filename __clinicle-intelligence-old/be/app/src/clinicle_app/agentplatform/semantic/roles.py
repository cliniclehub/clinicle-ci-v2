"""semantic/roles.ts: who may explain and who may decide what the organization's data means."""

from __future__ import annotations

from collections.abc import Callable
from typing import Final, cast

from ...analytics import zod
from ...core.jscompat import js_json_dumps, js_json_loads, js_truthy
from ..principal import audience_includes
from ..values import Json, prop, same
from .schemas import ROLES_INPUT, problems
from .store import Audit, PlatformError, PlatformStore, now_ms, principal_label

_ONLY_ADMIN: Final = "Only a workspace administrator can change who explains and who approves."
_REFUSALS: Final = {
    "approve": "Only a data owner named as an approver can approve or reject what the organization's data means.",
    "answer": "Only an onboarding specialist or a data owner can explain what the organization's data means.",
    "manage": _ONLY_ADMIN,
}


def _empty() -> dict[str, Json]:
    nobody: Json = {"everyone": False, "teams": [], "people": []}
    return {"stewards": nobody, "approvers": dict(nobody), "fourEyes": False}


def _listed(audience: Json) -> bool:
    return js_truthy(audience["everyone"]) or len(audience["teams"]) > 0 or len(audience["people"]) > 0


class SemanticRoles:
    def __init__(
        self, platform: PlatformStore, audit: Audit, teams: Callable[[], list[Json]], now: Callable[[], int] = now_ms
    ) -> None:
        self._platform, self._audit, self._teams, self._now = platform, audit, teams, now

    def get(self) -> Json:
        row = self._platform.get(
            "SELECT value_json FROM platform_settings WHERE workspace_id = ? AND key = 'semantic_roles'",
            self._platform.workspace_id,
        )
        if row is None:
            return _empty()
        return {**_empty(), **cast(dict[str, Json], js_json_loads(row["value_json"]))}

    def _membership(self) -> list[Json]:
        """Membership is read live, and only where a list of names decides: a fresh list each time, so
        audience_includes keeps nothing from an earlier one."""
        teams = list(self._teams())
        return teams

    def role_for(self, principal: Json, right: str) -> str | None:
        """The right a person holds, or None. An administrator always explains; an administrator decides only while no
        approver is named, so naming data owners takes the decision away from everyone else."""
        if not same(prop(principal, "workspaceId"), self._platform.workspace_id) or same(
            prop(principal, "kind"), "system"
        ):
            return None
        roles = self.get()
        admin = js_truthy(prop(principal, "admin"))
        if right == "manage":
            return "admin" if admin else None
        if right == "approve":
            if _listed(roles["approvers"]):
                return "approver" if audience_includes(roles["approvers"], principal, self._membership()) else None
            return "admin" if admin else None
        if admin:
            return "admin"
        if audience_includes(roles["stewards"], principal, self._membership()):
            return "steward"
        return "approver" if audience_includes(roles["approvers"], principal, self._membership()) else None

    def can(self, principal: Json, right: str) -> bool:
        return self.role_for(principal, right) is not None

    def require(self, principal: Json, right: str, target: Json) -> str:
        """The role used, or a refusal that is written to the audit log."""
        role = self.role_for(principal, right)
        if role is not None:
            return role
        self._audit.record({
            "actor": principal, "action": f"semantic.{right}", "targetKind": target["kind"], "targetId": target["id"],
            "outcome": "denied", "detail": {"reason": "not authorized"},
        })  # fmt: skip
        raise PlatformError(403, _REFUSALS[right])

    def save(self, given: object, actor: Json) -> Json:
        if not js_truthy(prop(actor, "admin")) or not same(prop(actor, "workspaceId"), self._platform.workspace_id):
            self._audit.record({
                "actor": actor, "action": "semantic.roles", "targetKind": "settings", "targetId": "semantic_roles",
                "outcome": "denied",
            })  # fmt: skip
            raise PlatformError(403, _ONLY_ADMIN)
        parsed = zod.safe_parse(ROLES_INPUT, given)
        if parsed.issues:
            raise PlatformError(400, "Check the lists of onboarding specialists and approvers.", problems(parsed))
        data = cast(Json, parsed.value)
        self._platform.run(
            "INSERT INTO platform_settings (workspace_id, key, value_json, updated_by, updated_at) "
            "VALUES (?, 'semantic_roles', ?, ?, ?) ON CONFLICT(workspace_id, key) DO UPDATE SET "
            "value_json = excluded.value_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
            self._platform.workspace_id, js_json_dumps(data), principal_label(actor), self._now(),
        )  # fmt: skip
        self._audit.record({
            "actor": actor, "action": "semantic.roles", "targetKind": "settings", "targetId": "semantic_roles",
            "outcome": "allowed", "detail": {
                "stewards": len(data["stewards"]["people"]) + len(data["stewards"]["teams"]),
                "approvers": len(data["approvers"]["people"]) + len(data["approvers"]["teams"]),
                "fourEyes": data["fourEyes"],
            },
        })  # fmt: skip
        return data
