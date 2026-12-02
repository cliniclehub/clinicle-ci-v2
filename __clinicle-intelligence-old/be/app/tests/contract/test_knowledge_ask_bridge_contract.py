"""Slice 4b2b at the driver level (ask_bridge_driver.ts): what the black-box contract cannot reach, through the Node
server's own Knowledge Base, its real forward and host socket, and the real Python app. Each scenario runs in TS mode
and in Python mode on a fresh copy of the same world, and must give the same status, body, prompts (with their call
options) and audit rows, except where Slice 4b2a's bridge fails closed by design (asserted exactly here):

- a hosted model, masked; ranked one part at a time for a hosted model; a clinic server masking for its own local model;
  a local model (names kept); a Data Room file's source (its link, origin, page and revision); a library holding a held
  secret (answered by Node itself: the app is given only the outcome, never a passage); access taken away mid-answer
  (403); no model (503); the one lock shared with an agent's conversations, both ways; a model that ignores its abort
  (the agent drains, 409, until the drain limit); the time limit while the app's thread is busy (Node's 504 on time).
- the guard's 422 for a hosted model, where a model's translation puts a phone number into the next prompt: 422 in both,
  but the bridge refuses before the guard writes its refused row (one row fewer in Python mode); and for a clinic's own
  local model, where TS mode sends that prompt and the bridge refuses it (422).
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

DRIVER = Path(__file__).with_name("ask_bridge_driver.ts")
NOT_PROTECTED = {
    "code": "knowledge_not_protected",
    "error": "This question was not sent because identifiers could not be removed from it. Rephrase the question "
    "without personal details.",
}
BRIDGE_NOTE = "knowledge: a bridged answer was"


@pytest.fixture(scope="module")
def found(node: str) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="omb-ad-", dir="/tmp") as home:
        env = {
            "HOME": home, "PATH": str(Path(node).parent), "TZ": "UTC", "OMB_PYTHON_APP": "1",
            "OMB_PYTHON_ROUTES": "knowledge-ask", "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }  # fmt: skip
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=600, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], json.loads(result.stdout))


def _outcome(side: dict[str, Any]) -> Any:
    """What the scenario came to (how long it took aside)."""
    extra = cast(dict[str, Any], side.get("extra") or {})
    return {key: value for key, value in extra.items() if key != "ms"}


def _warnings(side: dict[str, Any]) -> list[str]:
    """What the server warned, but the bridge's own notes (counted by reason, never content)."""
    return [line for line in side["warnings"] if not line.startswith(BRIDGE_NOTE)]


ALIKE = ("hosted", "hostedRanked", "clinic", "local", "dataRoom", "held", "accessTaken", "noWriter", "lock", "drain")


@pytest.mark.parametrize("scenario", ALIKE)
def test_each_scenario_answers_alike(found: dict[str, Any], scenario: str) -> None:
    ts, py = found[scenario]["ts"], found[scenario]["py"]
    assert _outcome(py) == _outcome(ts)
    assert py["prompts"] == ts["prompts"], "the model was sent other prompts or options"
    assert py["audit"] == ts["audit"], "the guard recorded otherwise"
    assert _warnings(py) == _warnings(ts)
    assert ts["questions"] == {}, "TS mode asks the app nothing"
    assert py["questions"].get("begin", 0) >= 1, "Python mode answered through the app"


def test_masking_follows_the_model_and_the_server(found: dict[str, Any]) -> None:
    for scenario in ("hosted", "hostedRanked", "clinic"):
        ts = found[scenario]["ts"]
        sent = "\n".join(prompt["prompt"] for prompt in ts["prompts"])
        assert "Ahmed" not in sent and "[NAME]" in sent, scenario
        assert _outcome(ts)["status"] == 200 and "Ahmed" not in json.dumps(_outcome(ts)["body"]["parts"][0]["source"])
    assert found["hostedRanked"]["py"]["questions"].get("rank") == 1, "ranked through the host socket"
    local = "\n".join(prompt["prompt"] for prompt in found["local"]["ts"]["prompts"])
    assert "Ahmed Al-Harbi" in local and "Mona Saleh" in local, "a local model sees the files as they are"
    for scenario in ALIKE:
        for prompt in found[scenario]["ts"]["prompts"]:
            assert prompt["options"]["responseFormat"] == "json_object" and prompt["options"]["maxOutputTokens"] == 700


