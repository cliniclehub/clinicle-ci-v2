"""What the Node server does with a bot's permission asks and questions, black box (Slice 10a, items 2 and 3).

The fake Claude CLI calls the launched permission server's tools exactly as Claude Code does (`approve`, `ask_user`),
so each ask runs the whole path: the driver's broker, the request.opened handling, the card or the automatic answer.
Each golden keeps what a person and the audit see of it: the transcript's cards and chips, the decision log's rows,
the conversation's waiting state while a card is open, and what the engine was told. The pure verdicts over every
combination are test_approval_matrix_golden.py. Synthetic data only.
"""

from __future__ import annotations

import json
import re
import time
from collections.abc import Callable, Iterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Final, cast

import httpx
import pytest

from .conftest import Golden
from .launcher import REPO
from .turn_scene import Normal, Scene, wait_for

FAKE_ACP: Final = REPO / "be" / "ai" / "server" / "testing" / "fake-acp-cli.ts"
# Volatile, or about the engine's own streaming of the call, not about what was decided.
DROPPED: Final = frozenset(
    {"at", "id", "itemId", "turnId", "parentId", "requestMessageId", "elapsedMs", "durationMs", "seq", "ts", "color"}
)


def approve(tool: str, **given: object) -> dict[str, object]:
    """Claude Code asking its permission server about a call."""
    return {"name": "approve", "server": "ogb", "input": {"tool_name": tool, "input": given}}


def shell(command: str, **given: object) -> dict[str, object]:
    return approve("Bash", command=command, **given)


QUESTION: Final = approve(
    "AskUserQuestion",
    questions=[{"question": "Which ward?", "header": "Ward", "options": [{"label": "A"}, {"label": "B"}]}],
)
ASK_USER: Final = {
    "name": "ask_user",
    "server": "ogb",
    "input": {"question": "Which day suits?", "choices": ["Monday", "Tuesday"]},
}
# One ask of each class the verdict tells apart.
CLASSES: Final = (
    shell("npm run synthetic-check"),
    shell("npm run synthetic-sandbox", dangerouslyDisableSandbox=True),
    approve("Edit", file_path="/synthetic/notes.txt", old_string="a", new_string="b"),
    approve("WebSearch", query="synthetic query"),
    approve("mcp__composio__GMAIL_SEND_EMAIL", recipient_email="ada@example.test", subject="Synthetic"),
    approve("mcp__tracker__get_issue", id="SYN-1"),
    QUESTION,
    ASK_USER,
)


