"""Each fast path against the code it replaced (slow_paths.py), over seeded adversarial inputs: lone and split
surrogates, -0, NaN and the infinities, integers past 2**53 and past a double, every edge of the number layouts, the
secret patterns' own shapes cut and mixed with noise, and keys that are array indexes."""

from __future__ import annotations

import math
import random
import struct
from collections.abc import Callable
from typing import Any, cast

import pytest

from clinicle_app.core import host as host_module
from clinicle_app.core import jscompat, jsvalues, redact
from clinicle_app.core.jscompat import UNDEFINED, JsFunction, JsonSyntaxError
from clinicle_app.core.jsvalues import JsURIError
from clinicle_app.core.redact import TextRedactor
from clinicle_app.core.shared import SharedStrings
from clinicle_app.records import common
from clinicle_app.traces import build
from clinicle_app.usage import summary

from . import slow_paths as slow

SURROGATES = [chr(0xD800), chr(0xDBFF), chr(0xDC00), chr(0xDFFF), chr(0xD83D) + chr(0xDE00)]
ODD_LETTERS = [chr(0x017F), chr(0x212A), chr(0x0130), chr(0x0131), chr(0x03A3), chr(0xFEFF), chr(0x2028), chr(0x00A0)]
PIECES = [
    "sk-", "sk_live_", "rk_test_", "xai-", "gsk_", "csk-", "LLM|", "hf_", "pypi-AgE", "ghp_", "gho_", "github_pat_",
    "glpat-", "gldt-", "glrt-", "glrtr-", "xoxb-", "xapp-1-", "AKIA", "ASIA", "AIza", "npm_", "ntn_", "pplx-", "whsec_",
    "SG.", "bak_", "eyJ", "omd_", "omg_", "Bearer ", "Bearer\t", "Authorization: Basic ", "authorization=basic ",
    "api_key=", "API-KEY: ", "apikey=", "secret=", "Token: ", "password=", "PASSWD: ", "auth_token=", "access-key=",
    "private_key=", "x_secrets=", "my-key=", "MY_KEY=", "--token=", "--password ", "--api-key=", "--secret ",
    "https://user:", "@", "://", "-----BEGIN RSA PRIVATE KEY-----\n", "\n-----END RSA PRIVATE KEY-----", "'", '"',
    "\u00abredacted 12 chars\u00bb", "=", ":", ".", "-", "_", "|", "/", "+", "~", " ", "\t", "\n", "\r",
]  # fmt: skip
ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~+/=%"


def text(rng: random.Random, longest: int = 40) -> str:
    """A string that may hold anything a JSON value can: controls, quotes, odd letters, lone surrogates, astral."""
    parts: list[str] = []
    for _ in range(rng.randrange(0, longest)):
        roll = rng.random()
        if roll < 0.45:
            parts.append(rng.choice(ALPHABET))
        elif roll < 0.55:
            parts.append(rng.choice(PIECES))
        elif roll < 0.62:
            parts.append(chr(rng.randrange(0, 32)))
        elif roll < 0.68:
            parts.append(rng.choice(SURROGATES))
        elif roll < 0.74:
            parts.append(rng.choice(ODD_LETTERS))
        elif roll < 0.8:
            parts.append(chr(rng.randrange(0x80, 0xD800)))
        elif roll < 0.84:
            parts.append(chr(rng.randrange(0x10000, 0x110000)))
        elif roll < 0.88:
            parts.append('"\\')
        else:
            parts.append(rng.choice(ALPHABET) * rng.randrange(8, 60))
    return "".join(parts)


def secretish(rng: random.Random) -> str:
    """Mostly a pattern's own shape, now and then cut short or broken."""
    parts = [rng.choice(PIECES)]
    for _ in range(rng.randrange(1, 4)):
        parts.append("".join(rng.choice(ALPHABET) for _ in range(rng.randrange(0, 90))))
        if rng.random() < 0.4:
            parts.append(rng.choice(PIECES))
    joined = "".join(parts)
    if rng.random() < 0.3:
        joined = text(rng, 6) + joined + text(rng, 6)
    if rng.random() < 0.2:
        joined = joined.swapcase()
    return joined


