"""Slice 4c2's black-box contract: every Knowledge Base write answers byte for byte alike whichever runtime writes the
store, and leaves the same folder behind.

Each run starts the real Node server from the same seed and makes the same writes (kb_write_harness.write_sequence):
uploads, replaces, edits, PDFs, deletes, the switch, damaged files and stores Node refuses, agent deletion. TypeScript
mode is the oracle; the app as the writer (`knowledge-read,knowledge-write`) must give the same status, headers and
body, the same files (bytes, modes, set-aside copies, no temp file) after every step, the same audit and usage rows, and
the stub Ollama the same embeddings (vectors prepared exactly where TypeScript prepares them). The app's served count
shows it answered the writes; the Node log shows it set the damaged files aside. With no app, with `knowledge-read`
alone and with `knowledge-write` alone (refused at start), everything is TypeScript's.

Rollback: what the app wrote, the TypeScript server reads and writes on with the flag removed, and the app again after.

With OMB_PYTHON_VECTORS (Slice 4d2) the app prepares the vectors itself, a call of the server's per preparation: the
same writes answer and write alike, the stubs are sent the same embeddings and upserts, and each runtime reads the
vectors the other stored (nothing is embedded again after a switch).
"""

from __future__ import annotations

import json
import statistics
from collections.abc import Iterator
from dataclasses import dataclass
from typing import cast

import httpx
import pytest

from .kb_write_harness import (
    KB_WRITE,
    WRITER,
    Step,
    mode_env,
    records,
    seeded_sequences,
    tree,
    wait_for_writer,
    write_sequence,
)
from .launcher import TsServer, launch, relaunch
from .normalize import Normalizer
from .test_knowledge_contract import Stubs, _record, _seeder, _settle, _write_store, stubs
from .test_records_contract import _forwarded_count

pytestmark = pytest.mark.contract
__all__ = ["stubs"]


@dataclass
class Run:
    steps: list[Step]
    served: dict[str, int] | None
    prepared: dict[str, dict[str, object]]
    log: str
    records: dict[str, object]
    # The app's health's `vectors` (Slice 4d2).
    vectors: dict[str, int] | None = None


def _run(node: str, stubs: Stubs, routes: str | None, *, vectors: bool = False) -> Run:
    for stub in stubs.all():
        stub.reset()
    server = launch(node, mode_env(stubs, routes, vectors=vectors), seed=_seeder(stubs))
    try:
        if routes is not None:
            wait_for_writer(server)
        steps, _ = write_sequence(server, stubs)
        served, ran = None, None
        if routes is not None:
            with server.client() as client:
                health = client.get("/api/python/health").json()
                served, ran = cast(dict[str, int], health["served"]), health.get("vectors")
        prepared = {stub.kind: stub.prepared() for stub in (stubs.ollama, stubs.no_model, stubs.milvus)}
        return Run(
            steps,
            served,
            prepared,
            server.log_tail(400_000),
            records(server.data_dir, Normalizer(str(server.data_dir))),
            ran,
        )
    finally:
        server.stop()
        server.remove()


@pytest.fixture(scope="module")
def runs(node: str, stubs: Stubs) -> Iterator[tuple[Run, Run]]:
    yield _run(node, stubs, None), _run(node, stubs, WRITER)


def _is_write(step: Step) -> bool:
    """A write the app answers when it is the writer (the PDF upload is the server's own route)."""
    request = str(step.record.get("request", ""))
    method, _, path = request.partition(" ")
    return method in ("PUT", "POST", "PATCH", "DELETE") and KB_WRITE.match(path.split("?")[0]) is not None


def _same(expected: Run, answered: Run, mode: str) -> None:
    assert len(answered.steps) == len(expected.steps)
    for index, (left, right) in enumerate(zip(expected.steps, answered.steps, strict=True)):
        assert right.record == left.record, f"step {index} ({left.name}) answered differently {mode}"
        assert right.tree == left.tree, f"step {index} ({left.name}) left the folder differently {mode}"
        assert right.latest_at == left.latest_at, f"step {index} ({left.name}) showed other set-aside times {mode}"
    assert answered.records == expected.records, f"the audit or usage rows differ {mode}"
    assert answered.prepared == expected.prepared, f"the stubs were sent different embeddings {mode}"


