"""The announcements feed's format, as the server reads a download: a port of be/ai/shared/announcements.ts.

Only the lenient reading is here, the one an install applies to the downloaded file. The strict reading is what CI
holds the file to (devops/scripts check-announcements), and the Node server applies it to the bundled copy at start:
a bundle that fails it stops Node before this app runs, and for a bundle that passes it both readings give the same
cards. `tests/crosslang/test_announcements_parity.py` runs both runtimes over the same inputs and compares the bytes.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Final, cast

import ada_url

from ..core import zodlike as z
from ..core.jscompat import UNDEFINED, days_from_civil, js_has_whitespace, js_keys, js_len, js_trim

ANNOUNCEMENTS_FILE: Final = "announcements/announcements.json"
ANNOUNCEMENTS_URL: Final = f"https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/{ANNOUNCEMENTS_FILE}"
ANNOUNCEMENT_IMAGE_PREFIX: Final = "https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/announcements/"

MAX_CARDS: Final = 20
MAX_LOCALES: Final = 17
LIMIT_ID: Final = 40
LIMIT_LABEL: Final = 16
LIMIT_TITLE: Final = 60
LIMIT_BODY: Final = 240
LIMIT_BUTTON: Final = 24
LIMIT_ALT: Final = 120
LIMIT_URL: Final = 500
LIMIT_BODY_LINES: Final = 3

ANNOUNCEMENT_KINDS: Final = ("sponsor", "product", "tip")
ANNOUNCEMENT_PLACES: Final = ("api_keys", "ai_engines", "connected_apps", "new_bot", "my_cloud")
ANNOUNCEMENT_MARKS: Final = (
    "claude",
    "codex",
    "grok",
    "kimi",
    "modelgo",
    "greenference",
    "deepseek",
    "copilot",
    "kiro",
)

# Control characters, and the ones that reorder or hide text (bidi overrides and isolates, zero-width joiners).
_LINE_FORBIDDEN: Final = re.compile("[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]")
_BODY_FORBIDDEN: Final = re.compile("[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]")
_LOCALE_KEY: Final = re.compile(r"^[a-z]{2,3}(?:-[a-z0-9]{2,8})?\Z", re.ASCII)
_LOCALE_KEY_SOURCE: Final = "/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/"
_ID: Final = re.compile(r"^[a-z0-9][a-z0-9-]*\Z", re.ASCII)
_ID_SOURCE: Final = "/^[a-z0-9][a-z0-9-]*$/"
_IMAGE_PATH: Final = re.compile(r"^[a-z0-9][a-z0-9._/-]*\.(?:png|jpe?g|webp)\Z", re.ASCII)
_FUTURE_TOLERANCE_MS: Final = 24 * 60 * 60 * 1000

# zod 4.6.7's `z.iso.datetime({ offset: true })` (v4/core/regexes.js), with JavaScript's ASCII-only \d.
_DATE_SOURCE: Final = (
    r"(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])"
    r"-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))"
)
_ISO_DATETIME: Final = re.compile(
    rf"^{_DATE_SOURCE}T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|([+-](?:[01]\d|2[0-3]):[0-5]\d)))\Z",
    re.ASCII,
)
_ISO_PARTS: Final = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2}):(\d{2}))\Z", re.ASCII
)


def iso_datetime_ms(value: str) -> float:
    """`Date.parse(value)` for a string `z.iso.datetime({ offset: true })` accepts; NaN for any other.

    V8 keeps the first three digits of a fraction and drops the rest, which this does too.
    """
    if not _ISO_DATETIME.search(value):
        return math.nan
    match = _ISO_PARTS.search(value)
    if match is None:  # every string the zod pattern accepts has these parts
        return math.nan
    year, month, day, hour, minute, second = (int(match.group(index)) for index in range(1, 7))
    fraction = (match.group(7) or "")[:3].ljust(3, "0")
    local = (((days_from_civil(year, month, day) * 24 + hour) * 60 + minute) * 60 + second) * 1000 + int(fraction)
    if match.group(8) is None:
        return float(local)
    offset = (int(match.group(9)) * 60 + int(match.group(10))) * 60_000
    return float(local - offset if match.group(8) == "+" else local + offset)


def _usv(value: str) -> str:
    """A string as WHATWG URL parsing receives it: a lone surrogate becomes U+FFFD (USVString conversion)."""
    merged = value.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")
    return merged


def is_https_url(value: str) -> bool:
    """An https address with a host and nothing hidden in it: no user name or password, no spaces.

    WHATWG URL parsing is ada's, the parser Node itself runs (Node 24.22 bundles ada 4.0.0, the version pinned here).
    """
    if js_len(value) > LIMIT_URL or js_has_whitespace(value) or _LINE_FORBIDDEN.search(value):
        return False
    try:
        url = ada_url.URL(_usv(value))
    except ValueError:
        return False
    hostname = url.hostname
    return (
        url.protocol == "https:"
        and not url.username
        and not url.password
        and "." in hostname
        and not hostname.endswith(".")
    )


def is_announcement_image_url(value: str) -> bool:
    if not is_https_url(value) or not value.startswith(ANNOUNCEMENT_IMAGE_PREFIX):
        return False
    rest = value[len(ANNOUNCEMENT_IMAGE_PREFIX) :]
    return bool(_IMAGE_PATH.search(rest)) and not any(part in ("", ".", "..") for part in rest.split("/"))


def _one_text(maximum: int, body: bool) -> z.Schema:
    forbidden = _BODY_FORBIDDEN if body else _LINE_FORBIDDEN

    def lines_ok(value: object) -> bool:
        return not body or len(cast(str, value).split("\n")) <= LIMIT_BODY_LINES

    return z.string(
        z.min_length(1),
        z.max_length(maximum),
        z.check(lambda value: not forbidden.search(cast(str, value)), "control or direction characters"),
        z.check(lines_ok, f"at most {LIMIT_BODY_LINES} lines"),
        z.check(lambda value: js_trim(cast(str, value)) == value, "leading or trailing spaces"),
    )


def _text(maximum: int, body: bool = False) -> z.Schema:
    """Plain text: one string (English), or one per language with English among them."""
    one = _one_text(maximum, body)
    per_language = z.record(
        z.string(z.pattern(_LOCALE_KEY, _LOCALE_KEY_SOURCE)),
        one,
        checks=[
            z.check(lambda value: "en" in cast(dict[str, object], value), 'needs an "en" text'),
            z.check(
                lambda value: len(cast(dict[str, object], value)) <= MAX_LOCALES, f"at most {MAX_LOCALES} languages"
            ),
        ],
    )
    return z.union([one, per_language])


_DATETIME: Final = z.string(z.format_check(_ISO_DATETIME, "ISO datetime"))
_HTTPS_URL: Final = z.string(
    z.max_length(LIMIT_URL), z.check(lambda value: is_https_url(cast(str, value)), "an https address")
)

_ACTION: Final = z.union(
    [
        z.obj({"open_url": _HTTPS_URL}, mode="strict"),
        z.obj({"open": z.enum(ANNOUNCEMENT_PLACES)}, mode="strict"),
    ]
)

_IMAGE: Final = z.union(
    [
        z.obj(
            {
                "url": z.string(
                    z.max_length(LIMIT_URL),
                    z.check(
                        lambda value: is_announcement_image_url(cast(str, value)),
                        f"a .png, .jpg or .webp file under {ANNOUNCEMENT_IMAGE_PREFIX}",
                    ),
                ),
                "alt": z.optional(_text(LIMIT_ALT)),
            }
        ),
        z.obj({"mark": z.enum(ANNOUNCEMENT_MARKS)}),
    ]
)


def _short_list() -> z.Schema:
    return z.array(z.string(z.max_length(40)), minimum=1, maximum=40)


_AUDIENCE: Final = z.obj(
    {
        "minVersion": z.optional(z.string(z.max_length(40))),
        "maxVersion": z.optional(z.string(z.max_length(40))),
        "platforms": z.optional(_short_list()),
        "surfaces": z.optional(_short_list()),
        "plans": z.optional(_short_list()),
        "people": z.optional(z.string(z.max_length(40))),
        "languages": z.optional(_short_list()),
        "when": z.optional(_short_list()),
    },
    # An install keeps a key it does not know, so the card then reaches no one rather than everyone.
    mode="loose",
)

_BUTTON: Final = z.obj({"label": _text(LIMIT_BUTTON), "action": _ACTION})


def _ends_after_starts(value: object) -> bool:
    card = cast(dict[str, object], value)
    starts = card.get("starts", UNDEFINED)
    if starts is UNDEFINED:
        return True
    ends = card.get("ends", UNDEFINED)
    starts_ms = iso_datetime_ms(starts) if isinstance(starts, str) else math.nan
    ends_ms = iso_datetime_ms(ends) if isinstance(ends, str) else math.nan
    return starts_ms < ends_ms


_CARD: Final = z.obj(
    {
        "id": z.string(z.min_length(3), z.max_length(LIMIT_ID), z.pattern(_ID, _ID_SOURCE)),
        "kind": z.enum(ANNOUNCEMENT_KINDS),
        "label": z.optional(_text(LIMIT_LABEL)),
        "title": _text(LIMIT_TITLE),
        "body": _text(LIMIT_BODY, body=True),
        # An install shows a card whose picture it cannot read without it.
        "image": z.optional(z.unknown()),
        "primary": _BUTTON,
        "secondary": z.optional(_BUTTON),
        "starts": z.optional(_DATETIME),
        "ends": _DATETIME,
        "audience": z.optional(_AUDIENCE),
    },
    checks=[z.check(_ends_after_starts, "ends must be after starts")],
)


def _feed_schema(now_ms: float) -> z.Schema:
    def not_future(value: object) -> bool:
        return iso_datetime_ms(cast(str, value)) <= now_ms + _FUTURE_TOLERANCE_MS

    return z.obj(
        {
            "$schema": z.optional(z.string(z.max_length(200))),
            "version": z.literal(1),
            "updatedAt": z.with_checks(_DATETIME, z.check(not_future, "updatedAt is in the future")),
            "cards": z.array(z.unknown()),
        }
    )


Card = dict[str, object]


@dataclass(frozen=True)
class Feed:
    updated_at: str
    cards: tuple[Card, ...]

    def to_json(self) -> dict[str, object]:
        """The object the Node server stores and serves: `{ version: 1, updatedAt, cards }`."""
        return {"version": 1, "updatedAt": self.updated_at, "cards": list(self.cards)}

    @property
    def updated_at_ms(self) -> float:
        return iso_datetime_ms(self.updated_at)


@dataclass(frozen=True)
class FeedOk:
    feed: Feed
    skipped: tuple[str, ...]


@dataclass(frozen=True)
class FeedError:
    error: str


FeedResult = FeedOk | FeedError


def parse_announcement_card(value: object) -> Card | str:
    """One card, or why it was skipped (the message the Node server logs)."""
    parsed = _CARD(value)
    if parsed.issues:
        return z.first_issue(parsed.issues, "card")
    card = dict(cast(dict[str, object], parsed.value))
    image = card.pop("image", UNDEFINED)
    if image is not UNDEFINED:
        picture = _IMAGE(image)
        if not picture.issues:
            card["image"] = picture.value
    return card


def parse_announcement_feed(value: object, *, now_ms: float) -> FeedResult:
    """The whole file, read leniently. A file whose outer shape is wrong is refused, so the last good copy stays; a
    card that does not parse, or repeats an earlier card's id, is skipped and named; only the first MAX_CARDS count."""
    outer = _feed_schema(now_ms)(value)
    if outer.issues:
        return FeedError(z.first_issue(outer.issues, "") or "feed")
    data = cast(dict[str, object], outer.value)
    cards: list[Card] = []
    skipped: list[str] = []
    ids: set[str] = set()
    for index, raw in enumerate(cast(list[object], data["cards"])[:MAX_CARDS]):
        parsed = parse_announcement_card(raw)
        if isinstance(parsed, str):
            problem = parsed
        else:
            card_id = cast(str, parsed["id"])
            problem = f"card: the id {card_id} is used twice" if card_id in ids else None
        if problem is not None:
            skipped.append(f"cards.{index} {problem}")
            continue
        assert not isinstance(parsed, str)
        ids.add(cast(str, parsed["id"]))
        cards.append(parsed)
    return FeedOk(Feed(cast(str, data["updatedAt"]), tuple(cards)), tuple(skipped))


def live_cards(cards: Sequence[Card], now_ms: float) -> list[Card]:
    """Cards whose time has not passed, as a server hands them to its pages."""
    return [card for card in cards if iso_datetime_ms(cast(str, card["ends"])) > now_ms]


def feed_from_json(value: Mapping[str, object]) -> Feed:
    """A Feed from the object `Feed.to_json` gave, for a copy this app wrote itself."""
    return Feed(cast(str, value["updatedAt"]), tuple(cast(list[Card], value["cards"])))


__all__ = [
    "ANNOUNCEMENTS_URL",
    "ANNOUNCEMENT_IMAGE_PREFIX",
    "MAX_CARDS",
    "Card",
    "Feed",
    "FeedError",
    "FeedOk",
    "FeedResult",
    "is_announcement_image_url",
    "is_https_url",
    "iso_datetime_ms",
    "js_keys",
    "live_cards",
    "parse_announcement_card",
    "parse_announcement_feed",
]
