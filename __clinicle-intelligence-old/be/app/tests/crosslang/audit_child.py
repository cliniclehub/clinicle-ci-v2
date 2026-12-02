"""The Python side of audit_driver.ts's protocol (`open`, `write`, `close`, `umask`), over the port or over a
deliberately broken copy of it.

The parity tests call `PythonWriters.answer` in their own process. A case with a file-size limit runs this file as a
script instead, in a child process the limit applies to, as the driver does for Node: `python audit_child.py
[--module PATH]`, one JSON line in and one out. It imports only the standard library and the app, so it runs from any
folder; it touches only the files it is given.
"""

from __future__ import annotations

import importlib.util
import json
import math
import os
import sys
from collections.abc import Callable, Mapping
from types import ModuleType
from typing import Any, cast

from clinicle_app.core.jscompat import UNDEFINED

SPECIAL: dict[str, object] = {
    "NaN": math.nan,
    "Infinity": math.inf,
    "-Infinity": -math.inf,
    "-0": -0.0,
    "undefined": UNDEFINED,
}


def revive(value: object) -> object:
    """A record as the driver revives it: {"$js": name} is the value JSON cannot carry."""
    if isinstance(value, list):
        return [revive(item) for item in cast(list[object], value)]
    if not isinstance(value, dict):
        return value
    table = cast(dict[str, object], value)
    if list(table) == ["$js"] and isinstance(table["$js"], str) and table["$js"] in SPECIAL:
        return SPECIAL[table["$js"]]
    return {key: revive(item) for key, item in table.items()}


def load_variant(path: str) -> ModuleType:
    """audit.py, or a copy of it with one deliberate bug, loaded as a module of the dataprotection package (so its
    relative imports resolve) under a name of its own."""
    name = "clinicle_app.dataprotection._audit_variant_" + str(abs(hash(path)))
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class PythonWriters:
    """The writers one runtime process holds, as audit_driver.ts holds Node's."""

    def __init__(self, module: ModuleType) -> None:
        self.module = module
        self.writers: dict[str, Callable[[Mapping[str, object]], None]] = {}
        self.anchors: list[str] = []
        self.warnings: list[list[str]] = []

    def answer(self, request: Mapping[str, Any]) -> dict[str, object]:
        op = request["op"]
        if op == "open":
            # No fsync: it changes no byte, and the corpus writes tens of thousands of rows. Its own tests cover it.
            self.writers[request["id"]] = self.module.outbound_audit_log(
                request["file"],
                self.anchors.append,
                lambda message, code: self.warnings.append([message, code]),
                lambda fd: None,
            )
            return {"ok": True}
        if op == "write":
            write = self.writers[request["id"]]
            self.anchors.clear()
            self.warnings.clear()
            for record in request["records"]:
                write(cast(Mapping[str, object], revive(record)))
            return {"anchors": list(self.anchors), "warnings": [list(item) for item in self.warnings]}
        if op == "close":
            self.writers.pop(request["id"], None)
            return {"ok": True}
        if op == "umask":
            return {"old": os.umask(request["mask"])}
        raise ValueError(f"unknown op {op}")


def main(argv: list[str]) -> int:
    if len(argv) == 2 and argv[0] == "--module":
        module = load_variant(argv[1])
    else:
        from clinicle_app.dataprotection import audit as module
    writers = PythonWriters(module)
    sys.stdout.write(json.dumps({"ready": True}) + "\n")
    sys.stdout.flush()
    for line in sys.stdin:
        request = json.loads(line)
        if request["op"] == "end":
            break
        try:
            reply: object = writers.answer(request)
        except Exception as error:
            reply = {"error": repr(error)}
        sys.stdout.write(json.dumps(reply) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
