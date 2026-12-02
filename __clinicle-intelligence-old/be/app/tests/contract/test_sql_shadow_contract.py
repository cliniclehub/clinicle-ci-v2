"""Slice 5a's black-box contract: with the SQL guard shadowed (OMB_PYTHON_SHADOW=sql), the server answers exactly as it
does without, and the Python app agrees with every statement the guard judged.

The guard is reached over HTTP with no SQL Server: saving a mapping set fences each of its query templates with it
(sql-connectors.ts saveMappingSet, policy: the set's own views with their row filters, 5,000 rows, the template's
parameters), before anything is stored, and a refusal is the 400 `Template <id>: <reason>`. A connection is saved
first (its password is then a secret the server holds; no SQL Server is contacted), then one mapping set for each
template: a sample of the parity corpus, accepted and refused, waiting for each comparison so none is dropped. Last,
templates holding a connection's password, which the server must not send (counted skipped): as it is, and a second
connection's, whose password has each of T-SQL's quote characters, escaped in a string literal, a [name] and a "name",
and written in capitals the guard folds back to it.

While a password is held, the server also keeps back a statement that can build a text from pieces (python-app/
shadow.ts SQL_PIECES), whatever it holds.

The server is started twice from the same data: alone, and with the shadow. Every answer must match (ids and times
normalised), the app must have compared every other template and differed on none, and the log must hold no statement.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Final, cast

import httpx
import pytest

from clinicle_app.core.jscompat import js_len

from ..crosslang.sql_guard_corpus import request as corpus_request
from .launcher import TsServer, launch
from .normalize import Normalizer
from .test_records_contract import APP_DIR, _wait_for_python

pytestmark = pytest.mark.contract

SAMPLE: Final = 400
HELD: Final = "Zq7-held-SECRET-9x"
ESCAPED: Final = "zq7'held]secret\"9x"
ESCAPED_TEMPLATES: Final = [
    "SELECT Day FROM dbo.vw_DeliveryDaily WHERE Channel = 'zq7''held]secret\"9x'",
    "SELECT Day AS [zq7'held]]secret\"9x] FROM dbo.vw_DeliveryDaily",
    'SELECT Day AS "zq7\'held]secret""9x" FROM dbo.vw_DeliveryDaily',
    "SELECT Day AS [ZQ7'HELD]]SECRET\"9X] FROM dbo.vw_DeliveryDaily",
]
TEMPLATE_PARAMETERS: Final = ["from", "To"]
DEFINITION: Final[dict[str, Any]] = {
    "domain": "Messaging",
    "objects": [
        {"name": "dbo.vw_DeliveryDaily", "description": "Daily delivery statistics",
         "columns": [{"name": name} for name in ("Day", "Delivered", "Failed", "Channel")],
         "rowFilter": {"column": "TenantId", "source": "workspace"}},
        {"name": "reporting.vw_Channels", "columns": [{"name": "Channel"}, {"name": "Label"}]},
    ],
}  # fmt: skip
PIECES: Final = re.compile(r"""--|/\*|\b0x|\bn?char["\]]?\s*\(|\bconcat""", re.IGNORECASE)
JOINS: Final = re.compile(r"\+|\|\|")
EVERYONE: Final = {"everyone": True, "teams": [], "people": []}
RUN_IDS: Final = re.compile(r"\b(?:sc|ms)_[0-9a-f-]{12}\b")


