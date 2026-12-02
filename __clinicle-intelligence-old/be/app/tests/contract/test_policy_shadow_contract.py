"""End-to-end checks of the data-protection policy's shadow (library `policy`).

Driver level: policy_shadow_driver.ts starts the real Python app through the server's python-app module, installs
the server's own shadow client for `policy` over its sidecar, and runs the server's own policyReader and guard over
generated scenarios: administrator files read as another user would own them (so they are trusted), the enforcing
code protected or not, data-folder files written and removed between calls, decisions for engine entries and models,
and recordings authorized over their hops. Every comparison must agree, the app's count must be the client's, the
decisions must be the ones the same scenarios give with no shadow at all, and no file's text, URL or instance may reach
the log.

The real server: started twice with the same synthetic engines (one hosted fake CLI, loopback and hosted
OpenAI-compatible instances whose settings hold a synthetic API key, one whose URL holds a user name and password,
one serving a `-cloud` model) and a speech service on this computer that forwards to a hosted engine, once with
OMB_PYTHON_SHADOW=policy and once without, and driven the same way over HTTP: the Knowledge Base view of a bot on each
engine, which asks the guard where its questions would go, a turn for the fake engine, an Ask, the speech settings'
Test and a recording, which the guard refuses, while the data-folder file is tightened, broken, made a folder and
removed, and with an administrator file the server's own user owns (untrusted). Both runs answer the same and write
the same audit rows; the shadowed one compares every read and decision it could show, none differs, the URL with
credentials is never sent, and the log holds none of the files' text, URLs, keys or engine names.
"""

from __future__ import annotations

import json
import random
import re
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Final, cast

import pytest

from ..crosslang import policy_corpus as corpus
from .launcher import TsServer, launch
from .test_records_contract import APP_DIR, _wait_for_python  # pyright: ignore[reportPrivateUsage]

pytestmark = pytest.mark.contract

DRIVER: Final = Path(__file__).with_name("policy_shadow_driver.ts")
SCENARIOS: Final = 160


def _scenarios(seed: int) -> tuple[list[list[list[object]]], list[bool]]:
    rng = random.Random(seed)
    scenarios: list[list[list[object]]] = []
    for _ in range(SCENARIOS):
        steps: list[list[object]] = [["admin", corpus.valid_administrator(rng)]]
        for _ in range(rng.randrange(8, 20)):
            roll = rng.random()
            if roll < 0.12:
                steps.append(["own", corpus.body(rng, corpus.data_folder_value)])
            elif roll < 0.17:
                steps.append(["gone", rng.choice(["admin", "own"])])
            elif roll < 0.24:
                text = (
                    corpus.valid_administrator(rng)
                    if rng.random() < 0.6
                    else corpus.body(rng, corpus.administrator_value)
                )
                steps.append(["admin", text])
            elif roll < 0.4:
                steps.append(["speech", corpus.speech_target(rng)])
            else:
                call = rng.choice(["decide", "decide", "knowledge", "helper"])
                instance = rng.choice(["openai-main", "claude", "ollama", "groq", "x", "unlisted", *corpus.SPEECH_IDS])
                steps.append([call, rng.choice(corpus.GUARD_PURPOSES), instance, corpus.entry(rng),
                              corpus.model(rng)])  # fmt: skip
        scenarios.append(steps)
    return scenarios, [rng.random() < 0.6 for _ in range(SCENARIOS)]


def _drive(node: str, shadow: bool, scenarios: list[list[list[object]]], protected: list[bool]) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="omb-po-", dir="/tmp") as data:
        env = {
            "HOME": data, "PATH": str(Path(node).parent), "OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR), "OMB_PYTHON_SHADOW": "policy",
        }  # fmt: skip
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps({"dataDir": data, "shadow": shadow, "protectedCode": protected, "scenarios": scenarios}),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=900, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], json.loads(result.stdout))


def test_every_read_and_decision_the_servers_guard_makes_is_compared_over_the_socket(node: str) -> None:
    scenarios, protected = _scenarios(13)
    shadowed = _drive(node, True, scenarios, protected)
    alone = _drive(node, False, scenarios, protected)
    assert shadowed["decisions"] == alone["decisions"], "the shadow changes no decision"
    client, app = shadowed["counts"]["policy"], shadowed["appCounts"]["policy"]
    print(f"\ndriver-level policy shadow: {len(shadowed['decisions'])} decisions; client {client}; app {app}")
    assert client["compared"] + client["skipped"] == 2 * len(shadowed["decisions"]), client
    assert client["differed"] == 0 and client["failed"] == 0 and client["dropped"] == 0, client
    assert client["skipped"] > 0, client
    assert app == {"compared": client["compared"], "differed": 0}, (app, client)
    log = "\n".join(shadowed["logs"])
    assert "python-app: shadowing policy (demo and synthetic data only)" in log
    assert "differed" not in log
    assert sum(1 for scenario in scenarios for step in scenario if step[0] == "speech") >= 100
    for shown in ("openai-main", "127.0.0.1", "localhost", "api.openai.com", "Ollama", "approvedInstances", "version",
                  "speech:", "private-path"):  # fmt: skip
        assert shown not in log, shown


