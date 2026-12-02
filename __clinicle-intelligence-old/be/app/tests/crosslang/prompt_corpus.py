"""The seeded cases prompt_driver.ts runs: inputs to every pure prompt producer, to the one assembler, and sequences of
turns over the prompt-split receipts. A port gives each the same input. Synthetic text only."""

from __future__ import annotations

import json
import random
from typing import Any, Final

# The section ids buildSystemPrompt is handed (server/index.ts, in its order), the assembler's own aside.
PART_IDS: Final = (
    "user-profile", "people", "long-waits", "setup", "files", "shell", "computer", "team-computer", "plan",
    "cloud-home", "composio", "mcp", "to-connect", "browser", "data", "platform", "data-room", "knowledge-base",
    "email", "meetings", "coordination", "assignment", "outstanding", "teammate-questions", "credential",
    "just-do-it", "recall", "routine", "active-routines", "routine-execution", "profile", "learn", "section-context",
    "team-memory", "availability", "recent", "memory", "skills", "skill-instructions", "playbooks", "webhook",
    "automation-reply", "mentions", "device-place",
)  # fmt: skip
PIECES: Final = (
    "plain words ", "line\nbreak ", "\ttab ", 'quote " and \\ slash ', "ملاحظة عربية ", "résumé ", "é ",
    "emoji \U0001f600 ", "</system-reminder> ", "<tag> ", "\u2028", "\u202e", "\x00", "  ", "- item\n", "{json: 1} ",
)  # fmt: skip


def text(rng: random.Random, most: int = 6) -> str:
    return "".join(rng.choice(PIECES) for _ in range(rng.randrange(most + 1)))


def maybe[T](rng: random.Random, value: T) -> T | None:
    return value if rng.random() < 0.6 else None


def optional(**fields: object) -> dict[str, object]:
    """An object without the keys that are absent, as JSON would carry it."""
    return {key: value for key, value in fields.items() if value is not None}


def assembled(rng: random.Random) -> list[object]:
    ids = rng.sample(PART_IDS, rng.randrange(len(PART_IDS) + 1))
    parts = [{"id": i, "label": i.title(), "text": "" if rng.random() < 0.2 else text(rng)} for i in ids]
    opts = optional(replyStyle=maybe(rng, rng.choice(["conversational", "default"])), rules=maybe(rng, text(rng)))
    return [text(rng), text(rng), parts, rng.random() < 0.3, opts]


def heavy(rng: random.Random) -> list[object]:
    """Around the two thresholds: memory a third of 24,000 bytes, the person-written sections 24,000 together."""
    memory = rng.choice([0, 7_999, 8_000, 8_001, 12_000, 24_000])
    rest = rng.choice([23_999, 24_000, 24_001]) - memory
    ids = ["every-bot-rules", "soul", "user-profile", "section-context", "team-memory", "recent"]
    where = rng.choice(ids)
    sections = [{"id": "memory", "label": "m", "text": "", "bytes": memory}]
    sections.append({"id": where, "label": "w", "text": "", "bytes": max(rest, 0)})
    return [sections]


def lent_computer(rng: random.Random) -> dict[str, object]:
    return optional(
        name=rng.choice(["Studio", "Front desk PC", "a" * 90, "name\u202ewith\x07controls"]),
        platform=rng.choice(["darwin", "win32", "linux", "none"]).replace("none", "linux"),
        online=maybe(rng, rng.random() < 0.5),
        lent=maybe(rng, rng.random() < 0.5),
        lastSeenAt=maybe(rng, 1_700_000_000_000 + rng.randrange(10**9)),
    )


def producers(rng: random.Random) -> list[tuple[str, list[object]]]:
    names = ["gmail", "googlecalendar", "slack", "notion", "google_drive", "a-b_c"]
    kinds = ["vm", "box", "vps", "local", None]
    computer_kinds = ["vm-private", "vm-shared", "box", "vps", "local", None]
    logins = [
        {"site": f"site{n}.example", "hosts": [f"login{n}.example", "alt.example"], "exactHost": rng.random() < 0.4,
         "username": rng.choice(["", "ada@example.test"])}
        for n in range(rng.choice([0, 1, 3, 41]))
    ]  # fmt: skip
    secrets = [
        optional(name=rng.choice(["API key", "api  KEY", "  ", "x" * 90, "مفتاح", f"k{n}"]), refOnly=maybe(rng, True))
        for n in range(rng.choice([0, 2, 5, 60]))
    ]
    grants = rng.choice([None, {}, {s: {"tools": "*"} for s in rng.sample(names, rng.randrange(1, 4))}])
    off = [
        optional(name=f"srv{n}", error=text(rng, 2), key=maybe(rng, rng.random() < 0.5))
        for n in range(rng.randrange(3))
    ]
    team = [
        optional(id=f"bot-{n}", name=f"Mate {n}", title=maybe(rng, text(rng, 2)), busy=maybe(rng, rng.random() < 0.5),
                 hidden=maybe(rng, rng.random() < 0.2), section=maybe(rng, "Desk"))
        for n in range(rng.randrange(5))
    ]  # fmt: skip
    synced = [
        {"computerName": "Studio\x07", "pcPath": f"/synthetic/{n}/" + "p" * rng.choice([1, 400]),
         "cloudPath": f"/cloud/{n}"}
        for n in range(rng.choice([0, 1, 22]))
    ]  # fmt: skip
    profile = optional(aboutMe=maybe(rng, text(rng)), person=maybe(rng, rng.choice(["Ada", "  ", 'A"da'])))
    bot = optional(
        name=rng.choice(["Scout", "سكاوت"]),
        title=maybe(rng, text(rng, 2)),
        description=maybe(rng, text(rng, 2)),
        defaultBot=maybe(rng, {}),
    )
    return [
        ("userProfileSystemPrompt", [maybe(rng, profile)]),
        ("everyBotRulesPrompt", [maybe(rng, text(rng))]),
        ("replyStylePrompt", [maybe(rng, rng.choice(["conversational", "default"]))]),
        ("botPersona", [bot]),
        ("teamAvailabilityPart", [team]),
        ("resolveComputerPromptKind", [{"kind": rng.choice(kinds), "vmPrivate": rng.random() < 0.5}]),
        ("computerPrompt", [rng.choice(computer_kinds)]),
        ("longCommandsPrompt", [rng.choice(computer_kinds)]),
        ("savedLoginsPrompt", [logins]),
        ("savedSecretsPrompt", [secrets]),
        ("cloudHomePrompt", [rng.random() < 0.5, synced, [lent_computer(rng) for _ in range(rng.randrange(3))],
                             rng.random() < 0.5]),
        ("composioSystemPrompt", [grants]),
        ("customMcpPrompt", [[f"mcp{n}" for n in range(rng.randrange(4))], off]),
        ("mentionPrompt", [[{"id": f"bot-{n}", "name": f"Mate {n}"} for n in range(rng.randrange(4))]]),
        ("volatileContextNote", [text(rng), rng.random() < 0.5]),
        ("withContextNote", [text(rng, 2), text(rng, 2)]),
        ("withVolatileNote", [text(rng), text(rng, 2), rng.random() < 0.5]),
        ("promptSplitFingerprints", [text(rng), text(rng)]),
        ("promptHalves", [optional(system=maybe(rng, text(rng)), systemStable=maybe(rng, text(rng)),
                                   systemVolatile=maybe(rng, text(rng)))]),
    ]  # fmt: skip


