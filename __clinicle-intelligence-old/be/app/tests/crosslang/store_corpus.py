"""Seeded, made-up writes and queries for the messages.db parity tests (Slice 9a, T3 and T4): transcripts and memory
notes in English, Arabic (with its marks), Chinese, Japanese, Korean and accented Latin, and the queries asked of them."""

from __future__ import annotations

import random
from typing import Any

BASE_AT = 1_767_600_000_000

WORDS = [
    # English
    "ward", "round", "notes", "dose", "patient", "follow-up", "pharmacy", "results", "referral", "c++", "-10", "10", "AND", "NOT", "OR",
    "NEAR", "the", "wards", "class", "glass",
    # Accented Latin, composed and decomposed, and letters whose case does not round-trip
    "café", "cafe\u0301", "naïve", "Zoë", "İstanbul", "istanbul", "STRASSE", "straße", "ΣΟΦΟΣ", "ﬁle", "Ångström",
    # Arabic, bare and with marks, with its own digits
    "مريض", "مَرِيض", "الجرعة", "الجُرْعَة", "موعد", "أدوية", "ادوية", "الصيدلية", "١٢٣", "ـــ",
    # Chinese, Japanese, Korean
    "病房", "查房记录", "药量", "猫的粮", "確認", "薬の量を確認", "えーーー", "ｶﾀｶﾅ", "コーヒー", "한국어", "병동",
    # What a query or a LIKE pattern treats specially
    '"quoted"', "100%", "under_score", "back\\slash", "star*", "col:on", "(paren)", "🚑", "👩\u200d⚕\ufe0f", "don't",
]  # fmt: skip

SEPARATORS = [" ", " ", " ", " ", "", ", ", ". ", "\n", "\t", "\u00a0", "\u3000", "、", "。", "-", "/", "\u200b", "\u2028"]  # fmt: skip

#: Strings that stored bytes must carry unchanged through JSON.stringify and SQLite's JSON functions.
AWKWARD = [
    "", "a\u0000b", "\u001f\u007f", "\u2028\u2029", '\\"', "\\u0041", "</script>", "é\u0301", "\U0001f691", "\ud800", "x\udfff",
    "'; DROP TABLE messages; --", "$.parentId", "$[#]", "[1,2]", '{"a":1}', "null", "123", " " * 3, "ß" * 40,
]  # fmt: skip

NUMBERS: list[object] = [
    0,
    1,
    -1,
    5,
    0.1,
    -0.0,
    1.5e21,
    1e-7,
    1e300,
    9007199254740993,
    2**63,
    123456789.123,
    100.0,
    True,
    False,
    None,
]

PEOPLE = [f"p_{letter * 22}" for letter in "abc"] + [
    "reader",
    'quo"ted',
    "\U0001f691 reader",
    "مريض",
    "a'b",
    "7",
    "null",
    "",
]


def text(random_: random.Random, most: int = 14) -> str:
    parts: list[str] = []
    for _ in range(random_.randint(1, most)):
        word = random_.choice(WORDS)
        if random_.random() < 0.15:
            word = word.upper() if random_.random() < 0.5 else word.capitalize()
        parts += [word, random_.choice(SEPARATORS)]
    return "".join(parts)


def _extra(random_: random.Random, depth: int = 0) -> Any:
    kind = random_.randrange(6 if depth < 2 else 4)
    if kind == 0:
        return random_.choice(AWKWARD)
    if kind == 1:
        return random_.choice(NUMBERS)
    if kind in (2, 3):
        return text(random_, 3)
    if kind == 4:
        return [_extra(random_, depth + 1) for _ in range(random_.randrange(3))]
    keys = ["b", "a", "10", "2", "parentId", "é", "__proto__", "x.y", 'q"k', ""]
    return {random_.choice(keys): _extra(random_, depth + 1) for _ in range(random_.randrange(4))}


def message(random_: random.Random, thread: str, number: int) -> dict[str, Any]:
    kind = random_.choices(["text", "activity", "digest", "options"], [10, 2, 2, 1])[0]
    row: dict[str, Any] = {
        "id": f"{thread}-m{number}",
        # Few distinct times, so ties in a time order are common.
        "at": BASE_AT + random_.randrange(40) * 1_000,
        "role": random_.choice(["user", "bot"]),
        "kind": kind,
        "parentId": f"{thread}-m{number - 1}" if number else None,
    }
    if kind in ("text", "digest"):
        row["text"] = text(random_) if random_.random() > 0.05 else random_.choice(AWKWARD)
    if kind == "activity":
        row["tool"] = {
            "name": random_.choice(["Read", "ward_notes", "GOOGLE_MULTI_EXECUTE", text(random_, 2)]),
            "ok": random_.random() < 0.5,
        }
    if random_.random() < 0.2:
        row["from"] = {"botId": "b-1", "name": text(random_, 2)}
    if random_.random() < 0.1:
        row["peerAsk"] = {"name": text(random_, 2)}
    if random_.random() < 0.35:
        row["extra"] = _extra(random_)
    return row


