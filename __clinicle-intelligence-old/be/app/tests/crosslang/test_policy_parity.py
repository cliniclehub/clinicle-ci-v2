"""The data-protection policy port against the Node server's own code (policy_driver.ts), answer for answer.

- parseAdministratorPolicy and parsePolicy over generated policy files (BOM, versions, strict keys, 128- and 129-unit
  ids in astral text, which zod counts in code points, the origin refine, escapes, broken JSON);
- tighten over policies and restrictions; destinationOf over engine entries, URLs and models; decide over policies,
  purposes, instances and destinations, and over destinationOf's own answers;
- authorizeSpeech over policies and recordings' targets: the decision given and the instance and destination of the row
  it writes, the port asked about the hops Node's speechHops builds;
- readAdministratorFile and enforcingCodeProtected over folder trees of many modes, with symlinks, case variants,
  `..`, NFD names, loops and missing parts, for several identities; serverIdentity against this process's;
- policyReader over files that change between reads (kept restrictions, symlinks, folders, unreadable files, an
  administrator file that is trusted, untrusted or replaced by its override), with the changes it reports;
- and every comparison the `policy` shadow would send during those reads and the guard's own decisions, checked by
  the app's own compare_policy.

Then each deliberate bug in policy_mutants.py, put alone into a copy of its module, must make some answer differ.
"""

from __future__ import annotations

import json
import os
import re
import sys
from collections import Counter
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.core import jspath
from clinicle_app.dataprotection import destination, policy, trust

from ..contract.launcher import node_24
from . import policy_harness as harness
from . import policy_trees as trees
from .policy_mutants import MUTANTS, mutate

pytestmark = pytest.mark.crosslang

PURE_SIZE = 20_000
TREES = 24
SCENARIOS = 300
GUARD_CALLS = 24


@pytest.fixture(scope="module")
def node() -> Iterator[harness.Node]:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    driver = harness.Node(binary)
    yield driver
    driver.close()


@pytest.fixture(scope="module")
def pure() -> harness.Pure:
    return harness.pure_corpus(61, PURE_SIZE)


@pytest.fixture(scope="module")
def node_pure(node: harness.Node, pure: harness.Pure) -> dict[str, list[str]]:
    return harness.node_pure(node, pure)


@pytest.fixture(scope="module")
def fixtures(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Path]:
    base = tmp_path_factory.mktemp("policy")
    yield base
    trees.unlock(base)


@pytest.fixture(scope="module")
def trust_cases(fixtures: Path) -> harness.TrustCases:
    return harness.trust_corpus(fixtures / "trees", TREES, 7)


@pytest.fixture(scope="module")
def node_trust(node: harness.Node, trust_cases: harness.TrustCases) -> dict[str, list[str]]:
    return harness.node_trust(node, trust_cases)


@pytest.fixture(scope="module")
def scenarios() -> list[harness.Scenario]:
    return harness.scenarios(SCENARIOS, 23)


@pytest.fixture(scope="module")
def reads(
    node: harness.Node, fixtures: Path, scenarios: list[harness.Scenario]
) -> tuple[list[list[harness.Read]], list[list[harness.Read]]]:
    return harness.run_scenarios(node, harness.Port(), fixtures / "readers", scenarios)


@pytest.fixture(scope="module")
def guarded(
    node: harness.Node, reads: tuple[object, object], scenarios: list[harness.Scenario]
) -> list[list[dict[str, Any]]]:
    del reads
    return harness.guard_calls(node, scenarios, 5, GUARD_CALLS)


def _differences(name: str, inputs: Sequence[object], node: list[str], port: list[str]) -> list[str]:
    assert len(node) == len(port) == len(inputs), (name, len(node), len(port), len(inputs))
    wrong = [index for index, (left, right) in enumerate(zip(node, port, strict=True)) if left != right]
    lines = [f"{name}: {len(wrong)} of {len(node)} differ"]
    for index in wrong[:8]:
        lines += [f"- input:  {json.dumps(inputs[index])[:300]}", f"  node:   {node[index][:300]}",
                  f"  python: {port[index][:300]}"]  # fmt: skip
    return lines if wrong else []


def _report(name: str, count: int) -> None:
    sys.stdout.write(f"\n{name}: {count} compared, 0 differ\n")


