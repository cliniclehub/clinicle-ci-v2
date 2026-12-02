"""Seeded cases for test_audit_parity.py: what an audit folder holds before a writer starts, and what each writer
process does to it.

A case is a seed (files the test makes, the same in both runtimes' folders) and a script: `open` starts a writer, as
a new server process does; `write` calls it with records; `fs` changes the folder between calls, as a crash, another
process or an administrator might. Records are built as data-protection/guard.ts builds them, in its two key orders
(`guard_record`, `knowledge_refusal`; test_audit_parity.py checks both against the real guard), with every call,
reason and destination, ids holding quotes, backslashes, C0 controls, U+007F, U+2028/2029, lone surrogates, astral and
Arabic text, and long strings. One family goes past what the guard builds (booleans, -0, NaN, nested values,
array-index keys, a record holding its own `seq`) to pin JSON.stringify itself. The spec's tails (section 3, T1) are
all here: torn, CRLF, JavaScript and Python-only whitespace, a BOM, bad UTF-8, null, an array, duplicate keys, seq as a
string, a bool, -0, 1.5, -50, 2**53 and its neighbours, 1e21, 1e400; and sizes at 5,242,880 bytes and one more.

Synthetic data only, generated from a fixed seed. Every path is inside the folder the test gives.
"""

from __future__ import annotations

import os
import random
import shutil
import stat
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, cast

from clinicle_app.core.jscompat import iso_ms
from clinicle_app.dataprotection.audit import ROTATE_AT, audit_line, hash_of

LOG = "data/audit/ai-outbound.jsonl"
AUDIT = "data/audit"

Step = tuple[Any, ...]  # ("open", writer) | ("write", writer, records) | ("fs", action)


@dataclass
class Case:
    name: str
    family: str
    script: list[Step]
    seed: list[dict[str, Any]] = field(default_factory=list[dict[str, Any]])
    file: str = LOG
    umask: int | None = None
    # RLIMIT_FSIZE for both runtimes (each then runs in a child process of its own).
    fsize: int | None = None
    # The seed itself breaks the chain, so the verifier must find a break.
    tamper: bool = False

    @property
    def rows(self) -> int:
        return sum(len(step[2]) for step in self.script if step[0] == "write")


# Records, as guard.ts builds them.

CALLS = ["turn", "steer", "respond", "text", "memory-text", "permission-review", "keep-warm", "helper", "transcribe"]
REASONS = ["not-approved", "local-only", "policy-unreadable", "policy-untrusted", "not-pinned"]
PURPOSES = ["conversation", "knowledge-base", "speech"]
DESTINATIONS = ["local", "hosted"]


def guard_record(
    at: str,
    purpose: str,
    call: str,
    instance_id: str,
    destination: str,
    bot_id: str | None,
    characters: int,
    policy: str | None,
    decision: str,
    reason: str | None = None,
) -> dict[str, object]:
    """`record()` in guard.ts: botId only when truthy, policy only when a fingerprint, then the decision."""
    record: dict[str, object] = {
        "at": at, "purpose": purpose, "call": call, "instanceId": instance_id, "destination": destination,
    }  # fmt: skip
    if bot_id:
        record["botId"] = bot_id
    record["characters"] = characters
    if policy:
        record["policy"] = policy
    record["decision"] = decision
    if decision == "refused":
        record["reason"] = reason
    return record


def knowledge_refusal(
    at: str, instance_id: str, destination: str, bot_id: str, characters: int, policy: str | None
) -> dict[str, object]:
    """guardKnowledgeText's refusal (guard.ts:149): decision and reason before botId, which is always there."""
    record: dict[str, object] = {
        "at": at, "purpose": "knowledge-base", "call": "text", "instanceId": instance_id, "destination": destination,
        "decision": "refused", "reason": "unmasked-identifiers", "botId": bot_id, "characters": characters,
    }  # fmt: skip
    if policy:
        record["policy"] = policy
    return record


PIECES: list[str] = [
    "claude-main", "openai-compat:ollama", "ward-7", "helper:decider", "b1", "Ward model", " ", "-", "_", ":",
    'quote"inside', "back\\slash", "slash/inside</script>", '{"seq":1,"prev":"none",', "\\" + "u0041",
    *(chr(code) for code in range(0x20)), chr(0x7F), chr(0x2028), chr(0x2029), chr(0x85), chr(0xA0), chr(0xFEFF),
    chr(0xD800), chr(0xDBFF), chr(0xDC00), chr(0xDFFF), chr(0xDC00) + chr(0xD800), chr(0xD83D) + chr(0xDE00),
    chr(0x1F600), chr(0x10FFFF), chr(0x1D11E), chr(0xE9), "e" + chr(0x301), chr(0x4E2D) + chr(0x6587),
    "".join(map(chr, [0x644, 0x64A, 0x644, 0x649, 0x20, 0x62D, 0x62F, 0x627, 0x62F])), chr(0x661) + chr(0x662),
    chr(0xFFFD), chr(0xFFFF), chr(0x200B),
]  # fmt: skip


def text(rng: random.Random, pieces: int = 5) -> str:
    return "".join(rng.choice(PIECES) for _ in range(rng.randint(0, pieces)))


