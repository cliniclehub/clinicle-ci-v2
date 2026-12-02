"""The platform's reads served by Python (Slice 5d) answer as the Node server's own handlers do, byte for byte
(platform_reads_driver.ts: the host's platform routes, the Access Map's and the SQL Server connections', wired as the
server wires them, over the same database, with the signed context and the facts platform-read.ts gives the app).

The corpus: seeded databases made by the server's own schema and filled with adversarial rows (names whose collation is
not their code point order, ties in every ORDER BY, rows of another workspace, mapping definitions and configurations
with keys out of order and defaults left out, restricted connections, missing secrets, a clinic's demoted admin and
own-only work, odd query strings), each read by every reader on every served path. Every 200 the port gives must be
Node's own bytes; it may hand a request back only where it says why, and never one Node refuses with a 200. Rows no
platform writes (a value a transform would change, a NUL in a text, a blob) must be handed back. Then each deliberate
bug of platform_reads_mutants.py, alone in a copy of the package, must make some request differ.
"""

from __future__ import annotations

import json
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any, Final, cast

import pytest

from clinicle_app import agentplatform
from clinicle_app.agentplatform import builder, read_routes
from clinicle_app.core import jscollate, nodetables
from clinicle_app.core.jscompat import js_json_dumps, js_json_loads

from ..contract.launcher import node_24
from .platform_reads_corpus import State
from .platform_reads_mutants import MUTANTS
from .platform_reads_runner import compare, group_of

pytestmark = pytest.mark.crosslang

DRIVER: Final = Path(__file__).with_name("platform_reads_driver.ts")
RUNNER: Final = Path(__file__).with_name("platform_reads_runner.py")
PACKAGE: Final = Path(agentplatform.__file__).parents[1]
BATCHES: Final = 8
BATCH: Final = 20
SOURCE: Final = Path(__file__).resolve().parents[3] / "ai" / "server" / "python-app" / "groups.ts"


@pytest.fixture(scope="module")
def node() -> str:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    return binary


def _drive(node: str, home: Path, request: dict[str, Any]) -> dict[str, Any]:
    result = subprocess.run(
        [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
        input=json.dumps(request), capture_output=True, text=True, timeout=900, check=False,
        env={"HOME": str(home), "PATH": str(Path(node).parent), "TZ": "UTC", "VITEST": "true"}, cwd=DRIVER.parent,
    )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], js_json_loads(result.stdout))


@pytest.fixture(scope="module")
def home() -> Iterator[Path]:
    with tempfile.TemporaryDirectory(prefix="omb-platform-reads-") as folder:
        yield Path(folder)


@pytest.fixture(scope="module")
def schema(node: str, home: Path) -> Iterator[dict[str, Any]]:
    made = _drive(node, home, {"create": [str(home / "empty")]})
    opened = jscollate.open_collation(made["icu"], made["locale"])
    if opened is None:
        pytest.skip(f"no ICU {made['icu']} library here to compare with")
    jscollate.use(opened)
    yield made
    jscollate.use(None)


def _corpus(node: str, home: Path, schema: dict[str, Any], seeds: range) -> dict[str, Any]:
    folders = [home / f"state-{seed}-{time.monotonic_ns()}" for seed in seeds]
    # One database the server's own code made, copied for each state: making one costs seconds of disk syncs.
    for folder in folders:
        shutil.copytree(home / "empty", folder)
    states = [State(seed, folder, schema["defaults"]) for seed, folder in zip(seeds, folders, strict=True)]
    cases: list[dict[str, Any]] = []
    for state in states:
        state.fill()
        requests: list[dict[str, Any]] = []
        paths = state.paths()
        for reader in state.readers():
            for path, query in paths:
                found = read_routes.match(path)
                assert found is not None, path
                requests.append({
                    "reader": reader, "path": path, "query": query, "group": group_of(path),
                    "want": list(found[0].facts),
                })  # fmt: skip
        cases.append({"seed": state.seed, "dataDir": str(state.data_dir), "world": state.world, "requests": requests})
    answered = _drive(node, home, {"cases": cases})["cases"]
    for case, answers in zip(cases, answered, strict=True):
        case["answers"] = answers["answers"]
    return {"icu": schema["icu"], "locale": schema["locale"], "cases": cases}


def test_the_builder_defaults_are_the_servers(schema: dict[str, Any]) -> None:
    ours = {bot_type: builder.default_config(bot_type) for bot_type in schema["defaults"]}
    assert js_json_dumps(ours) == js_json_dumps(schema["defaults"])
    assert js_json_dumps(builder.capability_types()) == js_json_dumps(schema["capabilityTypes"])