EDGE_FLOATS = [
    0.0, -0.0, math.nan, math.inf, -math.inf, 5e-324, -5e-324, 2.2250738585072014e-308, 1.7976931348623157e308,
    1e-7, 1e-6, 9.999999999999999e-7, 1e-5, 1e-4, 9.999999999999999e-5, 0.0001, 0.1, 0.5, 1.0, 1.5, 123.456,
    1e15, 1e16, 9999999999999998.0, 1e17, 1e20, 1e21, 9.999999999999999e20, 2.0**53, 2.0**53 + 2, 2.0**60, 2.0**64,
    -1e21, -2.0**53, 4.35, 0.000001234, 1.2345678901234567e-5, 123456789012345680000.0,
]  # fmt: skip
EDGE_INTS = [
    0, 1, -1, 255, 256, 2**31, 2**32 - 2, 2**32 - 1, 2**53 - 1, 2**53, 2**53 + 1, -(2**53) + 1, -(2**53), 10**21,
    10**22, -(10**30), 10**300, 2**1023, 2**1024, -(2**1024),
]  # fmt: skip


def number(rng: random.Random) -> float | int:
    roll = rng.random()
    if roll < 0.25:
        return rng.choice(EDGE_FLOATS)
    if roll < 0.4:
        return rng.choice(EDGE_INTS)
    if roll < 0.55:
        return struct.unpack("<d", rng.getrandbits(64).to_bytes(8, "little"))[0]
    if roll < 0.7:
        return float(rng.randrange(-(2**60), 2**60))
    if roll < 0.85:
        return rng.uniform(-1e6, 1e6) * 10.0 ** rng.randrange(-12, 25)
    return rng.randrange(-(10**18), 10**18)


INDEX_KEYS = ["0", "1", "10", "01", "-1", "4294967294", "4294967295", "1.5", " 1", "1e3", "007"]


def key(rng: random.Random) -> str:
    roll = rng.random()
    if roll < 0.2:
        return rng.choice(INDEX_KEYS)
    if roll < 0.35:
        return rng.choice(["token", "password", "apiKey", "api_key", "keys", "my.key", "name", "value", "at"])
    return text(rng, 8)


def value(rng: random.Random, depth: int = 0) -> object:
    roll = rng.random()
    if depth > 4 or roll < 0.3:
        return text(rng) if rng.random() < 0.7 else secretish(rng)
    if roll < 0.45:
        return number(rng)
    if roll < 0.5:
        return rng.choice([None, True, False, UNDEFINED, JsFunction("toString")])
    if roll < 0.75:
        return {key(rng): value(rng, depth + 1) for _ in range(rng.randrange(0, 6))}
    if roll < 0.85:
        return [{"name": rng.choice(["token", "x", "password"]), "value": value(rng, depth + 1)}]
    return [value(rng, depth + 1) for _ in range(rng.randrange(0, 5))]


def outcome(function: Callable[..., object], args: tuple[object, ...], named: dict[str, Any]) -> tuple[str, object]:
    """What a call returned, by type and value, or the exception it raised."""
    try:
        result = function(*args, **named)
    except Exception as error:  # the type and message must agree too
        return ("raised", (type(error).__name__, str(error)))
    return ("returned", _shape(result))


def agree(fast: Callable[..., object], oracle: Callable[..., object], *args: object, **named: Any) -> None:
    """The fast path and the code it replaced return the same, or raise the same, for these arguments."""
    assert outcome(fast, args, named) == outcome(oracle, args, named), (args, named)


@pytest.mark.parametrize("seed", range(4))
def test_numbers_print_as_the_slow_path_prints_them(seed: int) -> None:
    rng = random.Random(seed)
    for _ in range(25_000):
        figure = number(rng)
        for for_json in (False, True):
            agree(jscompat.js_number, slow.js_number, figure, for_json=for_json)
        agree(jscompat.js_to_string, slow.js_to_string, figure)
        agree(jscompat.js_truthy, slow.js_truthy, figure)
        agree(jsvalues.js_to_number, slow.js_to_number, figure)


