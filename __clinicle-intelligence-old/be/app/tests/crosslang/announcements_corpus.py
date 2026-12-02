"""Inputs for the announcements parity test: feeds, addresses, dates and store scripts both runtimes are run over.

The feeds are a valid base feed with one value replaced at every position by every value of a palette chosen to hit
each rule's edges (lengths in UTF-16 units, forbidden and whitespace characters, JavaScript's `$` and `\\d`, key order,
`__proto__`, zod's union and abort rules), plus seeded random combinations and hand-written JSON texts.
"""

from __future__ import annotations

import base64
import copy
import json
import random
from collections.abc import Iterator
from typing import Final

PREFIX: Final = "https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/announcements/"
NOW: Final = "2026-11-24T12:00:00Z"

FULL_CARD: Final[dict[str, object]] = {
    "id": "full-card",
    "kind": "sponsor",
    "label": {"en": "New", "fr": "Nouveau", "pt-br": "Novo"},
    "title": "A title",
    "body": "First line.\nSecond line.",
    "image": {"url": PREFIX + "pictures/a.png", "alt": "A picture"},
    "primary": {"label": "Open", "action": {"open_url": "https://example.com/page"}},
    "secondary": {"label": {"en": "Settings", "de": "Einstellungen"}, "action": {"open": "api_keys"}},
    "starts": "2026-11-01T00:00:00Z",
    "ends": "2026-12-31T00:00:00.500+01:00",
    "audience": {
        "minVersion": "0.1.0",
        "maxVersion": "9.9.9",
        "platforms": ["mac", "linux"],
        "surfaces": ["desktop"],
        "plans": ["none"],
        "people": "new",
        "languages": ["en", "de"],
        "when": ["no_api_key"],
        "later": {"nested": [1, "two"]},
    },
}
MARK_CARD: Final[dict[str, object]] = {
    "id": "mark-card",
    "kind": "tip",
    "title": "Tip",
    "body": "Short.",
    "image": {"mark": "claude"},
    "primary": {"label": "Go", "action": {"open": "my_cloud"}},
    "ends": "2027-01-01T00:00:00Z",
}
PLAIN_CARD: Final[dict[str, object]] = {
    "id": "p1",
    "kind": "product",
    "title": "Plain",
    "body": "Body.",
    "primary": {"label": "Open", "action": {"open_url": "https://example.org"}},
    "ends": "2026-11-30T00:00:00Z",
}
BASE_FEED: Final[dict[str, object]] = {
    "$schema": "./announcements.schema.json",
    "version": 1,
    "updatedAt": "2026-11-20T00:00:00Z",
    "cards": [FULL_CARD, MARK_CARD, PLAIN_CARD],
}

_WHITESPACE = [
    "\t", "\n", "\v", "\f", "\r", " ", "\u00a0", "\u1680", "\u2000", "\u200a", "\u2028", "\u2029", "\u202f",
    "\u205f", "\u3000", "\ufeff", "\x1c", "\x85", "\u180e",
]  # fmt: skip
_EDGE_CHARS = [
    "\x00", "\x09", "\x0a", "\x0b", "\x1f", "\x7f", "\x9f", "\xa0", "\u200a", "\u200b", "\u200f", "\u2010", "\u202a",
    "\u202e", "\u202f", "\u2060", "\u2069", "\u206a", "\ufeff", "\ufffd", "\ud800", "\udfff", "\U0001f600",
]  # fmt: skip

DATES: Final = [
    "2026-12-31T00:00:00Z", "2026-12-31T00:00:00.000Z", "2026-12-31T00:00:00.1234567Z", "2026-12-31T00:00:00.9Z",
    "2026-12-31T00:00Z", "2026-12-31", "2026-12-31T00:00:00+05:30", "2026-12-31T00:00:00+0530",
    "2026-12-31T00:00:00z", "2026-02-29T00:00:00Z", "2024-02-29T00:00:00Z", "2000-02-29T00:00:00Z",
    "1900-02-29T00:00:00Z", "2026-12-31T24:00:00Z", "2026-12-31T23:59:60Z", "2026-12-31T00:00:00-23:59",
    "2026-12-31T00:00:00+24:00", "2026-12-31t00:00:00Z", " 2026-12-31T00:00:00Z", "2026-12-31T00:00:00Z\n",
    "\u0662\u0660\u0662\u0666-12-31T00:00:00Z", "0000-01-01T00:00:00Z", "9999-12-31T23:59:59.999Z",
    "2026-11-24T12:00:00Z", "2026-11-24T12:00:00.001Z", "2026-11-24T11:59:59.999Z", "2026-11-25T12:00:00Z",
    "2026-11-25T12:00:00.001Z", "2026-11-25T13:00:00+01:00", "2026-04-31T00:00:00Z", "2026-13-01T00:00:00Z",
    "2026-00-10T00:00:00Z", "2026-1-01T00:00:00Z", "+002026-12-31T00:00:00Z", "2026-11-01T00:00:00Z",
    "2027-06-15T08:30:00.25-07:00",
]  # fmt: skip

