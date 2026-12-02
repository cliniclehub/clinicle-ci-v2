"""The Python outbound audit writer (dataprotection/audit.py) against the Node server's own (audit_driver.ts runs
data-protection/audit.ts), over audit_corpus.py's folders: the Slice 6 spec's T1 and T6.

Each case runs twice, from the same seed, in two folders: Node's writer in one, the port in the other. After every
case the folders must be byte-identical (every file's bytes, every entry's kind and mode, every symlink's target) and
every write must have sent the same anchors, in the same order, and warned the same. Cases with a file-size limit run
both runtimes in child processes under that limit. The records are guard.ts's: a separate check runs the real
createDataProtection and confirms the corpus builds them in its two key orders. The verifier must accept every folder
Node wrote and find the breaks in the tampered ones. Then each deliberate bug in audit_mutants.py, put alone into a
copy of the port, must make some case differ.
"""

from __future__ import annotations

import json
import os
import random
import subprocess
import sys
import tempfile
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.core import jspath
from clinicle_app.core.jscompat import js_json_dumps
from clinicle_app.dataprotection import audit
from clinicle_app.dataprotection.audit import ChainReport, hash_of, verify_chain

from ..contract.launcher import node_24
from .audit_child import load_variant
from .audit_corpus import (
    CALLS,
    DESTINATIONS,
    PURPOSES,
    REASONS,
    Case,
    corpus,
    guard_record,
    knowledge_refusal,
    unlock_and_remove,
)
from .audit_harness import HERE_FOLDER, InProcess, Outcome, Process, first_difference, node_side, python_side, run
from .audit_mutants import MUTANTS, mutate

pytestmark = pytest.mark.crosslang


@dataclass
class World:
    node: str
    base: str
    driver: Process
    cases: list[Case]


@dataclass
class Result:
    case: Case
    node: Outcome
    python: Outcome
    difference: str | None
    report: ChainReport
    log_head: bytes | None


@pytest.fixture(scope="module")
def world() -> Iterator[World]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    with tempfile.TemporaryDirectory(prefix="omb-audit-") as base:
        driver = node_side(node, base)
        try:
            yield World(node, base, driver, corpus())
        finally:
            driver.close()


def _audit_folder(root: str, case: Case) -> str:
    return os.path.dirname(root + "/" + case.file)


def _log_head(root: str, case: Case) -> bytes | None:
    try:
        with open(root + "/" + case.file, "rb") as handle:
            return handle.read(65_536)
    except (OSError, ValueError):
        return None


@pytest.fixture(scope="module")
def results(world: World) -> list[Result]:
    out: list[Result] = []
    for index, case in enumerate(world.cases):
        node_root, python_root = f"{world.base}/n{index}", f"{world.base}/p{index}"
        if case.fsize is None:
            node = run(case, node_root, world.driver, f"n{index}")
            python = run(case, python_root, InProcess(), f"p{index}")
        else:
            node_process, python_process = (
                node_side(world.node, world.base, case.fsize),
                python_side(world.base, case.fsize),
            )
            try:
                node = run(case, node_root, node_process, f"n{index}")
                python = run(case, python_root, python_process, f"p{index}")
            finally:
                node_process.close()
                python_process.close()
        difference = first_difference(node, python, node_root, python_root)
        report = verify_chain(_audit_folder(node_root, case), node.anchors)
        out.append(Result(case, node, python, difference, report, _log_head(node_root, case)))
        unlock_and_remove(node_root)
        unlock_and_remove(python_root)
    return out


def _records(case: Case) -> Iterator[dict[str, Any]]:
    for step in case.script:
        if step[0] == "write":
            yield from step[2]


