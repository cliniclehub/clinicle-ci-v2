"""The `policy` comparison agrees with a read or decision as the Node server shows it, names each part that differs,
refuses what the server never sends, and runs off the event loop in slots of its own."""

from __future__ import annotations

import copy
import json
from typing import Any

import pytest

from clinicle_app import shadow as shadow_module
from clinicle_app.core.jscompat import UNDEFINED
from clinicle_app.dataprotection import policy
from clinicle_app.dataprotection.destination import destination_of
from clinicle_app.shadow import POLICY_AT_ONCE, MalformedShadow, ShadowEndpoint, compare_policy

from .test_shadow import _call  # pyright: ignore[reportPrivateUsage]

ADMIN = json.dumps({
    "version": 2, "knowledgeBase": {"allow": "approved"},
    "instances": [{"id": "openai-main", "origin": "https://api.openai.com", "destination": "hosted"}],
})  # fmt: skip
OWN = json.dumps({"version": 1, "conversations": {"allow": "local-only"}, "approvedInstances": ["openai-main"]})


def _read(file: dict[str, object] | None = None, kept: dict[str, object] | None = None) -> dict[str, Any]:
    """A read as the server shows it, with the answer its reader gives (the parity tests hold the port to Node's)."""
    shown: dict[str, Any] = {
        "kind": "read", "administrator": {"trusted": True, "content": ADMIN}, "overridden": False,
        "code": {"protected": True}, "file": file or {"state": "read", "content": OWN}, "kept": kept,
    }  # fmt: skip
    read, change, kept_after = policy.read_policy(
        shown["administrator"], False, shown["code"], shown["file"], shown["kept"]
    )
    return {"input": shown, "output": {"policy": read, "change": change, "kept": kept_after}}


def _decision(entry: object, model: object = None) -> dict[str, Any]:
    read = _read()["output"]["policy"]
    configured = destination_of(entry, model if model is not None else UNDEFINED)
    shown = {"kind": "decide", "policy": read, "purpose": "knowledge-base", "instanceId": "openai-main", "entry": entry}
    if model is not None:
        shown["model"] = model
    decision = policy.decide(read, "knowledge-base", "openai-main", configured)
    return {"input": shown, "output": {"configured": configured, "decision": decision}}


def _recording(engine: str = "https://stt.example/") -> dict[str, Any]:
    """A recording's decision as the server shows it, under the default policy: the speech service on this computer,
    then its engine."""
    read = policy.default_policy()
    hops = [
        {"instanceId": name, "entry": {"driver": "speech-local", "config": {"url": url}}}
        for name, url in (("speech:local", "http://127.0.0.1:8652/"), ("speech:engine", engine))
    ]
    configured = [destination_of(hop["entry"]) for hop in hops]
    decisions, instance_id, decision = policy.authorize_speech(
        read, [(hop["instanceId"], one) for hop, one in zip(hops, configured, strict=True)]
    )
    answered = [{"configured": one, "decision": two} for one, two in zip(configured, decisions, strict=True)]
    return {
        "input": {"kind": "speech", "policy": read, "hops": hops},
        "output": {"hops": answered, "instanceId": instance_id, "decision": decision},
    }


def test_a_recording_the_port_agrees_with_matches_and_a_changed_one_names_its_parts() -> None:
    asked = _recording()
    assert compare_policy(asked) == []
    assert asked["output"]["instanceId"] == "speech:engine"
    assert asked["output"]["decision"]["reason"] == "local-only"
    sent = json.dumps(asked)  # as it crosses: no object is shared between a destination and its decision
    changed = json.loads(sent)
    changed["output"]["hops"][1]["configured"]["kind"] = "local"
    assert compare_policy(changed) == ["destination"]
    changed = json.loads(sent)
    changed["output"]["hops"][1]["decision"] = changed["output"]["hops"][0]["decision"]
    assert compare_policy(changed) == ["decision"]
    changed = json.loads(sent)
    changed["output"]["decision"] = changed["output"]["hops"][0]["decision"]
    assert compare_policy(changed) == ["decision"]
    changed = json.loads(sent)
    changed["output"]["instanceId"] = "speech:local"
    assert compare_policy(changed) == ["instance"]
    changed = json.loads(sent)
    del changed["output"]["hops"][1]
    assert compare_policy(changed) == ["destination", "decision"]
    allowed = _recording("http://localhost:8651/")
    assert compare_policy(allowed) == [] and allowed["output"]["instanceId"] == "speech:local"
    assert allowed["output"]["decision"]["allowed"] is True
    assert _call(ShadowEndpoint(), "policy", json.dumps(asked).encode()) == (200, {"match": True, "differs": []})


def test_a_read_the_port_agrees_with_matches_and_a_changed_one_names_its_parts() -> None:
    asked = _read()
    assert compare_policy(asked) == []
    assert asked["output"]["policy"]["enforced"] is True
    changed = copy.deepcopy(asked)
    changed["output"]["policy"]["approvedInstances"] = []
    assert compare_policy(changed) == ["policy"]
    changed = copy.deepcopy(asked)
    changed["output"]["policy"]["fingerprint"] = "0" * 16
    assert compare_policy(changed) == ["fingerprint"]
    changed = copy.deepcopy(asked)
    changed["output"]["change"]["dataFolder"] = "absent"
    assert compare_policy(changed) == ["change"]
    changed = copy.deepcopy(asked)
    changed["output"]["kept"] = None
    assert compare_policy(changed) == ["kept"]


