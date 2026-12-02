"""The Python announcements code against the Node server's own, over the same inputs, compared byte for byte.

One Node process (announcements_driver.ts) runs be/ai/shared/announcements.ts and be/ai/server/announcements/feed.ts
over everything in announcements_corpus.py and the store scripts below; each test compares one part of its answer.

Compared exactly: what each feed parses to (the JSON text of the result, the skipped cards' messages and the cards
still live), each address and date check, each store answer, the cache file's bytes and every log line. The one log
text normalized is the reason a cached copy could not be read: it quotes the JSON parser's own error, which differs
between V8 and Python, and the outcome (the copy is ignored) is compared.
"""

from __future__ import annotations

import asyncio
import base64
import json
import math
import re
import subprocess
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.announcements.schema import (
    _ISO_DATETIME,  # pyright: ignore[reportPrivateUsage]
    FeedError,
    feed_from_json,
    is_announcement_image_url,
    is_https_url,
    iso_datetime_ms,
    live_cards,
    parse_announcement_feed,
)
from clinicle_app.announcements.store import (
    ANNOUNCEMENTS_DISABLE_ENV,
    ANNOUNCEMENTS_ENABLE_ENV,
    ANNOUNCEMENTS_FETCH_TIMEOUT_MS,
    ANNOUNCEMENTS_FIRST_WAIT_MS,
    ANNOUNCEMENTS_MAX_BYTES,
    ANNOUNCEMENTS_RETRY_MS,
    ANNOUNCEMENTS_TTL_MS,
    AnnouncementStore,
    DownloadError,
    Reply,
    announcements_cache_path,
)
from clinicle_app.core.jscompat import (
    JsonSyntaxError,
    js_has_whitespace,
    js_json_dumps,
    js_json_loads,
    js_number,
    js_string_to_number,
    js_trim,
    utf8_decode,
)

from ..contract.launcher import node_24
from ..unit.fake_feed import FakeReply
from . import announcements_corpus as corpus

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("announcements_driver.ts")
NOW_MS = int(iso_datetime_ms(corpus.NOW))
TTL = ANNOUNCEMENTS_TTL_MS
RETRY = ANNOUNCEMENTS_RETRY_MS
BUNDLED = {"version": 1, "updatedAt": "2026-11-01T00:00:00Z", "cards": []}


def _feed(updated_at: str, cards: list[object]) -> str:
    return json.dumps({"version": 1, "updatedAt": updated_at, "cards": cards}, ensure_ascii=True)


def _card(card_id: str, **extra: object) -> dict[str, object]:
    return {**corpus.PLAIN_CARD, "id": card_id, "ends": "2026-12-31T00:00:00Z", **extra}


GOOD = _feed("2026-11-24T09:00:00Z", [corpus.FULL_CARD, corpus.MARK_CARD, _card("good")])
STALE_CACHE = json.dumps(
    {"fetchedAtMs": NOW_MS - 2 * TTL, "feed": json.loads(_feed("2026-11-20T00:00:00Z", [_card("kept")]))}
)


def _padded(size: int) -> str:
    text = _feed("2026-11-24T09:00:00Z", [_card("sized")])
    return text + " " * (size - len(text))


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


FAILURES: dict[str, dict[str, object]] = {
    "offline": {"throw": "fetch failed"},
    "rate-limited": {"status": 429, "body": "rate limited"},
    "server-error": {"status": 500, "body": GOOD},
    "redirect": {"status": 302, "headers": {"location": "https://example.com/"}},
    "too-large": {"body": "x" * (70 * 1024)},
    "declared-too-large": {"body": GOOD, "headers": {"content-length": "70000"}},
    "declared-nonsense": {"body": GOOD, "headers": {"content-length": "abc"}},
    "not-json": {"body": "<html>"},
    "wrong-version": {"body": json.dumps({"version": 2, "updatedAt": "2026-12-01T00:00:00Z", "cards": []})},
    "future": {"body": _feed("2026-11-26T00:00:00Z", [])},
    "bom": {"bodyBase64": _b64(b"\xef\xbb\xbf" + GOOD.encode())},
    "bad-utf8": {"bodyBase64": _b64(GOOD.replace('"Plain"', '"Pl\\u00e9in"').encode().replace(b"\\u00e9", b"\xff"))},
    "exactly-the-cap": {"body": _padded(ANNOUNCEMENTS_MAX_BYTES)},
    "one-past-the-cap": {"body": _padded(ANNOUNCEMENTS_MAX_BYTES + 1)},
}


