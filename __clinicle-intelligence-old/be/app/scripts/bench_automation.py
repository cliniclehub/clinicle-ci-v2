"""What serving the automation reads from the Python app costs: p95 latency and memory, TS mode against Python mode.

Starts the real Node server twice at once over the same seeded routines.json (a realistic one, 20 routines and 200
runs, then the largest, 200 routines and 2,000 runs), one answering itself and one forwarding `automation-read`, and
times the reads interleaved, round by round, at concurrency 1 and 8, sampling each mode's resident memory (Node, plus
the Python child in Python mode) as it goes. Run from be/app:

    OMB_CONTRACT_NODE=$(command -v node) uv run python scripts/bench_automation.py [rounds]

Timings depend on the machine and its load; record them with the machine they came from.
"""

from __future__ import annotations

import json
import random
import statistics
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx
from tests.contract.launcher import TsServer, launch, node_24, relaunch
from tests.contract.test_automation_contract import (
    DAY,
    MIN,
    _python_env,  # pyright: ignore[reportPrivateUsage]
    _seed_state,  # pyright: ignore[reportPrivateUsage]
)
from tests.contract.test_records_contract import _wait_for_python  # pyright: ignore[reportPrivateUsage]

SIZES = {"realistic": (20, 200), "largest": (200, 2_000)}


def percentile(values: list[float], share: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, round(share * (len(ordered) - 1)))]


def rss_kb(pid: int | None) -> int:
    if pid is None:
        return 0
    out = subprocess.run(["/bin/ps", "-o", "rss=", "-p", str(pid)], capture_output=True, text=True, check=False).stdout
    return int(out.strip() or 0)


def start(node: str, env: dict[str, str], now: int, routines: int, runs: int) -> tuple[TsServer, int | None]:
    python = bool(env)
    server = launch(node, env)
    if python:
        _wait_for_python(server)
    with server.client() as client:
        atlas = client.post("/api/bots", json={"name": "Atlas"}).json()["bot"]["id"]
        thread = client.post(f"/api/bots/{atlas}/tasks", json={"title": "Task"}).json()["task"]["threadId"]
        for index in range(3):
            client.post("/api/webhooks", json={"name": f"Hook {index}", "prompt": "Summarize", "botId": atlas})
    server.stop()
    state = _seed_state(now, atlas, atlas, [thread], routines, runs)
    (server.data_dir / "routines.json").write_text(json.dumps(state))
    server = relaunch(server, node)
    child = None
    if python:
        _wait_for_python(server)
        with server.client() as client:
            child = client.get("/api/python/health").json()["pid"]
    return server, child


def timed(client: httpx.Client, path: str) -> float:
    started = time.perf_counter()
    client.get(path).raise_for_status()
    return (time.perf_counter() - started) * 1000


def measure(
    servers: dict[str, tuple[TsServer, int | None]], paths: list[str], rounds: int
) -> tuple[dict[tuple[str, str, int], list[float]], dict[str, list[int]]]:
    clients = {mode: httpx.Client(base_url=server.url, timeout=60) for mode, (server, _) in servers.items()}
    timings: dict[tuple[str, str, int], list[float]] = {}
    memory: dict[str, list[int]] = {mode: [] for mode in servers}
    try:
        for client in clients.values():
            for path in paths:
                for _ in range(20):
                    timed(client, path)
        with ThreadPoolExecutor(8) as pool:
            for turn in range(rounds):
                for path in paths:
                    for mode in random.sample(sorted(clients), len(clients)):
                        client = clients[mode]
                        timings.setdefault((mode, path, 1), []).append(timed(client, path))
                        many = pool.map(timed, [client] * 8, [path] * 8)
                        timings.setdefault((mode, path, 8), []).extend(many)
                if turn % 20 == 0:
                    for mode, (server, child) in servers.items():
                        memory[mode].append(rss_kb(server.process.pid) + rss_kb(child))
    finally:
        for client in clients.values():
            client.close()
    return timings, memory


def main() -> int:
    node, reason = node_24()
    if node is None:
        print(reason, file=sys.stderr)
        return 1
    rounds = int(sys.argv[1]) if len(sys.argv) > 1 else 200
    now = (time.time_ns() // 1_000_000 // MIN) * MIN
    paths = ["/api/routines", f"/api/routines?since={now - 3 * DAY}", "/api/routines/wake", "/api/webhooks"]
    for size, (routine_count, run_count) in SIZES.items():
        servers: dict[str, tuple[TsServer, int | None]] = {}
        try:
            for mode, env in (("ts", {}), ("py", _python_env())):
                servers[mode] = start(node, env, now, routine_count, run_count)
            timings, memory = measure(servers, paths, rounds)
        finally:
            for server, _ in servers.values():
                server.stop()
                server.remove()
        print(f"\n{size}: {routine_count} routines, {run_count} runs, {rounds} rounds")
        for path in paths:
            for concurrency in (1, 8):
                ts = percentile(timings[("ts", path, concurrency)], 0.95)
                py = percentile(timings[("py", path, concurrency)], 0.95)
                print(f"  {path:<40} x{concurrency}: p95 TS {ts:7.2f} ms, Python {py:7.2f} ms (x{py / ts:.2f})")
        ts_rss, py_rss = statistics.median(memory["ts"]), statistics.median(memory["py"])
        print(f"  RSS median: TS {ts_rss / 1024:.1f} MiB, Python mode {py_rss / 1024:.1f} MiB (x{py_rss / ts_rss:.2f})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