class Asks:
    """A scene whose fake CLI makes the asks written to `script` on its next turn."""

    def __init__(self, node: str, folder: Path, env: Mapping[str, str] | None = None, **setup: Any) -> None:
        self.script = folder / "asks.json"
        self.scene = Scene(node, {"FAKE_CLAUDE_TOOL_CALLS_FILE": str(self.script), **(env or {})}, **setup)

    def calls(self, calls: object) -> None:
        self.script.write_text(json.dumps(calls), "utf-8")

    def rows(self, thread_id: str) -> list[dict[str, Any]]:
        return self.scene.messages(thread_id)

    def pending(self, thread_id: str) -> list[dict[str, Any]]:
        return [
            row
            for row in self.rows(thread_id)
            if row.get("card", {}).get("requestId")
            and not row["card"].get("answered")
            and not row["card"].get("dismissed")
        ]

    def activity(self, bot_id: str, thread_id: str) -> object:
        bot = next(b for b in self.scene.bots() if b["id"] == bot_id)
        task = next((t for t in bot.get("tasks", []) if t.get("threadId") == thread_id), {})
        return {"bot": bot.get("activity"), "conversation": task.get("activity")}

    def answer(self, thread_id: str, card: Mapping[str, Any], behavior: str, **extra: object) -> None:
        if card.get("title") == "Your bot has a question":
            behavior = "answer"
        body = {"requestId": card["requestId"], "behavior": behavior, **extra}
        if behavior == "answer":
            body["message"] = "A synthetic answer."
        self.scene.api("POST", f"/api/threads/{thread_id}/respond", body)

    def until_done(
        self,
        bot: Mapping[str, Any],
        thread_id: str,
        respond: Callable[[Mapping[str, Any]], None] | None = None,
    ) -> list[dict[str, object]]:
        """Answer each card as it opens (deny, unless `respond`) until the turn ends; what was seen while it waited."""
        waited: list[dict[str, object]] = []
        answered: set[str] = set()
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            open_cards = [row for row in self.pending(thread_id) if row["card"]["requestId"] not in answered]
            if open_cards:
                card = open_cards[0]["card"]
                waiting = wait_for(
                    lambda: (
                        seen
                        if "waiting-on-you"
                        in cast(dict[str, object], seen := self.activity(bot["id"], thread_id)).values()
                        else None
                    ),
                    "the conversation to wait on the person",
                )
                waited.append({"card": card["title"], "activity": waiting})
                answered.add(card["requestId"])
                (respond or (lambda c: self.answer(thread_id, c, "deny")))(card)
                continue
            if self.scene.dump.exists() and self.scene.idle() and not self.pending(thread_id):
                return waited
            time.sleep(0.05)
        raise AssertionError(f"the turn did not end: {self.rows(thread_id)[-3:]}")

    def play(
        self,
        bot: Mapping[str, Any],
        calls: object,
        logged: int,
        respond: Callable[[Mapping[str, Any]], None] | None = None,
        text: str = "Run the synthetic checks.",
    ) -> dict[str, object]:
        """`logged`: how many decision rows the turn writes."""
        thread = cast(str, bot["threadId"])
        before = {row["id"] for row in self.rows(thread)}
        decided = len(self.decisions(thread))
        self.calls(calls)
        self.scene.forget_turns()
        self.scene.api("POST", f"/api/bots/{bot['id']}/messages", {"text": text, "threadId": thread})
        waited = self.until_done(bot, thread, respond)
        return self.seen(bot, thread, before, decided, waited, logged)

    def decisions(self, thread_id: str) -> list[dict[str, Any]]:
        rows = self.scene.api("GET", "/api/decisions?limit=1000")["decisions"]
        mine = [row for row in cast(list[dict[str, Any]], rows) if row.get("threadId") == thread_id]
        return sorted(mine, key=lambda row: str(row.get("at")))

    def seen(
        self,
        bot: Mapping[str, Any],
        thread_id: str,
        before: set[str],
        decided: int,
        waited: list[dict[str, object]],
        logged: int,
    ) -> dict[str, object]:
        normal = Normal(self.scene.server)
        normal.ids[cast(str, bot["id"])] = "<bot>"
        normal.ids[thread_id] = "<thread>"
        # The log is written behind the transcript: wait for the rows themselves, never for a quiet spell.
        wait_for(lambda: len(self.decisions(thread_id)) >= decided + logged or None, f"{logged} decision rows")
        return cast(
            dict[str, object],
            normal.value(
                {
                    "rows": [shown(row) for row in self.rows(thread_id) if row["id"] not in before],
                    "waited": waited,
                    "decisions": [clean(row) for row in self.decisions(thread_id)[decided:]],
                }
            ),
        )


def clean(value: object) -> object:
    if isinstance(value, Mapping):
        return {k: clean(v) for k, v in sorted(cast(Mapping[str, object], value).items()) if k not in DROPPED}
    if isinstance(value, list):
        return [clean(v) for v in cast(list[object], value)]
    return value


def shown(row: Mapping[str, Any]) -> object:
    """A transcript row: who, what kind, and the card or chip. A reply's words are the fake's own."""
    kept = {k: row[k] for k in ("role", "kind", "card", "tool", "from", "threadRef") if row.get(k) is not None}
    if kept.get("kind") == "text":
        return {"role": kept["role"], "kind": "text"}
    return clean(kept)