def _failure_scenario(name: str, answer: dict[str, object]) -> dict[str, object]:
    return {
        "name": f"failure-{name}",
        "steps": [
            {"do": "writeCache", "text": STALE_CACHE},
            {"do": "store"},
            {"do": "respond", "with": [answer]},
            {"do": "cardsForPage"},
            {"do": "refresh"},
            {"do": "cards"},
            {"do": "fetches"},
            {"do": "advance", "ms": RETRY + 1},
            {"do": "refresh"},
            {"do": "fetches"},
            {"do": "readCache"},
        ],
    }


def _cache_scenario(name: str, text: str, **store: object) -> dict[str, object]:
    return {
        "name": f"cache-{name}",
        "steps": [
            {"do": "writeCache", "text": text},
            {"do": "store", **store},
            {"do": "respond", "with": [{"throw": "fetch failed"}]},
            {"do": "cards"},
            {"do": "cardsForPage"},
            {"do": "fetches"},
            {"do": "readCache"},
        ],
    }


VALID_FEED = json.loads(_feed("2026-11-20T00:00:00Z", [_card("cached")]))
SCENARIOS: list[dict[str, Any]] = [
    {
        "name": "download-and-restart",
        "steps": [
            {"do": "store"},
            {"do": "respond", "with": [{"body": GOOD}]},
            {"do": "cardsForPage"},
            {"do": "readCache"},
            {"do": "fetches"},
            {"do": "store"},
            {"do": "cards"},
            {"do": "fetches"},
        ],
    },
    {
        "name": "hourly",
        "steps": [
            {"do": "store"},
            {"do": "respond", "with": [{"body": GOOD}]},
            {"do": "cardsForPage"},
            {"do": "cardsForPage"},
            {"do": "advance", "ms": TTL - 1000},
            {"do": "cardsForPage"},
            {"do": "fetches"},
            {"do": "advance", "ms": 2000},
            {"do": "refresh"},
            {"do": "fetches"},
            {"do": "refresh", "force": True},
            {"do": "refresh", "ttlMs": 0},
            {"do": "fetches"},
        ],
    },
    *[_failure_scenario(name, answer) for name, answer in FAILURES.items()],
    {
        "name": "no-answer-in-time",
        "steps": [
            {"do": "store", "timeoutMs": 80},
            {"do": "respond", "with": [{"hang": True}]},
            {"do": "cardsForPage", "firstWaitMs": 20},
            {"do": "settle"},
            {"do": "cards"},
            {"do": "fetches"},
        ],
    },
    {
        "name": "older-copy",
        "steps": [
            {"do": "store"},
            {"do": "respond", "with": [{"body": _feed("2026-11-24T09:00:00Z", [])}]},
            {"do": "refresh"},
            {"do": "store"},
            {"do": "respond", "with": [{"body": _feed("2026-11-23T00:00:00Z", [_card("pulled-back")])}]},
            {"do": "cardsForPage"},
            {"do": "readCache"},
        ],
    },
    {
        "name": "skips-and-expiry",
        "steps": [
            {"do": "store"},
            {
                "do": "respond",
                "with": [
                    {
                        "body": _feed(
                            "2026-11-24T09:00:00Z",
                            [
                                _card("good"),
                                _card("bad", primary={"label": "Go", "action": {"run": "x"}}),
                                _card("over", ends="2026-11-24T11:00:00Z"),
                                _card("soon", ends="2026-11-24T12:00:01Z"),
                                _card("good"),
                                {"id": "x"},
                            ],
                        )
                    }
                ],
            },
            {"do": "cardsForPage"},
            {"do": "advance", "ms": 1000},
            {"do": "cards"},
        ],
    },
    {
        "name": "unicode",
        "steps": [
            {"do": "store"},
            {
                "do": "respond",
                "with": [
                    {
                        "body": _feed(
                            "2026-11-24T09:00:00Z",
                            [
                                _card("astral", title="\U0001f600" * 30, body="e\u0301 \ud800 \u00e9"),
                                _card("keys", audience={"2": 1, "1": 2, "b": {"__proto__": 1, "c": [1e21, 0.1]}}),
                            ],
                        )
                    }
                ],
            },
            {"do": "cardsForPage"},
            {"do": "readCache"},
        ],
    },
    {
        "name": "not-switched-on",
        "bundled": json.loads(_feed("2026-11-01T00:00:00Z", [_card("bundled")])),
        "steps": [
            {"do": "store", "env": {}},
            {"do": "respond", "with": [{"body": GOOD}]},
            {"do": "cardsForPage"},
            {"do": "refresh", "force": True},
            {"do": "cards"},
            {"do": "fetches"},
            {"do": "readCache"},
        ],
    },
    {
        "name": "disabled",
        "steps": [
            {"do": "store", "env": {ANNOUNCEMENTS_ENABLE_ENV: "1", ANNOUNCEMENTS_DISABLE_ENV: "1"}},
            {"do": "respond", "with": [{"body": GOOD}]},
            {"do": "cardsForPage"},
            {"do": "refresh", "force": True},
            {"do": "cards"},
            {"do": "fetches"},
            {"do": "readCache"},
        ],
    },
    {
        "name": "bundled-while-offline",
        "bundled": json.loads(_feed("2026-11-01T00:00:00Z", [_card("bundled")])),
        "steps": [
            {"do": "store"},
            {"do": "respond", "with": [{"throw": "fetch failed"}]},
            {"do": "cardsForPage"},
            {"do": "fetches"},
        ],
    },
    _cache_scenario("garbage", "garbage"),
    _cache_scenario("null", "null"),
    _cache_scenario("array", "[]"),
    _cache_scenario("string", '"x"'),
    _cache_scenario("number", "1"),
    _cache_scenario("feed-number", '{"feed":5}'),
    _cache_scenario("bad-time", json.dumps({"fetchedAtMs": "x", "feed": VALID_FEED})),
    _cache_scenario("infinite-time", '{"fetchedAtMs":1e400,"feed":' + json.dumps(VALID_FEED) + "}"),
    _cache_scenario("fresh", json.dumps({"fetchedAtMs": NOW_MS - 1000, "feed": VALID_FEED})),
    _cache_scenario("from-the-future", json.dumps({"fetchedAtMs": NOW_MS + 5 * TTL, "feed": VALID_FEED})),
    _cache_scenario("bom", "\ufeff" + json.dumps({"fetchedAtMs": NOW_MS - 1000, "feed": VALID_FEED})),
    _cache_scenario("too-big", json.dumps({"fetchedAtMs": NOW_MS - 1000, "feed": VALID_FEED}), maxBytes=100),
    _cache_scenario(
        "older-than-bundle",
        json.dumps({"fetchedAtMs": NOW_MS - 1000, "feed": VALID_FEED}),
        bundled=json.loads(_feed("2026-11-21T00:00:00Z", [_card("bundled")])),
    ),
]
for scenario in SCENARIOS:
    scenario.setdefault("startMs", NOW_MS)
    scenario.setdefault("bundled", BUNDLED)
    # Switched on, unless a step says what its store's environment is.
    scenario["steps"] = [
        {"env": {ANNOUNCEMENTS_ENABLE_ENV: "1"}, **step} if step["do"] == "store" else step
        for step in scenario["steps"]
    ]