def test_the_corpus_is_big_and_varied_enough(results: list[Result]) -> None:
    cases = [result.case for result in results]
    assert len(cases) >= 500, len(cases)
    assert sum(case.rows for case in cases) >= 20_000, sum(case.rows for case in cases)
    families = Counter(case.family for case in cases)
    assert set(families) == {"tails", "rows", "rotation", "faults", "extra", "fsize"}, families
    guard_rows = [row for case in cases if case.family != "extra" for row in _records(case)]
    assert {row["call"] for row in guard_rows} == set(CALLS)
    assert {row.get("reason") for row in guard_rows} == {None, *REASONS, "unmasked-identifiers"}
    assert {row["destination"] for row in guard_rows} == set(DESTINATIONS)
    assert {row["purpose"] for row in guard_rows} == set(PURPOSES)
    assert any("botId" not in row for row in guard_rows) and any(row.get("botId") == "" for row in guard_rows)
    assert any(row.get("botId") for row in guard_rows)
    assert any("policy" in row for row in guard_rows) and any("policy" not in row for row in guard_rows)
    assert sum(1 for row in guard_rows if len(str(row["instanceId"])) >= 100_000) >= 100
    # Both key orders: guard.ts's record(), and guardKnowledgeText's refusal with botId after the decision.
    orders = Counter(list(row).index("decision") < list(row).index("characters") for row in guard_rows)
    assert orders[True] >= 500 and orders[False] >= 5_000, orders
    anchors = Counter(anchor.split(" seq=")[0] for result in results for anchor in result.node.anchors)
    assert anchors["audit chain opened at"] >= 500 and anchors["audit log rotated at"] >= 15, anchors
    assert anchors["audit chain"] >= 300, anchors
    codes = Counter(code for result in results for _, code in result.node.warnings)
    expected = {"EEXIST", "EISDIR", "ELOOP", "ENOTDIR", "EACCES", "ENOENT", "ERR_INVALID_ARG_VALUE", "EFBIG"}
    assert expected <= set(codes), codes
    assert sum(1 for result in results if not result.node.warnings) >= 400


def test_every_folder_and_every_message_is_identical(results: list[Result]) -> None:
    wrong = [f"{result.case.name}: {result.difference}" for result in results if result.difference]
    assert not wrong, f"{len(wrong)} of {len(results)} cases differ:\n" + "\n\n".join(wrong[:6])


def test_the_spec_s_probes_come_out_as_node_wrote_them(results: list[Result]) -> None:
    """A few of the spec's probes, read from Node's own folders (the parity test shows the port's are the same)."""
    by_name = {result.case.name: result for result in results}
    opened = {name: by_name[name].node.replies[0]["anchors"][0] for name in by_name if name.startswith("tail-")}
    none = f"audit chain opened at seq=0 head=none folder={HERE_FOLDER}"
    assert opened["tail-absent"] == none
    assert opened["tail-torn-after-chain"].startswith("audit chain opened at seq=3 head=")
    for name in ("only-rotated", "empty-live-with-rotated", "torn-live-with-rotated", "foreign-live-with-rotated"):
        assert opened[f"tail-{name}"].startswith("audit chain opened at seq=3 head="), name
    assert opened["tail-noise-live-torn-rotated"] == opened["tail-only-rotated"]
    assert opened["tail-glued-restart"].startswith("audit chain opened at seq=1 head=")
    assert opened["tail-glued-torn-after-row"].startswith("audit chain opened at seq=4 head=")
    assert opened["tail-glued-rows-no-newline"].startswith("audit chain opened at seq=4 head=")
    for name in ("row-then-short-cuts", "row-then-64-short-cuts"):
        assert opened[f"tail-{name}"].startswith("audit chain opened at seq=4 head="), name
    assert opened["tail-row-then-65-short-cuts"].startswith("audit chain opened at seq=3 head=")
    assert opened["tail-row-with-nested-seq-then-torn"].startswith("audit chain opened at seq=6 head=")
    assert opened["tail-foreign-then-torn"].startswith("audit chain opened at seq=3 head="), (
        "only a row is gone back to"
    )
    assert opened["tail-null-seq-row-then-torn"] == none and opened["tail-noise-both"] == none
    assert opened["tail-bom-single"] == none
    assert opened["tail-seq-30"].startswith("audit chain opened at seq=Infinity head=")  # 1e400
    assert opened["tail-seq-29"].startswith("audit chain opened at seq=1e+21 head=")
    assert opened["tail-seq-7"].startswith("audit chain opened at seq=9 head=")  # {"seq":4,"seq":9}
    assert opened["tail-seq-38"] == none  # NaN is not JSON
    assert opened["tail-deep"].startswith("audit chain opened at seq=4 head="), "V8 reads deep nesting"
    # 1e21 anchors on every row; 2**53 + 2 jumps to 2**53 + 4 and stays.
    assert len(by_name["tail-seq-29"].node.anchors) == by_name["tail-seq-29"].case.rows + 1
    head = cast(bytes, by_name["tail-seq-27"].log_head)
    assert b'"seq":9007199254740996,' in head and b'"seq":9007199254740995' not in head
    assert b'"seq":9007199254740997' not in head and b'"seq":9007199254740998' not in head
    # A torn tail: the chain goes on after the last whole row, on a line of its own.
    lines = cast(bytes, by_name["tail-torn-after-chain"].log_head).split(b"\n")
    assert lines[3] == b'{"seq":4,"prev":"' + hash_of("x").encode()[:10]
    assert lines[4].startswith(b'{"seq":4,"prev":"' + hash_of(lines[2].decode()).encode() + b'",')
    # A symlinked log: no anchor takes a head through it.
    assert by_name["fault-log-symlink-small"].node.anchors == []
    assert by_name["fault-log-symlink-small"].node.warnings == [[audit.WARNING, "ELOOP"]]


