"""The install's conversations setting (`OMB_DATA_PROTECTION_CONVERSATIONS`) in the policy port: it lowers the
install's default for conversations and never raises anything."""

from __future__ import annotations

import json
from collections.abc import Mapping
from pathlib import Path

import pytest

from clinicle_app.dataprotection import policy
from clinicle_app.dataprotection.destination import destination_of

HOSTED = destination_of({"driver": "claude"})
LOCAL = destination_of({"driver": "openai-compat", "config": {"url": "http://127.0.0.1:11434/v1"}})
ABSENT: Mapping[str, object] = {"trusted": False, "reason": "missing"}
PROTECTED: Mapping[str, object] = {"protected": True}
UNPROTECTED: Mapping[str, object] = {"protected": False, "reason": "writable-by-server"}
NO_FILE: Mapping[str, object] = {"state": "absent"}


def _admin(body: object) -> dict[str, object]:
    return {"trusted": True, "content": json.dumps(body)}


def _own(body: object) -> dict[str, object]:
    return {"state": "read", "content": json.dumps(body)}


def _read(
    setting: str | None,
    administrator: Mapping[str, object] = ABSENT,
    code: Mapping[str, object] = PROTECTED,
    file: Mapping[str, object] = NO_FILE,
) -> tuple[dict[str, object], dict[str, object]]:
    read, change, _ = policy.read_policy(administrator, False, code, file, None, setting)
    return read, change


def test_local_only_keeps_conversations_on_local_engines_without_an_administrator_file() -> None:
    read, change = _read("local-only")
    assert {**read, "fingerprint": None} == {
        **policy.default_policy(),
        "conversations": "local-only",
        "fingerprint": None,
    }
    assert policy.decide(read, "conversation", "claude", HOSTED) == {
        "allowed": False,
        "destination": HOSTED,
        "reason": "local-only",
    }
    assert policy.decide(read, "conversation", "ollama", LOCAL)["allowed"] is True
    assert change["conversationsSetting"] == "local-only"


def test_any_or_unset_changes_nothing_and_only_a_set_value_is_reported() -> None:
    plain, plain_change = _read(None)
    any_, _ = _read("any")
    assert {**any_, "fingerprint": None} == {**plain, "fingerprint": None}
    assert "conversationsSetting" not in plain_change
    assert any_["fingerprint"] != plain["fingerprint"]
    assert policy.decide(any_, "conversation", "claude", HOSTED)["allowed"] is True


def test_it_never_loosens_what_a_policy_file_lowers() -> None:
    lowered = _own({"version": 1, "conversations": {"allow": "local-only"}})
    assert _read("any", file=lowered)[0]["conversations"] == "local-only"
    approved = _own({"version": 1, "conversations": {"allow": "approved"}})
    assert _read("local-only", file=approved)[0]["conversations"] == "local-only"
    closed = _admin({"version": 2, "conversations": {"allow": "local-only"}})
    for code in (PROTECTED, UNPROTECTED):
        assert _read("any", closed, code)[0]["conversations"] == "local-only"
    untrusted: Mapping[str, object] = {"trusted": False, "reason": "writable-by-server"}
    assert _read("any", untrusted)[0]["conversations"] == "local-only"


def test_only_a_trusted_administrator_file_with_protected_code_opens_it() -> None:
    opened = _admin({"version": 2, "conversations": {"allow": "any"}})
    assert _read("local-only", opened, PROTECTED)[0]["conversations"] == "any"
    assert _read("local-only", opened, UNPROTECTED)[0]["conversations"] == "local-only"
    silent = _admin({"version": 2, "knowledgeBase": {"allow": "approved"}, "instances": [
        {"id": "claude", "destination": "hosted"},
    ]})  # fmt: skip
    read, _ = _read("local-only", silent, PROTECTED)
    assert (read["knowledgeBase"], read["conversations"], read["enforced"]) == ("approved", "local-only", True)
    assert policy.decide(read, "conversation", "claude", HOSTED)["reason"] == "local-only"


def test_an_empty_value_is_no_setting_as_with_the_policy_path() -> None:
    plain, plain_change = _read(None)
    empty, empty_change = _read("")
    assert empty == plain
    assert empty_change == plain_change
    assert policy.install_defaults("") == policy.default_policy()


@pytest.mark.parametrize("value", ["Local-Only", "anything", " any", "local", " "])
def test_a_value_it_does_not_know_fails_safe_to_local_only_and_is_reported_invalid(value: str) -> None:
    read, change = _read(value)
    assert (read["knowledgeBase"], read["conversations"], read["speech"]) == ("local-only",) * 3
    assert policy.decide(read, "conversation", "claude", HOSTED)["reason"] == "local-only"
    assert change["conversationsSetting"] == "invalid"


def test_the_reader_applies_the_setting_it_is_given(tmp_path: Path) -> None:
    changes: list[dict[str, object]] = []
    reader = policy.PolicyReader(
        str(tmp_path),
        administrator_file=f"{tmp_path}/missing.json",
        code_protection=lambda: PROTECTED,
        conversations_setting="local-only",
        on_change=changes.append,
    )
    assert reader()["conversations"] == "local-only"
    assert changes[0]["conversationsSetting"] == "local-only"
