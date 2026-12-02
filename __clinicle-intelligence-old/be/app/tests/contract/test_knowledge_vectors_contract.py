"""Slice 4d2 at the driver level (vectors_driver.ts): values held while the vectors are being sent, ranked and prepared
by this server (TypeScript mode) and by the Python app (OMB_PYTHON_VECTORS), against stub Ollama and Milvus servers on
loopback ports of their own.

Where nothing parts a held value, both runtimes send the embeddings and the vector database exactly the same, and answer
the same; a value held mid-ranking that the chunker cut across two passages stops both rankings before the batch with
its pieces (CONTINUE C27). The app is stricter, failing closed, where a value is held while Ask looks up which passages
have a vector (it answers 503), and where TypeScript mode sends on a value held
mid-preparation that a passage holds only folded (the passage is not given to the app). In Python mode no text holding a
value reaches a stub, or the app, once it is held.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, cast

import pytest

from .test_records_contract import APP_DIR

pytestmark = pytest.mark.contract

DRIVER = Path(__file__).with_name("vectors_driver.ts")
CODE, OTHER = "Kestrel9Harbour", "Osprey7Quarry"
RANK = ("plain", "betweenBatches", "beforeStoring", "beforeTheFirstBatch")
PREPARE = ("plain", "betweenBatches", "duringABatch", "cutAcrossPassages", "heldAtTheStart", "foldedAtTheStart")


@pytest.fixture(scope="module")
def found(node: str) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="omb-vd-", dir="/tmp") as home:
        env = {
            "HOME": home, "PATH": str(Path(node).parent), "TZ": "UTC", "OMB_PYTHON_APP": "1", "VITEST": "true",
            "OMB_PYTHON_ROUTES": "knowledge-ask,knowledge-read,knowledge-write", "OMB_PYTHON_VECTORS": "1",
            "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }  # fmt: skip
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=600, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-4000:]
    return cast(dict[str, Any], json.loads(result.stdout))


def _inputs(side: dict[str, Any]) -> list[str]:
    return [text for batch in cast(list[list[str]], side["embeds"]) for text in batch]


def _rows(side: dict[str, Any]) -> list[dict[str, str]]:
    return [row for batch in cast(list[list[dict[str, str]]], side["upserts"]) for row in batch]


def _sent(side: dict[str, Any]) -> str:
    """Everything the stubs were sent as text: the embedding inputs and the stored texts."""
    return "\n".join([*_inputs(side), *(row["text"] for row in _rows(side))])


@pytest.mark.parametrize("name", RANK)
def test_a_ranking_sends_and_answers_alike(found: dict[str, Any], name: str) -> None:
    ts, py = found[f"rank:{name}"]["ts"], found[f"rank:{name}"]["py"]
    assert (py["status"], py["body"]) == (ts["status"], ts["body"]) and ts["status"] == 200
    assert py["embeds"] == ts["embeds"], "the embedder was sent other batches"
    assert py["upserts"] == ts["upserts"], "Milvus was sent other rows"
    assert py["prompts"] == ts["prompts"]
    assert CODE not in "\n".join(py["prompts"])
    assert py["given"] == [] and py["jobs"] == 0


def test_a_ranking_stops_before_the_batch_a_value_held_since_is_in(found: dict[str, Any]) -> None:
    plain = found["rank:plain"]["py"]
    # One query and sixty passages: three batches, then every row stored.
    assert [len(batch) for batch in plain["embeds"]] == [24, 24, 13] and len(_rows(plain)) == 60
    for name, batches in (("betweenBatches", 1), ("beforeStoring", 3), ("beforeTheFirstBatch", 0)):
        py = found[f"rank:{name}"]["py"]
        assert len(py["embeds"]) == batches, (name, len(py["embeds"]))
        assert py["upserts"] == [], f"{name}: nothing is stored"
        # beforeStoring: the value was held while the batch holding it was being embedded, and sent before that.
        if name != "beforeStoring":
            assert CODE not in _sent(py), name


def test_a_value_held_while_ask_looks_for_vectors_is_never_sent(found: dict[str, Any]) -> None:
    ts, py = found["rank:atTheCachedLookup"]["ts"], found["rank:atTheCachedLookup"]["py"]
    # The app is stricter, failing closed: the server ranks nothing of a passage holding a value held since the answer
    # began, where TypeScript mode ranks it masked.
    assert (ts["status"], py["status"]) == (200, 503)
    assert py["embeds"] == [] and py["upserts"] == []
    assert CODE not in _sent(ts) and CODE not in _sent(py)
    assert CODE not in "\n".join([*ts["prompts"], *py["prompts"]])
    assert py["given"] == [] and py["jobs"] == 0


def test_a_value_cut_across_passages_stops_the_ranking_in_both_runtimes(found: dict[str, Any]) -> None:
    ts, py = found["rank:cutAcrossPassages"]["ts"], found["rank:cutAcrossPassages"]["py"]
    assert (py["status"], py["body"]) == (ts["status"], ts["body"]) and ts["status"] == 503
    # Held while the first batch was embedded: neither sends the batch holding its pieces, nor stores anything.
    assert len(ts["embeds"]) == 1 and py["embeds"] == ts["embeds"]
    assert ts["upserts"] == [] and py["upserts"] == []
    for side in (ts, py):
        assert "Kestrel9" not in _sent(side) and "Harbour" not in _sent(side)


@pytest.mark.parametrize("name", PREPARE)
def test_a_preparation_sends_alike(found: dict[str, Any], name: str) -> None:
    ts, py = found[f"prepare:{name}"]["ts"], found[f"prepare:{name}"]["py"]
    assert py["embeds"] == ts["embeds"], "the embedder was sent other batches"
    assert py["upserts"] == ts["upserts"], "Milvus was sent other rows"
    assert _inputs(ts), "the preparation sent something"
    assert ts["jobs"] == 0 and ts["given"] == []


def test_the_app_is_given_each_batch_as_it_may_be_sent(found: dict[str, Any]) -> None:
    plain = found["prepare:plain"]["py"]
    assert plain["jobs"] == 1 and plain["given"] == _inputs(plain) and len(plain["given"]) == 60
    # Held while the first batch was embedded: later batches are given masked; two texts alike once masked, one row.
    between = found["prepare:betweenBatches"]["py"]
    assert between["jobs"] == 1 and CODE not in "\n".join(between["given"]) + _sent(between)
    assert OTHER not in "\n".join(between["given"]) + _sent(between)
    masked = [text for text in between["given"] if "••••••" in text]
    assert len(masked) == 2 and len({row["id"] for row in _rows(between) if "••••••" in row["text"]}) == 1
    # Held while its own batch was embedded (it was sent before): its row is not stored.
    during = found["prepare:duringABatch"]["py"]
    assert len(_rows(during)) == 59 and not any(CODE in row["text"] for row in _rows(during))
    # The pieces of a value cut across two passages are neither given nor sent once it is held.
    cut = found["prepare:cutAcrossPassages"]["py"]
    assert "Kestrel9" not in "\n".join(cut["given"]) + _sent(cut) and "Harbour" not in _sent(cut)


@pytest.mark.parametrize("name", ("heldAtTheStart", "foldedAtTheStart"))
def test_a_library_a_held_value_could_be_rebuilt_from_is_prepared_by_the_server(
    found: dict[str, Any], name: str
) -> None:
    py = found[f"prepare:{name}"]["py"]
    assert py["jobs"] == 0 and py["given"] == [], "the app was given a text of this library"
    assert len(_inputs(py)) == 60


def test_a_passage_holding_a_value_held_since_only_folded_is_never_given_to_the_app(found: dict[str, Any]) -> None:
    ts, py = found["prepare:foldedMidRun"]["ts"], found["prepare:foldedMidRun"]["py"]
    folded = CODE.upper()
    assert folded in _sent(ts), "TypeScript mode sends it: masking is case for case"
    assert py["jobs"] == 1 and folded not in "\n".join(py["given"]) + _sent(py)
    assert _inputs(py) == [text for text in _inputs(ts) if folded not in text]
    assert [row for row in _rows(ts) if folded not in row["text"]] == _rows(py)