def test_the_server_forwards_exactly_the_paths_the_app_serves(node: str, home: Path) -> None:
    """groups.ts's patterns and read_routes.py's, over every route with odd ids, and mutations of each."""
    ids = ("a", "A-1_", "x" * 128, "x" * 129, "x" * 600, "x" * 601, "a.b", "a%2Fb", "%0A", "..", "", "a b", "versions")
    paths: list[str] = []
    for route in read_routes.READ_ROUTES:
        for one in ids:
            path = route.pattern.pattern.replace("([A-Za-z0-9_-]{1,128})", one).replace("([^/]{1,600})", one)
            paths += [path, path + "/", path + "/x", path[:-1], path.upper(), path.replace("/api/", "/api//")]
    tails = (
        "semantic/overview", "semantic/runs/r", "people", "libraries/b", "analytics/alias-suggestions",
        "sql/mapping-sets/m/index", "me/managed-groups", "group-managers/t", "me/orchestrator", "access-map/apply",
        "access-map/preview", "sql/connectors/c", "bots", "builder-templates", "analytics/ask", "actions/a/approve",
    )  # fmt: skip
    paths += [read_routes.PLATFORM_PREFIX + tail for tail in tails]
    paths += ["/api/agent-platform", "/api/sqlserver-connections/a", "/api/internal/platform/mcp", "/api/access-map"]
    forwarded = _drive(node, home, {"paths": paths})["groups"]
    for path, group in zip(paths, forwarded, strict=True):
        served = read_routes.match(path) is not None
        assert (group is not None) == served, (path, group)
        assert group is None or group == group_of(path), (path, group)
    assert sum(group is not None for group in forwarded) > 150


@pytest.mark.parametrize("batch", range(BATCHES))
def test_every_read_of_a_seeded_platform_is_the_servers_own(
    node: str, home: Path, schema: dict[str, Any], batch: int
) -> None:
    corpus = _corpus(node, home, schema, range(batch * BATCH, (batch + 1) * BATCH))
    started = time.monotonic()
    result = compare(corpus)
    assert not result["differences"], "\n".join(result["differences"][:5])
    # Nothing Node answers is handed back for these states, but a limit it would have refused anyway.
    assert not result["kept"], result["kept"]
    assert set(result["answered"]) == {route.name for route in read_routes.READ_ROUTES}, result["answered"]
    total = sum(result["answered"].values())
    print(
        f"batch {batch}: {total} answers alike, {sum(result['deferred'].values())} handed back "
        f"(Node refused {result['refused']}), {time.monotonic() - started:.1f} s"
    )


# Rows no platform writes: the port must hand every read of them back, and the server answers.
ODD: Final = (
    ("a name with a NUL", "UPDATE access_teams SET name = 'a' || char(0) || 'b'", "stored-text", "/teams"),
    ("a name that is not UTF-8", "UPDATE access_teams SET name = CAST(x'ff41' AS TEXT)", "stored-text", "/teams"),
    ("a blob", "UPDATE access_teams SET description = x'00ff'", "stored-value", "/teams"),
    ("a number past 2^53", "UPDATE audit_events SET at = 9007199254740993", "stored-value", "/audit"),
    ("text that is not JSON", "UPDATE access_teams SET members_json = '[NaN]'", "stored-json", "/teams"),
    ("members that are no list", "UPDATE access_teams SET members_json = '{}'", "stored-shape", "/teams"),
    ("a configuration with a key of its own",
     "UPDATE bot_config_versions SET config_json = json_set(config_json, '$.extra', 1)", "stored-shape",
     "/bots/a0/versions"),
    ("a team listed twice",
     "UPDATE bot_config_versions SET config_json = json_set(config_json, '$.access.teams', json('[\"t\",\"t\"]'))",
     "stored-shape", "/bots/a0/versions"),
    ("an e-mail address in capitals",
     "UPDATE bot_config_versions SET config_json = json_set(config_json, '$.access.people', json('[\"A@b.co\"]'))",
     "stored-shape", "/bots/a0/versions"),
    ("an untrimmed column name",
     "UPDATE sql_mapping_sets SET definition_json = json_set(definition_json, '$.objects[0].columns[0].name', ' x')",
     "stored-shape", "/sql/mapping-sets"),
    ("an unknown time zone",
     "UPDATE sql_mapping_sets SET definition_json = json_set(definition_json, '$.objects[0].time', "
     "json('{\"column\":\"a\",\"storedAs\":\"utc\",\"timezone\":\"Mars/Base\"}'))", "stored-shape",
     "/sql/mapping-sets"),
    ("a policy with a mode of its own",
     "UPDATE platform_settings SET value_json = '{\"revision\":1,\"modes\":{\"rag\":\"maybe\"}}' "
     "WHERE key = 'builder_policy'", "stored-shape", "/builder-policy"),
    ("settings that are no object",
     "UPDATE platform_settings SET value_json = '\"x\"' WHERE key = 'analytics'", "stored-shape",
     "/analytics/settings"),
    ("another workspace's database", "UPDATE platform_meta SET value = 'ws_elsewhere'", "workspace", "/teams"),
)  # fmt: skip


