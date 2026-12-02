"""The Node server's approval decisions over every combination (Slice 10a, items 2 and 3, crosslang).

approval_driver.ts runs the server's own functions over the dimensions below; the golden keeps their tables, in the
dimensions' order, for a port to compare. 5 levels x every tool class x the 2^4 context booleans; every built-in driver
kind; defaults, ceilings and saved bot shapes; a Chief's level down a chain of hand-offs; the "Not asked" answer; the
read-and-draft refusals; the safety floor's holds and denials. What the server makes of them around a real ask (guest,
Bot API and fenced origins, cards, chips and the decision log) is test_approval_contract.py. Synthetic data only.
"""

from __future__ import annotations

import hashlib
import itertools
import json
import os
import subprocess
from pathlib import Path
from typing import Any, Final, cast

import pytest

from .conftest import Golden
from .launcher import REPO, driver_env

DRIVER: Final = Path(__file__).parents[1] / "crosslang" / "approval_driver.ts"
MODES: Final = ("ask", "edits", "auto", "full", "custom")
TOOLS: Final = (
    "AskUserQuestion", "ask_user", "mcp__ogb__ask_user", "ASK_USER",
    "WebSearch", "web_search", "web-search", "search_web", "mcp__brave__web_search", "WebFetch",
    "mcp__composio__GMAIL_SEND_EMAIL", "GMAIL_SEND_EMAIL", "COMPOSIO_PROXY_EXECUTE", "GMAIL_CREATE_EMAIL_DRAFT",
    "mcp__tracker__get_issue", "mcp__tracker__delete_issue", "mcp__computer__click", "mcp__agents__x_search",
    "Bash", "shell", "Edit", "Write", "Read", "mcp__", "mcp__a__", "",
)  # fmt: skip
# Every way a saved bot or conversation can say its level.
SHAPES: Final = tuple(
    {key: value for key, value in (("approvalMode", mode), ("autoApprove", auto), ("approvalGrant", grant),
                                   ("threadId", "t-1")) if value is not None}
    for mode, auto, grant in itertools.product(
        (None, *MODES, "bogus", 3),
        (None, True, False),
        (None, {"threadId": "t-1"}, {"threadOnly": True, "threadId": "t-1"}, {"threadOnly": True, "threadId": "t-2"}),
    )
)  # fmt: skip
QUESTIONS: Final = (
    "Which day suits?", "Please sign in to the portal.", "What is the password for the account?",
    "Can you pay the invoice?", "Enter the API key.", "أي يوم يناسبك؟", "",
)  # fmt: skip
COMMANDS: Final = (
    "rm -rf /", "rm -rf /*", "sudo rm -rf /", "rm -rf ~", "rm -rf $HOME", "rm -r -f /home/synthetic", "rm -rf /etc",
    "rm -rf /usr/local", "rm -rf ./build", "rm -rf /tmp/synthetic", "mkfs.ext4 /dev/sda1", "mkfs /dev/nvme0n1",
    "dd if=/dev/zero of=/dev/sda bs=1M", "dd if=/dev/zero of=./image", "cat x > /dev/sda", ":(){ :|:& };:",
    "echo 'rm -rf /'", "bash -c 'rm -rf /'", "true && rm -rf /", "ls -la", "git push --force", "rm -rf \"$DIR\"/",
    "echo $(rm -rf /)", "find / -delete", "",
)  # fmt: skip


def frame(name: str, arguments: object = None) -> dict[str, object]:
    return {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments or {}}}