def _templates() -> list[str]:
    """Statements of the parity corpus asked of the same views, short enough for a template (1 to 10,000 units)."""
    cases = cast(list[list[object]], corpus_request()["cases"])
    fit = [cast(str, text) for text, policy in cases if policy in (0, 1, 11) and 1 <= js_len(cast(str, text)) <= 10_000]
    step = max(1, len(fit) // SAMPLE)
    return fit[::step][:SAMPLE]


def _built_from_pieces(sql: str) -> bool:
    """python-app/shadow.ts `buildsText`: a comment, a hex constant, CHAR() or NCHAR(), CONCAT, or, with a string
    literal in it, an addition or a pipe."""
    return PIECES.search(sql) is not None or ("'" in sql and JOINS.search(sql) is not None)


def _environment(*, shadow: bool) -> dict[str, str]:
    if not shadow:
        return {}
    return {
        "OMB_PYTHON_APP": "1",
        "OMB_PYTHON_SHADOW": "sql",
        "OMB_PYTHON_BIN": sys.executable,
        "OMB_PYTHON_APP_DIR": str(APP_DIR),
    }


def _post(client: httpx.Client, path: str, body: object) -> httpx.Response:
    # ASCII JSON: a statement may hold a lone surrogate, which UTF-8 cannot carry.
    content = json.dumps(body, ensure_ascii=True).encode("ascii")
    return client.post(path, content=content, headers={"content-type": "application/json"})


class _Exchanges:
    def __init__(self, server: TsServer) -> None:
        self.normalizer = Normalizer(str(server.data_dir))
        self.run_ids: dict[str, str] = {}
        self.seen: list[dict[str, object]] = []

    def add(self, response: httpx.Response) -> httpx.Response:
        text = RUN_IDS.sub(
            lambda match: self.run_ids.setdefault(match[0], f"<run:{len(self.run_ids) + 1}>"), response.text
        )
        try:
            body: object = self.normalizer.value(json.loads(text))
        except ValueError:
            body = text
        self.seen.append({"status": response.status_code, "body": body})
        return response


def _compared(client: httpx.Client) -> int:
    return cast(int, client.get("/api/python/health").json()["shadow"]["sql"]["compared"])


def _wait_for(client: httpx.Client, count: int) -> None:
    deadline = time.monotonic() + 15
    while _compared(client) < count:
        if time.monotonic() > deadline:
            pytest.fail(f"the app compared fewer than {count} statements")
        time.sleep(0.02)


def _steps(server: TsServer, templates: list[str], shadowed: bool) -> list[dict[str, object]]:
    exchanges = _Exchanges(server)
    with server.client() as client:
        connector = exchanges.add(_post(client, "/api/agent-platform/sql/connectors", {
            "name": "Reporting", "host": "127.0.0.1", "database": "Reporting", "username": "reader", "password": HELD,
        }))  # fmt: skip
        assert connector.status_code == 200, connector.text
        connector_id = cast(str, connector.json()["id"])
        escaped = exchanges.add(_post(client, "/api/agent-platform/sql/connectors", {
            "name": "Escaped", "host": "127.0.0.1", "database": "Reporting", "username": "reader", "password": ESCAPED,
        }))  # fmt: skip
        assert escaped.status_code == 200, escaped.text
        held = f"SELECT Day FROM dbo.vw_DeliveryDaily WHERE Channel = '{HELD}'"  # noqa: S608 - a test statement
        compared = 0
        for index, sql in enumerate([*templates, held, *ESCAPED_TEMPLATES]):
            template = {"id": f"t{index}", "title": f"Template {index}", "sql": sql, "parameters": TEMPLATE_PARAMETERS}
            exchanges.add(_post(client, "/api/agent-platform/sql/mapping-sets", {
                "connectorId": connector_id, "name": f"Set {index}", "audience": EVERYONE,
                "definition": {**DEFINITION, "templates": [template]},
            }))  # fmt: skip
            if shadowed and index < len(templates) and not _built_from_pieces(sql):
                compared += 1
                _wait_for(client, compared)
    return exchanges.seen


def _settled(server: TsServer) -> dict[str, int]:
    with server.client() as client:
        last: object = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            counts = client.get("/api/python/health").json()["shadow"]["sql"]
            if counts == last:
                return cast(dict[str, int], counts)
            last = counts
            time.sleep(0.5)
    pytest.fail(f"the shadow counts kept changing: {last}")


def test_shadowing_the_sql_guard_changes_no_answer_and_the_app_agrees_with_every_one(node: str) -> None:
    templates = _templates()
    alone = launch(node, _environment(shadow=False))
    try:
        expected = _steps(alone, templates, shadowed=False)
    finally:
        alone.stop()
        alone.remove()
    shadowed = launch(node, _environment(shadow=True))
    try:
        _wait_for_python(shadowed)
        answered = _steps(shadowed, templates, shadowed=True)
        counts = _settled(shadowed)
        log = shadowed.log_tail(500_000)
    finally:
        shadowed.stop()
        shadowed.remove()
    for index, (left, right) in enumerate(zip(expected, answered, strict=True)):
        assert right == left, f"step {index} answered differently with the shadow on"
    statuses = [cast(int, one["status"]) for one in expected[2:]]
    assert statuses.count(200) >= 60 and statuses.count(400) >= 150, (statuses.count(200), statuses.count(400))
    refusals = {cast(dict[str, str], one["body"])["error"] for one in expected[2:] if one["status"] == 400}
    assert [one["status"] for one in expected[-len(ESCAPED_TEMPLATES) :]] == [200] * len(ESCAPED_TEMPLATES), "accepted"
    assert len(refusals) >= 40, "many kinds of refusal"
    plain = [sql for sql in templates if not _built_from_pieces(sql)]
    assert 0 < len(templates) - len(plain) <= len(templates) // 8, "few of the corpus build a text from pieces"
    assert counts == {"compared": len(plain), "differed": 0}, counts
    assert "python-app: shadowing sql" in log
    assert "python-app: shadow sql not compared (skipped 1, dropped 0, failed 0 so far)" in log, log[-3000:]
    assert "differed" not in log
    assert HELD not in log
    for form in (ESCAPED, ESCAPED.upper(), *ESCAPED_TEMPLATES):
        assert form not in log, form
    distinctive = [sql for sql in templates if len(sql) > 40]
    assert len(distinctive) > 100 and not [sql for sql in distinctive if sql in log], "the log holds no statement"


DRIVER: Final = Path(__file__).with_name("sql_shadow_driver.ts")
DELIVERY: Final[dict[str, Any]] = {
    "maxRows": 100,
    "objects": [
        {"name": "dbo.vw_DeliveryDaily", "columns": ["Day", "Delivered", "Failed", "Channel"],
         "rowFilter": {"column": "TenantId", "parameter": "rf_tenant"}},
        {"name": "reporting.vw_Channels", "columns": ["Channel", "Label"]},
    ],
    "parameters": ["from"],
}  # fmt: skip
STATEMENT: Final = (
    "SELECT d.Day, c.Label FROM dbo.vw_DeliveryDaily d JOIN reporting.vw_Channels c ON c.Channel = d.Channel"
)
# Values the port would build from a statement or a policy that holds none of them as written: a policy's names folded,
# keyed or joined, a statement's dotted names joined and keyed, a token's own lower case, a string literal unescaped.
DERIVED_HELD: Final = [
    "zq7secret",
    "zq7.secret",
    "Ops.Daily",
    "\u03bb\u03bf\u03b3\u03bf\u03c2",
    "dbo.zq7view",
    "it's-zq7",
]


def _with(*objects: dict[str, Any], parameters: list[str] | None = None) -> dict[str, Any]:
    return {
        **DELIVERY,
        "objects": [*DELIVERY["objects"], *objects],
        **({"parameters": parameters} if parameters else {}),
    }


OPS: Final = _with({"name": "ops.daily", "columns": ["Day"]})
DERIVED_CASES: Final[list[tuple[str, dict[str, Any]]]] = [
    (STATEMENT, _with({"name": "dbo.ZQ7SECRET", "columns": ["x"]})),
    (STATEMENT, _with(parameters=["from", "ZQ7SECRET"])),
    (STATEMENT, _with({"name": "dbo.Other", "columns": ["y", "ZQ7SECRET"]})),
    (STATEMENT, _with({"name": "[zq7].[secret]", "columns": ["x"]})),
    (STATEMENT, _with({"name": "zq7 .secret", "columns": ["x"]})),
    (STATEMENT, _with({"name": "dbo.Other", "columns": ["y"], "rowFilter": {"column": "T", "parameter": "ZQ7SECRET"}})),
    ("SELECT TOP (5) o.Day FROM [Ops].[Daily] AS o", OPS),
    ("SELECT TOP (5) o.Day FROM Ops . Daily AS o", OPS),
    ('SELECT TOP (5) o.Day FROM "Ops"."Daily" AS o', OPS),
    ("SELECT \u039b\u039f\u0393\u039f\u03a3.Day FROM dbo.vw_DeliveryDaily AS d", DELIVERY),
    ("SELECT d.Day FROM ZQ7VIEW AS d", DELIVERY),
    ("SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = 'it''s-zq7'", DELIVERY),
]
NEAR_MISSES: Final[list[tuple[str, dict[str, Any]]]] = [
    ("SELECT TOP (5) o.Day FROM [ops].[daily] AS o", OPS),
    ("SELECT d.Day FROM other.ZQ7VIEW AS d", DELIVERY),
    (STATEMENT, _with({"name": "dbo.ZQ7SECRE", "columns": ["ZQ7SECRE"]})),
]
BURSTS: Final = (1, 2, 3, 4, 8, 16, 32)
LARGE_BURST: Final = 8
IN_FLIGHT: Final = 8


def _burst(size: int, *, large: bool = False) -> list[tuple[str, dict[str, Any]]]:
    """`size` accepted statements, as one mapping set's templates: short, or near 10,000 units each."""

    def one(index: int) -> str:
        if not large:
            return f"SELECT d.Day, d.Delivered FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel = 'c{index}'"  # noqa: S608
        channels: list[str] = []
        while len(", ".join(channels)) < 9_850:
            channels.append(f"'channel-{index}-{len(channels)}'")
        return f"SELECT d.Day FROM dbo.vw_DeliveryDaily AS d WHERE d.Channel IN ({', '.join(channels)})"  # noqa: S608

    return [(one(index), DELIVERY) for index in range(size)]


def _driven(node: str, batches: list[list[tuple[str, dict[str, Any]]]]) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="omb-sql-shadow-", dir="/tmp") as data:
        env = {
            "HOME": data, "PATH": str(Path(node).parent), "OMB_PYTHON_APP": "1", "OMB_PYTHON_SHADOW": "sql",
            "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR), "VITEST": "true",
        }  # fmt: skip
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps({"dataDir": data, "held": DERIVED_HELD, "batches": batches}, ensure_ascii=True),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=600, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], json.loads(result.stdout))