@pytest.mark.parametrize("seed", range(4))
def test_json_text_is_the_slow_paths_byte_for_byte(seed: int) -> None:
    rng = random.Random(100 + seed)
    for _ in range(3_000):
        tree = value(rng)
        agree(jscompat.js_json_dumps, slow.js_json_dumps, tree)
        agree(jscompat.js_json_dumps, slow.js_json_dumps, tree, 2)
        # The key order is cached by shape: a second call, and another object of the same keys, read it.
        if isinstance(tree, dict):
            again = dict(reversed(list(cast(dict[str, object], tree).items())))
            agree(jscompat.js_json_dumps, slow.js_json_dumps, again)
            agree(jscompat.js_keys, slow.js_keys, again)


def json_text(rng: random.Random) -> str:
    """JSON (and near-JSON) as a file may hold it: long integers, exponents, constants, a BOM, trailing junk."""
    numbers = [
        "0", "-0", "1" * 15, "1" * 16, "-" + "9" * 16, "9007199254740993", "1" * 17, "1" * 400, "1" * 5000,
        "1e400", "-1e400", "1.5e-400", "12345678901234567890.5", "0.1e1", "NaN", "Infinity", "-Infinity",
    ]  # fmt: skip
    pieces = [rng.choice(numbers) for _ in range(rng.randrange(1, 5))]
    body = jscompat.js_json_dumps([text(rng, 10) for _ in range(rng.randrange(0, 3))]) or "[]"
    roll = rng.random()
    if roll < 0.4:
        candidate = "[" + ",".join(pieces) + "," + body + "]"
    elif roll < 0.6:
        candidate = '{"a":' + pieces[0] + ',"b":' + body + "}"
    elif roll < 0.7:
        candidate = pieces[0]
    elif roll < 0.8:
        candidate = "\ufeff" + body
    elif roll < 0.9:
        candidate = body + rng.choice(["", " ", "x", "]", "\n"]) + rng.choice(pieces)
    else:
        candidate = "[" * rng.randrange(1, 40) + "]" * rng.randrange(0, 40)
    return candidate


@pytest.mark.parametrize("seed", range(4))
def test_json_parse_reads_what_the_slow_path_reads(seed: int) -> None:
    rng = random.Random(200 + seed)
    for _ in range(4_000):
        source = json_text(rng)
        agree(jscompat.js_json_loads, slow.js_json_loads, source)
        short = not jscompat.has_long_digit_run(source.encode("utf-8", "surrogatepass"))
        assert outcome(jscompat.js_json_loads, (source,), {"short_integers": short}) == outcome(
            slow.js_json_loads, (source,), {}
        ), source
    with pytest.raises(JsonSyntaxError, match="BOM"):
        jscompat.js_json_loads("\ufeff{}")


@pytest.mark.parametrize("seed", range(4))
def test_string_helpers_agree_with_the_slow_path(seed: int) -> None:
    rng = random.Random(300 + seed)
    for _ in range(20_000):
        item = text(rng)
        agree(jscompat.js_len, slow.js_len, item)
        for start, end in ((0, 10), (rng.randrange(-30, 30), rng.randrange(-30, 30)), (rng.randrange(-30, 30), None)):
            agree(jscompat.js_slice, slow.js_slice, item, start, end)
        agree(jscompat.utf16_key, slow.utf16_key, item)
        agree(jscompat.js_to_string, slow.js_to_string, item)
        agree(jscompat.js_truthy, slow.js_truthy, item)
        agree(jsvalues.encode_uri_component, slow.encode_uri_component, item)
        agree(common.csv_cell, slow.csv_cell, item)
        other = value(rng)
        agree(jscompat.js_join, slow.js_join, [other, item, other], " | ")
        agree(jsvalues.js_add, slow.js_add, item, other)
        agree(jsvalues.js_add, slow.js_add, other, item)
        figure = number(rng)
        agree(jsvalues.js_add, slow.js_add, figure, other)
        agree(common.csv_cell, slow.csv_cell, figure)
    with pytest.raises(JsURIError):
        jsvalues.encode_uri_component("a" + chr(0xD800))


