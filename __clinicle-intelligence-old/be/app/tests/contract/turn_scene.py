"""A launched Node server driven turn by turn, for the Slice 10a goldens (test_turn_prompt_golden.py and
test_approval_contract.py): synthetic bots, the fake Claude CLI, and what that CLI was handed.

Everything a golden keeps is normalised: the run's data folder, the checkout, its ports, random ids (numbered by first
appearance within one capture) and clock lines. Synthetic data only, loopback only.
"""

from __future__ import annotations

import json
import re
import time
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, Final, cast

import httpx

from .launcher import REPO, TsServer, launch, relaunch

# A Claude Code new enough for guest turns (the Bot API refuses an older one).
FAKE_VERSION: Final = "2.1.284"
UUID: Final = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
# The clock a turn's message opens with (server/turn-clock.ts), and dates the prompt carries.
CLOCK: Final = re.compile(r"(?<=Current time when this message was sent: )[^\n]+")
WEEKDAY_DATE: Final = re.compile(
    r"(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day,? \d{1,2} \w+ \d{4}(?:,? (?:at )?\d{1,2}:\d{2}(?: ?[AP]M)?)?"
)
ISO: Final = re.compile(r"\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?")
RUN_STAMP: Final = re.compile(r"\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, \d{1,2}:\d{2}\s?[AP]M\b")
# A "Recent work" row's local time, which reads "today" or "yesterday" around midnight.
RECENT: Final = re.compile(r"\b(?:today|yesterday) \d{1,2}:\d{2}\b")
PHONE_SKILL: Final = re.compile(r'<openmaus-skill id="phone-harness"')
NO_NETWORK: Final = (
    "data:text/javascript,"
    "const real = globalThis.fetch; globalThis.fetch = async (input, init) => { const url = typeof input === 'string' "
    "|| input instanceof URL ? String(input) : input.url; return /^http:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\])"
    "[:/]/.test(url) ? real(input, init) : new Response('offline fixture', { status: 503 }); };"
)


def wait_for[T](what: Callable[[], T | None], described: str, timeout: float = 30, step: float = 0.05) -> T:
    deadline = time.monotonic() + timeout
    while True:
        value = what()
        if value:
            return value
        if time.monotonic() > deadline:
            raise AssertionError(f"timed out waiting for {described}")
        time.sleep(step)


class Normal:
    """One capture's normaliser: the same id is the same placeholder throughout it."""

    def __init__(self, server: TsServer) -> None:
        self.server = server
        self.ids: dict[str, str] = {}

    def text(self, value: str) -> str:
        data = str(self.server.data_dir)
        for path in (str(self.server.data_dir.resolve()), data):
            value = value.replace(path, "<data>")
        value = value.replace(str(REPO), "<repo>")
        port = int(self.server.url.rsplit(":", 1)[1])
        value = value.replace(f":{port + 1}", ":<webhook-port>").replace(f":{port}", ":<port>")
        value = UUID.sub(lambda found: self.ids.setdefault(found.group(), f"<id:{len(self.ids) + 1}>"), value)
        value = CLOCK.sub("<clock>", value)
        value = WEEKDAY_DATE.sub("<date>", value)
        value = RUN_STAMP.sub("<stamp>", value)
        value = RECENT.sub("<recent>", value)
        return ISO.sub("<iso>", value)

    def value(self, value: object) -> object:
        if isinstance(value, str):
            return self.text(value)
        if isinstance(value, Mapping):
            return {self.text(k): self.value(v) for k, v in cast(Mapping[str, object], value).items()}
        if isinstance(value, list):
            return [self.value(v) for v in cast(list[object], value)]
        return value