def test_policy_files_policies_destinations_and_decisions_agree(
    pure: harness.Pure, node_pure: dict[str, list[str]]
) -> None:
    port = harness.port_pure(harness.Port(), pure)
    inputs: dict[str, Sequence[object]] = {
        "admin": pure.parse, "policy": pure.parse, "tighten": pure.tighten, "destination": pure.destination,
        "decide": pure.decide, "dirname": pure.dirname, "join": pure.join, "decideFor": pure.decide_for,
        "speech": pure.speech,
    }  # fmt: skip
    problems = [line for name in inputs for line in _differences(name, inputs[name], node_pure[name], port[name])]
    assert not problems, "\n".join(problems)
    for name in inputs:
        _report(name, len(node_pure[name]))
    admin = node_pure["admin"]
    trusted = sum(1 for text in admin if '"unreadable":true' not in text)
    sys.stdout.write(f"administrator files that parse: {trusted} of {len(admin)}\n")
    assert trusted >= len(admin) // 10, "the corpus should parse often enough to compare the parsed policies"
    kinds = {json.loads(text)["kind"] for text in node_pure["destination"] if text.startswith("{")}
    reasons = {json.loads(text).get("reason") for text in node_pure["decide"] + node_pure["decideFor"]}
    assert kinds == {"local", "hosted"}, kinds
    assert {"not-pinned", "local-only", "not-approved", "policy-unreadable", "policy-untrusted", None} <= reasons
    _every_way_a_recording_comes_out(node_pure["speech"])
    documents = [json.loads(text).get("documents") for text in node_pure["admin"] if text.startswith("{")]
    assert {} in documents and {"sandbox": False} in documents and {"retentionDays": 3650} in documents


def _every_way_a_recording_comes_out(answers: Sequence[str]) -> None:
    """Each refusal reason; a refusal naming either hop and Fish Audio; allowed on each kind of destination, and with
    only the engine's hop hosted (the row names the service, with the engine's destination)."""
    found = [cast(dict[str, Any], json.loads(text)) for text in answers]
    outcomes = {(one["instanceId"], one["decision"].get("reason", "sent"), one["destination"]) for one in found}
    reasons = {reason for _, reason, _ in outcomes}
    assert reasons == {"sent", "not-pinned", "local-only", "not-approved", "policy-unreadable", "policy-untrusted"}
    assert {name for name, reason, _ in outcomes if reason != "sent"} == {
        "speech:local",
        "speech:engine",
        "speech:fish",
    }
    sent = {(name, kind) for name, reason, kind in outcomes if reason == "sent"}
    assert sent == {(name, kind) for name in ("speech:local", "speech:fish") for kind in ("local", "hosted")}, sent


def test_the_url_the_shadow_rebuilds_gives_destinationOf_its_own_answer(node: harness.Node, pure: harness.Pure) -> None:
    cases = pure.destination + pure.decide_for_entries()
    pairs = harness.node_projection(node, cases)
    wrong = [
        (case, raw, rebuilt)
        for case, (raw, rebuilt) in zip(cases, pairs, strict=True)
        if rebuilt not in (raw, "held back")
    ]
    assert not wrong, wrong[:8]
    for case, (_, rebuilt) in zip(cases, pairs, strict=True):
        entry = harness.revive(case[0])
        url = destination.url_of(cast(dict[str, object], entry).get("config")) if isinstance(entry, dict) else None
        assert (rebuilt == "held back") == ("@" in (url or "")), (case, rebuilt)
    held = sum(1 for _, rebuilt in pairs if rebuilt == "held back")
    _report("destinationOf of the rebuilt URL", len(pairs) - held)
    sys.stdout.write(f"held back (a URL with @): {held}\n")
    assert held > 0 and len(pairs) - held >= 25_000


def test_the_server_identity_is_this_processs(node: harness.Node) -> None:
    theirs = cast(dict[str, Any], node.ask({"op": "identity"}))
    ours = trust.server_identity()
    assert ours.uid == theirs["uid"] and ours.platform == theirs["platform"], (ours, theirs)
    assert list(ours.groups) == theirs["groups"], (ours.groups, theirs["groups"])


def test_trust_checks_agree_over_folder_trees(
    trust_cases: harness.TrustCases, node_trust: dict[str, list[str]]
) -> None:
    port = harness.port_trust(harness.Port(), trust_cases)
    problems = _differences("readAdministratorFile", trust_cases.admin, node_trust["admin"], port["admin"])
    problems += _differences("enforcingCodeProtected", trust_cases.code, node_trust["code"], port["code"])
    assert not problems, "\n".join(problems)
    _report("readAdministratorFile", len(port["admin"]))
    _report("enforcingCodeProtected", len(port["code"]))
    outcomes = {json.loads(text).get("reason", "trusted") for text in node_trust["admin"]}
    expected = {"trusted", "missing", "unsupported-platform", "runs-as-root", "not-absolute", "symlink",
                "writable-by-server", "not-a-file", "unreadable"}  # fmt: skip
    assert outcomes == expected, outcomes
    assert {json.loads(text).get("reason", "protected") for text in node_trust["code"]} >= {
        "protected", "writable-by-server", "unreadable", "runs-as-root", "unsupported-platform",
    }  # fmt: skip


