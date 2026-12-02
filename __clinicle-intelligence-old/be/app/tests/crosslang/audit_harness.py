"""Running audit_corpus.py's cases in a runtime: Node's own writer (audit_driver.ts), the port in this process, or
either in a child process with a file-size limit. Shared by test_audit_parity.py and test_audit_roundtrip.py."""

from __future__ import annotations

import hashlib
import json
import os
import resource
import subprocess
import sys
import tempfile
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType
from typing import IO, Any, Protocol, cast

from clinicle_app.core import nodetables
from clinicle_app.dataprotection import audit

from .audit_child import PythonWriters
from .audit_corpus import Case, apply, snapshot

HERE = Path(__file__).parent
DRIVER = HERE / "audit_driver.ts"
CHILD = HERE / "audit_child.py"


class Side(Protocol):
    def ask(self, request: Mapping[str, Any]) -> dict[str, Any]: ...

    def close(self) -> None: ...


class Process:
    """A runtime in a child process, speaking the driver's protocol: Node's driver, or audit_child.py."""

    def __init__(self, argv: Sequence[str], env: Mapping[str, str], fsize: int | None = None) -> None:
        def limit() -> None:
            assert fsize is not None
            resource.setrlimit(resource.RLIMIT_FSIZE, (fsize, resource.getrlimit(resource.RLIMIT_FSIZE)[1]))

        self.errors = tempfile.TemporaryFile()  # noqa: SIM115 (closed in close())
        self.process = subprocess.Popen(
            list(argv), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.errors, env=dict(env),
            cwd=HERE, preexec_fn=limit if fsize is not None else None,
        )  # fmt: skip
        ready = cast(IO[bytes], self.process.stdout).readline()
        if not json.loads(ready or b"{}").get("ready"):
            raise AssertionError(f"{argv[0]} did not start: {self.stderr()}")

    def stderr(self) -> str:
        self.errors.seek(0)
        return self.errors.read().decode("utf-8", "replace")[-3000:]

    def ask(self, request: Mapping[str, Any]) -> dict[str, Any]:
        stdin, stdout = cast(IO[bytes], self.process.stdin), cast(IO[bytes], self.process.stdout)
        stdin.write(json.dumps(request).encode() + b"\n")
        stdin.flush()
        line = stdout.readline()
        if not line:
            raise AssertionError(f"the runtime stopped: {self.stderr()}")
        reply = cast(dict[str, Any], json.loads(line))
        if "error" in reply:
            raise AssertionError(reply["error"])
        return reply

    def close(self) -> None:
        if self.process.poll() is None:
            stdin = cast(IO[bytes], self.process.stdin)
            stdin.write(b'{"op":"end"}\n')
            stdin.close()
            try:
                self.process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        cast(IO[bytes], self.process.stdout).close()
        self.errors.close()


class InProcess:
    """The port in this process, given exactly the JSON the other runtimes get."""

    def __init__(self, module: ModuleType = audit) -> None:
        self.writers = PythonWriters(module)

    def ask(self, request: Mapping[str, Any]) -> dict[str, Any]:
        reply = self.writers.answer(json.loads(json.dumps(request)))
        return cast(dict[str, Any], json.loads(json.dumps(reply)))

    def close(self) -> None:
        pass


def node_side(node: str, home: str, fsize: int | None = None) -> Process:
    argv = [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)]
    return Process(argv, {"HOME": home, "PATH": str(Path(node).parent)}, fsize)


def python_side(home: str, fsize: int | None = None, module_path: str | None = None) -> Process:
    argv = [sys.executable, str(CHILD), *(["--module", module_path] if module_path else [])]
    tables = {"CLINICLE_NODE_UNICODE": nodetables.UNICODE}
    return Process(argv, {"HOME": home, "PYTHONDONTWRITEBYTECODE": "1", **tables}, fsize)


HERE_FOLDER = "<this folder>"