@pytest.fixture(scope="module")
def node_answers() -> dict[str, Any]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    request = {
        "nowMs": NOW_MS,
        "feeds": corpus.feeds(),
        "urls": corpus.URLS,
        "dates": corpus.DATES,
        "decode": corpus.DECODE,
        "numbers": corpus.NUMBERS,
        "trims": corpus.TRIMS,
        "json": corpus.JSON_TEXTS,
        "scenarios": SCENARIOS,
    }
    with tempfile.TemporaryDirectory(prefix="omb-parity-home-") as home:
        env = {"HOME": home, "OMB_DATA_DIR": home, "TZ": "UTC", "PATH": str(Path(node).parent)}
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps(request, ensure_ascii=True),
            capture_output=True,
            text=True,
            env=env,
            cwd=DRIVER.parent,
            timeout=300,
            check=False,
        )
    assert result.returncode == 0, result.stderr[-3000:]
    answers = cast(dict[str, Any], json.loads(result.stdout))
    answers["_request"] = request
    return answers


def _mismatches(name: str, inputs: list[Any], node: list[Any], python: list[Any]) -> str:
    assert len(node) == len(python) == len(inputs)
    wrong = [index for index, (left, right) in enumerate(zip(node, python, strict=True)) if left != right]
    lines = [f"{len(wrong)} of {len(inputs)} {name} differ"]
    for index in wrong[:5]:
        lines += [
            f"- input:  {inputs[index]!r:.400}",
            f"  node:   {node[index]!r:.400}",
            f"  python: {python[index]!r:.400}",
        ]
    return "\n".join(lines) if wrong else ""