def test_readers_agree_read_for_read(reads: tuple[list[list[harness.Read]], list[list[harness.Read]]]) -> None:
    theirs, ours = reads
    total = 0
    states: set[str] = set()
    settings: set[str | None] = set()
    for index, (node_reads, port_reads) in enumerate(zip(theirs, ours, strict=True)):
        assert len(node_reads) == len(port_reads)
        for step, (left, right) in enumerate(zip(node_reads, port_reads, strict=True)):
            total += 1
            assert (left.policy, left.changes) == (right.policy, right.changes), (index, step, left, right)
            states |= {json.loads(change)["dataFolder"] for change in left.changes}
            states |= {json.loads(change)["administrator"].split(":")[0] for change in left.changes}
            states |= {json.loads(change)["code"].split(":")[0] for change in left.changes}
            settings |= {json.loads(change).get("conversationsSetting") for change in left.changes}
            if '"enforced":true' in left.policy:
                states.add("enforced")
            if any('"administrator":"trusted","code":"unprotected' in change for change in left.changes):
                states.add("trusted but unprotected")
    _report("policyReader reads", total)
    wanted = {"absent", "valid", "invalid", "kept-after-deletion", "trusted", "untrusted", "unprotected", "enforced"}
    wanted.add("trusted but unprotected")
    assert states >= wanted, states
    assert settings >= {None, "local-only", "approved", "any", "invalid"}, settings


def test_every_comparison_the_shadow_would_send_agrees(
    reads: tuple[list[list[harness.Read]], list[list[harness.Read]]], guarded: list[list[dict[str, Any]]]
) -> None:
    shown = [one for scenario in reads[0] for read in scenario for one in read.shown]
    shown += [one for scenario in guarded for call in scenario for one in call["shown"]]
    sent, held, differing = harness.compared(shown)
    assert not differing, differing[:5]
    inputs = [json.loads(one["input"])["input"] for one in shown if not one["held"]]
    kinds = Counter(cast(str, one["kind"]) for one in inputs)
    sys.stdout.write(
        f"\nshadow comparisons: {sent} sent ({dict(kinds)}), 0 differ; {held} held back (a held secret or a "
        "credential's shape)\n"
    )
    assert set(kinds) == {"read", "decide", "speech"} and sent >= 10_000, (kinds, sent)
    assert kinds["speech"] >= 1_000 and held > 0, kinds
    assert any(one.get("purpose") == "speech" for one in inputs)
    # No URL crosses but as its scheme and host (or x:, or nothing): no path, query, fragment or user name.
    entries = [one.get("entry") for one in inputs if one["kind"] == "decide"]
    entries += [hop.get("entry") for one in inputs if one["kind"] == "speech" for hop in one["hops"]]
    urls = [
        url for entry in entries if isinstance(entry, dict)
        for url in cast(dict[str, Any], entry).get("config", {}).values()
    ]  # fmt: skip
    crossed = re.compile(r"(x:|blob:[a-z][a-z0-9+.-]*://[^/?#@]*|[a-z][a-z0-9+.-]*://[^/?#@]*/)?")
    wrong = [url for url in urls if not crossed.fullmatch(url)]
    assert len(urls) >= 5_000 and not wrong, (len(urls), wrong[:8])
    for one in shown:
        assert "private-path" not in one["input"] and "private-fragment" not in one["input"], one["input"][:400]


def _module_of(name: str) -> object:
    return {"policy": policy, "destination": destination, "trust": trust, "jspath": jspath}[name]


@pytest.mark.parametrize("name", list(MUTANTS))
def test_each_deliberate_bug_is_caught(
    name: str,
    pure: harness.Pure,
    node_pure: dict[str, list[str]],
    trust_cases: harness.TrustCases,
    node_trust: dict[str, list[str]],
    reads: tuple[list[list[harness.Read]], list[list[harness.Read]]],
    scenarios: list[harness.Scenario],
    fixtures: Path,
) -> None:
    module_name, _ = MUTANTS[name]
    module = cast(Any, _module_of(module_name))
    variant = harness.load_variant(module, mutate(Path(module.__file__).read_text("utf-8"), name))
    port = harness.Port(**{module_name: variant})
    if module_name == "jspath":
        port.trust = harness.load_variant(trust, Path(cast(str, trust.__file__)).read_text("utf-8"))
        for helper in ("dirname", "is_absolute", "system_path"):
            setattr(port.trust, helper, getattr(variant, helper))
    ours = harness.port_pure(port, pure)
    caught = next((key for key in ours if ours[key] != node_pure[key]), None)
    if caught is None:
        mine = harness.port_trust(port, trust_cases)
        caught = next((key for key in mine if mine[key] != node_trust[key]), None)
    if caught is None:
        _, replayed = harness.run_scenarios(None, port, fixtures / f"mutant-{os.getpid()}", scenarios)
        node_reads = reads[0]
        for scenario, (left, right) in enumerate(zip(node_reads, replayed, strict=True)):
            if [(read.policy, read.changes) for read in left] != [(read.policy, read.changes) for read in right]:
                caught = f"reader scenario {scenario}"
                break
    sys.stdout.write(f"\n{name}: caught by {caught}\n")
    assert caught is not None, f"{name} was not caught"