def test_a_percent_sign_is_escaped_as_encodeuricomponent_escapes_it() -> None:
    assert jsvalues.encode_uri_component("100%") == "100%25"
    assert jsvalues.encode_uri_component("%41") == "%2541"


def test_arrays_join_as_javascript_joins_them_however_deep_they_nest() -> None:
    shallow: list[object] = [1, [None, [2, UNDEFINED]], "x", []]
    assert jscompat.js_join(shallow, "|") == slow.js_join(shallow, "|") == "1|,2,|x|"
    deep: list[object] = ["b", "c"]
    for _ in range(5000):
        deep = [deep]
    assert jscompat.js_join(["a", deep, None], "-") == "a-b,c-"
    assert jscompat.js_to_string([deep, deep]) == "b,c,b,c"


def date_text(rng: random.Random) -> str:
    """Times as toISOString writes them, and every near miss: a field out of range, 24:00, other digits and lengths."""
    year, month, day = rng.randrange(0, 10_000), rng.randrange(0, 14), rng.randrange(0, 33)
    hour, minute, second, millis = rng.randrange(0, 26), rng.randrange(0, 61), rng.randrange(0, 61), rng.randrange(1000)
    if rng.random() < 0.1:
        hour, minute, second, millis = 24, 0, 0, 0
    stamp = f"{year:04d}-{month:02d}-{day:02d}T{hour:02d}:{minute:02d}:{second:02d}.{millis:03d}Z"
    roll = rng.random()
    if roll < 0.15:
        spot = rng.randrange(len(stamp))
        stamp = stamp[:spot] + rng.choice(["\u0663", "\uff11", "x", "", "00", "+", " "]) + stamp[spot + 1 :]
    elif roll < 0.25:
        stamp = stamp[:-1] + rng.choice(["", "+01:00", "z", "-23:59", "+24:00"])
    elif roll < 0.3:
        stamp = "+" + f"{year:06d}" + stamp[4:]
    return stamp


@pytest.mark.parametrize("seed", range(4))
def test_dates_parse_as_the_slow_path_parses_them(seed: int) -> None:
    rng = random.Random(400 + seed)
    for _ in range(20_000):
        stamp = date_text(rng)
        agree(jscompat.js_date_parse, slow.js_date_parse, stamp)


def held_of(rng: random.Random) -> redact.Held:
    """A held-secret scrub: nothing held, or a few values replaced wherever they occur."""
    if rng.random() < 0.5:
        return redact.identity
    secrets = [secretish(rng)[: rng.randrange(1, 12)] or "x" for _ in range(rng.randrange(1, 4))]

    def scrub(text_in: str) -> str:
        for secret in secrets:
            text_in = text_in.replace(secret, "*" * len(secret))
        return text_in

    return scrub


@pytest.mark.parametrize("seed", range(6))
def test_redaction_is_the_slow_paths_over_texts_full_of_near_secrets(seed: int) -> None:
    rng = random.Random(500 + seed)
    for _ in range(6_000):
        item = secretish(rng) if rng.random() < 0.6 else text(rng, 80)
        held = held_of(rng)
        agree(redact.redact_secrets_in_text, slow.redact_secrets_in_text, item, held)
        if not redact.may_hold_secret(item):
            assert redact.redact_patterns(item) == item, item


