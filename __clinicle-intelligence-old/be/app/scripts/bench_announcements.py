"""What forwarding `/api/announcements` to the Python app costs on loopback: Slice 1's latency acceptance check.

Starts the real Node server twice from the same fresh cache (no download in either), once answering itself and once
forwarding to the Python app, and times sequential GETs. Run from be/app:

    OMB_CONTRACT_NODE=$(command -v node) uv run python scripts/bench_announcements.py [requests]

Timings depend on the machine; the plan records the numbers with the machine they came from.
"""

from __future__ import annotations

import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tests.contract.launcher import launch, node_24
from tests.contract.test_announcements_contract import (
    StandInProxy,
    _environment,  # pyright: ignore[reportPrivateUsage]
    _now_ms,  # pyright: ignore[reportPrivateUsage]
    _seed_cache,  # pyright: ignore[reportPrivateUsage]
    _wait_for_python,  # pyright: ignore[reportPrivateUsage]
)


def percentile(values: list[float], share: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, round(share * (len(ordered) - 1)))]


def measure(node: str, proxy: StandInProxy, *, python: bool, requests: int) -> list[float]:
    server = launch(node, _environment(proxy, python=python), seed=_seed_cache(_now_ms() - 1_000))
    try:
        if python:
            _wait_for_python(server)
        with server.client() as client:
            for _ in range(50):
                client.get("/api/announcements").raise_for_status()
            timings: list[float] = []
            for _ in range(requests):
                started = time.perf_counter()
                client.get("/api/announcements").raise_for_status()
                timings.append((time.perf_counter() - started) * 1000)
        return timings
    finally:
        server.stop()
        server.remove()


def main() -> int:
    node, reason = node_24()
    if node is None:
        print(reason, file=sys.stderr)
        return 1
    requests = int(sys.argv[1]) if len(sys.argv) > 1 else 1000
    proxy = StandInProxy().start()
    try:
        results = {mode: measure(node, proxy, python=mode == "python", requests=requests) for mode in ("ts", "python")}
    finally:
        proxy.stop()
    for mode, timings in results.items():
        print(
            f"{mode:>6}: p50 {statistics.median(timings):.2f} ms, p95 {percentile(timings, 0.95):.2f} ms, "
            f"p99 {percentile(timings, 0.99):.2f} ms over {len(timings)} GETs"
        )
    added = percentile(results["python"], 0.95) - percentile(results["ts"], 0.95)
    print(f"added at p95: {added:.2f} ms (Slice 1 accepts up to 5 ms)")
    return 0 if added <= 5 else 2


if __name__ == "__main__":
    sys.exit(main())