def test_every_write_answers_and_writes_alike_when_the_app_is_the_writer(runs: tuple[Run, Run]) -> None:
    ts, py = runs
    _same(ts, py, "with the app as the writer")
    # The rows compared are there: the server keeps a decision log and the outbound audit in both runs.
    assert ts.records, "no audit or usage file was found to compare"
    by_step = {step.name: step.record for step in ts.steps}
    statuses = {name: record.get("status") for name, record in by_step.items()}
    # The sequence reaches what it means to: each refusal and outcome of the routes.
    assert statuses["atlas upload v1"] == 200 and statuses["lyra same name by NFKC"] == 409
    assert statuses["lyra same name by a soft hyphen"] == 409 and statuses["lyra same name by the Kelvin sign"] == 200
    assert statuses["lyra kelvin.txt"] == 409 and statuses["lyra same content"] == 409
    assert (
        statuses["lyra unsearchable"] == 422 and statuses["vega full"] == 422 and statuses["vega the 32nd file"] == 200
    )
    assert statuses["vega full, same name first"] == 409 and statuses["vega full, a replace frees a slot"] == 200
    assert statuses["lyra upload too large"] == 413 and statuses["lyra upload invalid JSON"] == 400
    assert statuses["guest upload, too large"] == 403 and statuses["guest switch, invalid JSON"] == 403
    assert statuses["lyra upload while off"] == 409 and statuses["lyra edit while off"] == 200
    assert statuses["lyra delete with an invalid body"] == 200 and statuses["lyra delete again"] == 404
    assert statuses["vega upload, newer store"] == 409 and statuses["vega edit, newer store"] == 409
    assert statuses["vega upload, a folder"] == 503 and statuses["vega edit, a folder"] == 503
    assert statuses["orion clear a copy that is a folder"] == 500 and statuses["atlas pdf same name"] == 409
    assert [statuses[f"atlas {kind}"] for kind in ("word", "sheet", "page")] == [200, 200, 200], statuses
    assert statuses["atlas sheet not a workbook"] == 422 and statuses["atlas word edit as text"] == 422
    assert statuses["deleted agent delete damaged"] == 404 and statuses["missing agent upload"] == 404
    same_name = json.loads(str(by_step["atlas pdf same name"]["body"]))
    assert list(same_name) == ["code", "documentId", "error"], same_name
    edited = json.loads(str(by_step["lyra rename"]["body"]))
    assert list(edited)[-1] == "editedId", edited
    cleared = json.loads(str(by_step["orion clear with a damaged index"]["body"]))
    assert cleared["damaged"]["copies"] == 1, cleared
    # Every 2xx write left no temp file behind.
    assert not any(".<tmp>" in name for step in ts.steps for name in step.tree), "a temp file was left"
    # The writes the prelude let through reached the app: every one but those it refused (no-store, from Node).
    assert py.served is not None
    written = [step for step in py.steps if _is_write(step) and step.record["status"] not in (403, 404, 413)]
    answered = sum(count for path, count in py.served.items() if path.startswith("/api/bots/"))
    assert answered >= len(written) > 60, (py.served, len(written))
    assert _forwarded_count(py.served) >= answered
    # The damaged files were set aside by the app, under its lock, with Node's line.
    assert (
        py.log.count("python-app: knowledge: the Knowledge Base of agent")
        == ts.log.count("knowledge: the Knowledge Base of agent")
        > 3
    )
    assert (
        py.log.count("knowledge: store unavailable EISDIR") == ts.log.count("knowledge: store unavailable EISDIR") > 0
    )
    # Vectors were prepared: the uploads, the edit, the switch and the PDFs of the agent on Ollama.
    assert cast(int, ts.prepared["ollama"]["embeds"]) >= 5, ts.prepared
    # What a write costs in each mode (the stubs' settling excluded): its 50th and 95th percentile.
    timed = [index for index, step in enumerate(ts.steps) if _is_write(step) and step.record["status"] == 200]
    timings = {
        mode: {
            "p50_ms": round(statistics.median(run.steps[index].ms for index in timed), 1),
            "p95_ms": round(statistics.quantiles([run.steps[index].ms for index in timed], n=20)[-1], 1),
        }
        for mode, run in (("ts", ts), ("python", py))
    }
    print(f"knowledge-write: {len(ts.steps)} steps; timings over {len(timed)} writes: {json.dumps(timings)}")