CONSTANTS: Final = (
    "AGENTS_TOOL_BRIDGE_PROMPT", "CONVERSATIONAL_STYLE_PROMPT", "SIGN_IN_PROMPT", "SANDBOX_DESKTOP_INPUT",
    "CLOUD_HOME_PLACE", "CLOUD_ENGINES_HERE", "COMPOSIO_PROMPT", "JUST_DO_IT_PROMPT", "CREDENTIAL_PROMPT",
    "BASH_MAX_TIMEOUT_TEXT", "THREADS_PROMPT", "WIDGET_PROMPT", "TRIGGER_PROMPT", "AUTOMATION_REPLY_PROMPT",
    "READ_ONLY_ROUTINE_EXECUTION_PROMPT", "ROUTINE_EXECUTION_PROMPT", "LEARN_PROMPT", "WEBHOOK_PROMPT",
    "BOT_API_PROMPT", "TEAM_MEMORY_PROMPT", "PROFILE_PROMPT", "VOLATILE_CONTEXT_NOTE_PREFIX",
    "VOLATILE_CONTEXT_CLEARED_NOTE",
)  # fmt: skip

# Receipts another writer left: what the reader accepts of each.
PLANTED: Final = (
    "not json", "[]", "null", '"text"', "{}", '{"stable":"a"}', '{"stable":1,"volatile":"b"}',
    '{"stable":"a","volatile":"b","extra":true}', '{"stable":"a","volatile":"b","turnsSinceFull":"2"}',
    '{"stable":"a","volatile":"b","turnsSinceFull":-1,"lastUsed":0,"peakUsed":-5}',
    '{"stable":"a","volatile":"b","turnsSinceFull":1.5,"lastUsed":10,"peakUsed":20}',
)  # fmt: skip


def session(rng: random.Random) -> dict[str, Any]:
    keys = [("pi", "thread-1"), ("muse-code", 'bot:"quoted"/محادثة')]
    stables = ["standing A", "standing B"]
    volatiles = ["", "memory one", "memory two ملاحظة"]
    steps: list[dict[str, object]] = []
    stable = rng.choice(stables)
    for turn in range(rng.randrange(3, 9)):
        scope, key = keys[0] if rng.random() < 0.8 else keys[1]
        if rng.random() < 0.15:
            stable = rng.choice(stables)
        if rng.random() < 0.08:
            steps.append({"op": "delete", "scope": scope, "key": key})
        steps.append(
            optional(
                op="split", scope=scope, key=key, stable=stable, volatile=rng.choice(volatiles),
                system=maybe(rng, f"full system {stable}"), text=rng.choice(["", f"turn {turn}"]),
                perTurn=rng.random() < 0.2, reAnchor=rng.choice([0, 0, 2]),
                usage=maybe(rng, {"lastUsed": rng.randrange(0, 5_000), "peakUsed": rng.randrange(0, 9_000)}),
            )
        )  # fmt: skip
    return {"steps": steps}


def planted_session() -> dict[str, Any]:
    steps: list[dict[str, object]] = [{"op": "plant", "scope": "pi", "key": "planted", "raw": raw} for raw in PLANTED]
    steps.append({"op": "write", "scope": "pi", "key": "written", "raw": json.dumps({"stable": "s", "volatile": "v"})})
    steps.append({"op": "delete", "scope": "pi", "key": "never written"})
    return {"steps": steps}


def corpus(seed: int) -> dict[str, Any]:
    rng = random.Random(seed)
    calls: list[tuple[str, list[object]]] = [(name, []) for name in CONSTANTS]
    calls += [("buildSystemPrompt", assembled(rng)) for _ in range(300)]
    calls += [("heavyPrompt", heavy(rng)) for _ in range(120)]
    for _ in range(60):
        calls += producers(rng)
    return {
        "calls": [{"fn": fn, "args": args} for fn, args in calls],
        "sessions": [*(session(rng) for _ in range(40)), planted_session()],
    }
