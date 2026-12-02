"""What the app asks the Node server while it writes the agent platform's store (be/ai/server/python-app/host.ts):
the body of the request it answers, read where the TypeScript handler reads it; the governed queries, connection
checks and webhooks, which run in the server with its own credentials and policy, and the approvals the webhooks need;
and the Vault, where a password or signing secret the body held is kept, as an entry the server names and binds to
the connection or tool the body describes. Each question is bound by the server to the request (or tick) `rid` names.

Each answer is checked for the shape the server sends; anything else is a HostError.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final, Literal, cast

from ..core.host import HostClient, HostError

BODY_PATH: Final = "/v1/body"
SQL_RUN_PATH: Final = "/v1/platform-sql-run"
CONNECTOR_PATH: Final = "/v1/platform-sql-connector"
WEBHOOK_PATH: Final = "/v1/platform-action-webhook"
APPROVAL_PATH: Final = "/v1/platform-action-approval"
VAULT_PATH: Final = "/v1/platform-secret"


ConnectorOp = Literal["test", "discover", "validate"]


@dataclass(frozen=True)
class BodyRefused:
    """What reading the body threw, as the TypeScript handler answers it: its status and words."""

    status: int
    error: str


@dataclass(frozen=True)
class SqlOutcome:
    """agent-platform/sql-connectors.ts SqlExecution: the rows, or the denial or failure, and the audit row's detail."""

    outcome: Literal["allowed", "denied", "error"]
    detail: dict[str, object]
    result: dict[str, object] | None = None
    sql: str | None = None
    objects: tuple[str, ...] = ()
    executed_at: int | None = None
    status: int | None = None
    reason: str | None = None


def _object(value: object, what: str) -> dict[str, object]:
    if not isinstance(value, dict):
        raise HostError(f"the server's {what} is not an object")
    return cast(dict[str, object], value)


def _integer(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def sql_outcome(answer: dict[str, object]) -> SqlOutcome:
    outcome, detail = answer.get("outcome"), _object(answer.get("detail"), "audit detail")
    if outcome == "allowed":
        rows = _object(answer.get("result"), "result")
        sql, objects, at = answer.get("sql"), answer.get("objects"), answer.get("executedAt")
        if (
            not isinstance(sql, str)
            or not isinstance(objects, list)
            or not all(isinstance(item, str) for item in cast(list[object], objects))
            or not _integer(at)
            or not isinstance(rows.get("columns"), list)
            or not isinstance(rows.get("rows"), list)
            or not isinstance(rows.get("truncated"), bool)
        ):
            raise HostError("the server's query answer is not one")
        return SqlOutcome(
            "allowed", detail, result=rows, sql=sql, objects=tuple(cast(list[str], objects)), executed_at=cast(int, at)
        )
    status, reason = answer.get("status"), answer.get("reason")
    if outcome not in ("denied", "error") or not _integer(status) or not isinstance(reason, str):
        raise HostError("the server's query answer is not one")
    return SqlOutcome(outcome, detail, status=cast(int, status), reason=reason)


@dataclass(frozen=True)
class PlatformHost:
    """The platform's host questions, on the app's host client."""

    host: HostClient

    async def body(self, rid: str) -> object | BodyRefused:
        """The request's body, once, its secret-bearing fields stand-ins of the same type and length."""
        answer = await self.host.ask(rid, BODY_PATH, {})
        if set(answer) == {"body"}:
            return answer["body"]
        refused = answer.get("refused")
        if set(answer) == {"refused"} and isinstance(refused, dict):
            found = cast(dict[str, object], refused)
            status, error = found.get("status"), found.get("error")
            if _integer(status) and isinstance(error, str):
                return BodyRefused(cast(int, status), error)
        raise HostError("the server's body answer is not one")

    async def run_compiled(
        self, rid: str, bot: str, sql: str, parameters: dict[str, str | float], trace: str | None = None
    ) -> SqlOutcome:
        """A plan this app compiled, run by the server under the policy it computes for the caller and `bot`."""
        question: dict[str, object] = {"bot": bot, "compiled": {"sql": sql, "parameters": dict(parameters)}}
        if trace is not None:
            question["trace"] = trace
        return sql_outcome(await self.host.ask(rid, SQL_RUN_PATH, question))

    async def run_step(self, rid: str, run: str, step: str) -> SqlOutcome:
        """A workflow step this app leased, its statement the one the server reads from the store."""
        return sql_outcome(await self.host.ask(rid, SQL_RUN_PATH, {"run": run, "step": step}))

    async def check_connector(
        self, rid: str, op: ConnectorOp, *, connector: str | None = None, slug: str | None = None
    ) -> dict[str, object]:
        """A connection's own check (sql-connectors.ts ConnectorCheck): `ok`, then `value` or `status` and `error`."""
        named: dict[str, object] = {"connector": connector} if connector is not None else {"connectorSlug": slug}
        answer = await self.host.ask(rid, CONNECTOR_PATH, {"op": op, **named})
        if not isinstance(answer.get("ok"), bool):
            raise HostError("the server's check answer is not one")
        return answer

    async def deliver(self, rid: str, action: str) -> int | str:
        """The webhook of an action this app marked executing: its status, or the failure's words."""
        answer = await self.host.ask(rid, WEBHOOK_PATH, {"action": action})
        status, error = answer.get("status"), answer.get("error")
        if set(answer) == {"status"} and _integer(status):
            return cast(int, status)
        if set(answer) == {"error"} and isinstance(error, str):
            return error
        raise HostError("the server's webhook answer is not one")

    async def approve(self, rid: str, action: str) -> None:
        """The approval of the action the path approves, by the person asking, recorded in the server: a tick may then
        have its webhook called."""
        if await self.host.ask(rid, APPROVAL_PATH, {"action": action}) != {}:
            raise HostError("the server's approval answer is not one")

    async def keep_secret(self, rid: str, field: str, owner: str | None = None) -> str:
        """The Vault reference of the value the body held in `field`, kept for the connection or tool the path names,
        or for a creation the one `owner` names (the id this app gives it)."""
        question: dict[str, object] = {"keep": field} if owner is None else {"keep": field, "owner": owner}
        ref = (await self.host.ask(rid, VAULT_PATH, question)).get("ref")
        if not isinstance(ref, str) or not ref:
            raise HostError("the server's secret answer is not one")
        return ref

    async def rebind_secret(self, rid: str, field: str) -> None:
        """An edit that keeps the stored secret: bound by the server to what the edit's body describes."""
        if await self.host.ask(rid, VAULT_PATH, {"rebind": field}) != {}:
            raise HostError("the server's secret answer is not one")

    async def remove_secret(self, rid: str, ref: str) -> None:
        if await self.host.ask(rid, VAULT_PATH, {"remove": ref}) != {}:
            raise HostError("the server's secret answer is not one")