def _py_feed(text: str) -> str:
    try:
        value = js_json_loads(text)
    except JsonSyntaxError:
        return "SyntaxError"
    parsed = parse_announcement_feed(value, now_ms=NOW_MS)
    if isinstance(parsed, FeedError):
        body: dict[str, object] = {"result": {"ok": False, "error": parsed.error}, "live": None}
    else:
        result = {"ok": True, "feed": parsed.feed.to_json(), "skipped": list(parsed.skipped)}
        body = {"result": result, "live": live_cards(parsed.feed.cards, NOW_MS)}
    return cast(str, js_json_dumps(body))


def _compare(node_answers: dict[str, Any], key: str, python: Callable[[Any], Any]) -> None:
    inputs = node_answers["_request"][key]
    problems = _mismatches(key, inputs, node_answers[key], [python(item) for item in inputs])
    assert not problems, problems


def test_every_feed_parses_to_the_same_bytes(node_answers: dict[str, Any]) -> None:
    _compare(node_answers, "feeds", _py_feed)


def test_every_address_is_judged_alike(node_answers: dict[str, Any]) -> None:
    _compare(node_answers, "urls", lambda url: [is_https_url(url), is_announcement_image_url(url)])


def test_every_date_is_accepted_and_read_alike(node_answers: dict[str, Any]) -> None:
    inputs = node_answers["_request"]["dates"]
    node = [[accepted, parsed if accepted else None] for accepted, parsed in node_answers["dates"]]
    python: list[list[object]] = []
    for value in inputs:
        accepted = bool(_ISO_DATETIME.search(value))
        ms = iso_datetime_ms(value)
        python.append([accepted, (int(ms) if not math.isnan(ms) else None) if accepted else None])
    problems = _mismatches("dates", inputs, node, python)
    assert not problems, problems


def test_bytes_decode_alike(node_answers: dict[str, Any]) -> None:
    def decode(encoded: str) -> list[str]:
        data = base64.b64decode(encoded)
        return [utf8_decode(data, strip_bom=True), utf8_decode(data, strip_bom=False)]

    _compare(node_answers, "decode", decode)


def test_header_numbers_read_alike(node_answers: dict[str, Any]) -> None:
    def number(text: str) -> str:
        value = js_string_to_number(text)
        if math.isnan(value):
            return "NaN"
        return "-0" if value == 0 and math.copysign(1, value) < 0 else js_number(value)

    _compare(node_answers, "numbers", number)


def test_whitespace_is_trimmed_and_found_alike(node_answers: dict[str, Any]) -> None:
    _compare(node_answers, "trims", lambda text: [js_trim(text), js_has_whitespace(text)])