def test_every_pattern_holds_a_trigger_where_it_matches() -> None:
    patterns = [
        redact._PEM_BEGIN,  # pyright: ignore[reportPrivateUsage]
        *redact._KEY_PREFIXES,  # pyright: ignore[reportPrivateUsage]
        redact._JWT.pattern,  # pyright: ignore[reportPrivateUsage]
        redact._BEARER,  # pyright: ignore[reportPrivateUsage]
        redact._BASIC_AUTH,  # pyright: ignore[reportPrivateUsage]
        redact._KEY_VALUE.pattern,  # pyright: ignore[reportPrivateUsage]
        redact._KEY_SUFFIX_ASSIGNMENT.pattern,  # pyright: ignore[reportPrivateUsage]
        redact._SECRET_FLAG,  # pyright: ignore[reportPrivateUsage]
        redact._URL_USERINFO.pattern,  # pyright: ignore[reportPrivateUsage]
    ]
    rng = random.Random(7)
    matched = 0
    for _ in range(60_000):
        item = secretish(rng)
        for pattern in patterns:
            for found in pattern.finditer(item):
                matched += 1
                assert redact.may_hold_secret(found.group(0)), (pattern.pattern, found.group(0))
    assert matched > 10_000


@pytest.mark.parametrize("seed", range(4))
def test_rows_redact_and_list_their_texts_as_the_slow_path_does(seed: int) -> None:
    rng = random.Random(600 + seed)
    for _ in range(400):
        held = held_of(rng)
        shared = TextRedactor(held)
        for _ in range(8):
            row = value(rng)
            agree(redact.redact_secrets, slow.redact_secrets, row, held)
            assert outcome(shared.value, (row,), {}) == outcome(slow.redact_secrets, (row, held), {}), row
            agree(redact.texts_for_held_scrub, slow.texts_for_held_scrub, row)
            name = key(rng)
            agree(redact.is_secret_name, slow.is_secret_name, name)


@pytest.mark.parametrize("seed", range(3))
def test_scrub_questions_are_the_slow_paths(seed: int, monkeypatch: pytest.MonkeyPatch) -> None:
    rng = random.Random(700 + seed)
    for limits in ((host_module.SCRUB_TEXTS_MAX, host_module.SCRUB_BODY_MAX), (5, 10_000), (50, 200), (3, 40)):
        monkeypatch.setattr(host_module, "SCRUB_TEXTS_MAX", limits[0])
        monkeypatch.setattr(host_module, "SCRUB_BODY_MAX", limits[1])
        monkeypatch.setattr(slow, "SCRUB_TEXTS_MAX", limits[0])
        monkeypatch.setattr(slow, "SCRUB_BODY_MAX", limits[1])
        for _ in range(150):
            texts = [text(rng, 12) for _ in range(rng.randrange(0, 40))]
            if rng.random() < 0.5:
                texts = [item for item in texts if not any(0xD800 <= ord(char) <= 0xDFFF for char in item)]
            agree(host_module.scrub_questions, slow.scrub_questions, texts)


def usage_row(rng: random.Random) -> dict[str, object]:
    """A ledger row that passes isUsageRow, with whatever the other fields may hold."""

    def anything() -> object:
        return rng.choice([number(rng), number(rng), text(rng, 6), None, UNDEFINED, True, [1, "2"], {"x": 1}])

    trigger: dict[str, object] = {"kind": rng.choice(["user", "owner", "routine", "bot", "helper", "other"])}
    for name in ("email", "label", "routineId"):
        if rng.random() < 0.5:
            trigger[name] = rng.choice([text(rng, 6), "private", "Zoe@Example.com", 7, None])
    row: dict[str, object] = {
        "at": rng.choice(["2026-09-0", "2026-10-1"]) + str(rng.randrange(10)) + "T10:00:00.000Z",
        "botId": rng.choice(["b-1", "b-2", "private"]),
        "model": rng.choice(["m-1", "m-2"]),
        "input": number(rng),
        "output": number(rng),
        "trigger": trigger,
    }
    for name in ("botName", "driverKind", "cachedInput", "costUsd", "costSource", "section", "threadId", "extra"):
        if rng.random() < 0.6:
            row[name] = rng.choice(["estimated", anything()]) if name == "costSource" else anything()
    return row


PRICES: list[dict[str, object] | None] = [
    None,
    {"default": {"inputPerMillion": 3, "outputPerMillion": 15}},
    {"claude/m-1": {"inputPerMillion": 2.5, "outputPerMillion": 10, "cachedInputPerMillion": 0.3}, "m-2": None},
]