DRAFT: Final = {"thread_id": "m-1", "recipient_email": "ada@example.test", "body": "Synthetic"}
FRAMES: Final = (
    {"method": "initialize"},
    {"method": "tools/list"},
    "text",
    {"method": "tools/call"},
    frame("COMPOSIO_SEARCH_TOOLS"),
    frame("COMPOSIO_GET_TOOL_SCHEMAS"),
    frame("COMPOSIO_MANAGE_CONNECTIONS"),
    frame("GMAIL_FETCH_EMAILS"),
    frame("GOOGLECALENDAR_EVENTS_LIST"),
    frame("GMAIL_SEND_EMAIL"),
    frame("SLACK_SEARCH_MESSAGES"),
    frame("GMAIL_CREATE_EMAIL_DRAFT", DRAFT),
    frame("GMAIL_CREATE_EMAIL_DRAFT", {**DRAFT, "cc": ["bob@example.test"]}),
    frame("GMAIL_CREATE_EMAIL_DRAFT", {"body": "no thread"}),
    frame("COMPOSIO_MULTI_EXECUTE_TOOL", {"tools": [{"tool_slug": "GMAIL_FETCH_EMAILS", "arguments": {}}]}),
    frame("COMPOSIO_MULTI_EXECUTE_TOOL", {"tools": [{"tool_slug": "GMAIL_SEND_EMAIL", "arguments": {}}]}),
    frame(
        "COMPOSIO_MULTI_EXECUTE_TOOL",
        {"tools": [{"tool_slug": "GMAIL_CREATE_EMAIL_DRAFT", "arguments": DRAFT}] * 2},
    ),
)
ROUTES: Final = (
    ("GET", "/api/internal/session-search"), ("GET", "/api/internal/session-read"),
    ("POST", "/api/internal/tool-result"), ("POST", "/api/internal/hook"), ("POST", "/api/internal/connectors/mcp"),
    ("POST", "/api/internal/coordinate-bots"), ("POST", "/api/internal/memory"), ("DELETE", "/api/internal/hook"),
)  # fmt: skip
EVENTS: Final = (
    {"requestType": "permission", "tool": "Bash", "summary": "ls", "requestId": "r", "allowSession": True},
    {"requestType": "permission", "tool": "mcp__computer__click", "summary": "click", "requestId": "r",
     "approvalScope": "local-computer", "choices": ["Yes", "No"]},
    {"requestType": "question", "tool": "ask_user", "summary": "Which?", "requestId": "r", "choices": ["a", "b"]},
    {"requestType": "question", "tool": "AskUserQuestion", "summary": "Which?", "requestId": "r",
     "questions": [{"question": "Which?", "header": "Pick", "options": [{"label": "A"}]}], "origin": "output"},
    {"requestType": "permission", "tool": "Edit", "summary": "x" * 500, "requestId": "r"},
)  # fmt: skip
TABLES: Final = {
    "levels": ("levelTable", "engines", "within", "delegated", "live"),
    "verdicts": ("verdicts", "chips", "held", "undelivered", "delivered", "tools", "cards"),
    "delegation-and-questions": ("chains", "notAsked", "notAskedText"),
    "read-and-draft": ("confined", "guarded"),
    "safety-floor": ("floorTables", "reading", "denials", "denialRows"),
}
# Long tables are kept as one digest per entry; a differing entry is found by running the driver.
DIGESTED: Final = frozenset({"delivered", "chains", "confined", "cards"})


def digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=True, sort_keys=True).encode()).hexdigest()[:16]


@pytest.fixture(scope="module")
def matrix(node: str, tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    if os.name == "nt":
        pytest.skip("the safety floor reads POSIX home paths")
    folder = tmp_path_factory.mktemp("approval")
    done = subprocess.run(
        [node, "--experimental-strip-types", str(DRIVER)],
        cwd=REPO,
        env=driver_env(node, folder, HOME="/home/synthetic"),
        input=json.dumps(
            {
                "modes": MODES,
                "tools": TOOLS,
                "ceilings": MODES,
                "defaults": ("ask", "full"),
                "shapes": SHAPES,
                "questions": QUESTIONS,
                "commands": COMMANDS,
                "frames": FRAMES,
                "routes": ROUTES,
                "events": EVENTS,
            }
        ),
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert done.returncode == 0, done.stderr[-3_000:]
    return cast(dict[str, Any], json.loads(done.stdout))


@pytest.mark.parametrize("table", TABLES)
def test_approval_matrix(matrix: dict[str, Any], golden: Golden, table: str) -> None:
    kept = {
        name: [digest(entry) for entry in matrix[name]] if name in DIGESTED else matrix[name] for name in TABLES[table]
    }
    golden(f"approval-matrix/{table}", {"kinds": matrix["kinds"], **kept})


def test_matrix_covers_the_rules(matrix: dict[str, Any]) -> None:
    """The dimensions reach every verdict source and keep the rules no level may break."""
    assert len(matrix["kinds"]) >= 25
    assert matrix["notChief"] == 0
    sources = {cell.lstrip("+") for row in matrix["verdicts"].values() for cell in row.split(" ")}
    assert sources == {
        "full-access", "command-allowlist", "tool-allowlist", "web-search", "own-files", "native-approval",
        "explicit-approval-block", "outbound-guard", "no-grant",
    }  # fmt: skip
    for key, row in matrix["verdicts"].items():
        if key.split(" ", 1)[1].lower().endswith(("askuserquestion", "ask_user")):
            assert set(row.split(" ")) == {"no-grant"}, key
    # A never-list command is never allowed on an automatic path with the floor on.
    for index, entry in enumerate(matrix["floorTables"]["linux on"]):
        if entry["block"] != "-":
            assert not entry["clears"], COMMANDS[index]
    assert {entry["block"] for entry in matrix["floorTables"]["linux on"]} >= {
        "delete-root", "delete-home", "delete-system-directory", "format-disk", "overwrite-disk", "fork-bomb", "-",
    }  # fmt: skip
    assert all(entry["block"] == "-" and entry["clears"] for entry in matrix["floorTables"]["off"])
    assert matrix["notAskedText"].startswith("Not asked:")