URLS: Final = [
    "https://example.com/", "https://example.com", "http://example.com/", "https://localhost/",
    "https://example.com./", "https://u@example.com/", "https://:p@example.com/", "https://@example.com/",
    "https://exa mple.com/", "https://example.com/a b", "https:example.com/x", "https:\\\\example.com\\x",
    "HTTPS://EXAMPLE.COM/", "https://1.2.3/", "https://[::1]/", "https://[::ffff:1.2.3.4]/", "https://b\u00fccher.de/",
    "https://xn--bcher-kva.de/", "https://exa%41mple.com/", "https://example.com:99999/", "https://example.com:443/",
    "https://example..com/", "https://.example.com/", "https://example.com/\u200b", "https://example.com/\ud800",
    "https://\ud800.example.com/", "javascript:alert(1)", "//example.com/", "https://example.com/" + "a" * 480,
    "https://example.com/" + "a" * 481, "https://example.com/" + "\U0001f600" * 240, "https://exam\u00adple.com/",
    "https://example.com/\u00a0", "https://xn--.com/", "https://a.b/", "https://a/", "https://%2e.com/",
    "https://ex\u0000ample.com/", "https://example.com#frag", "https://example.com?q=1", "ftp://example.com/",
    "https://EXAMPLE.com\u3002/", "https://example.com\uff0e/", "https://0x7f.0.0.1/", "https://192.168.1.256/",
    PREFIX + "a.png", PREFIX + "dir/a.webp", PREFIX + "A.png", PREFIX + "../a.png", PREFIX + "a/./b.png",
    PREFIX + "a//b.png", PREFIX + "a.gif", PREFIX + ".png", PREFIX + "a.PNG", PREFIX + "a.png?x=1",
    PREFIX + "a.png#f", PREFIX + "%2e%2e/a.png", PREFIX[:-1], PREFIX.replace("https", "HTTPS") + "a.png",
    PREFIX + "a.jpeg", PREFIX + "a.jpg", PREFIX + "a b.png", PREFIX + "a.png\n", PREFIX + "-a.png", PREFIX + "_a.png",
    PREFIX + "a" * 400 + ".png", PREFIX + "a" * 500 + ".png",
]  # fmt: skip