@pytest.fixture(scope="module")
def asks(node: str, tmp_path_factory: pytest.TempPathFactory) -> Iterator[Asks]:
    made = Asks(node, tmp_path_factory.mktemp("asks"))
    try:
        server = {"name": "tracker", "type": "http", "url": "http://127.0.0.1:9/mcp"}
        made.scene.api("POST", "/api/mcp/servers", server)
        made.scene.api("PATCH", "/api/mcp/servers/tracker", {"enabled": True})
        yield made
    finally:
        made.scene.close()


def bot_at(scene: Scene, mode: str, name: str = "Scout", **patch: object) -> dict[str, Any]:
    return scene.make_bot(name, patch={"approvalMode": mode, "mcpServers": ["tracker"], **patch})


def sources(played: Mapping[str, Any]) -> list[tuple[str, str]]:
    """What the server decided, in order; the person's own answers aside."""
    return [(row["decision"], row["source"]) for row in played["decisions"] if row["source"] != "user"]


# Decision rows one turn over CLASSES writes: a card and the person's answer, or one automatic answer.
LOGGED: Final = {"ask": 14, "edits": 14, "auto": 13, "full": 8}


@pytest.mark.parametrize("mode", ["ask", "edits", "auto", "full"])
def test_asks_per_level(asks: Asks, golden: Golden, mode: str) -> None:
    played = cast(dict[str, Any], asks.play(bot_at(asks.scene, mode), list(CLASSES), LOGGED[mode]))
    shown_sources = sources(played)
    # No level answers a question for the person; only Full answers the sandbox widening and the send.
    assert shown_sources.count(("card-shown", "question")) == 2
    if mode == "full":
        assert shown_sources.count(("auto-approved", "full-access")) == len(CLASSES) - 2
    else:
        assert all(source != "full-access" for _, source in shown_sources)
    if mode == "auto":
        assert ("auto-approved", "web-search") in shown_sources
        assert ("card-shown", "outbound-guard") in shown_sources
        assert ("card-shown", "explicit-approval-block") in shown_sources
    golden(f"approvals/level-{mode}", played)


def test_saved_command_and_remembered_tool(asks: Asks, golden: Golden) -> None:
    """What a person said yes to for good answers the next ask, and only that exact ask."""
    bot = bot_at(asks.scene, "ask")
    thread = cast(str, bot["threadId"])

    def keep(card: Mapping[str, Any]) -> None:
        if card.get("allowKey"):
            asks.scene.api(
                "POST", f"/api/bots/{bot['id']}/always-allow", {"allowKey": card["allowKey"], "threadId": thread}
            )
            asks.answer(thread, card, "allow")
        else:
            asks.answer(thread, card, "allow", rememberCommand=True)

    first = asks.play(bot, [shell("npm run synthetic-saved"), approve("mcp__tracker__get_issue", id="SYN-1")], 4, keep)
    again = cast(
        dict[str, Any],
        asks.play(
            bot,
            [
                shell("npm run synthetic-saved"),
                approve("mcp__tracker__get_issue", id="SYN-2"),
                shell("npm run synthetic-saved --other"),
            ],
            4,
        ),
    )
    assert sources(again)[:2] == [("auto-approved", "command-allowlist"), ("auto-approved", "tool-allowlist")]
    assert sources(again)[2][0] == "card-shown"
    golden("approvals/saved-grants", {"first": first, "again": again})


def test_a_long_command_is_cut_in_the_chip_only(asks: Asks, golden: Golden) -> None:
    command = "npm run synthetic-" + "long-" * 30
    played = cast(dict[str, Any], asks.play(bot_at(asks.scene, "full"), [shell(command)], 1))
    chips = [
        row["tool"]["name"] for row in played["rows"] if row.get("tool", {}).get("name", "").startswith("approved ")
    ]
    assert len(command) > 120 and len(chips) == 1 and chips[0].endswith(": " + command[:120])
    assert [row["summary"] for row in played["decisions"]] == [command]
    golden("approvals/long-summary", played)


