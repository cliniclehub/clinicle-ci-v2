"""The `grants` port (clinicle_app/agentplatform) answers as Node's own authorizer, configHash, Access Map and
fingerprint do (grants_driver.ts), over what the shadow shows of each: every decision and view with the reads it made.

The corpus: 2,000 synthetic source states (pools of odd and Unicode names, e-mail addresses in mixed case, deleted
people and bots, missing and archived references, a host rule and the shared-clinic rule) decided for a draw of
principals (the owner, administrators, members, a blank address, system principals, another workspace) and every bot,
pinned or not; 120 real platforms written through platform.testkit.ts's own API, decided, simulated and mapped, with
Access Map changes applied; 10,000 canonical texts of seeded JSON values (keys such as `a_x`, `a-x`, `10`, `2`,
integer-like keys, Unicode, exponents and large numbers); 3,000 configurations hashed; 2,000 discoveries fingerprinted,
one of them 20,000 columns. Each Node answer was made with and without the shadow, and was the same. Then each
deliberate bug of grants_mutants.py, alone in a copy of the package, must make some case differ.
"""

from __future__ import annotations

import collections
import ctypes
import importlib.util
import json
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType
from typing import Any, Final, cast

import pytest

from clinicle_app import agentplatform
from clinicle_app.agentplatform import registry, replay
from clinicle_app.core import jscollate
from clinicle_app.core.jscompat import js_json_loads, utf16_key

from ..contract.launcher import node_24
from .grants_mutants import COLLATION_MUTANTS, MUTANTS

pytestmark = pytest.mark.crosslang

DRIVER: Final = Path(__file__).with_name("grants_driver.ts")
PACKAGE: Final = Path(agentplatform.__file__).parent
BATCHES: Final = 10
BATCH: Final = {"synthetic": 200, "platforms": 12, "maps": 300, "canonical": 0, "configs": 0, "discoveries": 0}
FIRST: Final = {"canonical": 10_000, "configs": 3_000, "discoveries": 2_000, "wide": 20_000}
MUTANT_CORPUS: Final = {
    "seed": 99,
    "synthetic": 300,
    "platforms": 12,
    "maps": 300,
    "canonical": 2_000,
    "configs": 500,
    "discoveries": 300,
}


@pytest.fixture(scope="module")
def node() -> str:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    return binary


def _run(node: str, request: dict[str, Any]) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="omb-grants-") as home:
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps(request), capture_output=True, text=True, timeout=900, check=False,
            env={"HOME": home, "PATH": str(Path(node).parent)}, cwd=DRIVER.parent,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], js_json_loads(result.stdout))


@pytest.fixture(scope="module")
def collation(node: str) -> Iterator[jscollate.Collation]:
    versions = _run(node, {"seed": 0, **BATCH, "synthetic": 0, "platforms": 0})["versions"]
    opened = jscollate.open_collation(versions["icu"], versions["locale"])
    if opened is None:
        pytest.skip(f"no ICU {versions['icu']} library here to compare with")
    jscollate.use(opened)
    yield opened
    jscollate.use(None)


class _Coverage:
    def __init__(self) -> None:
        self.kinds: collections.Counter[str] = collections.Counter()
        self.facts: collections.Counter[str] = collections.Counter()

    def _map(self, fields: dict[str, Any], output: dict[str, Any]) -> None:
        ranked = next(call.get("answer") for call in fields["calls"] if call["source"] == "ranked")
        self.facts["map: a stale or unknown orchestrator rank"] += any(
            bot not in output["orchestratorOrder"] for bot in ranked
        )
        lists = [team["members"] for team in output["teams"]] + [
            bot["access"][part] for bot in output["bots"] if bot["access"] for part in ("teams", "people")
        ]
        self.facts["map: a list whose UTF-16 order is not its code points'"] += any(
            sorted(items) != sorted(items, key=utf16_key) for items in lists
        )
        self.facts["map: an integer-like layout key"] += any(key.isdigit() for key in output["layout"])

    def note(self, case: dict[str, Any]) -> None:
        fields, output = case["input"], case["output"]
        kind = fields["kind"]
        self.kinds[kind] += 1
        if kind == "accessMap":
            self._map(fields, output)
        if kind != "evaluate":
            return
        view = output["view"]
        principal = fields["principal"]
        self.facts["invoke allowed" if view["invoke"]["allowed"] else "invoke denied"] += 1
        self.facts["pinned"] += "pinned" in fields
        self.facts["system principal"] += principal["kind"] == "system"
        self.facts["another workspace"] += principal["workspaceId"] != fields["workspaceId"]
        self.facts["sql objects granted"] += bool(view["sqlObjects"])
        self.facts["two or more delegates"] += len(view["delegates"]) >= 2
        names = [entry["name"] for entry in view["delegates"]]
        self.facts["delegates out of code-point order"] += names != sorted(names)
        self.facts["delegates with one name"] += len(names) != len(set(names))
        self.facts["host rule"] += fields["usable"]
        self.facts["shared clinic"] += fields["ownOnly"]
        grants = output["grants"]
        if grants:
            self.facts["history own under the shared clinic"] += grants["workflowHistory"] == "own"
            self.facts["runtime tools"] += bool(view["runtimeTools"])
        for decision in view["capabilities"].values():
            if not decision["allowed"]:
                self.facts[f"reason: {decision['reason']}"] += 1


