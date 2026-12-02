"""The Slice 6 spec's T2: one audit folder that Node's writer (audit_driver.ts) and the port take turns writing, each
turn a fresh writer as a new server process makes, with a rotation inside every turn and two turns starting on a torn
tail (one Node's, one the port's), where the chain goes on after the last whole row.

A second folder gets the same turns, the same records and the same tears, written by Node alone. After every turn the
two folders must be byte-identical and the turn's anchors the same: so seq and prev continued exactly as Node's would.
The verifier must accept the shared folder after every turn, with the anchors so far, and each turn's "opened" anchor
must name the row the turn before ended on (after a tear, the one before the torn row).
"""

from __future__ import annotations

import hashlib
import os
import random
import re
import tempfile
from collections import Counter
from typing import Any

import pytest

from clinicle_app.dataprotection.audit import hash_of, verify_chain

from ..contract.launcher import node_24
from .audit_corpus import AUDIT, LOG, records, snapshot
from .audit_harness import InProcess, Side, node_side

pytestmark = pytest.mark.crosslang

# (who writes, whether the live log's last row is torn first)
TURNS = [("node", False), ("python", False), ("node", True), ("python", True), ("node", False), ("python", False)]
ROWS = 80
ID_CHARACTERS = 40_000  # about 74 KB a row on average: each turn of 80 rows (5.9 MB) crosses 5 MiB
TEAR = 37  # bytes cut from the end of the live log: its last row loses its end and its newline
_SEQ = re.compile(rb'\{"seq":(-?[0-9.e+]+|null),')


def _turn(side: Side, root: str, rows: list[dict[str, object]], tag: str) -> dict[str, Any]:
    side.ask({"op": "open", "id": tag, "file": f"{root}/{LOG}"})
    try:
        return side.ask({"op": "write", "id": tag, "records": rows})
    finally:
        side.ask({"op": "close", "id": tag})


def _expected_opening(root: str, torn: bool) -> str:
    """The anchor a new writer sends, less its folder: the last whole row on disk, read without the port (seq 0 and
    none for no log)."""
    path = f"{root}/{LOG}"
    if not os.path.exists(path):
        return "audit chain opened at seq=0 head=none"
    with open(path, "rb") as handle:
        last = handle.read().rstrip(b"\n").split(b"\n")[-2 if torn else -1]
    match = _SEQ.match(last)
    assert match, last[:80]
    return f"audit chain opened at seq={match[1].decode()} head={hash_of(last.decode('utf-8'))}"


def _less_folder(reply: dict[str, Any], root: str) -> dict[str, Any]:
    """The reply with each anchor's `folder=` taken off, which must be the folder written in."""
    own = " folder=" + hashlib.sha256(os.path.abspath(os.fsencode(f"{root}/{AUDIT}"))).hexdigest()[:16]
    assert all(anchor.endswith(own) for anchor in reply["anchors"]), (reply["anchors"], own)
    return {**reply, "anchors": [anchor.removesuffix(own) for anchor in reply["anchors"]]}


def test_node_and_the_port_take_turns_on_one_folder() -> None:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    rng = random.Random(6_0002)
    with tempfile.TemporaryDirectory(prefix="omb-audit-turns-") as base:
        shared, alone = f"{base}/shared", f"{base}/node-alone"
        os.mkdir(shared)
        os.mkdir(alone)
        driver = node_side(node, base)
        port = InProcess()
        anchors: list[str] = []
        kinds: Counter[str] = Counter()
        seqs: list[str] = []
        try:
            for index, (who, tear) in enumerate(TURNS):
                if tear:
                    for root in (shared, alone):
                        os.truncate(f"{root}/{LOG}", os.path.getsize(f"{root}/{LOG}") - TEAR)
                opening = _expected_opening(shared, tear)
                rows = records(rng, ROWS, ID_CHARACTERS)
                reply = _turn(driver if who == "node" else port, shared, rows, f"s{index}")
                reference = _turn(driver, alone, rows, f"a{index}")
                assert _less_folder(reply, shared) == _less_folder(reference, alone), (index, who, reply, reference)
                assert snapshot(shared) == snapshot(alone), (index, who)
                assert not reply["warnings"], reply["warnings"]
                first = _less_folder(reply, shared)["anchors"][0]
                assert first == opening, (index, who, first, opening)
                assert sum(anchor.startswith("audit log rotated at") for anchor in reply["anchors"]) >= 1, reply
                anchors += reply["anchors"]
                report = verify_chain(f"{shared}/{AUDIT}", anchors)
                assert report.ok, (index, who, report.breaks)
                assert report.count("anchor-unmatched") <= len(anchors), report
                kinds.update(event.kind for event in report.events)
                seqs.append(opening.split("seq=")[1].split(" ")[0])
        finally:
            driver.close()
    # Every turn after the first continued the one before: after a tear, less the torn row.
    assert seqs == [str(seq) for seq in (0, ROWS, 2 * ROWS - 1, 3 * ROWS - 2, 4 * ROWS - 2, 5 * ROWS - 2)], seqs
    assert kinds["rotation"] >= len(TURNS) and kinds["restart"] == 0 and kinds["torn"] >= 2, kinds
    assert kinds["break"] == 0 and kinds["anchor"] == 0, kinds