# The real server.

API_KEY: Final = "synthetic-key-0123456789abcdef"
ENGINES: Final = {
    "local-compat": {"driver": "openai-compat", "displayName": "Synthetic local",
                     "config": {"url": "http://127.0.0.1:9/v1", "apiKey": API_KEY}},
    "hosted-compat": {"driver": "openai-compat", "displayName": "Synthetic hosted",
                      "config": {"baseUrl": "https://synthetic-hosted.example/v1", "apiKey": API_KEY}},
    "userinfo-compat": {"driver": "openai-compat", "displayName": "Synthetic userinfo",
                        "config": {"url": "http://synthetic-user:synthetic-pass@127.0.0.1:9/v1"}},
}  # fmt: skip
MODELS: Final = {"claude": "claude-sonnet-5", "local-compat": "llama3", "hosted-compat": "gpt-oss",
                 "userinfo-compat": "llama3", "cloud": "gpt-oss:120b-cloud"}  # fmt: skip
OWN_FILES: Final = (
    json.dumps({"version": 1, "conversations": {"allow": "local-only"}}),
    json.dumps({"version": 1, "knowledgeBase": {"allow": "approved"}, "approvedInstances": ["hosted-compat"]}),
    "{ broken",
    json.dumps({"version": 1}),
    None,
    "folder",
    json.dumps({"version": 1, "knowledgeBase": {"allow": "local-only"}, "conversations": {"allow": "approved"}}),
    None,
)
# The speech service on this computer (a port fetch refuses, so nothing is ever sent) and a hosted engine behind it,
# which the default policy refuses; their paths must never reach the app or the log.
SPEECH_ENV: Final = {
    "OMB_SPEECH_URL": "http://127.0.0.1:9/private-speech-path",
    "OMB_STT_URL": "https://synthetic-stt.example/private-engine-path",
    "OMB_SPEECH_TOKEN": "synthetic-speech-token-0123456789",
}
# A tenth of a second of silence: 16 kHz mono 16-bit PCM.
WAV: Final = (
    b"RIFF" + struct.pack("<I", 36 + 3200) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, 16_000, 32_000, 2, 16)
    + b"data" + struct.pack("<I", 3200) + bytes(3200)
)  # fmt: skip
NEVER_LOGGED: Final = (
    API_KEY, "synthetic-user", "synthetic-pass", "synthetic-hosted.example", "127.0.0.1:9", "Synthetic local",
    "Synthetic hosted", "Synthetic userinfo", "approvedInstances", "conversations", "synthetic-stt.example",
    "private-speech-path", "private-engine-path", SPEECH_ENV["OMB_SPEECH_TOKEN"],
)  # fmt: skip
CYCLES: Final = 8
# The server logs its count of comparisons not made at most once in 10 s: past that, the next skip logs the total.
LOG_EVERY_S: Final = 10.5


def _seed(data: Path) -> None:
    config = json.loads((data / "config.json").read_text())
    config["instances"].update(ENGINES)
    (data / "config.json").write_text(json.dumps(config, indent=2))


def _set_own(data: Path, text: str | None) -> None:
    own = data / "data-protection.json"
    if own.is_dir():
        own.rmdir()
    elif own.exists():
        own.unlink()
    if text == "folder":
        own.mkdir()
    elif text is not None:
        own.write_text(text)


def _rows(data: Path) -> list[dict[str, object]]:
    log = data / "audit" / "ai-outbound.jsonl"
    rows = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    return [{key: value for key, value in row.items() if key not in ("at", "prev")} for row in rows]


def _settled_rows(data: Path, least: int, timeout: float = 30) -> list[dict[str, object]]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rows = _rows(data)
        if len(rows) >= least:
            return rows
        time.sleep(0.05)
    pytest.fail(f"no audit row after {timeout} s ({len(_rows(data))} of {least})")


def _idle(server: TsServer, bot: str, timeout: float = 30) -> None:
    deadline = time.monotonic() + timeout
    with server.client() as client:
        while time.monotonic() < deadline:
            bots = cast(list[dict[str, Any]], client.get("/api/bots?messages=0").json()["bots"])
            if not next(one for one in bots if one["id"] == bot).get("busy"):
                return
            time.sleep(0.05)
    pytest.fail("the fake engine's turn did not end")