class Scene:
    def __init__(
        self,
        node: str,
        env: Mapping[str, str] | None = None,
        config: Mapping[str, object] | None = None,
        files: Mapping[str, object] | None = None,
    ):
        """`files`: JSON files, by their path in the data folder, written before the server starts."""
        self.node = node

        def seed(data_dir: Path) -> None:
            path = data_dir / "config.json"
            saved = json.loads(path.read_text("utf-8"))
            for key, value in (config or {}).items():
                if key == "features":
                    saved["features"].update(cast(dict[str, object], value))
                else:
                    saved[key] = value
            path.write_text(json.dumps(saved, indent=2), "utf-8")
            for name, content in (files or {}).items():
                (data_dir / name).parent.mkdir(parents=True, exist_ok=True)
                (data_dir / name).write_text(json.dumps(content), "utf-8")

        self.env = {
            "FAKE_CLAUDE_VERSION": FAKE_VERSION,
            # The server's one-shot calls (titles, upkeep) must never overwrite a turn's capture.
            "FAKE_CLAUDE_TEXT_DUMP": "/dev/null",
            # Nothing but loopback, whatever a feature would reach for.
            "NODE_OPTIONS": f"--import={NO_NETWORK.replace(' ', '%20')}",
            "OMB_KEEP_BOT_NOTES": "",
            # Dates in a prompt follow the locale the server inherits: one locale on every machine.
            "LANG": "en_US.UTF-8",
            "LC_ALL": "en_US.UTF-8",
            **(env or {}),
        }
        self.server = launch(node, self.env, seed=seed)

    def close(self) -> None:
        self.server.stop()
        self.server.remove()

    def restart(self, change: Callable[[Path], None] | None = None) -> None:
        self.server.stop()
        if change is not None:
            change(self.server.data_dir)
        self.server = relaunch(self.server, self.node)

    @property
    def dump(self) -> Path:
        return self.server.data_dir / "fake-claude-dump.json"

    def request(self, method: str, path: str, body: object = None, **headers: str) -> httpx.Response:
        with self.server.client() as client:
            return client.request(method, path, json=body, headers={"origin": self.server.url, **headers})

    def api(self, method: str, path: str, body: object = None) -> Any:
        response = self.request(method, path, body)
        assert response.status_code < 300, f"{method} {path}: {response.status_code} {response.text[:400]}"
        return response.json()

    def bots(self) -> list[dict[str, Any]]:
        return cast(list[dict[str, Any]], self.api("GET", "/api/bots")["bots"])

    def make_bot(
        self,
        name: str = "Scout",
        profile: Mapping[str, object] | None = None,
        patch: Mapping[str, object] | None = None,
    ) -> dict[str, Any]:
        made = cast(dict[str, Any], self.api("POST", "/api/bots", {"name": name})["bot"])
        if profile:
            self.api("PATCH", f"/api/bots/{made['id']}/profile", dict(profile))
        # The built-in browser mounts only where its engine is installed, which differs by machine: off for every turn.
        self.api("PATCH", f"/api/bots/{made['id']}", {"browser": False, **(patch or {})})
        return made

    def messages(self, thread_id: str) -> list[dict[str, Any]]:
        return cast(list[dict[str, Any]], self.api("GET", f"/api/threads/{thread_id}/messages")["messages"])

    def idle(self) -> bool:
        return not any(bot.get("busy") or any(task.get("busy") for task in bot.get("tasks", [])) for bot in self.bots())

    def forget_turns(self) -> None:
        self.dump.unlink(missing_ok=True)

    def launched(self, timeout: float = 30) -> dict[str, Any]:
        """What the fake CLI was handed for the next turn, once that turn has ended."""

        def read() -> dict[str, Any] | None:
            try:
                return cast(dict[str, Any], json.loads(self.dump.read_text("utf-8")))
            except (OSError, ValueError):
                return None

        seen = wait_for(read, "the turn's launch", timeout)
        wait_for(self.idle, "the turn to end", timeout)
        return seen

    def say(self, bot: Mapping[str, Any], text: str, **extra: object) -> dict[str, Any]:
        self.forget_turns()
        self.api("POST", f"/api/bots/{bot['id']}/messages", {"text": text, "threadId": bot["threadId"], **extra})
        return self.launched()

    def delete_bots(self, keep: set[str]) -> None:
        wait_for(self.idle, "every turn to end")
        for bot in self.bots():
            if bot["id"] not in keep:
                self.api("DELETE", f"/api/bots/{bot['id']}")


def first_text(prompt: Mapping[str, Any]) -> str:
    content = prompt["message"]["content"]
    if isinstance(content, str):
        return content
    return "\n".join(block.get("text", f"<{block['type']}>") for block in cast(list[dict[str, str]], content))


NOTE: Final = re.compile(r"^<system-reminder>\n[\s\S]*?\n</system-reminder>(?:\n\n)?")


def capture(scene: Scene, seen: Mapping[str, Any], normal: Normal, *, phone_asked: bool = False) -> dict[str, object]:
    """The launched system prompt (the stable half), the first message's volatile note and words, the MCP servers."""
    message = first_text(cast(Mapping[str, Any], seen["prompt"]))
    note = NOTE.match(message)
    words = message[note.end() :] if note else message
    volatile = note.group() if note else ""
    if not phone_asked:
        assert not PHONE_SKILL.search(volatile), "the Phone Harness skill joined a turn that did not ask for it"
    return {
        "system": normal.text(cast(str, seen.get("systemPromptFile") or "")),
        "volatileNote": normal.text(volatile),
        "message": normal.text(words),
        "mcpServers": sorted(cast(dict[str, object], (seen.get("mcpConfig") or {}).get("mcpServers", {}))),
    }