def long_text(rng: random.Random, size: int) -> str:
    chunk = "".join(rng.choice(PIECES) for _ in range(40))
    return (chunk * (size // max(len(chunk), 1) + 1))[:size]


def at_text(rng: random.Random) -> str:
    choice = rng.random()
    if choice < 0.9:
        return iso_ms(rng.randint(1_700_000_000_000, 1_900_000_000_000))
    if choice < 0.95:
        return iso_ms(rng.choice([0, -1, 8_640_000_000_000_000, -8_640_000_000_000_000, 253_402_300_800_000]))
    return text(rng)


def characters(rng: random.Random) -> int:
    return rng.choice([0, 0, 1, 7, 35, 4096, 2**31, 2**31 - 1, 2**53 - 1, rng.randint(0, 200_000)])


def fingerprint(rng: random.Random) -> str | None:
    return rng.choice([None, "", "".join(rng.choice("0123456789abcdef") for _ in range(16)), "abcd", text(rng, 2)])


def record(rng: random.Random, long: int = 0) -> dict[str, object]:
    """One record in either of guard.ts's key orders, over every call, reason and destination."""
    instance = long_text(rng, long) if long else (text(rng) or "c")
    if rng.random() < 0.15:
        return knowledge_refusal(
            at_text(rng), instance, rng.choice(DESTINATIONS), rng.choice(["", "b1", text(rng)]), characters(rng),
            fingerprint(rng),
        )  # fmt: skip
    call = rng.choice(CALLS)
    purpose = rng.choice(PURPOSES)
    if call == "helper":
        instance = "helper:" + rng.choice(["decider", "extractor", text(rng, 2)])
    elif call == "transcribe" and not long:
        # authorizeSpeech's rows: a recording's, naming one of its hops.
        purpose, instance = "speech", rng.choice(["speech:local", "speech:engine", "speech:fish"])
    decision = rng.choice(["sent", "refused"])
    return guard_record(
        at_text(rng), purpose, call, instance, rng.choice(DESTINATIONS),
        rng.choice([None, "", "b1", text(rng, 3)]), characters(rng), fingerprint(rng), decision,
        rng.choice(REASONS) if decision == "refused" else None,
    )  # fmt: skip


def records(rng: random.Random, count: int, long: int = 0) -> list[dict[str, object]]:
    return [record(rng, long) for _ in range(count)]


# Seeds.


def chain(rows: Sequence[Mapping[str, object]], seq: float = 1.0, prev: str = "none") -> bytes:
    """Lines chained as the writer chains them, for a seed."""
    out: list[str] = []
    for row in rows:
        line = audit_line(seq, prev, row)
        out.append(line + "\n")
        prev = hash_of(line)
        seq += 1.0
    return "".join(out).encode("utf-8")


def _last_line(data: bytes) -> str:
    """A chain's last line (split on newlines only: rows hold U+2028 and U+0085 raw, which splitlines would split)."""
    return data.decode("utf-8").rstrip("\n").split("\n")[-1]


def write(path: str, data: bytes) -> dict[str, Any]:
    return {"do": "write", "path": path, "data": data}


def apply(root: str, action: Mapping[str, Any]) -> None:
    """One change to a folder, made by the test (never by a writer), with explicit modes so a case's umask is moot."""
    path = os.path.join(root, action["path"])
    kind = action["do"]
    if kind in ("write", "append", "fill"):
        _parents(root, action["path"])
        if kind == "fill":
            tail: bytes = action["tail"]
            size: int = action["size"]
            data = b"x" * (size - len(tail) - 1) + b"\n" + tail if size > len(tail) else tail[:size]
        else:
            data = action["data"]
        with open(path, "ab" if kind == "append" else "wb") as handle:
            handle.write(data)
        if kind != "append":
            os.chmod(path, action.get("mode", 0o644))
    elif kind == "mkdir":
        _parents(root, action["path"])
        os.mkdir(path)
        os.chmod(path, action.get("mode", 0o755))
    elif kind == "rm":
        if os.path.islink(path) or os.path.isfile(path):
            os.unlink(path)
        elif os.path.isdir(path):
            _unlock(path)
            shutil.rmtree(path)
    elif kind == "symlink":
        _parents(root, action["path"])
        os.symlink(action["target"], path)
    elif kind == "chmod":
        os.chmod(path, action["mode"])
    elif kind == "cut":
        size = os.path.getsize(path)
        os.truncate(path, max(size - action["bytes"], 0))
    elif kind == "rename":
        os.rename(path, os.path.join(root, action["to"]))
    else:
        raise ValueError(kind)


def _parents(root: str, relative: str) -> None:
    parts = relative.split("/")[:-1]
    current = root
    for part in parts:
        current = os.path.join(current, part)
        if not os.path.lexists(current):
            os.mkdir(current)
            os.chmod(current, 0o700)


def _unlock(top: str) -> None:
    """Let the test list and remove what a case locked (a folder of mode 0o500, say). Each folder is unlocked before
    it is listed (os.walk lists top-down)."""
    if not os.path.islink(top):
        os.chmod(top, 0o700)
    for current, folders, _ in os.walk(top):
        for name in folders:
            path = os.path.join(current, name)
            if not os.path.islink(path):
                os.chmod(path, 0o700)


def snapshot(root: str) -> list[tuple[object, ...]]:
    """What a folder holds: each entry's path, kind and mode, a file's size and SHA-256, a symlink's target.

    A folder a case locked is unlocked (to owner rwx) to be listed, after its mode is noted, and left so: take the
    snapshot last, or only of folders whose owner can already list them."""
    import hashlib

    entries: list[tuple[object, ...]] = []
    top = os.fsencode(root)
    pending = [top]
    while pending:
        current = pending.pop()
        found = os.lstat(current)
        mode = stat.S_IMODE(found.st_mode)
        if current != top:
            relative = os.path.relpath(current, top)
            if stat.S_ISLNK(found.st_mode):
                entries.append((relative, "link", os.readlink(current)))
                continue
            if stat.S_ISREG(found.st_mode):
                if not mode & stat.S_IRUSR:
                    os.chmod(current, mode | stat.S_IRUSR)
                with open(current, "rb") as handle:
                    data = handle.read()
                entries.append((relative, "file", mode, len(data), hashlib.sha256(data).hexdigest()))
                continue
            if not stat.S_ISDIR(found.st_mode):
                entries.append((relative, "other", mode))
                continue
            entries.append((relative, "dir", mode))
        if stat.S_ISDIR(found.st_mode):
            if mode & 0o700 != 0o700:
                os.chmod(current, mode | 0o700)
            pending.extend(os.path.join(current, name) for name in sorted(os.listdir(current), reverse=True))
    return sorted(entries, key=lambda entry: cast(bytes, entry[0]))


def unlock_and_remove(root: str) -> None:
    if os.path.lexists(root):
        _unlock(root)
        shutil.rmtree(root)


# The families.

SEQ_TAILS: list[str] = [
    "null", "[]", '[{"seq":4}]', '"str"', "4", "true", "{}", '{"seq":4,"seq":9}', '{"seq":9,"seq":"x"}', '{"seq":"4"}',
    '{"seq":true}', '{"seq":false}', '{"seq":null}', '{"seq":[4]}', '{"seq":{"n":4}}', '{"seq":-0}', '{"seq":-0.0}',
    '{"seq":0}', '{"seq":1.5}', '{"seq":-50}', '{"seq":-51}', '{"seq":-3}', '{"seq":49}', '{"seq":99}',
    '{"seq":9007199254740991}', '{"seq":9007199254740992}', '{"seq":9007199254740993}', '{"seq":9007199254740994}',
    '{"seq":9007199254740995}', '{"seq":1e21}', '{"seq":1e400}', '{"seq":-1e400}', '{"seq":5e-324}', '{"seq":1E2}',
    '{"seq":0.5e1}', '{"seq":4.0}', '{"seq":4e0}', '{"seq":123456789012345678901234567890}', '{"seq":NaN}',
    '{"seq":Infinity}', '{"seq":-Infinity}', "{'seq':4}", '{"seq":04}', '{"seq":+4}', '{"seq":.5}', '{"seq":4.}',
    '{"seq":0x10}', '{"s' + "\\" + 'u0065q":4}', '{"seq":4,"x":"' + "\\" + 'ud800"}', '{"seq":4,"__proto__":{"seq":9}}',
    '{"a":{"seq":9}}', '{"seq":4} junk', '{"seq":4}}', '{"seq":4,}', '{"seq":4,"x":"a' + chr(1) + 'b"}',
    '{"seq":4,"x":"' + chr(9) + '"}', '{ "seq" : 4 }', ' {"seq":4}', chr(9) + '{"seq":4}', chr(13) + '{"seq":4}',
    '{"seq":4}' + chr(13) + '{"seq":5}', '{"seq":4}' + chr(0x2028) + '{"seq":5}', '{"seq":4,"prev":"none"}',
    '{"seq":7,"prev":"' + "a" * 32 + '","at":"t"}', '{"seq":4,"x":"' + chr(0xFFFD) + '"}', '{"seq":4,"x":"\\""}',
]  # fmt: skip
WHITESPACE_TAILS = [chr(code) for code in (0xA0, 0x2028, 0x2029, 0xFEFF, 0x3000, 0x0B, 0x0C, 0x1680, 0x202F, 0x205F)]
PYTHON_ONLY_SPACE = [chr(code) for code in (0x85, 0x1C, 0x1D, 0x1E, 0x1F, 0x180E)]
BAD_UTF8 = [
    b"\xff", b"\xc0\x80", b"\xe0\x80\x80", b"\xed\xa0\x80", b"\xed\xbf\xbf", b"\xf4\x90\x80\x80", b"\xf5\x80", b"\xc3",
    b"\xe2\x82", b"\xf0\x9f\x98", b"\x80", b"\xbf\xbf", b"\xfe\xff", b"\xe0\xa0", b"\xf0\x80\x80\x80", b"\xc1\xbf",
    b"\xf8\x88\x80\x80\x80", b"\xe2\x28\xa1", b"\xf0\x28\x8c\xbc", b"\xc3\x28",
]  # fmt: skip


def _tail_cases(rng: random.Random) -> Iterator[Case]:
    good = chain(records(rng, 3))
    torn_chain = good + b'{"seq":4,"prev":"' + hash_of("x").encode()[:10]
    crlf = good[:-1] + b"\r\n"
    cut_row = chain(records(rng, 4))[:-23]
    tails: list[tuple[str, bytes | None, bytes | None]] = [
        ("absent", None, None),
        ("empty", b"", None),
        ("newline", b"\n", None),
        ("blank-lines", b"   \n\t\n", None),
        ("chain", good, None),
        ("chain-no-newline", good[:-1], None),
        ("torn-after-chain", torn_chain, None),
        ("cut-row", cut_row, None),
        ("crlf", crlf, None),
        ("bom-single", b"\xef\xbb\xbf" + b'{"seq":4}\n', None),
        ("bom-chain", b"\xef\xbb\xbf" + good, None),
        ("trailing-blank-lines", b'{"seq":4}  \n\n\n', None),
        ("trailing-space-line", b'{"seq":4}\n \n', None),
        ("bad-utf8-end", good[:-1] + b"\xe2\x82\n", None),
        ("only-rotated", None, good),
        ("empty-live-with-rotated", b"", good),
        ("rotated-and-live", chain(records(rng, 2), 4.0, hash_of(_last_line(good))), good),
    ]
    glued = good + b'{"seq":4,"prev":"' + b'{"seq":1,"prev":"none","at":"t"}\n'
    fourth = chain(records(rng, 1), 4.0, hash_of(_last_line(good)))[:-1]
    fifth = chain(records(rng, 1), 5.0, hash_of(fourth.decode()))[:-1]
    older: list[tuple[str, bytes | None, bytes | None]] = [
        ("torn-live-with-rotated", b'{"seq":4,"prev":"', good),
        ("foreign-live-with-rotated", b'{"x":1}\nnoise\n', good),
        ("glued-restart", glued, None),
        ("glued-torn-after-row", good + fourth + b'{"seq":5,"pre', None),
        ("glued-rows-no-newline", good[:-1] + fourth + fifth[:-9], None),
        ("row-then-short-cuts", good + fourth + b'{"se{', None),
        ("row-then-64-short-cuts", good + fourth + b"{" * 64, None),
        ("row-then-65-short-cuts", good + fourth + b"{" * 65, None),
        ("row-with-nested-seq-then-torn", b'{"seq":6,"prev":"none","x":{"seq":99}}\n{"se', None),
        ("foreign-then-torn", good + b'{"seq":40}\n{"se', None),
        ("null-seq-row-then-torn", good + b'{"seq":null,"prev":"none"}\n{"se', good),  # no writer's chain
        ("space-led-row-then-torn", b' {"seq":6,"prev":"none"}\n{"se', good),
        ("many-lines-of-noise", good + b"noise\n" * 5 + b"\n\n{}\n", None),
        ("noise-live-torn-rotated", b"noise\n", good + b'{"seq":4,"pr'),
        ("noise-both", b"noise\n", b"noise\n"),
    ]  # fmt: skip
    tails += older
    tails += [(f"seq-{index}", (line + "\n").encode("utf-8"), None) for index, line in enumerate(SEQ_TAILS)]
    for index, space in enumerate(WHITESPACE_TAILS):
        tails.append((f"js-space-{index}", ('{"seq":4,"prev":"none"}' + space + "\n").encode(), None))
    for index, space in enumerate(PYTHON_ONLY_SPACE):
        tails.append((f"py-space-{index}", ('{"seq":4,"prev":"none"}' + space + "\n").encode(), None))
    for index, bad in enumerate(BAD_UTF8):
        tails.append((f"bad-utf8-{index}", b'{"seq":4,"x":"' + bad + b'"}\n', None))
    deep = 12_000
    tails.append(("deep", ('{"seq":4,"x":' + "[" * deep + "]" * deep + "}\n").encode(), None))
    tails.append(("deep-object", ('{"seq":4,"x":' + '{"a":' * deep + "1" + "}" * deep + "}\n").encode(), None))
    tails.append(("deep-unclosed", ('{"seq":4,"x":' + "[" * deep + "}\n").encode(), None))
    for name, live, rotated in tails:
        seed: list[dict[str, Any]] = []
        if live is not None:
            seed.append(write(LOG, live))
        if rotated is not None:
            seed.append(write(LOG + ".1", rotated))
        count = rng.choice([2, 4, 4, 52])
        # Seeds that are no writer's chain, which the verifier must call broken.
        tamper = name in ("null-seq-row-then-torn", "space-led-row-then-torn")
        script = [("open", "w"), ("write", "w", records(rng, count))]
        yield Case(f"tail-{name}", "tails", script, seed, tamper=tamper)


def _rotation_cases(rng: random.Random) -> Iterator[Case]:
    tail_row = chain(records(rng, 1))
    for name, size in [("at", ROTATE_AT), ("over", ROTATE_AT + 1), ("under", ROTATE_AT - 1)]:
        yield Case(f"rotation-{name}", "rotation", [("open", "w"), ("write", "w", records(rng, 3))],
                   [{"do": "fill", "path": LOG, "size": size, "tail": tail_row}])  # fmt: skip
        yield Case(f"rotation-{name}-old-dot-1", "rotation", [("open", "w"), ("write", "w", records(rng, 3))],
                   [{"do": "fill", "path": LOG, "size": size, "tail": tail_row}, write(LOG + ".1", b"old\n")])  # fmt: skip
    # The first row takes the log to exactly the threshold: the second does not rotate, the third does.
    first = audit_line(2.0, hash_of(tail_row.decode()[:-1]), (rows := records(rng, 3))[0])
    exact = ROTATE_AT - len((first + "\n").encode("utf-8"))
    yield Case("rotation-reaches-exactly", "rotation", [("open", "w"), ("write", "w", rows)],
               [{"do": "fill", "path": LOG, "size": exact, "tail": tail_row}])  # fmt: skip
    yield Case("rotation-torn-tail", "rotation", [("open", "w"), ("write", "w", records(rng, 3))],
               [{"do": "fill", "path": LOG, "size": ROTATE_AT + 9, "tail": b'{"seq":5,"prev":"none","at'}])  # fmt: skip
    for name, count in [("once", 30), ("twice", 60)]:
        yield Case(
            f"rotation-natural-{name}", "rotation", [("open", "w"), ("write", "w", records(rng, count, 200_000))]
        )
    yield Case("rotation-across-writers", "rotation", [
        ("open", "a"), ("write", "a", records(rng, 20, 200_000)), ("open", "b"), ("write", "b", records(rng, 20, 200_000)),
    ])  # fmt: skip
    big_tail = {"do": "fill", "path": AUDIT + "/big.jsonl", "size": ROTATE_AT + 1, "tail": tail_row}
    yield Case("rotation-live-symlink-to-big", "rotation", [("open", "w"), ("write", "w", records(rng, 3))],
               [big_tail, {"do": "symlink", "path": LOG, "target": "big.jsonl"}])  # fmt: skip
    # A symlink put in a log's place once a writer has begun: rotation sizes the link, so it stays where it is.
    yield Case("rotation-live-symlink-to-big-later", "rotation", [
        ("open", "w"), ("write", "w", records(random.Random(1), 2)), ("fs", {"do": "rm", "path": LOG}),
        ("fs", {"do": "symlink", "path": LOG, "target": "big.jsonl"}), ("write", "w", records(random.Random(2), 2)),
    ], [big_tail])  # fmt: skip
    over = {"do": "fill", "path": LOG, "size": ROTATE_AT + 1, "tail": tail_row}
    kept = [write(f"{LOG}.{number}", f"older {number}\n".encode()) for number in range(1, 21)]
    for name, gone in [("all-kept", ()), ("nineteen-kept", (20,)), ("gap-low", (2,)), ("gap-high", (19,))]:
        seed = [over, *(item for item in kept if int(item["path"].rsplit(".", 1)[1]) not in gone)]
        yield Case(f"rotation-{name}", "rotation", [("open", "w"), ("write", "w", records(rng, 3))], seed)
    folder_in_the_way = [over, *kept[:2], write(LOG + ".3/inside", b"x"), kept[3]]
    yield Case("rotation-older-folder", "rotation", [("open", "w"), ("write", "w", records(rng, 3))],
               folder_in_the_way)  # fmt: skip
    yield Case("rotation-dot-1-full-folder", "rotation", [("open", "w"), ("write", "w", records(rng, 3))],
               [over, write(LOG + ".1/inside", b"x")])  # fmt: skip
    yield Case("rotation-dot-1-empty-folder", "rotation", [("open", "w"), ("write", "w", records(rng, 3))],
               [over, {"do": "mkdir", "path": LOG + ".1"}])  # fmt: skip
    yield Case("rotation-dot-1-symlink", "rotation", [("open", "w"), ("write", "w", records(rng, 3))],
               [over, {"do": "symlink", "path": LOG + ".1", "target": "elsewhere"}])  # fmt: skip
    yield Case("rotation-dot-1-read-only", "rotation", [("open", "w"), ("write", "w", records(rng, 3))],
               [over, {**write(LOG + ".1", b"old\n"), "mode": 0o400}])  # fmt: skip
    yield Case("rotation-folder-locked", "rotation", [("open", "w"), ("write", "w", records(rng, 3))],
               [over, {"do": "chmod", "path": AUDIT, "mode": 0o500}])  # fmt: skip
    yield Case("rotation-then-fail-then-new-writer", "rotation", [
        ("open", "a"), ("write", "a", records(rng, 1)),
        ("fs", {"do": "rm", "path": LOG}), ("fs", {"do": "mkdir", "path": LOG}),
        ("write", "a", records(rng, 2)), ("fs", {"do": "rm", "path": LOG}),
        ("open", "b"), ("write", "b", records(rng, 3)),
    ], [over])  # fmt: skip


def _fault_cases(rng: random.Random) -> Iterator[Case]:
    good = chain(records(rng, 2))
    rows = lambda count: records(rng, count)  # noqa: E731
    yield Case("fault-audit-is-a-file", "faults", [("open", "w"), ("write", "w", rows(3))], [write(AUDIT, b"x")])
    yield Case("fault-data-is-a-file", "faults", [("open", "w"), ("write", "w", rows(3))], [write("data", b"x")])
    yield Case(
        "fault-log-is-a-folder", "faults", [("open", "w"), ("write", "w", rows(3))], [{"do": "mkdir", "path": LOG}]
    )
    yield Case("fault-log-symlink-small", "faults", [("open", "w"), ("write", "w", rows(3))],
               [write(AUDIT + "/target.jsonl", good), {"do": "symlink", "path": LOG, "target": "target.jsonl"}])  # fmt: skip
    yield Case("fault-log-symlink-then-fixed", "faults", [
        ("open", "w"), ("write", "w", rows(2)), ("fs", {"do": "rm", "path": LOG}), ("write", "w", rows(2)),
    ], [write(AUDIT + "/target.jsonl", good), {"do": "symlink", "path": LOG, "target": "target.jsonl"}])  # fmt: skip
    yield Case("fault-rotated-symlink-no-live", "faults", [("open", "w"), ("write", "w", rows(3))],
               [write(AUDIT + "/target.jsonl", good), {"do": "symlink", "path": LOG + ".1", "target": "target.jsonl"}])  # fmt: skip
    yield Case("fault-rotated-unreadable-no-live", "faults", [("open", "w"), ("write", "w", rows(3))],
               [{**write(LOG + ".1", good), "mode": 0o000}])  # fmt: skip
    yield Case("fault-log-dangling-symlink", "faults", [("open", "w"), ("write", "w", rows(3))],
               [{"do": "symlink", "path": LOG, "target": "missing.jsonl"}])  # fmt: skip
    yield Case("fault-log-symlink-loop", "faults", [("open", "w"), ("write", "w", rows(3))], [
        {"do": "symlink", "path": LOG, "target": "loop.jsonl"},
        {"do": "symlink", "path": AUDIT + "/loop.jsonl", "target": "ai-outbound.jsonl"},
    ])  # fmt: skip
    yield Case("fault-audit-symlink-to-folder", "faults", [("open", "w"), ("write", "w", rows(3))],
               [{"do": "mkdir", "path": "elsewhere"}, {"do": "mkdir", "path": "data"},
                {"do": "symlink", "path": AUDIT, "target": "../elsewhere"}])  # fmt: skip
    yield Case("fault-audit-dangling-symlink", "faults", [("open", "w"), ("write", "w", rows(3))],
               [{"do": "mkdir", "path": "data"}, {"do": "symlink", "path": AUDIT, "target": "../nowhere"}])  # fmt: skip
    yield Case("fault-audit-read-only", "faults", [("open", "w"), ("write", "w", rows(3))],
               [write(LOG, good), {"do": "chmod", "path": AUDIT, "mode": 0o500}])  # fmt: skip
    yield Case("fault-audit-unsearchable", "faults", [("open", "w"), ("write", "w", rows(3))],
               [write(LOG, good), {"do": "chmod", "path": AUDIT, "mode": 0o600}])  # fmt: skip
    yield Case(
        "fault-log-read-only", "faults", [("open", "w"), ("write", "w", rows(3))], [{**write(LOG, good), "mode": 0o400}]
    )
    yield Case(
        "fault-log-write-only",
        "faults",
        [("open", "w"), ("write", "w", rows(3))],
        [{**write(LOG, good), "mode": 0o200}],
    )
    yield Case("fault-data-read-only", "faults", [("open", "w"), ("write", "w", rows(3))],
               [{"do": "mkdir", "path": "data", "mode": 0o500}])  # fmt: skip
    yield Case(
        "fault-deep-path", "faults", [("open", "w"), ("write", "w", rows(3))], file="a/b/c/d/audit/ai-outbound.jsonl"
    )
    yield Case(
        "fault-nul-in-folder", "faults", [("open", "w"), ("write", "w", rows(3))], file="data/au\0dit/ai-outbound.jsonl"
    )
    yield Case(
        "fault-nul-in-name", "faults", [("open", "w"), ("write", "w", rows(3))], file="data/audit/ai-out\0bound.jsonl"
    )
    yield Case("fault-lone-surrogate-in-folder", "faults", [("open", "w"), ("write", "w", rows(3))],
               file="data/au" + chr(0xD800) + "dit/ai-outbound.jsonl")  # fmt: skip
    yield Case("fault-trailing-slash", "faults", [("open", "w"), ("write", "w", rows(3))], file=LOG + "/")
    yield Case(
        "fault-double-slash", "faults", [("open", "w"), ("write", "w", rows(3))], file="data//audit//ai-outbound.jsonl"
    )
    for mask in (0o077, 0o002, 0o277, 0o177, 0o000, 0o777):
        yield Case(f"fault-umask-{mask:03o}", "faults", [("open", "w"), ("write", "w", rows(3))], umask=mask)
    yield Case("fault-fail-then-fixed", "faults", [
        ("open", "w"), ("write", "w", rows(2)), ("fs", {"do": "rm", "path": LOG}), ("fs", {"do": "mkdir", "path": LOG}),
        ("write", "w", rows(3)), ("fs", {"do": "rm", "path": LOG}), ("write", "w", rows(3)),
    ], [write(LOG, good)])  # fmt: skip
    yield Case("fault-fails-from-the-start-then-fixed", "faults", [
        ("open", "w"), ("write", "w", rows(2)), ("fs", {"do": "rm", "path": AUDIT}), ("write", "w", rows(3)),
    ], [write(AUDIT, b"x")])  # fmt: skip
    yield Case("fault-warns-once-per-writer", "faults", [
        ("open", "a"), ("write", "a", rows(3)), ("open", "b"), ("write", "b", rows(3)), ("write", "a", rows(2)),
    ], [{"do": "mkdir", "path": LOG}])  # fmt: skip
    yield Case("fault-log-deleted-mid-writer", "faults", [
        ("open", "w"), ("write", "w", rows(5)), ("fs", {"do": "rm", "path": LOG}), ("write", "w", rows(5)),
    ])  # fmt: skip
    yield Case("fault-log-emptied-mid-writer", "faults", [
        ("open", "w"), ("write", "w", rows(5)), ("fs", {"do": "cut", "path": LOG, "bytes": 10**9}),
        ("write", "w", rows(5)),
    ])  # fmt: skip
    yield Case("fault-torn-appended-mid-writer", "faults", [
        ("open", "w"), ("write", "w", rows(5)), ("fs", {"do": "append", "path": LOG, "data": b'{"seq":99,"pr'}),
        ("write", "w", rows(5)),
    ])  # fmt: skip
    yield Case("fault-foreign-appended-mid-writer", "faults", [
        ("open", "w"), ("write", "w", rows(3)), ("fs", {"do": "append", "path": LOG, "data": b'{"x":1}\n'}),
        ("write", "w", rows(3)),
    ])  # fmt: skip
    yield Case("fault-torn-between-writers", "faults", [
        ("open", "a"), ("write", "a", rows(4)), ("fs", {"do": "cut", "path": LOG, "bytes": 31}),
        ("open", "b"), ("write", "b", rows(1)), ("open", "c"), ("write", "c", rows(3)),
    ])  # fmt: skip
    yield Case("fault-log-becomes-symlink", "faults", [
        ("open", "w"), ("write", "w", rows(3)), ("fs", {"do": "rename", "path": LOG, "to": AUDIT + "/moved.jsonl"}),
        ("fs", {"do": "symlink", "path": LOG, "target": "moved.jsonl"}), ("write", "w", rows(3)),
    ])  # fmt: skip
    yield Case("fault-anchor-every-50", "faults", [("open", "w"), ("write", "w", rows(160))])
    # Tampering in the seed: the verifier must say where.
    rows4 = records(rng, 4)
    lines = [line + "\n" for line in chain(rows4).decode("utf-8").split("\n")[:-1]]
    yield Case("tamper-row-removed", "faults", [("open", "w"), ("write", "w", rows(2))],
               [write(LOG, "".join(lines[:1] + lines[2:]).encode("utf-8"))], tamper=True)  # fmt: skip
    edited = lines[1].replace('"decision":"', '"decision":"x', 1) if '"decision":"' in lines[1] else lines[1] + " "
    yield Case("tamper-row-edited", "faults", [("open", "w"), ("write", "w", rows(2))],
               [write(LOG, "".join([lines[0], edited, *lines[2:]]).encode("utf-8"))], tamper=True)  # fmt: skip
    yield Case("tamper-rows-swapped", "faults", [("open", "w"), ("write", "w", rows(2))],
               [write(LOG, "".join([lines[0], lines[2], lines[1], lines[3]]).encode("utf-8"))],
               tamper=True)  # fmt: skip


def _extra_cases(rng: random.Random) -> Iterator[Case]:
    special = [{"$js": name} for name in ("NaN", "Infinity", "-Infinity", "-0", "undefined")]
    values: list[object] = [
        True, False, None, 0, -1, 1.5, -0.0, 1e21, 1e-7, 5e-324, 1.7976931348623157e308, 2**53 + 1, 2**64, -(2**63),
        0.1 + 0.2, 123456789.125, -1e300, [], {}, [1, "a", [None, True]], {"k": {"n": [1.5, {"z": None}]}},
        *special, [{"$js": "undefined"}, {"$js": "NaN"}], {"inner": {"$js": "undefined"}},
    ]  # fmt: skip
    keys = ["1", "0", "10", "01", "4294967294", "4294967295", "-1", "1.5", "__proto__", "", " ", chr(0xD800),
            chr(0x1F600), chr(0xE9), "a" * 300, "\\", '"']  # fmt: skip
    for index in range(32):
        count = rng.choice([5, 20, 60])
        rows: list[dict[str, object]] = []
        for _ in range(count):
            row: dict[str, object] = record(rng) if rng.random() < 0.5 else {}
            for _ in range(rng.randint(1, 6)):
                row[rng.choice(keys) if rng.random() < 0.6 else text(rng, 3)] = rng.choice(values)
            rows.append(row)
        yield Case(f"extra-{index}", "extra", [("open", "w"), ("write", "w", rows)])
    yield Case("extra-empty-records", "extra", [("open", "w"), ("write", "w", [{} for _ in range(5)])])
    # A record holding its own seq or prev replaces the writer's (a spread keeps the first place): Node writes it, and
    # the chain it leaves is broken, so the verifier must say so.
    overrides: list[dict[str, object]] = [
        {**record(rng), "seq": value} for value in (7, {"$js": "NaN"}, "x", -(2**63), 0.1 + 0.2)
    ] + [{**record(rng), "prev": "f" * 32}, {"prev": "none", "seq": 1}]
    yield Case("extra-record-holds-seq-and-prev", "extra",
               [("open", "w"), ("write", "w", [*records(rng, 3), *overrides, *records(rng, 3)])], tamper=True)  # fmt: skip
    # Integers past the double range: JSON.parse reads them as infinities, which JSON.stringify writes as null. Built
    # without the shared generator, so every case after this one is unchanged.
    huge = [10**400, -(10**400), 2**1024 - 2**970, 2**1024 - 2**970 - 1, 2**1024, -(2**1100), 3**700, 10**309]
    yield Case("extra-integers-past-doubles", "extra", [("open", "w"), ("write", "w", [
        *(guard_record(iso_ms(1_764_000_000_000), "conversation", "turn", "i", "hosted", None, value, None, "sent")
          for value in huge),
        {"n": huge, "o": {"k": 10**400}},
    ])])  # fmt: skip


def _fsize_cases(rng: random.Random) -> Iterator[Case]:
    rows = records(rng, 4)
    first = audit_line(1.0, "none", rows[0])
    length = len(first.encode("utf-8"))
    for name, limit in [("newline-left-out", length), ("mid-row", max(length - 9, 1)), ("zero", 0), ("one", 1),
                        ("two-rows", 2 * length + 200)]:  # fmt: skip
        yield Case(f"fsize-{name}", "fsize", [("open", "w"), ("write", "w", rows)], fsize=limit)
    yield Case("fsize-after-a-chain", "fsize", [("open", "w"), ("write", "w", records(rng, 3))],
               [write(LOG, chain(records(rng, 2)))], fsize=150)  # fmt: skip
    yield Case("fsize-rotation", "fsize", [("open", "w"), ("write", "w", records(rng, 3))],
               [{"do": "fill", "path": LOG, "size": ROTATE_AT + 1, "tail": chain(records(rng, 1))}], fsize=120)  # fmt: skip
    yield Case("fsize-two-writers", "fsize", [("open", "a"), ("write", "a", records(rng, 2)), ("open", "b"),
                                              ("write", "b", records(rng, 2))], fsize=90)  # fmt: skip
    # Linux stops a file at the limit, so a row written after a failed one shows only once there is room again.
    yield Case("fsize-room-after-a-cut-row", "fsize", [("open", "w"), ("write", "w", rows[:2]),
               ("fs", write(LOG, b"")), ("write", "w", rows[2:])], fsize=max(length - 9, 1))  # fmt: skip


def _row_cases(rng: random.Random, count: int) -> Iterator[Case]:
    for index in range(count):
        seed: list[dict[str, Any]] = []
        start = rng.random()
        if start < 0.25:
            pass
        elif start < 0.35:
            seed.append({"do": "mkdir", "path": "data"})
        elif start < 0.45:
            seed.append({"do": "mkdir", "path": "data", "mode": 0o700})
            seed.append({"do": "mkdir", "path": AUDIT, "mode": 0o700})
        elif start < 0.8:
            seed.append(write(LOG, chain(records(rng, rng.randint(1, 80)))))
        elif start < 0.9:
            seed.append(write(LOG, chain(records(rng, rng.randint(1, 20)))[: -rng.randint(2, 40)]))
        else:
            older = chain(records(rng, rng.randint(1, 30)))
            seed.append(write(LOG + ".1", older))
            last = _last_line(older)
            seed.append(write(LOG, chain(records(rng, rng.randint(1, 30)), 1.0 + older.count(b"\n"), hash_of(last))))
        script: list[Step] = []
        for leg in range(rng.choice([1, 1, 2, 3])):
            writer = f"w{leg}"
            script.append(("open", writer))
            for _ in range(rng.choice([1, 1, 2])):
                script.append(("write", writer, records(rng, rng.randint(10, 110))))
            if rng.random() < 0.2:
                script.append(("fs", {"do": "cut", "path": LOG, "bytes": rng.randint(1, 60)}))
        yield Case(f"rows-{index}", "rows", script, seed)


def corpus(seed: int = 6_0001) -> list[Case]:
    """Every case, in the order the deliberate-bug checks run them: small, varied ones first."""
    rng = random.Random(seed)
    cases = [
        *_tail_cases(rng), *_fault_cases(rng), *_extra_cases(rng), *_rotation_cases(rng), *_fsize_cases(rng),
        *_row_cases(rng, 300),
    ]  # fmt: skip
    names = [case.name for case in cases]
    assert len(names) == len(set(names)), "case names must be unique"
    return cases