def test_a_row_written_in_part_does_not_move_the_chain(results: list[Result]) -> None:
    """writeSync can return short on a local file: the writer writes again, and the error that follows is warned of. A
    row that is not whole on disk is not counted; one that lacks only its newline is (warned of apart, so the rows lost
    after it are said too). (macOS checks the limit against
    an appending file's offset, so there later rows still get some bytes in; Linux stops the file at the limit.)"""
    by_name = {result.case.name: result for result in results}
    for name, whole in (("fsize-mid-row", False), ("fsize-newline-left-out", True)):
        case = by_name[name]
        first_line = audit.audit_line(1.0, "none", next(_records(case.case))).encode()
        limit = cast(int, case.case.fsize)
        assert limit == len(first_line) - (0 if whole else 9)
        lines = cast(bytes, case.log_head).split(b"\n")
        assert lines[0] == first_line[:limit], name
        # A row kept without its newline is one warning, and the first row lost after it another.
        assert case.node.warnings == [[audit.WARNING, "EFBIG"]] * (2 if whole else 1), name
        assert case.node.replies[0]["anchors"] == [f"audit chain opened at seq=0 head=none folder={HERE_FOLDER}"], name
        # The next row, where one reached the file, follows the first only if that one is whole.
        following = f'{{"seq":2,"prev":"{hash_of(first_line.decode())}",' if whole else '{"seq":1,"prev":"none",'
        assert len(lines) == 1 or lines[1].startswith(following.encode()), name
        assert len(lines) > 1 or sys.platform != "darwin", name
    assert by_name["fsize-newline-left-out"].report.rows >= 1


def test_a_folder_s_path_is_resolved_as_node_resolves_it(world: World) -> None:
    """An anchor's `folder=` hashes `path.resolve` of the log's folder: the port's is Node's, relative paths from the
    same working directory."""
    parts = ["", "a", "b c", ".", "..", "...", chr(0xE9), chr(0xD800)]
    rng = random.Random(30)
    paths = ["", "/", "//", "//a//b/", ".", "..", "/..", "a/../.."]
    paths += ["/".join(rng.choice(parts) for _ in range(rng.randint(1, 7))) for _ in range(2_000)]
    script = (
        "const p = require('node:path'); let t = ''; process.stdin.on('data', (d) => (t += d)).on('end', () => "
        "process.stdout.write(JSON.stringify([process.cwd(), JSON.parse(t).map((x) => p.posix.resolve(x))])))"
    )
    done = subprocess.run([world.node, "-e", script], input=json.dumps(paths), capture_output=True, text=True,
                          cwd=world.base, check=True)  # fmt: skip
    cwd, resolved = cast(tuple[str, list[str]], json.loads(done.stdout))
    assert [jspath.resolve(path, lambda: cwd) for path in paths] == resolved


def test_the_verifier_accepts_every_chain_node_wrote(results: list[Result]) -> None:
    wrong: list[str] = []
    kinds: Counter[str] = Counter()
    for result in results:
        kinds.update(event.kind for event in result.report.events)
        if result.case.tamper == result.report.ok:
            breaks = [f"{e.file}:{e.line} {e.kind} {e.detail}" for e in result.report.events if e.kind != "foreign"]
            wrong.append(f"{result.case.name} (tamper={result.case.tamper}): " + "; ".join(breaks[:6]))
    assert not wrong, f"{len(wrong)} folders judged wrongly:\n" + "\n".join(wrong[:10])
    for kind in ("start", "restart", "reopen", "rotation", "torn", "stalled", "foreign", "unreadable", "blank"):
        assert kinds[kind] >= 1, (kind, kinds)
    assert sum(result.report.rows for result in results) >= 20_000


# guard.ts's records, as the corpus builds them.

