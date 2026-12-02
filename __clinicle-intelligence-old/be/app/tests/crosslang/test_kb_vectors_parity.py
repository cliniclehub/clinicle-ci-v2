"""Slice 4 step d1: the Python vector client (knowledgebase/vectors.py) against Node's own (knowledge-base/
embeddings.ts and vector-store.ts), over one recording stub (kb_vectors_stub.py).

Each case of kb_vectors_corpus.py runs twice on fresh stub servers with the same script: once through Node's own
ollamaKnowledgeRanking, prepareKnowledgeVectors, embeddingModelStatus and createMilvusVectorStore
(kb_vectors_driver.ts), once through the Python client (kb_vectors_runner.py). Compared exactly: every request in
order (method, target, header names, values and order, body bytes; the ports masked) and how it ended for the client
(answered, or abandoned before the reply was out: a time limit or an abort cut it); every operation's result (rows as
JSON with -0 told apart, counts, statuses, booleans, or the error it threw); and the state follow-up calls read (the
back-off inside and past its 30 s, the 5 s status reuse, `ready`, 16 and 17 keys). For the cases built on delays the
time each operation took is compared too (within 300 ms). Node's clock is the case's own (Date.now patched), and so is
Python's.
"""

from __future__ import annotations

import functools
import json
import os
import select
import socket
import struct
import subprocess
from collections import Counter
from collections.abc import Iterable, Mapping
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any, Final, cast

import anyio
import httpcore
import pytest