def test_a_restriction_kept_after_its_file_is_deleted_is_read_from_what_the_server_kept() -> None:
    first = _read()
    kept = first["output"]["kept"]
    later = _read({"state": "absent"}, kept)
    assert later["output"]["change"]["dataFolder"] == "kept-after-deletion"
    assert later["output"]["policy"]["conversations"] == "local-only"
    assert compare_policy(later) == []
    assert compare_policy({**later, "input": {**later["input"], "kept": None}}) == [
        "policy",
        "fingerprint",
        "change",
        "kept",
    ]


def test_a_read_with_the_install_s_conversations_setting_is_read_with_it() -> None:
    shown = {**_read({"state": "absent"})["input"], "conversationsSetting": "local-only"}
    read, change, kept_after = policy.read_policy(
        shown["administrator"], False, shown["code"], shown["file"], None, "local-only"
    )
    asked = {"input": shown, "output": {"policy": read, "change": change, "kept": kept_after}}
    assert compare_policy(asked) == []
    assert change["conversationsSetting"] == "local-only"
    assert compare_policy({**asked, "input": {**shown, "conversationsSetting": "any"}}) == [
        "policy",
        "fingerprint",
        "change",
    ]
    unset = {key: value for key, value in shown.items() if key != "conversationsSetting"}
    assert compare_policy({**asked, "input": unset}) == ["policy", "fingerprint", "change"]


def test_a_decision_the_port_agrees_with_matches_and_a_changed_one_names_its_parts() -> None:
    asked = _decision({"driver": "openai-compat", "config": {"url": "https://api.openai.com/v1"}}, "gpt-4o")
    assert compare_policy(asked) == []
    assert asked["output"]["decision"]["allowed"] is True
    changed = copy.deepcopy(asked)
    changed["output"]["configured"]["kind"] = "local"
    assert compare_policy(changed) == ["destination"]
    changed = copy.deepcopy(asked)
    changed["output"]["decision"] = {**changed["output"]["decision"], "allowed": False, "reason": "not-pinned"}
    assert compare_policy(changed) == ["decision"]
    unpinned = _decision({"driver": "openai-compat", "config": {"baseUrl": "https://forwarder.example/v1"}})
    assert unpinned["output"]["decision"]["reason"] == "not-pinned" and compare_policy(unpinned) == []


@pytest.mark.parametrize(
    "broken",
    [
        {"input": {"kind": "guess"}, "output": {}},
        {"input": {"kind": "read"}, "output": {}},
        {"input": [], "output": {}},
        {"input": {**_read()["input"], "overridden": "no"}, "output": _read()["output"]},
        {"input": {**_read()["input"], "administrator": {"trusted": 1}}, "output": _read()["output"]},
        {"input": {**_read()["input"], "file": {"state": "read", "content": 5}}, "output": _read()["output"]},
        {"input": {**_read()["input"], "kept": "invalid"}, "output": _read()["output"]},
        {"input": {**_read()["input"], "conversationsSetting": 5}, "output": _read()["output"]},
        {"input": {**_decision({})["input"], "policy": {"approvedInstances": "x"}}, "output": {}},
        {"input": {**_recording()["input"], "policy": "x"}, "output": {}},
        {"input": {**_recording()["input"], "hops": []}, "output": {}},
        {"input": {**_recording()["input"], "hops": ["speech:local"]}, "output": {}},
        {"input": {"kind": "speech", "policy": {}}, "output": {}},
    ],
)
def test_a_comparison_the_server_would_not_send_is_refused(broken: dict[str, Any]) -> None:
    with pytest.raises(MalformedShadow):
        compare_policy(broken)
    assert _call(ShadowEndpoint(), "policy", json.dumps(broken).encode())[0] == 400


def test_the_endpoint_compares_in_slots_of_its_own_and_counts_a_fault_in_the_port_as_a_difference(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    endpoint = ShadowEndpoint()
    body = json.dumps(_read()).encode()
    assert _call(endpoint, "policy", body) == (200, {"match": True, "differs": []})
    with monkeypatch.context() as patched:
        patched.setattr(shadow_module.policy_port, "read_policy", lambda *_: (_ for _ in ()).throw(KeyError("bug")))
        assert _call(endpoint, "policy", body) == (200, {"match": False, "differs": ["raised"]})
    taken = [endpoint._policing.acquire(blocking=False) for _ in range(POLICY_AT_ONCE)]  # pyright: ignore[reportPrivateUsage]
    assert all(taken)
    try:
        assert _call(endpoint, "policy", body) == (503, {"error": "busy"})
    finally:
        for _ in taken:
            endpoint._policing.release()  # pyright: ignore[reportPrivateUsage]
    assert _call(endpoint, "policy", body, gone=True) == (503, {"error": "the server stopped waiting"})
    assert _call(endpoint, "policy", json.dumps(_decision({"driver": "claude"})).encode())[1]["match"] is True
    assert endpoint.counts["policy"] == {"compared": 3, "differed": 1}