@pytest.mark.parametrize(
    "routes",
    [None, "knowledge-read", "knowledge-write"],
    ids=["no app", "reads only", "writes alone are refused"],
)
def test_nothing_moves_unless_the_app_is_the_writer(
    node: str, stubs: Stubs, runs: tuple[Run, Run], routes: str | None
) -> None:
    ts, _ = runs
    other = _run(node, stubs, routes) if routes is not None else ts
    _same(ts, other, f"with OMB_PYTHON_ROUTES={routes}")
    if routes == "knowledge-write":
        assert "OMB_PYTHON_ROUTES names knowledge-write without knowledge-read, which it needs" in other.log
        assert '"writer": false' in other.log
        assert other.served is not None and not any(path.startswith("/api/bots") for path in other.served), other.served
    if routes == "knowledge-read":
        assert other.served is not None and other.served.get("/api/bots/{bot}/knowledge", 0) > 0, other.served
        assert not any(
            record.get("status") == 503 and "Python app" in str(record.get("body"))
            for record in (step.record for step in other.steps)
        )


SEEDS = range(200)


def _seeded(node: str, stubs: Stubs, routes: str | None) -> list[dict[str, object]]:
    server = launch(node, mode_env(stubs, routes), seed=_seeder(stubs))
    try:
        if routes is not None:
            wait_for_writer(server)
        return seeded_sequences(server, stubs, SEEDS, 25)
    finally:
        server.stop()
        server.remove()


def test_seeded_sequences_of_writes_answer_and_write_alike(node: str, stubs: Stubs) -> None:
    """200 seeded sequences of up to 25 writes each, an agent apiece (names that collide, texts that share passages,
    replaces, edits of files named by their place, deletes, the switch, damage, PDFs): every answer and the agent's
    files after each write identical."""
    ts = _seeded(node, stubs, None)
    py = _seeded(node, stubs, WRITER)
    assert len(py) == len(ts) > 1_500
    for left, right in zip(ts, py, strict=True):
        assert right == left, f"seed {left['seed']} step {left['step']} differs"
    statuses = {cast(int, entry["status"]) for entry in ts if "status" in entry}
    assert {200, 400, 404, 409, 422} <= statuses, statuses
    writes = sum(1 for entry in ts if "status" in entry)
    print(f"seeded: {len(SEEDS)} sequences, {writes} writes, {len(ts)} steps compared")


def _views(server: TsServer, bots: dict[str, str], normalizer: Normalizer) -> list[dict[str, object]]:
    with server.client() as client:
        out = [normalizer.value(_record(client.get("/api/knowledge-bases")))]
        for bot in bots.values():
            view = client.get(f"/api/bots/{bot}/knowledge")
            out.append(normalizer.value(_record(view)))
            for document in json.loads(view.content).get("documents", []):
                out.append(normalizer.value(_record(client.get(f"/api/bots/{bot}/knowledge/{document['id']}"))))
    return cast(list[dict[str, object]], out)


def _phase(server: TsServer, bots: dict[str, str], tag: str) -> None:
    """A few writes of one phase: an upload to each agent, an edit, a delete."""
    with httpx.Client(base_url=server.url, timeout=60) as client:
        for name, bot in bots.items():
            added = client.post(
                f"/api/bots/{bot}/knowledge",
                json={"name": f"{tag} {name}.txt", "text": f"Phase {tag} notes for {name}."},
            )
            assert added.status_code == 200, added.text
        lyra = bots["lyra"]
        documents = client.get(f"/api/bots/{lyra}/knowledge").json()["documents"]
        target = next(document for document in documents if document["name"].startswith(tag))
        assert (
            client.patch(f"/api/bots/{lyra}/knowledge/{target['id']}", json={"name": f"{tag} renamed.txt"}).status_code
            == 200
        )
        first = documents[0]["id"]
        assert client.delete(f"/api/bots/{lyra}/knowledge/{first}").status_code == 200