@pytest.mark.parametrize("seed", range(4))
def test_usage_sums_and_csv_are_the_slow_paths(seed: int) -> None:
    rng = random.Random(800 + seed)
    for _ in range(150):
        rows = [usage_row(rng) for _ in range(rng.randrange(0, 30))]
        prices = rng.choice(PRICES)
        for group_by in summary.USAGE_GROUPINGS:
            agree(summary.summarize_usage, slow.summarize_usage, rows, group_by, prices)
        agree(summary.usage_csv, slow.usage_csv, rows, prices)
        for row in rows:
            for field in ("input", "output", "costUsd"):
                figure = row.get(field, UNDEFINED)
                agree(summary.clean, slow.clean, figure)
                agree(summary.finite_or_null, slow.finite_or_null, figure)


def turn(rng: random.Random, depth: int = 0) -> build.TurnNode:
    """A trace node with whatever its fields may hold, and children."""

    def anything() -> object:
        return rng.choice([number(rng), rng.randrange(100), text(rng, 4), None, UNDEFINED, True, [1], {"a": 1}])

    node = build.TurnNode(
        key=text(rng, 6),
        thread_id=rng.choice([text(rng, 6), "t-1", 5, UNDEFINED]),
        bot_id=rng.choice(["b-1", "b-2", "", 0, None, text(rng, 4)]),
        bot_name=anything(),
        model="m",
        driver_kind=UNDEFINED,
        started_at=rng.choice([float(rng.randrange(10**12)), math.nan, math.inf, -0.0]),
        timed=rng.random() < 0.7,
        running=rng.random() < 0.2,
        status=rng.choice(["ok", "error", UNDEFINED]),
        cost_usd=rng.choice([None, number(rng), 0.25]),
        tokens={"input": anything(), "cachedInput": anything(), "output": anything()},
        usage_status=rng.choice(["complete", "partial", "unavailable", math.nan, UNDEFINED, 0, -0.0]),
        steps=anything(),
        tools=anything(),
        tool_errors=anything(),
        turn_id=rng.choice([UNDEFINED, "u-1", "", text(rng, 5)]),
        ended_at=rng.choice([UNDEFINED, None, float(rng.randrange(10**12)), "x", math.nan]),
        trigger=rng.choice([UNDEFINED, None, {"kind": "user"}, {"kind": "routine"}, {"kind": "__proto__"}, "s", 3]),
    )
    if depth < 3:
        node.children = [turn(rng, depth + 1) for _ in range(rng.choice([0, 0, 1, 3]))]
    return node


@pytest.mark.parametrize("seed", range(4))
def test_trace_summaries_are_the_slow_paths(seed: int) -> None:
    rng = random.Random(900 + seed)
    for _ in range(3_000):
        root = turn(rng)
        now = float(rng.randrange(10**12))
        agree(build.summarize_root, slow.summarize_root, root, "t", now)


@pytest.mark.parametrize("seed", range(3))
def test_a_shared_copy_is_the_row_itself_in_value_order_and_type(seed: int) -> None:
    rng = random.Random(1000 + seed)
    shared = SharedStrings(limit=200)
    for _ in range(3_000):
        row = value(rng)
        copy = shared.row(row, rng.randrange(0, 2))
        assert _shape(copy) == _shape(row)


def _shape(item: object) -> object:
    """The value with each leaf's type beside it (True and 1, 0.0 and -0.0 and 0, NaNs told apart), keys in order."""
    if isinstance(item, dict):
        return ("dict", [(name, _shape(child)) for name, child in cast(dict[str, Any], item).items()])
    if isinstance(item, list | tuple):
        return (type(item).__name__, [_shape(child) for child in cast(list[Any], item)])
    if isinstance(item, float):
        return ("float", struct.pack("<d", item))
    if isinstance(item, build.TurnNode):
        return ("TurnNode", id(item))
    return (
        type(item).__name__,
        "undefined" if item is UNDEFINED else repr(item) if isinstance(item, JsFunction) else item,
    )