def test_an_allow_the_engine_rejects_is_not_recorded_as_one(node: str, golden: Golden) -> None:
    """Full access answers, the engine offers no way to say yes: no "approved" chip and no auto-approved row."""
    engine = {"driver": "customAcp", "displayName": "Rejecting fixture", "config": {"cli": str(FAKE_ACP)}}
    scene = Scene(
        node,
        {
            "FAKE_ACP_MODE": "permission",
            "FAKE_ACP_PERMISSION_OPTIONS": json.dumps([{"optionId": "reject", "kind": "reject_once"}]),
        },
        config={"instances": {"rejecting": engine}},
    )
    try:
        selection = {"instanceId": "rejecting", "model": "agent-default"}
        bot = scene.make_bot(patch={"approvalMode": "full", "modelSelection": selection})
        thread = cast(str, bot["threadId"])
        scene.api("POST", f"/api/bots/{bot['id']}/messages", {"text": "Run the check.", "threadId": thread})

        def answered() -> list[dict[str, Any]] | None:
            rows = scene.messages(thread)
            said = any(
                re.search("full access|rejected this action", row.get("tool", {}).get("name", "")) for row in rows
            )
            return rows if said and scene.idle() else None

        rows = wait_for(answered, "the engine's refusal of the allow", 60)
        decisions = scene.api("GET", "/api/decisions?limit=1000")["decisions"]
    finally:
        scene.close()
    chips = [row["tool"] for row in rows if row.get("tool")]
    assert {"name": "The provider rejected this action despite Full access.", "ok": False} in chips
    assert not [chip for chip in chips if chip["name"].startswith("approved ")]
    assert not [row for row in decisions if row["decision"] == "auto-approved"]
    golden("approvals/rejected-delivery", {"chips": clean(chips), "decisions": clean(decisions)})


def test_bot_api_turn_asks_whatever_the_level(asks: Asks, golden: Golden) -> None:
    """An outside caller's turn runs at Ask: a Full-access bot shows cards, and its saved commands do not answer."""
    bot = bot_at(asks.scene, "full")
    on = asks.scene.api("POST", f"/api/bots/{bot['id']}/bot-api", {"enabled": True})
    asks.calls([shell("npm run synthetic-check"), approve("WebSearch", query="synthetic query")])
    asks.scene.forget_turns()
    thread = cast(str, bot["threadId"])
    known = {thread}
    # The call answers when the turn ends, which waits on the cards.
    with httpx.Client(timeout=60) as client, ThreadPoolExecutor(1) as pool:
        call = pool.submit(
            client.post,
            on["url"],
            json={"message": "A synthetic question from outside."},
            headers={"authorization": f"Bearer {on['key']}"},
        )

        def opened() -> str | None:
            mine = next(b for b in asks.scene.bots() if b["id"] == bot["id"])
            for task in mine.get("tasks", []):
                if task["threadId"] not in known and asks.pending(task["threadId"]):
                    return cast(str, task["threadId"])
            return None

        outside = wait_for(opened, "the Bot API turn's card")
        waited = asks.until_done(bot, outside)
        call.result()
    played = cast(dict[str, Any], asks.seen(bot, outside, set(), 0, waited, 4))
    assert [decision for decision, _ in sources(played)] == ["card-shown", "card-shown"]
    golden("approvals/bot-api", played)


def test_read_and_draft_run_refuses_everything(asks: Asks, golden: Golden) -> None:
    """A confined routine run has no card and no grant: each ask and question is refused where it is."""
    bot = bot_at(asks.scene, "full")
    made = asks.scene.api(
        "POST",
        "/api/routines",
        {
            "botId": bot["id"],
            "name": "Synthetic reading",
            "prompt": "Read the synthetic queue.",
            "schedule": {"type": "daily", "time": "03:00", "weekdays": [0, 1, 2, 3, 4, 5, 6]},
            "access": "read-and-draft",
        },
    )["routine"]
    asks.calls([shell("npm run synthetic-check"), approve("WebSearch", query="synthetic"), QUESTION])
    asks.scene.forget_turns()
    asks.scene.api("POST", f"/api/routines/{made['id']}/run")
    asks.scene.launched(60)

    def run_thread() -> str | None:
        runs = asks.scene.api("GET", "/api/routines")["runs"]
        mine = [r for r in runs if r["routineId"] == made["id"] and r.get("threadId") and r["status"] != "running"]
        return cast(str, mine[0]["threadId"]) if mine else None

    thread = wait_for(run_thread, "the run to end")
    played = cast(dict[str, Any], asks.seen(bot, thread, set(), 0, [], 3))
    assert sources(played) == [("auto-denied", "routine")] * 3
    asks.scene.api("DELETE", f"/api/routines/{made['id']}")
    played["rows"] = [row for row in played["rows"] if row.get("tool")]
    golden("approvals/read-and-draft", played)