from ..contract.launcher import node_24
from .kb_vectors_corpus import CLOCK, Case, corpus
from .kb_vectors_runner import run_job
from .kb_vectors_stub import CaseServers, StubLoop

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("kb_vectors_driver.ts")
WORKERS = max(1, min(8, (os.cpu_count() or 2) - 2))
TIMING_TOLERANCE_MS = 300
SHOWN = 5
# SO_LINGER at 0: closing sends a reset, and no port is left in TIME_WAIT.
_RESET_ON_CLOSE: Final = (socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
_connect_tcp = cast(Any, httpcore.AnyIOBackend).connect_tcp  # its fallback class has none, to pyright


async def _connect_closing_by_reset(
    self: httpcore.AnyIOBackend,
    host: str,
    port: int,
    timeout: float | None = None,
    local_address: str | None = None,
    socket_options: Iterable[httpcore.SOCKET_OPTION] | None = None,
) -> httpcore.AsyncNetworkStream:
    """The Python client opens a connection per request and closes it first, which left some 12,000 of a Mac's 16,000
    ephemeral ports in TIME_WAIT each run. Only how its socket closes changes here; the client is the app's own."""
    options = [*(socket_options or []), _RESET_ON_CLOSE]
    return await _connect_tcp(self, host, port, timeout, local_address, options)


class NodeDriver:
    def __init__(self, node: str) -> None:
        self.process = subprocess.Popen(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=DRIVER.parent,
            env={"PATH": str(Path(node).parent), "HOME": os.environ.get("HOME", "/tmp")},
        )  # fmt: skip

    def send(self, job: Mapping[str, Any]) -> None:
        stdin = self.process.stdin
        assert stdin is not None
        stdin.write((json.dumps(job, ensure_ascii=True) + "\n").encode("ascii"))
        stdin.flush()

    def receive(self, number: int, timeout: float = 300) -> list[dict[str, Any]]:
        stdout = self.process.stdout
        assert stdout is not None
        ready, _, _ = select.select([stdout], [], [], timeout)
        if not ready:
            raise TimeoutError(f"Node did not answer case {number}")
        line = stdout.readline()
        if not line:
            stderr = self.process.stderr.read().decode("utf-8", "replace") if self.process.stderr else ""
            raise RuntimeError(f"Node ended on case {number}: {stderr[-3000:]}")
        answer = json.loads(line)
        assert answer["id"] == number
        return cast(list[dict[str, Any]], answer["results"])

    def run(self, job: Mapping[str, Any]) -> list[dict[str, Any]]:
        self.send(job)
        return self.receive(job["id"])

    def close(self) -> None:
        if self.process.stdin:
            self.process.stdin.close()
        try:
            self.process.wait(10)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()


def job_for(case: Case, servers: CaseServers) -> dict[str, Any]:
    """The case with the stub's ports filled in: the embedding URL in each form the corpus uses, and the store's."""
    host = case.get("ollama", {}).get("host", "127.0.0.1")
    port, milvus = servers.ports["ollama"], servers.ports["milvus"]
    base = f"http://{host}:{port}"
    urls = {
        "embed": f"{base}/api/embed",
        "embed-query": f"{base}/api/embed?x=1",
        "embed-hash": f"{base}/api/embed#frag",
        "embed-userinfo": f"http://user:pass@{host}:{port}/api/embed",
        "embed-path": f"{base}/v1/api/embed",
        "embed-bad": "http://[::1/api/embed",
        "embed-badport": "http://127.0.0.1:6000/api/embed",
        "embed-upper": f"HTTP://{host.upper()}:{port}/API/embed",
    }
    store = case.get("store", {})
    url = {
        "plain": f"http://127.0.0.1:{milvus}",
        "path": f"http://127.0.0.1:{milvus}/base/path?q=1#h",
        "trailing": f"http://127.0.0.1:{milvus}/",
        "userinfo": f"http://root:Milvus@127.0.0.1:{milvus}",
        "invalid": "not a url",
        "badport": "http://127.0.0.1:6000",
        "query": f"http://127.0.0.1:{milvus}?x=1",
    }[store.get("form", "plain")]
    job: dict[str, Any] = {"id": case["id"], "clock": CLOCK, "urls": urls, "store": {"url": url}, "ops": case["ops"]}
    if "timeoutMs" in store:
        job["store"]["timeoutMs"] = store["timeoutMs"]
    return job


def _requests(servers: CaseServers, unordered: bool) -> list[dict[str, Any]]:
    labels = {servers.ports["ollama"]: "OLLAMA", servers.ports["milvus"]: "MILVUS"}
    shown = [record.shown(labels) for record in servers.records]
    if unordered:
        shown.sort(key=lambda record: json.dumps(record, sort_keys=True))
    return shown


def _without_ms(results: list[dict[str, Any]]) -> list[Any]:
    out: list[Any] = []
    for result in results:
        if "values" in result:
            out.append({"values": _without_ms(result["values"])})
        else:
            out.append({key: value for key, value in result.items() if key != "ms"})
    return out


def _times(results: list[dict[str, Any]]) -> list[int]:
    out: list[int] = []
    for result in results:
        if "values" in result:
            out.extend(_times(result["values"]))
        elif "ms" in result:
            out.append(result["ms"])
    return out


def _compare_case(case: Case, node: NodeDriver, stub: StubLoop) -> dict[str, Any]:
    servers = stub.start(case)
    try:
        node_results = node.run(job_for(case, servers))
    finally:
        stub.stop(servers)
    node_requests = _requests(servers, bool(case.get("unordered")))
    servers = stub.start(case)
    stop = functools.partial(stub.stop, servers)
    python_results = anyio.run(functools.partial(run_job, job_for(case, servers), finished=stop))
    python_requests = _requests(servers, bool(case.get("unordered")))
    differs: list[str] = []
    if node_requests != python_requests:
        first = next(
            (at for at, (left, right) in enumerate(zip(node_requests, python_requests, strict=False)) if left != right),
            min(len(node_requests), len(python_requests)),
        )
        node_one = node_requests[first] if first < len(node_requests) else None
        python_one = python_requests[first] if first < len(python_requests) else None
        differs.append(
            f"requests: node {len(node_requests)}, python {len(python_requests)}; first difference at {first}: "
            f"node {json.dumps(node_one)[:1500]} python {json.dumps(python_one)[:1500]}"
        )
    if _without_ms(node_results) != _without_ms(python_results):
        differs.append(
            f"results: node {json.dumps(_without_ms(node_results))[:1500]} python {json.dumps(_without_ms(python_results))[:1500]}"
        )
    if case.get("timed"):
        for at, (left, right) in enumerate(zip(_times(node_results), _times(python_results), strict=False)):
            if abs(left - right) > TIMING_TOLERANCE_MS:
                differs.append(f"timing: op {at} took {left} ms in Node, {right} ms in Python")
    outcomes = Counter(str(request["outcome"]) for request in node_requests)
    return {
        "id": case["id"], "differs": differs, "requests": len(node_requests), "outcomes": dict(outcomes),
        "node": _without_ms(node_results), "times": [_times(node_results), _times(python_results)],
    }  # fmt: skip


def compare_shard(cases: list[Case]) -> list[dict[str, Any]]:
    """One worker's share: its own stub loop and Node driver, every case run in Node then in Python."""
    node, reason = node_24()
    assert node is not None, reason
    driver = NodeDriver(node)
    stub = StubLoop()
    try:
        with pytest.MonkeyPatch.context() as patched:
            patched.setattr(httpcore.AnyIOBackend, "connect_tcp", _connect_closing_by_reset)
            return [_compare_case(case, driver, stub) for case in cases]
    finally:
        driver.close()
        stub.close()


@pytest.fixture(scope="module")
def cases() -> list[Case]:
    return corpus()


@pytest.fixture(scope="module")
def compared(cases: list[Case]) -> list[dict[str, Any]]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    shards = [cases[start::WORKERS] for start in range(WORKERS)]
    with ProcessPoolExecutor(WORKERS) as pool:
        results = [result for shard in pool.map(compare_shard, shards) for result in shard]
    results.sort(key=lambda result: result["id"])
    return results


def test_node_and_python_send_the_same_requests_and_answer_alike(
    cases: list[Case], compared: list[dict[str, Any]]
) -> None:
    wrong = [result for result in compared if result["differs"]]
    lines = [f"{len(wrong)} of {len(compared)} cases differ"]
    for result in wrong[:SHOWN]:
        case = cases[result["id"]]
        lines.append(f"- case {result['id']} ({case['kind']}: {case['name']}):\n  " + "\n  ".join(result["differs"]))
    assert not wrong, "\n".join(lines)


def test_the_corpus_is_what_the_spec_asks_for(cases: list[Case], compared: list[dict[str, Any]]) -> None:
    kinds = Counter(case["kind"] for case in cases)
    assert len(cases) >= 1_200
    assert kinds["rank"] >= 600 and kinds["prepare"] >= 300 and kinds["status"] >= 150 and kinds["store"] >= 150, kinds
    outcomes: Counter[str] = Counter()
    for result in compared:
        outcomes.update(result["outcomes"])
    requests = sum(result["requests"] for result in compared)
    # The stub saw requests answered, cut by a time limit or an abort, reset, cut short, and answered with garbage.
    print(f"{len(compared)} cases ({dict(kinds)}), {requests} requests, outcomes {dict(outcomes)}")
    assert requests >= 10_000, requests
    for outcome, least in (("answered", 9_000), ("abandoned", 10), ("reset", 10), ("truncated", 10), ("garbage", 2)):
        assert outcomes[outcome] >= least, (outcome, dict(outcomes))
    found: Counter[str] = Counter()
    for result in compared:
        for value in result["node"]:
            if "values" in value:
                continue
            text = value.get("value") or value.get("threw") or ""
            found["null"] += text == "null"
            found["threw"] += "threw" in value
            found["rows"] += text.startswith("[[")
            for status in ("ready", "ollama-not-running", "model-not-pulled", "unreachable"):
                found[status] += text == json.dumps(status)
    for name, least in (("null", 300), ("threw", 100), ("rows", 600), ("ready", 50), ("ollama-not-running", 6), ("model-not-pulled", 100), ("unreachable", 20)):  # fmt: skip
        assert found[name] >= least, (name, dict(found))