def test_a_data_room_source_is_decorated_from_stored_data(found: dict[str, Any]) -> None:
    source = _outcome(found["dataRoom"]["py"])["body"]["parts"][0]["source"]
    assert {key: source[key] for key in ("name", "link", "origin", "page", "revision")} == {
        "name": "Rota.pdf", "link": "https://drive.google.com/file/d/rota", "origin": "drive", "page": 3,
        "revision": "a" * 32,
    }  # fmt: skip


def test_a_library_holding_a_held_secret_never_reaches_the_app(found: dict[str, Any]) -> None:
    py = found["held"]["py"]
    assert py["questions"] == {"begin": 1}, "the app asked nothing after begin: it never had a passage"
    assert py["stopped"] == {"held": 1}
    assert _outcome(py)["status"] == 200


def test_the_lock_and_the_drain(found: dict[str, Any]) -> None:
    busy = {"error": "This Knowledge Base is answering a question. Try again when it finishes."}
    for mode in ("ts", "py"):
        lock = _outcome(found["lock"][mode])
        assert lock["chatWhileAsk"] == {"ok": False, "status": 409, "body": busy}, mode
        assert lock["askWhileChat"] == {"status": 409, "body": busy}, mode
        assert lock["ask"]["status"] == 200 and lock["chat"] == {"ok": True}, mode
        drain = found["drain"][mode]
        assert _outcome(drain)["draining"]["body"]["code"] == "knowledge_still_finishing", mode
        assert _outcome(drain)["after"] == {"status": 200}, mode
        assert any("outlived its cancellation" in line for line in drain["warnings"]), mode
    assert (_outcome(found["accessTaken"]["py"])["status"], _outcome(found["noWriter"]["py"])["status"]) == (403, 503)


def test_the_guards_422_and_the_bridges_fail_closed_refusals(found: dict[str, Any]) -> None:
    hosted_ts, hosted_py = found["guardHosted"]["ts"], found["guardHosted"]["py"]
    for side in (hosted_ts, hosted_py):
        assert (_outcome(side)["status"], _outcome(side)["body"]) == (422, NOT_PROTECTED)
    assert hosted_py["prompts"] == hosted_ts["prompts"], (
        "the translation was asked, the prompt holding the number never"
    )
    refused = hosted_ts["audit"][-1]
    assert (refused["decision"], refused["reason"]) == ("refused", "unmasked-identifiers"), hosted_ts["audit"]
    # The bridge refuses it before the guard, so its refused row is not written (Slice 4b2a's known difference).
    assert hosted_py["audit"] == hosted_ts["audit"][:-1]
    assert hosted_py["stopped"] == {"unmasked": 1}
    # A clinic's own model: TS mode sends the prompt holding the number to it; the bridge refuses it (fail-closed).
    clinic_ts, clinic_py = found["guardClinic"]["ts"], found["guardClinic"]["py"]
    assert _outcome(clinic_ts)["status"] == 200 and any("7654321" in p["prompt"] for p in clinic_ts["prompts"])
    assert (_outcome(clinic_py)["status"], _outcome(clinic_py)["body"]) == (422, NOT_PROTECTED)
    assert clinic_py["prompts"] == clinic_ts["prompts"][:1]
    assert not any("7654321" in p["prompt"] for p in clinic_py["prompts"])
    assert clinic_py["stopped"] == {"unmasked": 1}


def test_the_time_limit_is_on_time_while_the_apps_thread_is_busy(found: dict[str, Any]) -> None:
    py = cast(dict[str, Any], found["busy"]["py"]["extra"])
    assert py["status"] == 504 and 950 <= py["ms"] <= 1_600, py
    timed_ts, timed_py = found["timed"]["ts"]["extra"], found["timed"]["py"]["extra"]
    assert timed_ts["statuses"] == timed_py["statuses"] == [200] * 4
    assert timed_py["bodies"] == timed_ts["bodies"]
    shown = {
        "ts_ms": timed_ts["ms"],
        "py_ms": timed_py["ms"],
        "py_of_which_node_host_ms": timed_py["hostMs"],
        "busy_ts": _outcome(found["busy"]["ts"])["status"],
    }
    print(f"knowledge-ask, a 1.1 MB library: {json.dumps(shown)}")