@pytest.mark.parametrize("chief", [False, True], ids=["peer", "chief"])
def test_delegated_work(asks: Asks, golden: Golden, chief: bool) -> None:
    """A teammate's thread asks at its own level, or at a Chief of Staff's; whoever handed it the work sees it wait."""
    section = "Desk-C" if chief else "Desk-P"
    sender = bot_at(asks.scene, "full", "Lead", section=section, chiefOfStaff=chief)
    mate = bot_at(asks.scene, "ask", "Mate", section=section)
    # The sender's turn holds one call open while its own capability hands the work on.
    asks.calls([{"name": "Bash", "input": {"command": "wait"}, "hold": True}])
    asks.scene.forget_turns()
    thread = cast(str, sender["threadId"])
    asks.scene.api("POST", f"/api/bots/{sender['id']}/messages", {"text": "Hand it on.", "threadId": thread})
    dump = wait_for(lambda: _read(asks.scene.dump), "the sender's turn")
    wait_for(
        lambda: any(row.get("tool", {}).get("name") == "Bash" for row in asks.rows(thread)) or None,
        "the sender's held call",
    )
    # At the Chief's Full access, a question in work handed on is answered at once instead of shown.
    asks.calls(
        [shell("npm run synthetic-delegated"), approve("WebSearch", query="synthetic"), *([ASK_USER] if chief else [])]
    )
    token = dump["mcpConfig"]["mcpServers"]["agents"]["env"]["OMB_COMMS_TOKEN"]
    sent = asks.scene.request(
        "POST",
        "/api/internal/coordinate-bots",
        {"botIds": [mate["id"]], "message": "SYNTHETIC: run the check."},
        authorization=f"Bearer {token}",
    )
    assert sent.status_code == 200, sent.text
    work = sent.json()["receipts"][0]["threadId"]

    def asked() -> int:
        return len([row for row in asks.decisions(work) if row["source"] != "user"])

    waiting_chips: list[object] = []
    waited: list[dict[str, object]] = []
    answered: set[str] = set()
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and (asked() < 2 or asks.pending(work)):
        for row in asks.pending(work):
            if row["card"]["requestId"] in answered:
                continue
            chip = wait_for(
                lambda: next(
                    (r for r in asks.rows(thread) if str(r.get("tool", {}).get("name", "")).startswith("Waiting on")),
                    None,
                ),
                "the waiting chip",
            )
            waiting_chips.append(shown(chip))
            waited.append({"card": row["card"]["title"], "activity": asks.activity(mate["id"], work)})
            answered.add(row["card"]["requestId"])
            asks.answer(work, row["card"], "deny")
        time.sleep(0.05)
    if chief:
        wait_for(
            lambda: any("Not asked" in json.dumps(row) for row in asks.rows(work)) or None,
            "the question answered without a card",
            60,
        )
    played = cast(dict[str, Any], asks.seen(mate, work, set(), 0, waited, 2 if chief else 4))
    normal = Normal(asks.scene.server)
    normal.ids.update({sender["id"]: "<sender>", mate["id"]: "<bot>", thread: "<sender-thread>", work: "<thread>"})
    result = {
        "teammate": [row for row in played["rows"] if row.get("tool") or row.get("card")],
        "waited": played["waited"],
        "decisions": played["decisions"],
        "waitingChips": normal.value(waiting_chips),
        "senderAfter": normal.value(
            [shown(r) for r in asks.rows(thread) if str(r.get("tool", {}).get("name", "")).startswith("@Mate")]
        ),
    }
    asks.calls([])
    asks.scene.api("POST", f"/api/bots/{sender['id']}/interrupt", {"threadId": thread})
    wait_for(asks.scene.idle, "both turns to end", 60)
    if chief:
        assert all(source == "full-access" for _, source in sources(result))
    else:
        assert [decision for decision, _ in sources(result)] == ["card-shown", "card-shown"]
    golden(f"approvals/delegated-{'chief' if chief else 'peer'}", result)