def _rollback(
    node: str, stubs: Stubs, modes: list[str | None], *, vectors: bool = False
) -> tuple[list[object], list[dict[str, object]], str, dict[str, object]]:
    """Phases of writes, one per mode, over one data folder; the views and the folder after each switch, the log, and
    what the stubs' vectors were sent. `vectors`: the app's phases prepare them (OMB_PYTHON_VECTORS)."""
    for stub in stubs.all():
        stub.reset()
    server = launch(node, mode_env(stubs, modes[0], vectors=vectors and modes[0] is not None), seed=_seeder(stubs))
    seen: list[object] = []
    folders: list[dict[str, object]] = []
    try:
        if modes[0] is not None:
            wait_for_writer(server)
        _, bots = write_sequence(server, stubs)
        # The sequence deleted Atlas; Lyra stays, with Vega's newer store gone, and a new one to write.
        with server.client() as client:
            created = client.post(
                "/api/bots",
                json={"name": "Nova", "modelSelection": {"instanceId": "claude", "model": "claude-sonnet-5"}},
            )
            bots = {"lyra": bots["lyra"], "nova": cast(str, created.json()["bot"]["id"])}
        # Agents numbered in the order they were made, whatever their random ids sort as.
        normalizer = Normalizer(str(server.data_dir))
        for bot in bots.values():
            normalizer.text(bot)
        for index, mode in enumerate(modes):
            if index:
                server.stop()
                server.extra_env.clear()
                server.extra_env.update(mode_env(stubs, mode, vectors=vectors and mode is not None))
                server = relaunch(server, node)
                if mode is not None:
                    wait_for_writer(server)
            seen.append(_views(server, bots, normalizer))
            folders.append(tree(server.data_dir, normalizer))
            _phase(server, bots, f"P{index}")
            _settle(stubs)
            seen.append(_views(server, bots, normalizer))
            folders.append(tree(server.data_dir, normalizer))
        # Back in the last mode: a file left damaged is set aside at the first read, as that mode's reader does.
        _write_store(server, bots["nova"], b"{ torn")
        with server.client() as client:
            seen.append(normalizer.value(_record(client.get(f"/api/bots/{bots['nova']}/knowledge"))))
        folders.append(tree(server.data_dir, normalizer))
        prepared = {stub.kind: stub.prepared() for stub in (stubs.ollama, stubs.no_model, stubs.milvus)}
        return seen, folders, server.log_tail(400_000), dict(prepared)
    finally:
        server.stop()
        server.remove()


def test_rollback_the_typescript_server_reads_and_writes_on_what_the_app_wrote(node: str, stubs: Stubs) -> None:
    oracle = _rollback(node, stubs, [None, None, None, None])
    switched = _rollback(node, stubs, [WRITER, None, WRITER, None])
    for index, (left, right) in enumerate(zip(oracle[0], switched[0], strict=True)):
        assert right == left, f"view set {index} differs once the writer was switched"
    for index, (left, right) in enumerate(zip(oracle[1], switched[1], strict=True)):
        assert right == left, f"folder {index} differs once the writer was switched"
    nova = cast(dict[str, object], oracle[0][-1])
    assert json.loads(str(nova["body"]))["damaged"]["copies"] == 1, nova
    assert "knowledge: the Knowledge Base of agent" in switched[2]


def test_every_write_prepares_the_same_vectors_when_the_app_prepares_them(
    node: str, stubs: Stubs, runs: tuple[Run, Run]
) -> None:
    ts, _ = runs
    py = _run(node, stubs, WRITER, vectors=True)
    _same(ts, py, "with the app preparing the vectors")
    assert py.vectors is not None and py.vectors["prepared"] >= 5, py.vectors
    assert "a preparation of the vectors failed" not in py.log


def test_rollback_each_runtime_reads_the_vectors_the_other_stored(node: str, stubs: Stubs) -> None:
    oracle = _rollback(node, stubs, [None, None, None, None])
    switched = _rollback(node, stubs, [WRITER, None, WRITER, None], vectors=True)
    assert switched[0] == oracle[0] and switched[1] == oracle[1]
    # Embedded and upserted exactly what the TypeScript server alone does: nothing again after a switch.
    assert switched[3] == oracle[3]
    assert cast(int, cast(dict[str, object], oracle[3]["ollama"])["embeds"]) >= 5, oracle[3]