POLICY = {"approvedInstances": []}
POLICIES: list[dict[str, object]] = [
    {**POLICY, "knowledgeBase": "any", "conversations": "any"},
    {**POLICY, "knowledgeBase": "any", "conversations": "any", "speech": "any", "fingerprint": "0123456789abcdef"},
    {**POLICY, "knowledgeBase": "any", "conversations": "any", "speech": "local-only", "fingerprint": "s"},
    {
        "knowledgeBase": "any", "conversations": "any", "speech": "approved", "approvedInstances": ["speech:fish"],
        "fingerprint": "sp",
        "pinned": [
            {"id": "speech:local", "origin": "http://speech:8000", "destination": "local"},
            {"id": "speech:engine", "origin": "http://stt:8000", "destination": "hosted"},
            {"id": "speech:fish", "origin": "https://api.fish.audio", "destination": "hosted"},
        ],
    },
    {**POLICY, "knowledgeBase": "any", "conversations": "any", "fingerprint": ""},
    {**POLICY, "knowledgeBase": "local-only", "conversations": "local-only", "fingerprint": "ab"},
    {**POLICY, "knowledgeBase": "approved", "conversations": "approved", "fingerprint": "ab"},
    {"knowledgeBase": "approved", "conversations": "approved", "approvedInstances": ["i"]},
    {**POLICY, "knowledgeBase": "local-only", "conversations": "local-only", "unreadable": True},
    {**POLICY, "knowledgeBase": "local-only", "conversations": "local-only", "untrusted": True, "fingerprint": "u"},
    {"knowledgeBase": "approved", "conversations": "approved", "approvedInstances": ["i"], "pinned": []},
    {
        **POLICY, "knowledgeBase": "approved", "conversations": "approved", "fingerprint": "pp",
        "pinned": [{"id": "i", "origin": "http://127.0.0.1:11434", "destination": "hosted"}],
    },
]  # fmt: skip
ENTRIES: list[dict[str, object]] = [
    {"instanceId": "i", "driver": "claude", "displayName": "Claude"},
    {
        "instanceId": "i",
        "driver": "openai-compat",
        "displayName": "Ollama",
        "config": {"url": "http://127.0.0.1:11434/v1"},
    },
]
TEXTS = ["", "hello", "Patient: Layla Haddad MRN: 00482913", chr(0x1F600) * 3 + "x", "y" * 1000]
BOTS: list[object] = [None, "", "b1", "".join(map(chr, [0x628, 0x648, 0x62A])) + chr(0x1F600)]


def _calls() -> list[dict[str, object]]:
    calls: list[dict[str, object]] = [
        {"kind": "helper", "service": "decider"},
        {"kind": "helper", "service": "extractor"},
    ]
    calls.extend([{"kind": "knowledge", "botId": bot, "instanceId": "i"} for bot in ("b1", "")])
    calls.extend([{"kind": "knowledge", "botId": "b1", "instanceId": "i", "model": "gpt-oss:120b-cloud"}])
    calls.extend(
        [{"kind": "knowledge-text", "botId": bot, "instanceId": "i", "prompt": t} for bot in ("b1", "") for t in TEXTS]
    )
    calls.extend([{"kind": "turn", "botId": bot, "text": t} for bot in BOTS for t in TEXTS[:4]])
    calls.extend([{"kind": "respond", "message": "ok" + chr(0x1F600)}, {"kind": "respond"}])
    for kind in ("steer", "compact", "text", "memory-text", "review"):
        calls.extend([{"kind": kind, "text": t} for t in TEXTS])
    calls.extend(
        [{"kind": "ping"}, {"kind": "warm", "model": "qwen3:8b"}, {"kind": "warm", "model": "gpt-oss:120b-cloud"}]
    )
    calls.extend([{"kind": "text", "text": "z", "model": "minimax-m2:cloud"}])
    # A recording on this computer, one whose engine is away, and one sent to Fish Audio.
    calls.extend(
        {"kind": "speech", "target": {"provider": provider, "serviceUrl": service, "engineUrl": engine}}
        for provider, service, engine in (
            ("local", "http://127.0.0.1:8652", "http://127.0.0.1:8651/v1"),
            ("local", "http://127.0.0.1:8652", "https://stt.example/v1"),
            ("local", "http://speech:8000", "http://stt:8000/v1"),
            ("fish", "", ""),
        )
    )
    return calls