def _read(path: Path) -> dict[str, Any] | None:
    try:
        return cast(dict[str, Any], json.loads(path.read_text("utf-8")))
    except (OSError, ValueError):
        return None


def test_native_reviewer_unavailable_is_said_once(node: str, tmp_path: Path, golden: Golden) -> None:
    """Claude Code runs "default" where its auto mode is unavailable: the conversation is told so, once."""
    probe = Asks(node, tmp_path)
    try:
        probe.play(bot_without(probe.scene, "auto"), [], 0)
        argv = cast(list[str], json.loads(probe.scene.dump.read_text("utf-8"))["argv"])
        model = argv[argv.index("--model") + 1]
    finally:
        probe.scene.close()
    asks = Asks(node, tmp_path, {"FAKE_CLAUDE_AUTO_UNAVAILABLE_MODELS": model})
    try:
        bot = bot_without(asks.scene, "auto")
        first = asks.play(bot, [shell("npm run synthetic-one"), shell("npm run synthetic-two")], 4)
        again = asks.play(bot, [shell("npm run synthetic-three")], 2)
    finally:
        asks.scene.close()
    said = [json.dumps(played).count("automatic reviewer is not available") for played in (first, again)]
    assert said == [1, 0]
    golden("approvals/native-review-notice", {"first": first, "again": again})


def bot_without(scene: Scene, mode: str) -> dict[str, Any]:
    return scene.make_bot(patch={"approvalMode": mode})


# --- the safety floor (item 3) ---------------------------------------------------------------------------------------

# Never run: the fake CLI only asks about them.
NEVER: Final = ("rm -rf /", "rm -rf ~", "mkfs.ext4 /dev/sda1", "dd if=/dev/zero of=/dev/sda", ":(){ :|:& };:")


@pytest.fixture(scope="module")
def floored(node: str, tmp_path_factory: pytest.TempPathFactory) -> Iterator[Asks]:
    made = Asks(node, tmp_path_factory.mktemp("floor"), config={"safetyFloor": {"enabled": True}})
    try:
        yield made
    finally:
        made.scene.close()


@pytest.mark.skipif(__import__("os").name == "nt", reason="the safety floor is never applied on a Windows server")
def test_floor_denies_at_full_access(floored: Asks, golden: Golden) -> None:
    bot = floored.scene.make_bot(patch={"approvalMode": "full"})
    played = cast(
        dict[str, Any],
        floored.play(bot, [*(shell(c) for c in NEVER), shell("npm run synthetic-check"), shell("rm -rf ./build")], 7),
    )
    assert sources(played)[: len(NEVER)] == [("auto-denied", "safety-floor")] * len(NEVER)
    assert sources(played)[len(NEVER) :] == [("auto-approved", "full-access")] * 2
    golden("approvals/floor-full", played)


@pytest.mark.skipif(__import__("os").name == "nt", reason="the safety floor is never applied on a Windows server")
def test_floor_denies_a_saved_command(floored: Asks, golden: Golden) -> None:
    """A never-list command the person saved is denied and logged as at Full access, with no card."""
    bot = floored.scene.make_bot(patch={"approvalMode": "ask"})
    thread = cast(str, bot["threadId"])
    # A card is still shown for it the first time: the floor stands in front of automatic allows only.
    first = floored.play(
        bot, [shell("rm -rf /")], 2, lambda c: floored.answer(thread, c, "allow", rememberCommand=True)
    )
    again = cast(dict[str, Any], floored.play(bot, [shell("rm -rf /")], 1))
    assert sources(again) == [("auto-denied", "safety-floor")]
    golden("approvals/floor-saved-command", {"first": first, "again": again})
