"""The verifier on folders Node's own writer (audit_driver.ts) leaves through legitimate states, with the anchors Node
sent: new writers, rotations, crashes that tear or drop the tail, a log a new writer cannot read, writes the kernel
cuts short (RLIMIT_FSIZE), and an empty live log after a rotation. None may be called broken; a run with no fault but
new writers, whose rows an anchor names, must be intact, two rotations or more included; without anchors none is.

Synthetic records from a fixed seed, fresh temporary folders only.
"""

from __future__ import annotations

import os
import random
import shutil
import tempfile
from collections import Counter
from dataclasses import dataclass, field

import pytest

from clinicle_app.dataprotection.audit import BROKEN, INTACT, ROTATE_AT, UNVERIFIABLE, verify_chain

from ..contract.launcher import node_24
from .audit_corpus import records
from .audit_harness import Process, node_side

pytestmark = pytest.mark.crosslang

CASES = 80
LOG = "ai-outbound.jsonl"


@dataclass
class Run:
    node: str
    base: str
    side: Process
    rng: random.Random
    folder: str
    anchors: list[str] = field(default_factory=list[str])
    faults: list[str] = field(default_factory=list[str])
    writers: int = 0
    stream: list[str] | None = None
    tag: str = ""

    @property
    def file(self) -> str:
        return f"{self.folder}/{LOG}"

    def size(self) -> int:
        return os.path.getsize(self.file) if os.path.exists(self.file) else 0

    def open(self, side: Process | None = None) -> str:
        self.writers += 1
        tag = f"{os.path.basename(self.folder)}w{self.writers}"
        (side or self.side).ask({"op": "open", "id": tag, "file": self.file})
        return tag

    def write(self, tag: str, count: int, side: Process | None = None, long: int | None = None) -> None:
        size = self.rng.choice([0] * 12 + [200_000, 400_000]) if long is None else long
        reply = (side or self.side).ask({"op": "write", "id": tag, "records": records(self.rng, count, size)})
        self.anchors.extend(reply["anchors"])
        if self.stream is not None:
            self.stream.extend(reply["anchors"])

    def limited(self, limit: int) -> Process:
        return node_side(self.node, self.base, limit)


def _faults(run: Run) -> None:
    """node_states.py's walk: writes and new writers, with a fault now and then."""
    rng = run.rng
    tag = run.open()
    for _ in range(rng.randint(3, 12)):
        step, size = rng.random(), run.size()
        if step < 0.45 or step >= 0.93:
            run.write(tag, rng.randint(1, 60))
        elif step < 0.55:
            run.faults.append("restart")
            tag = run.open()
        elif step < 0.65 and size:
            with open(run.file, "rb") as handle:
                last = len(handle.read().rstrip(b"\n").rsplit(b"\n", 1)[-1]) + 1
            cut = rng.randint(1, min(last, size))
            os.truncate(run.file, size - cut)
            run.faults.append(f"tear{cut}")
            tag = run.open()
        elif step < 0.70 and size:
            with open(run.file, "rb") as handle:
                kept = handle.read().rstrip(b"\n").split(b"\n")
            drop = rng.randint(1, min(5, len(kept)))
            os.truncate(run.file, len(b"\n".join(kept[:-drop])) + (1 if kept[:-drop] else 0))
            run.faults.append(f"drop{drop}")
            tag = run.open()
        elif step < 0.78 and size:
            os.chmod(run.file, 0)
            tag = run.open()
            run.write(tag, 1)
            os.chmod(run.file, 0o600)
            run.write(tag, rng.randint(1, 5))
            run.faults.append("unreadable")
        elif step < 0.88:
            limit = size + rng.randint(0, 120) if size <= ROTATE_AT else rng.randint(0, 120)
            side = run.limited(limit)
            try:
                run.write(run.open(side), rng.randint(1, 3), side)
            finally:
                side.close()
            run.faults.append("fsize")
            tag = run.open()
        elif size:
            side = run.limited(0)
            try:
                failing = run.open(side)
                while run.size() <= ROTATE_AT:
                    run.write(tag, 5)
                run.write(failing, 2, side)
            finally:
                side.close()
            run.faults.append("empty-after-rotation")
            tag = run.open()


def _clean_rotations(run: Run) -> None:
    """No fault: three writers, one after another, across three rotations."""
    for _ in range(3):
        tag = run.open()
        run.write(tag, 15, long=400_000)