def test_records_are_built_as_guard_ts_builds_them(world: World) -> None:
    scenarios = [
        {"policy": policy, "entry": entry, "now": now, "models": "qwen3:8b", "calls": _calls()}
        for policy in POLICIES for entry in ENTRIES for now in (1_764_000_000_004, 0)
    ]  # fmt: skip
    produced = cast(list[list[str]], world.driver.ask({"op": "guard", "scenarios": scenarios})["records"])
    texts = [text for records in produced for text in records]
    wrong: list[str] = []
    seen: dict[str, set[object]] = {"call": set(), "reason": set(), "destination": set(), "shape": set()}
    for text in texts:
        value = json.loads(text)
        if value.get("reason") == "unmasked-identifiers":
            built = knowledge_refusal(
                value["at"], value["instanceId"], value["destination"], value["botId"], value["characters"],
                value.get("policy"),
            )  # fmt: skip
            seen["shape"].add(("refusal", value["botId"] == "", value["destination"]))
        else:
            built = guard_record(
                value["at"], value["purpose"], value["call"], value["instanceId"], value["destination"],
                value.get("botId"), value["characters"], value.get("policy"), value["decision"], value.get("reason"),
            )  # fmt: skip
            seen["shape"].add(("record", "botId" in value, "policy" in value))
        if js_json_dumps(built) != text:
            wrong.append(f"guard.ts {text}\ncorpus   {js_json_dumps(built)}")
        for key in ("call", "reason", "destination"):
            seen[key].add(value.get(key))
    assert not wrong, f"{len(wrong)} of {len(texts)} differ:\n" + "\n".join(wrong[:5])
    assert len(texts) >= 1_000, len(texts)
    assert seen["call"] == set(CALLS)
    assert seen["reason"] == {None, *REASONS, "unmasked-identifiers"}
    assert seen["destination"] == set(DESTINATIONS)
    # botId absent and present, policy absent and present; the refusal keeps botId "" and records the destination it
    # was refused for: always hosted, also under a pin ("pp") that marks a loopback instance hosted.
    assert {("record", bot, policy) for bot in (True, False) for policy in (True, False)} <= seen["shape"]
    refused = {shape for shape in seen["shape"] if cast(tuple[object, ...], shape)[0] == "refusal"}
    assert refused == {("refusal", True, "hosted"), ("refusal", False, "hosted")}
    pinned = [row for row in (json.loads(text) for text in texts) if row.get("policy") == "pp"]
    assert {row["destination"] for row in pinned if row.get("reason") == "unmasked-identifiers"} == {"hosted"}
    recordings = [row for row in (json.loads(text) for text in texts) if row["purpose"] == "speech"]
    assert {(row["call"], row["characters"], "botId" in row) for row in recordings} == {("transcribe", 0, False)}
    assert {(row["instanceId"], row["decision"]) for row in recordings} >= {
        (name, decision)
        for name in ("speech:local", "speech:engine", "speech:fish") for decision in ("sent", "refused")
        if (name, decision) != ("speech:engine", "sent")
    }  # fmt: skip


# The deliberate bugs.


@pytest.fixture(scope="module")
def node_outcomes(results: list[Result]) -> list[tuple[Case, Outcome]]:
    return [(result.case, result.node) for result in results]


def _caught_by(module_path: str, world: World, outcomes: list[tuple[Case, Outcome]]) -> str | None:
    module = load_variant(module_path)
    for index, (case, node) in enumerate(outcomes):
        root = f"{world.base}/m{index}"
        side = InProcess(module) if case.fsize is None else python_side(world.base, case.fsize, module_path)
        try:
            try:
                python = run(case, root, side, f"m{index}")
            except Exception as error:  # a bug can break the port outright: that is caught too
                return f"{case.name} ({type(error).__name__})"
        finally:
            side.close()
            unlock_and_remove(root)
        if python.replies != node.replies or python.tree != node.tree:
            return case.name
    return None


@pytest.mark.parametrize("name", list(MUTANTS))
def test_each_deliberate_bug_is_caught(
    name: str, world: World, node_outcomes: list[tuple[Case, Outcome]], tmp_path: Path
) -> None:
    source = Path(audit.__file__).read_text("utf-8")
    path = tmp_path / f"audit_{name.replace('-', '_')}.py"
    path.write_text(mutate(source, name), "utf-8")
    caught = _caught_by(str(path), world, node_outcomes)
    sys.stdout.write(f"\n{name}: caught by {caught}\n")
    assert caught is not None, f"{name} was not caught by any of {len(node_outcomes)} cases"