def test_json_texts_parse_alike(node_answers: dict[str, Any]) -> None:
    def parse(text: str) -> str:
        try:
            return js_json_dumps(js_json_loads(text)) or "undefined"
        except JsonSyntaxError:
            return "SyntaxError"

    _compare(node_answers, "json", parse)


_CACHE_READ_ERROR = re.compile(r"could not read the cached copy \(.*\)$")


def _normalized_logs(lines: list[str]) -> list[str]:
    return [_CACHE_READ_ERROR.sub("could not read the cached copy (...)", line) for line in lines]


async def _run_py_scenario(scenario: dict[str, Any]) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="omb-parity-py-") as name:
        data_dir = Path(name)
        cache = announcements_cache_path(data_dir)
        clock = [int(scenario["startMs"])]
        fetches = [0]
        queue: list[dict[str, Any]] = []
        logs: list[str] = []
        records: list[dict[str, object]] = []

        async def scripted(_url: str, _headers: object) -> Reply:
            fetches[0] += 1
            if not queue:
                raise AssertionError("the store fetched, and the scenario scripted no answer")
            answer = queue.pop(0) if len(queue) > 1 else queue[0]
            if answer.get("hang"):
                await asyncio.Event().wait()
            if "throw" in answer:
                raise DownloadError(answer["throw"])
            body = base64.b64decode(answer["bodyBase64"]) if "bodyBase64" in answer else answer.get("body", "").encode()
            return FakeReply(status=answer.get("status", 200), headers=answer.get("headers", {}), body=body)

        store: AnnouncementStore | None = None
        for step in scenario["steps"]:
            kind = step["do"]
            if kind == "store":
                store = AnnouncementStore(
                    data_dir=data_dir,
                    bundled=feed_from_json(step.get("bundled", scenario["bundled"])),
                    transport=scripted,
                    env=step.get("env", {}),
                    now=lambda: clock[0],
                    timeout_ms=step.get("timeoutMs", ANNOUNCEMENTS_FETCH_TIMEOUT_MS),
                    max_bytes=step.get("maxBytes", ANNOUNCEMENTS_MAX_BYTES),
                    log=logs.append,
                )
                continue
            if kind == "respond":
                queue[:] = step["with"]
            elif kind == "advance":
                clock[0] += step["ms"]
            elif kind == "writeCache":
                cache.parent.mkdir(parents=True, exist_ok=True)
                cache.write_bytes(step["text"].encode("utf-8"))
            elif kind == "readCache":
                text = utf8_decode(cache.read_bytes(), strip_bom=False) if cache.exists() else None
                records.append({"step": kind, "text": text})
            elif kind == "fetches":
                records.append({"step": kind, "count": fetches[0]})
            else:
                assert store is not None
                if kind == "cardsForPage":
                    cards = await store.cards_for_page(step.get("firstWaitMs", ANNOUNCEMENTS_FIRST_WAIT_MS))
                    records.append({"step": kind, "cards": js_json_dumps(cards)})
                elif kind == "refresh":
                    feed = await store.refresh(force=bool(step.get("force")), ttl_ms=step.get("ttlMs", TTL))
                    records.append({"step": kind, "feed": js_json_dumps(feed.to_json())})
                elif kind == "cards":
                    records.append({"step": kind, "cards": js_json_dumps(store.cards())})
                elif kind == "settle":
                    inflight = store._inflight  # pyright: ignore[reportPrivateUsage]
                    if inflight is not None:
                        await inflight
                else:
                    raise AssertionError(f"unknown step {kind}")
        return {"records": records, "logs": logs}


@pytest.mark.parametrize("index", range(len(SCENARIOS)), ids=[scenario["name"] for scenario in SCENARIOS])
def test_each_store_script_answers_and_logs_alike(node_answers: dict[str, Any], index: int) -> None:
    node = node_answers["scenarios"][index]
    python = asyncio.run(_run_py_scenario(SCENARIOS[index]))
    assert python["records"] == node["records"]
    assert _normalized_logs(python["logs"]) == _normalized_logs(node["logs"])