def test_the_server_counts_every_statement_it_skips_or_drops_and_the_app_compares_a_burst_up_to_its_budget(
    node: str,
) -> None:
    batches = [DERIVED_CASES, NEAR_MISSES, *(_burst(size) for size in BURSTS), _burst(LARGE_BURST, large=True)]
    answer = _driven(node, batches)
    after = answer["batches"]
    all_skipped = {"compared": 0, "differed": 0, "dropped": 0, "failed": 0, "skipped": len(DERIVED_CASES)}
    assert after[0] == all_skipped, after[0]
    # The first near miss spells a held name in another case: kept back too.
    assert after[1]["compared"] == len(NEAR_MISSES) - 1 and after[1]["skipped"] == len(DERIVED_CASES) + 1, after[1]
    sizes = [*BURSTS, LARGE_BURST]
    for size, before, now in zip(sizes, after[1:-1], after[2:], strict=True):
        made = {key: now[key] - before[key] for key in now}
        expected = {"compared": min(size, IN_FLIGHT), "differed": 0, "dropped": max(0, size - IN_FLIGHT), "failed": 0}
        assert made == {**expected, "skipped": 0}, (size, made)
    server = answer["serverCounts"]["sql"]
    assert answer["counts"]["sql"] == {"compared": server["compared"], "differed": 0}, (answer["counts"], server)
    log = "\n".join(answer["logs"])
    assert "python-app: shadowing sql (demo and synthetic data only)" in log
    assert "shadow sql differed" not in log
    assert "python-app: shadow sql not compared (skipped 1, dropped 0, failed 0 so far)" in log
    for value in DERIVED_HELD:
        assert value not in log and value.upper() not in log, value
    assert "vw_DeliveryDaily" not in log and "channel-" not in log, "the log holds no statement"