def test_rows_no_platform_writes_are_handed_back(node: str, home: Path, schema: dict[str, Any]) -> None:
    corpus = _corpus(node, home, schema, range(1000, 1012))
    # A state that holds every kind of row the changes below touch.
    case = next(
        case for case in corpus["cases"]
        if all(_count(case, table) for table in ("access_teams", "audit_events", "sql_mapping_sets"))
        and _count(case, "bot_config_versions", "bot_id = 'a0'")
        and _count(case, "platform_settings", "key = 'builder_policy'")
        and _count(case, "platform_settings", "key = 'analytics'")
    )  # fmt: skip
    for number, (name, change, reason, tail) in enumerate(ODD):
        folder = home / f"odd-{number}"
        shutil.copytree(case["dataDir"], folder)
        with sqlite3.connect(folder / "agent-platform.db") as db:
            db.execute("PRAGMA ignore_check_constraints = ON")
            db.execute(change)
        index = next(
            index for index, request in enumerate(case["requests"])
            if request["path"].endswith(tail) and request["reader"] == case["requests"][0]["reader"]
        ) if tail != "/bots/a0/versions" else None  # fmt: skip
        if index is None:
            request = {**case["requests"][0], "path": "/api/agent-platform" + tail, "query": "", "want": []}
            answer = case["answers"][0]
        else:
            request, answer = case["requests"][index], case["answers"][index]
        one = {**corpus, "cases": [{**case, "dataDir": str(folder), "requests": [request], "answers": [answer]}]}
        result = compare(one)
        assert [key.split(" ", 1)[1] for key in result["deferred"]] == [reason], (name, result)


def _count(case: dict[str, Any], table: str, where: str = "1") -> int:
    with sqlite3.connect(Path(case["dataDir"]) / "agent-platform.db") as db:
        return int(db.execute(f"SELECT COUNT(*) FROM {table} WHERE {where}").fetchone()[0])  # noqa: S608


def test_the_port_writes_nothing(node: str, home: Path, schema: dict[str, Any]) -> None:
    corpus = _corpus(node, home, schema, range(2000, 2003))
    before = {case["dataDir"]: _bytes(Path(case["dataDir"])) for case in corpus["cases"]}
    assert not compare(corpus)["differences"]
    assert {case["dataDir"]: _bytes(Path(case["dataDir"])) for case in corpus["cases"]} == before
    missing = home / "no-database"
    missing.mkdir()
    one = corpus["cases"][0]
    gone = {**corpus, "cases": [{**one, "dataDir": str(missing)}]}
    result = compare(gone)
    assert not result["answered"] and not list(missing.iterdir()), "a missing database is never created"


def _bytes(folder: Path) -> bytes:
    return (folder / "agent-platform.db").read_bytes()


def test_each_deliberate_bug_makes_some_read_differ(node: str, home: Path, schema: dict[str, Any]) -> None:
    corpus = home / "mutants.json"
    corpus.write_text(json.dumps(_corpus(node, home, schema, range(0, 40))), "utf-8")
    assert _mutated(corpus, None) == 0, "the corpus agrees with no bug"
    survived = [name for name, file, old, new in MUTANTS if not _mutated(corpus, (name, file, old, new))]
    assert not survived, f"no read differed with: {survived}"
    print(f"{len(MUTANTS)} deliberate bugs caught")


def _mutated(corpus: Path, mutant: tuple[str, str, str, str] | None) -> int:
    with tempfile.TemporaryDirectory(prefix="omb-platform-mutant-") as folder:
        package = Path(folder) / "clinicle_app"
        shutil.copytree(PACKAGE, package, ignore=shutil.ignore_patterns("__pycache__"))
        if mutant is not None:
            name, file, old, new = mutant
            source = (package / file).read_text("utf-8")
            assert source.count(old) == 1, (name, source.count(old))
            (package / file).write_text(source.replace(old, new), "utf-8")
        result = subprocess.run(
            [sys.executable, "-B", str(RUNNER), str(corpus)], capture_output=True, text=True, timeout=600,
            check=False, env={"PYTHONPATH": folder, "PATH": "/usr/bin:/bin", **_library_path(),
                              "CLINICLE_NODE_UNICODE": nodetables.UNICODE},
        )  # fmt: skip
    assert result.returncode == 0, (mutant, result.stderr[-3000:])
    return int(json.loads(result.stdout.splitlines()[-1])["differences"])


def _library_path() -> dict[str, str]:
    import os

    found = os.environ.get("DYLD_FALLBACK_LIBRARY_PATH")
    return {"DYLD_FALLBACK_LIBRARY_PATH": found} if found else {}