def test_the_port_answers_as_node_over_the_corpus(node: str, collation: jscollate.Collation) -> None:
    coverage = _Coverage()
    differing: list[tuple[str, list[str], str | None]] = []
    canonical_cases = 0
    node_seconds = 0.0
    started = time.monotonic()
    for batch in range(BATCHES):
        data = _run(node, {"seed": batch + 1, **BATCH, **(FIRST if batch == 0 else {})})
        assert data["skipped"] == 0
        node_seconds += data["seconds"]
        for case in data["shown"]:
            coverage.note(case)
            differs, skipped = replay.compare(case)
            if differs or skipped:
                differing.append((case["input"]["kind"], differs, skipped))
        for value, text, digest in data["canonical"]:
            canonical_cases += 1
            if registry.canonical(value) != text:
                differing.append(("canonical", ["text"], None))
            elif registry.config_hash(value) != digest:
                differing.append(("canonical", ["hash"], None))
    seconds = time.monotonic() - started
    total = sum(coverage.kinds.values())
    print(f"\n{total:,} computations shown ({dict(coverage.kinds)}) and {canonical_cases:,} canonical texts")
    print(f"Node {node_seconds:.1f} s for its side; {seconds:.1f} s in all; {len(differing)} differ")
    for fact, count in sorted(coverage.facts.items()):
        print(f"  {fact}: {count:,}")
    assert not differing, differing[:20]
    assert total >= 100_000 and canonical_cases == FIRST["canonical"]
    assert coverage.kinds["accessMap"] >= 3_400 and coverage.kinds["configHash"] >= 3_000
    assert coverage.kinds["fingerprint"] >= 2_000 and coverage.kinds["invokable"] >= 40_000
    for fact in ("pinned", "system principal", "another workspace", "sql objects granted", "two or more delegates",
                 "delegates out of code-point order", "delegates with one name", "history own under the shared clinic",
                 "reason: This bot was disabled or archived.", "reason: This person may not use this bot.",
                 "reason: Turned off in this bot's configuration.", "map: a stale or unknown orchestrator rank",
                 "map: a list whose UTF-16 order is not its code points'", "map: an integer-like layout key"):  # fmt: skip
        assert coverage.facts[fact] >= 20, (fact, coverage.facts[fact])


@pytest.fixture(scope="module")
def mutant_corpus(node: str, collation: jscollate.Collation) -> dict[str, Any]:
    return _run(node, {**MUTANT_CORPUS, "wide": 0})


def _mutated(tmp: Path, name: str) -> ModuleType:
    package = "agentplatform_" + name.replace("-", "_")
    target = tmp / package
    shutil.copytree(PACKAGE, target, ignore=shutil.ignore_patterns("__pycache__"))
    for file, text, replacement in MUTANTS[name]:
        source = (target / file).read_text("utf-8")
        count = source.count(text)
        assert count == 1, f"{name}: {text[:70]!r} occurs {count} times in {file}"
        (target / file).write_text(source.replace(text, replacement, 1), "utf-8")
    spec = importlib.util.spec_from_file_location(
        f"clinicle_app.{package}", target / "__init__.py", submodule_search_locations=[str(target)]
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return importlib.import_module(f"clinicle_app.{package}.replay")


def _caught_by(port: ModuleType, canonical: Any, corpus: dict[str, Any]) -> str | None:
    for value, text, _digest in corpus["canonical"]:
        try:
            if canonical(value) != text:
                return "a canonical text"
        except Exception as error:  # a planted bug may raise: that is caught too
            return f"a canonical text ({type(error).__name__})"
    for index, case in enumerate(corpus["shown"]):
        differs, skipped = port.compare(case)
        if differs or skipped:
            return f"case {index} ({case['input']['kind']}: {', '.join(differs) or skipped})"
    return None


@pytest.mark.parametrize("name", list(MUTANTS))
def test_each_deliberate_bug_is_caught(name: str, mutant_corpus: dict[str, Any], tmp_path: Path) -> None:
    port = _mutated(tmp_path, name)
    mutated_registry = sys.modules[port.__name__.rsplit(".", 1)[0] + ".registry"]
    caught = _caught_by(port, mutated_registry.canonical, mutant_corpus)
    sys.stdout.write(f"\n{name}: caught by {caught}\n")
    assert caught is not None, f"{name} was not caught by any of {len(mutant_corpus['shown'])} cases"


def _foreign(collation: jscollate.Collation, name: str) -> jscollate.Collation:
    if name == "collation-swedish":
        swedish = jscollate.open_collation(collation.icu_version, "sv-SE")
        assert swedish is not None
        return swedish
    other = jscollate.open_collation(collation.icu_version, collation.locale)
    assert other is not None
    major = collation.icu_version.split(".", 1)[0]
    set_attribute = getattr(ctypes.CDLL(other.library), f"ucol_setAttribute_{major}")
    set_attribute.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
    status = ctypes.c_int(0)
    set_attribute(other._collator, 4, 16, ctypes.byref(status))  # UCOL_NORMALIZATION_MODE, UCOL_OFF
    assert status.value <= 0
    return other


@pytest.mark.parametrize("name", COLLATION_MUTANTS)
def test_each_collation_node_does_not_run_is_caught(
    name: str, mutant_corpus: dict[str, Any], collation: jscollate.Collation
) -> None:
    jscollate.use(_foreign(collation, name))
    try:
        caught = _caught_by(replay, registry.canonical, mutant_corpus)
    finally:
        jscollate.use(collation)
    sys.stdout.write(f"\n{name}: caught by {caught}\n")
    assert caught is not None, f"{name} was not caught"