def _script(server: TsServer, shadow: bool) -> dict[str, Any]:
    """The same requests, in the same order, for either run; their answers with what varies between runs left out."""
    answers: list[object] = []
    with server.client() as client:
        bots = {}
        for instance, model in MODELS.items():
            selection = {"instanceId": "local-compat" if instance == "cloud" else instance, "model": model}
            made = client.post("/api/bots", json={"name": f"Policy {instance}", "modelSelection": selection})
            assert made.status_code == 201, made.text
            bots[instance] = cast(str, made.json()["bot"]["id"])
        if shadow:
            _wait_for_python(server)
        turns = 0
        for cycle in range(CYCLES):
            for text in OWN_FILES:
                _set_own(server.data_dir, text)
                for instance, bot in bots.items():
                    view = client.get(f"/api/bots/{bot}/knowledge")
                    answers.append([instance, view.status_code, view.json().get("model")])
                asked = client.post(f"/api/bots/{bots['hosted-compat']}/knowledge/ask", json={"question": "Synthetic?"})
                answers.append(["ask", asked.status_code, asked.json().get("error")])
                tested = client.post("/api/speech/test")
                answers.append(["speech test", tested.status_code, tested.json().get("hops")])
                heard = client.post("/api/speech/transcribe", content=WAV, headers={"content-type": "audio/wav"})
                answers.append(["recording", heard.status_code, heard.json().get("error")])
                if cycle % 3 == 0:
                    rows = len(_rows(server.data_dir))
                    sent = client.post(f"/api/bots/{bots['claude']}/messages", json={"text": f"Synthetic turn {turns}"})
                    answers.append(["turn", sent.status_code])
                    turns += 1
                    _settled_rows(server.data_dir, rows + 1)
                    _idle(server, bots["claude"])
        if shadow:
            time.sleep(LOG_EVERY_S)
        last = client.get(f"/api/bots/{bots['userinfo-compat']}/knowledge")
        answers.append(["last", last.status_code, last.json().get("model")])
        counts = client.get("/api/python/health").json()["shadow"]["policy"] if shadow else None
    return {"answers": answers, "counts": counts, "bots": {bot: instance for instance, bot in bots.items()}}


def _run(node: str, shadow: bool, override: bool) -> dict[str, Any]:
    env = {"VITEST": "true", "FAKE_CLAUDE_MODE": "happy", **SPEECH_ENV}
    if shadow:
        env |= {"OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR),
                "OMB_PYTHON_SHADOW": "policy"}  # fmt: skip
    seeded = tempfile.mkdtemp(prefix="omb-po-admin-", dir="/tmp")
    if override:
        admin = Path(seeded) / "data-protection.json"
        admin.write_text(json.dumps({"version": 2, "knowledgeBase": {"allow": "any"}}))
        env["OMB_DATA_PROTECTION_POLICY"] = str(admin)
    server = launch(node, env, seed=_seed)
    try:
        found = _script(server, shadow)
        found["rows"] = [
            {**row, **({"botId": found["bots"].get(row["botId"], "another bot")} if "botId" in row else {})}
            for row in _rows(server.data_dir)
        ]
        if shadow:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                with server.client() as client:
                    counts = client.get("/api/python/health").json()["shadow"]["policy"]
                if counts == found["counts"] and counts["compared"]:
                    break
                found["counts"] = counts
                time.sleep(0.5)
        found["log"] = server.log_tail(5_000_000)
    finally:
        server.stop()
        server.remove()
        for path in Path(seeded).iterdir():
            path.unlink()
        Path(seeded).rmdir()
    return found


@pytest.mark.parametrize("override", [False, True], ids=["default-policy", "untrusted-administrator-file"])
def test_the_real_servers_reads_and_decisions_are_compared_black_box(node: str, override: bool) -> None:
    shadowed = _run(node, True, override)
    alone = _run(node, False, override)
    assert shadowed["answers"] == alone["answers"], "the shadow changes no answer"
    assert shadowed["rows"] == alone["rows"], "the shadow changes no audit row"
    heard = [row for row in shadowed["rows"] if row["purpose"] == "speech"]
    assert len(heard) == CYCLES * len(OWN_FILES), len(heard)
    assert {(row["call"], row["instanceId"], row["destination"], row["decision"]) for row in heard} == {
        ("transcribe", "speech:engine", "hosted", "refused")
    }
    assert {answer[1] for answer in shadowed["answers"] if answer[0] == "recording"} == {403}
    destinations = {json.dumps(answer[2]) for answer in shadowed["answers"] if answer[0] in MODELS}
    assert len(destinations) >= 4, destinations
    counts, log = shadowed["counts"], shadowed["log"]
    missed = re.findall(r"shadow policy not compared \(skipped (\d+), dropped (\d+), failed (\d+) so far\)", log)
    skipped, dropped, failed = (int(count) for count in missed[-1]) if missed else (0, 0, 0)
    print(f"\nthe real server's policy shadow ({'untrusted administrator file' if override else 'default policy'}): "
          f"app {counts}; the server's last count of those not compared: skipped {skipped}, dropped {dropped}, "
          f"failed {failed}; {len(shadowed['rows'])} audit rows, the same in both runs")  # fmt: skip
    assert counts["compared"] >= 500 and counts["differed"] == 0, counts
    assert failed == 0 and skipped > 0, log[-3000:]
    assert "shadow policy differed" not in log
    assert "python-app: shadowing policy (demo and synthetic data only)" in log
    shadow_lines = "\n".join(line for line in log.splitlines() if "python-app" in line or "shadow" in line)
    assert not [text for text in NEVER_LOGGED if text in shadow_lines], shadow_lines[-3000:]
    added = [text for text in NEVER_LOGGED if log.count(text) != alone["log"].count(text)]
    assert not added, added