def _strings() -> list[object]:
    values: list[object] = ["", "x", "ok", "Hello there"]
    for limit in (3, 16, 24, 40, 60, 120, 200, 240, 500):
        values += ["x" * limit, "x" * (limit + 1), "\U0001f600" * (limit // 2), "\U0001f600" * (limit // 2) + "x"]
    values += [f"a{char}b" for char in _EDGE_CHARS]
    values += [f"{char}ab" for char in _WHITESPACE] + [f"ab{char}" for char in _WHITESPACE]
    values += ["a\nb\nc", "a\nb\nc\nd", "a\n\nb", "\n", "a\r\nb", "abc\n"]
    values += ["abc", "ab", "a" * 40, "a" * 41, "-ab", "Abc", "ab_c", "a-b", "abc-", "\u0661\u0662\u0663", "abc\n"]
    values += ["sponsor", "Sponsor", "sponsor ", "product", "tip", "api_keys", "my_cloud", "claude", "kiro", "Claude"]
    return values + DATES + URLS


def _maps() -> list[object]:
    keys = ["en", "EN", "en-us", "en-US", "zh-tw", "eng", "engl", "e", "pt-br12345678", "en-", "__proto__", "1",
            "constructor", "en\n", "de", "toString"]  # fmt: skip
    values: list[object] = [{key: "Text"} for key in keys]
    values += [{"en": "Text", key: "Text"} for key in keys]
    values += [{"de": "x", "en": "y"}, {"en": " y"}, {"en": ""}, {"en": 5}, {"en": "y", "de": None}, {}]
    values.append({f"l{index:02d}"[:2] + chr(97 + index % 26): "x" for index in range(18)} | {"en": "x"})
    values.append({"en": "x", **{f"a{chr(97 + index)}": "x" for index in range(16)}})
    values.append({"en": "x", **{f"a{chr(97 + index)}": "x" for index in range(17)}})
    return values


def palette() -> list[object]:
    others: list[object] = [None, True, False, 0, 1, -1, 1.5, 2, [], [1], ["x"], {}, {"x": 1}]
    others += [
        {"open_url": "https://example.com/"}, {"open": "api_keys"}, {"open": "bogus"},
        {"open_url": "https://example.com/", "open": "api_keys"}, {"open": "my_cloud", "x": 1}, {"open_url": 5},
        {"open_url": "http://example.com/"}, {"open_url": "x" * 501}, {"url": PREFIX + "a.png"}, {"mark": "codex"},
        {"url": PREFIX + "a.png", "alt": {"en": "A"}, "extra": 1}, {"url": "bad", "mark": "claude"}, {"mark": "x"},
        {"url": PREFIX + "a.png", "mark": "claude"}, {"platforms": []}, {"platforms": ["x" * 41]},
        {"platforms": ["x"] * 41}, {"people": 5}, {"zeta": {"deep": [1, {"__proto__": 1}]}},
        {"2": 1, "1": 2, "b": 3}, {"__proto__": {"a": 1}, "b": 2}, {"languages": ["en", 5]}, {"minVersion": ""},
        {"when": "no_api_key"}, {"label": "Go", "action": {"open": "new_bot"}},
        {"label": "", "action": {"open": "new_bot"}},
        {"label": "Go"}, {"action": {"open": "new_bot"}}, {"label": "Go", "action": {"open": "new_bot"}, "more": True},
    ]  # fmt: skip
    return _strings() + _maps() + others


def _positions(value: object, path: tuple[object, ...] = ()) -> Iterator[tuple[object, ...]]:
    yield path
    if isinstance(value, dict):
        for key, item in value.items():  # pyright: ignore[reportUnknownVariableType]
            yield from _positions(item, (*path, key))
    elif isinstance(value, list):
        for index, item in enumerate(value):  # pyright: ignore[reportUnknownVariableType, reportUnknownArgumentType]
            yield from _positions(item, (*path, index))


_DELETE: Final = object()


def _replaced(feed: object, path: tuple[object, ...], value: object) -> object:
    if not path:
        return copy.deepcopy(value)
    out = copy.deepcopy(feed)
    parent: object = out
    for part in path[:-1]:
        parent = parent[part]  # type: ignore[index]
    if value is _DELETE:
        del parent[path[-1]]  # type: ignore[index, attr-defined]
    else:
        parent[path[-1]] = copy.deepcopy(value)  # type: ignore[index]
    return out


def _dump(value: object) -> str:
    return json.dumps(value, ensure_ascii=True, allow_nan=False)


def feeds() -> list[str]:
    values = palette()
    texts: list[str] = [_dump(BASE_FEED)]
    for path in _positions(BASE_FEED):
        if path:
            texts.append(_dump(_replaced(BASE_FEED, path, _DELETE)))
        texts.extend(_dump(_replaced(BASE_FEED, path, value)) for value in values)
    rng = random.Random(20261124)
    positions = [path for path in _positions(BASE_FEED) if path]
    for _ in range(600):
        feed: object = copy.deepcopy(BASE_FEED)
        for _ in range(rng.randint(2, 4)):
            live = [path for path in positions if _exists(feed, path)]
            feed = _replaced(feed, rng.choice(live), rng.choice([*values, _DELETE]))
        texts.append(_dump(feed))
    many = copy.deepcopy(BASE_FEED)
    many["cards"] = [dict(PLAIN_CARD, id=f"card-{index}") for index in range(25)] + [PLAIN_CARD]
    texts.append(_dump(many))
    duplicated = copy.deepcopy(BASE_FEED)
    duplicated["cards"] = [PLAIN_CARD, {"broken": True}, PLAIN_CARD, dict(PLAIN_CARD, id="p2"), PLAIN_CARD]
    texts.append(_dump(duplicated))
    return texts + RAW_TEXTS


def _exists(value: object, path: tuple[object, ...]) -> bool:
    for part in path:
        in_object = isinstance(value, dict) and part in value
        in_list = isinstance(value, list) and isinstance(part, int) and part < len(value)  # pyright: ignore[reportUnknownArgumentType]
        if not (in_object or in_list):
            return False
        value = value[part]  # type: ignore[index]
    return True


_HEAD: Final = '{"version":1,"updatedAt":"2026-11-20T00:00:00Z","cards":['
_CARD_HEAD: Final = (
    '{"id":"raw","kind":"tip","title":"T","body":"B","primary":{"label":"Go","action":{"open":"my_cloud"}},'
    '"ends":"2026-12-31T00:00:00Z","audience":'
)
RAW_TEXTS: Final = [
    '{"version":1,"updatedAt":"2026-11-20T00:00:00Z","cards":[],"version":2}',
    '{"version":2,"updatedAt":"2026-11-20T00:00:00Z","cards":[],"version":1}',
    '{"version":1e0,"updatedAt":"2026-11-20T00:00:00Z","cards":[]}',
    '{"version":1.0000000000000001,"updatedAt":"2026-11-20T00:00:00Z","cards":[]}',
    '{"version":10e-1,"updatedAt":"2026-11-20T00:00:00Z","cards":[]}',
    '{"version":-0,"updatedAt":"2026-11-20T00:00:00Z","cards":[]}',
    _HEAD + _CARD_HEAD + '{"x":12345678901234567890,"y":1e400,"z":-0,"w":-1e-400,"v":0.1,"u":1e21}}]}',
    _HEAD + _CARD_HEAD + '{"x":' + "[" * 400 + "]" * 400 + "}}]}",
    _HEAD + _CARD_HEAD + '{"x":"\\ud83d\\ude00","y":"\\ud83d","z":"\\u0000"}}]}',
    _HEAD + _CARD_HEAD + '{"a":1,"a":2,"9":3,"10":4,"4294967295":5,"4294967294":6,"01":7,"-1":8}}]}',
    "\ufeff" + _dump(BASE_FEED), _dump(BASE_FEED) + " \n\t", " " + _dump(BASE_FEED), _dump(BASE_FEED) + "x",
    "NaN", "[]", "null", '"str"', "{}", "1", "", "{", _HEAD + "]}", _HEAD + "NaN]}", _HEAD + "Infinity]}",
    _HEAD + "1,]}", _HEAD + '"\x01"]}',
]  # fmt: skip


DECODE: Final = [
    base64.b64encode(data).decode("ascii")
    for data in [
        b"plain", b"\xef\xbb\xbfbom", b"\xef\xbb\xbf\xef\xbb\xbftwo", b"a\xffb", b"\xe2\x82", b"\xe2\x82A",
        b"\xf0\x9f\x98", b"\xf0\x9f\x98\x80", b"\xed\xa0\x80", b"\xc0\xaf", b"\xf4\x90\x80\x80", b"\x80\x80",
        b"\xe0\x80\x80", b"\xf8\x88\x80\x80\x80", "caf\u00e9 \U0001f600".encode(),
    ]
]  # fmt: skip
NUMBERS: Final = [
    "", " ", "70000", " 70000 ", "65536", "65537", "1e5", "0x10", "0X1f", "0o17", "0b101", "-0x10", "+5", "-5",
    "5.", ".5", "1_000", "Infinity", "-Infinity", "+Infinity", "infinity", "NaN", "10, 10", "abc", "\u00a01\u00a0",
    "\u20281", "1e400", "-0", "00012", "0.0000001", "123456789012345678901234567890",
]  # fmt: skip
TRIMS: Final = [f"{char}x{char}" for char in [*_WHITESPACE, *_EDGE_CHARS]] + ["x", "", " ", "\u180ex"]
JSON_TEXTS: Final = [*RAW_TEXTS, '{"a":[1,2,{"b":null}]}', '"\\ud800"', "[1e400]", "[-0]", "[0.1]", "[1e21]"]
