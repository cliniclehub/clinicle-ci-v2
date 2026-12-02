"""A child process of test_semantic_replay.py: replays recorded flows on the real graphs while the environment asks
LangSmith to trace everything to a local listener, and says every attempt it saw to reach a network. With `control`,
the app's two defences are undone first, so the test can tell that it would see a send."""

from __future__ import annotations

import asyncio
import collections
import importlib
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

reached: list[str] = []
_NETWORK = ("socket.connect", "socket.getaddrinfo", "socket.gethostbyname", "socket.sendto", "socket.sendmsg")
sys.addaudithook(lambda event, args: reached.append(event) if event in _NETWORK else None)

# Counted from before any library can bind it: nothing here is to reach orjson's `dumps` (DECISIONS 83).
import orjson  # noqa: E402

dumped: list[int] = []
_dumps = orjson.dumps


def _counted(*args: Any, **kwargs: Any) -> bytes:
    dumped.append(1)
    return _dumps(*args, **kwargs)


orjson.dumps = _counted


def main(recordings: Path, home: Path, mode: str) -> None:
    asked = {name: value for name, value in os.environ.items() if name.startswith(("LANGSMITH_", "LANGCHAIN_"))}
    assert asked, "the environment asks for tracing"
    # The package drops them as it is imported, before anything else of it.
    from clinicle_app.analytics import planner
    from clinicle_app.core.jscompat import js_json_loads
    from tests.crosslang.semantic_replay import replay_all
    from tests.crosslang.test_semantic_replay import MODULES

    port = SimpleNamespace(
        **{name: importlib.import_module(f"clinicle_app.agentplatform.semantic.{name}") for name in MODULES},
        planner=planner,
    )
    import langsmith
    import langsmith.utils
    from langchain_core.tracers.langchain import wait_for_all_tracers

    if mode == "control":
        del os.environ["LANGSMITH_TRACING_V2"], os.environ["LANGCHAIN_TRACING_V2"]
        os.environ.update(asked)
        langsmith.configure(enabled=None)
        langsmith.utils.get_env_var.cache_clear()  # pyright: ignore[reportFunctionMemberAccess]
    found: list[Any] = js_json_loads(recordings.read_text("utf-8"))  # type: ignore[assignment]
    coverage: collections.Counter[str] = collections.Counter()
    difference = asyncio.run(replay_all(port, found, home, coverage))
    wait_for_all_tracers()
    if mode == "control":
        langsmith.Client().flush()
    print(json.dumps({
        "difference": difference, "reached": sorted(set(reached)), "tracing": langsmith.utils.tracing_is_enabled(),
        "asks": coverage["analyticsGraph.ask"], "runs": coverage["onboarding.start"], "orjson": len(dumped),
    }))  # fmt: skip


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3])
