"""Where an engine instance sends what it is given, as the Node server's data protection reads it (`destinationOf`).

Values are what `jscompat.js_json_loads` returns, a missing one `UNDEFINED`. URLs are parsed by ada, the WHATWG parser
Node 24.22 runs.
"""

from __future__ import annotations

from typing import Final, cast

import ada_url

from ..core.jscompat import UNDEFINED, js_to_string, js_trim, js_truthy

Destination = dict[str, object]

_LOOPBACK: Final = frozenset({"localhost", "127.0.0.1", "[::1]", "::1"})
_SENDS_TO_CONFIGURED_URL: Final = frozenset({"openai-compat", "speech-local"})
# /(?:^|[:-])cloud$/iu: under /iu each of these letters matches itself in either case and no other code point (Node
# 24.22, Unicode 18), so the test reads the model as it is and never builds a folded copy of it.
_CLOUD: Final = ("cC", "lL", "oO", "uU", "dD")


def usv(text: str) -> str:
    """A string as WHATWG URL parsing receives it: a lone surrogate becomes U+FFFD (USVString conversion)."""
    return text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")


def parse_url(text: str) -> ada_url.URL | None:
    """`new URL(text)`, or None where it throws."""
    try:
        return ada_url.URL(usv(text))
    except ValueError:
        return None


def _field(value: object, name: str) -> object:
    return cast(dict[str, object], value).get(name, UNDEFINED) if isinstance(value, dict) else UNDEFINED


def url_of(config: object) -> str | None:
    """`urlOf`: `config.url` when it is a string, else `config.baseUrl` when it is one."""
    if not js_truthy(config) or not isinstance(config, dict | list):
        return None
    url, base_url = _field(cast(object, config), "url"), _field(cast(object, config), "baseUrl")
    if isinstance(url, str):
        return url
    return base_url if isinstance(base_url, str) else None


def is_loopback(url: str | None) -> bool:
    """`isLoopback`: an http or https URL on a loopback host with no user name or password."""
    if not url:
        return False
    parsed = parse_url(url)
    return (
        parsed is not None
        and parsed.protocol in ("http:", "https:")
        and parsed.hostname in _LOOPBACK
        and not parsed.username
        and not parsed.password
    )


def cloud_served(model: object) -> bool:
    """`model && CLOUD_SERVED_MODEL.test(model)`."""
    if not js_truthy(model):
        return False
    text = js_to_string(model)
    if len(text) < len(_CLOUD) or not all(text[-len(_CLOUD) + index] in cases for index, cases in enumerate(_CLOUD)):
        return False
    return len(text) == len(_CLOUD) or text[-len(_CLOUD) - 1] in ":-"


def destination_of(entry: object, model: object = UNDEFINED) -> Destination:
    """`destinationOf(entry, model)`: `{"kind", "engine"}`, with `"origin"` when the URL has one."""
    display_name, driver = _field(entry, "displayName"), _field(entry, "driver")
    trimmed = js_trim(display_name) if isinstance(display_name, str) else ""
    engine = trimmed or (driver if isinstance(driver, str) else "unknown engine")
    url = url_of(_field(entry, "config"))
    parsed = parse_url(url) if url else None
    origin = parsed.origin if parsed is not None else None
    local = (
        isinstance(driver, str) and driver in _SENDS_TO_CONFIGURED_URL and is_loopback(url) and not cloud_served(model)
    )
    destination: Destination = {"kind": "local" if local else "hosted", "engine": engine}
    if origin:
        destination["origin"] = origin
    return destination