def test_node_s_legitimate_states_are_never_broken_and_its_clean_runs_are_intact() -> None:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    rng = random.Random(6)
    verdicts: Counter[tuple[str, str]] = Counter()
    wrong: list[str] = []
    with tempfile.TemporaryDirectory(prefix="omb-audit-states-") as base:
        side = node_side(node, base)
        try:
            for case in range(CASES + 1):
                folder = f"{base}/c{case}"
                os.mkdir(folder, 0o700)
                run = Run(node, base, side, rng, folder)
                (_clean_rotations if case == CASES else _faults)(run)
                report = verify_chain(folder, run.anchors)
                clean = set(run.faults) <= {"restart"}
                rotations = sum(anchor.startswith("audit log rotated at") for anchor in run.anchors)
                verdicts[("clean" if clean else "faults", report.verdict)] += 1
                if report.verdict == BROKEN or verify_chain(folder).verdict != UNVERIFIABLE:
                    wrong.append(f"c{case} {run.faults}: {[(e.kind, e.seq, e.detail[:80]) for e in report.breaks]}")
                if clean and report.anchored_through is not None and report.verdict != INTACT:
                    wrong.append(f"c{case} clean, {rotations} rotation(s): {[e.kind for e in report.unverified]}")
                if case == CASES:
                    assert rotations >= 3 and report.verdict == INTACT, report.events
        finally:
            side.close()
    assert not wrong, "\n".join(wrong[:8])
    assert verdicts[("clean", INTACT)] >= 3 and verdicts[("faults", UNVERIFIABLE)] >= 30, verdicts


def _step(run: Run, snapshots: dict[str, str]) -> None:
    """node_false.py's walk, a step at a time: a write, a new writer, a tear, a power loss that drops up to 80 rows, a
    log a new writer cannot read, a write the kernel cuts, a backup taken or restored, or rows long enough to rotate."""
    rng = run.rng
    step, size = rng.random(), run.size()
    if step < 0.40 or step >= 0.92:
        run.write(run.tag, rng.randint(1, 70))
    elif step < 0.50:
        run.faults.append("restart")
        run.tag = run.open()
    elif step < 0.64 and size:
        with open(run.file, "rb") as handle:
            kept = handle.read().rstrip(b"\n").split(b"\n")
        if step < 0.57:
            os.truncate(run.file, size - rng.randint(1, min(len(kept[-1]) + 1, size)))
            run.faults.append("tear")
        else:
            drop = rng.randint(1, min(80, len(kept)))
            os.truncate(run.file, len(b"\n".join(kept[:-drop])) + (1 if kept[:-drop] else 0))
            run.faults.append(f"drop{drop}")
        run.tag = run.open()
    elif step < 0.68 and size:
        os.chmod(run.file, 0)
        run.tag = run.open()
        run.write(run.tag, 1)
        os.chmod(run.file, 0o600)
        run.write(run.tag, rng.randint(1, 5))
        run.faults.append("unreadable")
    elif step < 0.74:
        limit = size + rng.randint(0, 150) if size <= ROTATE_AT else rng.randint(0, 150)
        side = run.limited(limit)
        try:
            run.write(run.open(side), rng.randint(1, 3), side)
        finally:
            side.close()
        run.faults.append("fsize")
        run.tag = run.open()
    elif step < 0.80:
        snapshots[run.folder] = f"{run.folder}.snap"
        shutil.rmtree(snapshots[run.folder], ignore_errors=True)
        shutil.copytree(run.folder, snapshots[run.folder])
    elif step < 0.86 and run.folder in snapshots:
        shutil.rmtree(run.folder)
        shutil.copytree(snapshots.pop(run.folder), run.folder)
        run.faults.append("restore")
        run.tag = run.open()
    else:
        run.write(run.tag, rng.randint(5, 25), long=500_000)


def test_another_data_folder_s_anchors_mixed_in_never_make_a_folder_broken() -> None:
    """Folder A walks through faults, backups and restores among them; folder B, another data folder on the machine,
    writes now and then, and its anchors land in the same OS-log stream as A's."""
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    rng = random.Random(63)
    verdicts: Counter[tuple[str, str, str]] = Counter()
    wrong: list[str] = []
    with tempfile.TemporaryDirectory(prefix="omb-audit-mixed-") as base:
        side = node_side(node, base)
        try:
            for case in range(24):
                stream: list[str] = []
                snapshots: dict[str, str] = {}
                runs: list[Run] = []
                for name in ("a", "b"):
                    os.mkdir(f"{base}/{name}{case}", 0o700)
                    runs.append(Run(node, base, side, rng, f"{base}/{name}{case}", stream=stream))
                    runs[-1].tag = runs[-1].open()
                folder, other = runs
                for _ in range(rng.randint(4, 14)):
                    _step(folder, snapshots)
                    if rng.random() < 0.5:
                        if rng.random() < 0.4:
                            other.tag = other.open()
                        other.write(other.tag, rng.randint(1, 80), long=rng.choice([0, 0, 0, 500_000]))
                clean = set(folder.faults) <= {"restart"}
                for given, anchors in (("own", folder.anchors), ("mixed", stream)):
                    report = verify_chain(folder.folder, anchors)
                    verdicts[("clean" if clean else "faults", given, report.verdict)] += 1
                    if report.verdict == BROKEN:
                        wrong.append(f"c{case} {given} {folder.faults}: {[e.detail[:90] for e in report.breaks]}")
                    if clean and given == "own" and report.anchored_through is not None and report.verdict != INTACT:
                        wrong.append(f"c{case} clean: {[e.kind for e in report.unverified]}")
        finally:
            side.close()
    assert not wrong, "\n".join(wrong[:8])
    assert verdicts[("faults", "mixed", UNVERIFIABLE)] >= 5, verdicts