def corpus(seed: int) -> dict[str, Any]:
    """The writes, in order, as `store_driver.ts` makes them, and the queries."""
    random_ = random.Random(seed)
    threads = [f"t{index}" for index in range(8)]
    counts = dict.fromkeys(threads, 0)
    ids: list[tuple[str, str]] = []
    ops: list[dict[str, Any]] = []
    notifications = 0

    def say(thread: str) -> dict[str, Any]:
        row = message(random_, thread, counts[thread])
        counts[thread] += 1
        ids.append((thread, row["id"]))
        return row

    for _ in range(420):
        thread = random_.choice(threads[:7])
        roll = random_.random()
        if roll < 0.6 or not ids:
            ops.append({"op": "append", "thread": thread, "message": say(thread)})
        elif roll < 0.68:
            thread, ident = random_.choice(ids)
            changed = {**message(random_, thread, 1), "id": ident}
            ops.append({"op": "update", "thread": thread, "message": changed})
        elif roll < 0.75:
            thread, _ident = random_.choice(ids)
            mine = [ident for owner, ident in ids if owner == thread]
            rows = [
                {"id": ident, "parentId": random_.choice([None, *mine[:3], random_.choice(AWKWARD)])}
                for ident in random_.sample(mine, min(3, len(mine)))
            ]
            ops.append({"op": "relink", "thread": thread, "rows": rows, "leaf": random_.choice([None, mine[-1]])})
        elif roll < 0.80:
            notifications += 1
            ops.append(
                {
                    "op": "notify",
                    "id": f"n{notifications}",
                    "at": BASE_AT + random_.randrange(20),
                    "thread": thread,
                    "body": text(random_),
                }
            )
        elif roll < 0.86:
            chosen = [f"n{random_.randint(1, max(1, notifications))}" for _ in range(random_.randrange(4))]
            ops.append({"op": "read", "ids": chosen, "reader": random_.choice([None, *PEOPLE])})
        elif roll < 0.89:
            ops.append({"op": "forgetReader", "reader": random_.choice(PEOPLE)})
        elif roll < 0.95:
            path = random_.choice(
                [
                    "MEMORY.md",
                    "memory/archive.md",
                    "memory/log/2026-01-05.md",
                    "memory/topics/ward.md",
                    "memory/topics/dose.md",
                ]
            )
            ops.append(
                {
                    "op": "memory",
                    "bot": random_.choice(["b-1", "b-2"]),
                    "path": path,
                    "text": text(random_, 80),
                    "mtimeMs": BASE_AT + random_.randrange(5) + 0.75,
                    "bytes": 100,
                }
            )
        elif roll < 0.97:
            ops.append({"op": "forgetMemory", "bot": random_.choice(["b-1", "b-2"]), "path": "memory/topics/dose.md"})
        elif roll < 0.98:
            # A thread's rows and index entries go; later rows reuse nothing of theirs.
            gone = random_.choice(threads[:7])
            ops.append({"op": "deleteThreads", "threads": [gone]})
            ids = [(owner, ident) for owner, ident in ids if owner != gone]
        else:
            ops.append({"op": "person", "thread": thread, "person": random_.choice(PEOPLE[:3])})
    ops.append({"op": "append", "thread": "t7", "message": say("t7")})

    def query() -> str:
        roll = random_.random()
        if roll < 0.45:
            return random_.choice(WORDS)
        if roll < 0.6:
            word = random_.choice(WORDS)
            start = random_.randrange(len(word))
            return word[start : start + random_.randint(1, 4)]
        if roll < 0.7:
            return random_.choice(WORDS).upper()
        if roll < 0.92:
            return " ".join(random_.choice(WORDS) for _ in range(random_.randint(2, 5)))
        return random_.choice(
            [
                "",
                "   ",
                "%",
                "_",
                "\\",
                '"',
                "''",
                "*",
                "what is the dose",
                "please remind me about the ward",
                "药 量",
                "a\u0000b",
            ]
        )

    queries: list[dict[str, Any]] = []
    for _ in range(90):
        queries.append(
            {
                "fn": "search",
                "q": query(),
                "limit": random_.choice([5, 40]),
                "thread": random_.choice([None, None, "t1"]),
            }
        )
        queries.append(
            {
                "fn": "search",
                "q": query(),
                "limit": 40,
                "scope": {"person": random_.choice(PEOPLE[:3]), "threads": random_.sample(threads, 2)},
            }
        )
        window = random_.choice([None, {"since": BASE_AT + 10_000}, {"since": BASE_AT, "until": BASE_AT + 20_000}])
        queries.append(
            {
                "fn": "recall",
                "q": query(),
                "threads": random_.sample(threads, random_.randint(1, 8)),
                "limit": 12,
                "range": window,
                "mode": random_.choice(["all", "any"]),
            }
        )
        queries.append(
            {
                "fn": "memory",
                "q": query(),
                "bot": random_.choice(["b-1", "b-2"]),
                "limit": 12,
                "mode": random_.choice(["all", "any"]),
            }
        )
    return {"ops": ops, "queries": queries}