@dataclass
class Outcome:
    """What a runtime did with a case: each write's anchors and warnings, and the folder afterwards. In `replies` an
    anchor's `folder=`, where it is this case's own, reads HERE_FOLDER (the two runtimes run in folders of their own);
    `anchors` are as sent."""

    replies: list[dict[str, Any]]
    tree: list[tuple[object, ...]]
    anchors: list[str]

    @property
    def warnings(self) -> list[list[str]]:
        return [warning for reply in self.replies for warning in reply["warnings"]]


def _own_folder(file: str) -> str:
    """The `folder=` a writer of `file` must send, worked out here rather than by the port."""
    # A lone surrogate reaches the file system as U+FFFD, as Node encodes it.
    # (`path.dirname` takes no trailing slash for a name, as `os.path.dirname` would.)
    folder = os.path.dirname(file.rstrip("/"))
    path = "".join(chr(0xFFFD) if 0xD800 <= ord(char) <= 0xDFFF else char for char in folder)
    return hashlib.sha256(os.path.abspath(path.encode("utf-8"))).hexdigest()[:16]


def run(case: Case, root: str, side: Side, tag: str) -> Outcome:
    """The case in `root` (made here): the seed, then the script with `side`'s writers."""
    os.mkdir(root)
    os.chmod(root, 0o700)
    for action in case.seed:
        apply(root, action)
    file = root + "/" + case.file
    replies: list[dict[str, Any]] = []
    anchors: list[str] = []
    opened: list[str] = []
    old = side.ask({"op": "umask", "mask": case.umask})["old"] if case.umask is not None else None
    try:
        for step in case.script:
            if step[0] == "open":
                opened.append(f"{tag}:{step[1]}")
                side.ask({"op": "open", "id": f"{tag}:{step[1]}", "file": file})
            elif step[0] == "write":
                reply = side.ask({"op": "write", "id": f"{tag}:{step[1]}", "records": step[2]})
                anchors += reply["anchors"]
                if reply["anchors"]:
                    own = " folder=" + _own_folder(file)
                    reply["anchors"] = [anchor.replace(own, " folder=" + HERE_FOLDER) for anchor in reply["anchors"]]
                replies.append(reply)
            else:
                apply(root, step[1])
    finally:
        if old is not None:
            side.ask({"op": "umask", "mask": old})
        for writer in opened:
            side.ask({"op": "close", "id": writer})
    return Outcome(replies, snapshot(root), anchors)


def first_difference(node: Outcome, python: Outcome, node_root: str, python_root: str) -> str | None:
    """Where the two runtimes' outcomes first differ, in words, or None when they are the same."""
    for index, (left, right) in enumerate(zip(node.replies, python.replies, strict=True)):
        if left != right:
            return f"write {index}: node {json.dumps(left)[:600]}\npython {json.dumps(right)[:600]}"
    if node.tree == python.tree:
        return None
    left_paths = {entry[0]: entry for entry in node.tree}
    right_paths = {entry[0]: entry for entry in python.tree}
    for path in sorted(set(left_paths) | set(right_paths), key=str):
        left, right = left_paths.get(path), right_paths.get(path)
        if left == right:
            continue
        detail = f"{path!r}: node {left}, python {right}"
        if left and right and left[1] == right[1] == "file":
            with (
                open(os.path.join(os.fsencode(node_root), cast(bytes, path)), "rb") as one,
                open(os.path.join(os.fsencode(python_root), cast(bytes, path)), "rb") as two,
            ):
                a, b = one.read(), two.read()
            at = next((i for i, (x, y) in enumerate(zip(a, b, strict=False)) if x != y), min(len(a), len(b)))
            detail += f"\n  first byte that differs: {at}\n  node   {a[max(at - 80, 0) : at + 80]!r}"
            detail += f"\n  python {b[max(at - 80, 0) : at + 80]!r}"
        return detail
    return "the trees differ"
