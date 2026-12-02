"""Secret redaction, as the Node server does it: a port of be/ai/shared/redact.ts and be/ai/server/redact.ts.

The patterns are the same JavaScript expressions, carried over with their JavaScript meaning: ASCII `\\b`, `\\w`, `\\d`
and case-insensitivity, and JavaScript's wider `\\s`. Lengths in a mask are UTF-16 units, as `value.length` counts.

Saved website passwords and other secrets known by value stay with the Node server ("held secrets"): it scrubs them
before every pattern runs, and the Python app never holds them. A caller passes `held`, the Node server's scrub of
each text (core/host.py asks for it), and it runs first, exactly where the Node server runs its own.
tests/crosslang/test_records_parity.py runs both implementations over the same inputs, and
tests/crosslang/test_deidentify_linear_parity.py runs them over text crafted against these patterns.

Every step takes time linear in the text, as redact.ts's does: the patterns that Python's `re` would retry at every
word boundary of a long run are tried only where a match can begin, and PEM blocks are found BEGIN then END.
"""

from __future__ import annotations

import functools
import re
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from typing import Final, cast

from .jscompat import js_key_order, js_keys, js_len, js_trim

__all__ = ["TextRedactor", "identity", "is_secret_name", "mask", "redact_secrets", "redact_secrets_in_text"]

Held = Callable[[str], str]


def identity(text: str) -> str:
    return text


# JavaScript's \s (WhiteSpace and LineTerminator), for use inside a character class.
_WS: Final = "\\t\\n\\v\\f\\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_A: Final = re.ASCII
_AI: Final = re.ASCII | re.IGNORECASE

_REDACTION_MARKER: Final = re.compile("^\u00abredacted [0-9]+ chars\u00bb\\Z")


def mask(value: str) -> str:
    return value if _REDACTION_MARKER.search(value) else f"\u00abredacted {js_len(value)} chars\u00bb"


_KEY_PREFIXES: Final = [
    re.compile(pattern, _A)
    for pattern in (
        r"\bom[dg]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])",
        r"\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}",
        r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}",
        r"\bxai-[A-Za-z0-9_-]{20,}",
        r"\bgsk_[A-Za-z0-9]{40,}",
        r"\bcsk-[A-Za-z0-9]{32,}",
        r"\bLLM\|\d{6,}\|[A-Za-z0-9_-]{16,}",
        r"\bhf_[A-Za-z0-9]{30,}",
        r"\bpypi-AgE[A-Za-z0-9_-]{82,}",
        r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}",
        r"\bgithub_pat_[A-Za-z0-9_]{20,}",
        r"\bgl(?:pat|dt|rtr?)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*",
        r"\bxox[abposr]-[A-Za-z0-9-]{20,}",
        r"\bxapp-\d-[A-Za-z0-9-]{20,}",
        r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
        r"\bAIza[0-9A-Za-z_-]{30,}",
        r"\bnpm_[A-Za-z0-9]{20,}",
        r"\bntn_[A-Za-z0-9]{46}(?![A-Za-z0-9_-])",
        r"\bpplx-[A-Za-z0-9]{48}(?![A-Za-z0-9_-])",
        r"\bwhsec_[A-Za-z0-9_-]{20,}",
        r"\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])",
        r"\bbak_[A-Za-z0-9_-]{20,}",
    )
]


@dataclass(frozen=True)
class _RunPattern:
    """redact.ts RunPattern: `pattern` (matched at one position) matches only in a text where `needs` finds, begins only
    where `start` finds, and, failing at one start, fails at every later start in the same run of `run` characters but
    the last `tail`."""

    pattern: re.Pattern[str]
    needs: re.Pattern[str]
    start: re.Pattern[str]
    run: re.Pattern[str]
    tail: int


def _run_matches(text: str, runs: _RunPattern) -> Iterator[re.Match[str]]:
    """The matches `runs.pattern.finditer(text)` gives, exactly, in time linear in the text."""
    if not runs.needs.search(text):
        return
    at = 0
    next_start = -1
    while at < len(text):
        if next_start < at:
            found = runs.start.search(text, at)
            next_start = found.start() if found else len(text)
        if next_start >= len(text):
            return
        match = runs.pattern.match(text, next_start)
        if match:
            at = match.end()
            yield match
            continue
        run = runs.run.match(text, next_start)
        at = max(next_start + 1, (run.end() if run else 0) - runs.tail)


def _replace_runs(text: str, runs: _RunPattern, replace: Callable[[re.Match[str]], str]) -> str:
    out: list[str] = []
    kept = 0
    for match in _run_matches(text, runs):
        out.append(text[kept : match.start()] + replace(match))
        kept = match.end()
    out.append(text[kept:])
    return "".join(out)


_JWT: Final = _RunPattern(
    pattern=re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b", _A),
    needs=re.compile("eyJ"),
    start=re.compile(r"\beyJ", _A),
    run=re.compile(r"[A-Za-z0-9_-]*"),
    tail=0,
)
_BEARER: Final = re.compile(rf"(\bBearer[{_WS}]+)([A-Za-z0-9._~+/=-]{{12,}})", _A)
_BASIC_AUTH: Final = re.compile(
    rf"(\bAuthorization[\"']?[{_WS}]*[:=][{_WS}]*[\"']?Basic[{_WS}]+)([A-Za-z0-9+/]{{4,}}={{0,2}})(?![A-Za-z0-9._~+/=-])",
    _AI,
)
_PEM_BEGIN: Final = re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")
_PEM_END: Final = re.compile(r"-----END [A-Z ]*PRIVATE KEY-----")


def _mask_pem_blocks(text: str) -> str:
    """redact.ts maskPemBlocks: each BEGIN line with the first END line after it, in time linear in the text."""
    out: list[str] = []
    kept = 0
    opening = _PEM_BEGIN.search(text)
    while opening:
        closing = _PEM_END.search(text, opening.end())
        if not closing:
            break
        body = js_trim(text[opening.end() : closing.start()])
        out.append(f"{text[kept : opening.start()]}{opening[0]}\n{mask(body)}\n{closing[0]}")
        kept = closing.end()
        opening = _PEM_BEGIN.search(text, kept)
    out.append(text[kept:])
    return "".join(out)


_KEY_NAMES: Final = (
    r"api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key"
)
_KEY_VALUE: Final = _RunPattern(
    pattern=re.compile(
        rf"\b((?:[A-Za-z0-9_-]*_)?(?:{_KEY_NAMES})s?)([\"']?[{_WS}]*[=:][{_WS}]*)([\"']?)([A-Za-z0-9._~+/=-]{{8,}})\3",
        _AI,
    ),
    needs=re.compile(rf"(?:{_KEY_NAMES})s?[\"']?[{_WS}]*[=:]", _AI),
    start=re.compile(r"\b[A-Za-z0-9_-]", _AI),
    run=re.compile(r"[A-Za-z0-9_-]*", _AI),
    tail=len("authorizations"),
)
_KEY_SUFFIX_ASSIGNMENT: Final = _RunPattern(
    pattern=re.compile(r"\b([A-Za-z][A-Za-z0-9_-]*[_-]key)s?(=)([\"']?)([A-Za-z0-9._~+/=-]+)\3", _AI),
    needs=re.compile(r"[_-]keys?=", _AI),
    start=re.compile(r"\b[A-Za-z]", _AI),
    run=re.compile(r"[A-Za-z0-9_-]*", _AI),
    tail=0,
)
_SECRET_FLAG: Final = re.compile(
    rf"(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|[{_WS}]+))([\"']?)(?!-)"
    r"([A-Za-z0-9._~+/=-]+)\2",
    _AI,
)
_URL_USERINFO: Final = _RunPattern(
    pattern=re.compile(rf"(\b[a-z][a-z0-9+.-]*://[^{_WS}/:@'\"]+:)([^{_WS}/@'\"\u00ab\u00bb]+)(@)", _AI),
    needs=re.compile(rf"://[^{_WS}/:@'\"]+:[^{_WS}/@'\"\u00ab\u00bb]+@"),
    start=re.compile(r"\b[a-z]", _AI),
    run=re.compile(r"[a-z0-9+.-]*", _AI),
    tail=0,
)


# Every pattern above matches only where its text holds one of these, ASCII case aside.
_TRIGGERS: Final = (
    "-----begin", "omd_", "omg_", "sk-", "sk_", "rk_", "xai-", "llm|", "hf_", "pypi-age", "ghp_", "gho_", "ghu_",
    "ghs_", "ghr_", "github_pat_", "glpat-", "gldt-", "glrt", "xox", "xapp-", "akia", "asia", "aiza", "npm_", "ntn_",
    "pplx-", "whsec_", "sg.", "bak_", "eyj", "bearer", "authorization", "key", "secret", "token", "passw", "--", "://",
)  # fmt: skip


def may_hold_secret(text: str) -> bool:
    """False only where no pattern can match: each match holds one of the triggers, ASCII case aside, and `str.lower`
    lowers every ASCII letter in place."""
    lowered = text.lower()
    for trigger in _TRIGGERS:  # noqa: SIM110 (on CPython 3.13 this loop takes half the time any() does)
        if trigger in lowered:
            return True
    return False


def redact_secrets_in_text(text: str, held: Held = identity) -> str:
    if not text:
        return text
    # Held values first: a short one-time code is still a secret.
    out = held(text)
    if js_len(out) < 8 or not may_hold_secret(out):
        return out
    return redact_patterns(out)


def redact_patterns(out: str) -> str:
    """Every pattern, in order, over a text the held scrub already saw."""
    out = _mask_pem_blocks(out)
    for pattern in _KEY_PREFIXES:
        out = pattern.sub(lambda m: mask(m.group(0)), out)
    out = _replace_runs(out, _JWT, lambda m: mask(m.group(0)))
    out = _BEARER.sub(lambda m: f"{m.group(1)}{mask(m.group(2))}", out)
    out = _BASIC_AUTH.sub(lambda m: f"{m.group(1)}{mask(m.group(2))}", out)
    out = _replace_runs(
        out, _KEY_VALUE, lambda m: f"{m.group(1)}{m.group(2)}{m.group(3)}{mask(m.group(4))}{m.group(3)}"
    )
    out = _replace_runs(
        out, _KEY_SUFFIX_ASSIGNMENT, lambda m: f"{m.group(1)}{m.group(2)}{m.group(3)}{mask(m.group(4))}{m.group(3)}"
    )
    out = _SECRET_FLAG.sub(lambda m: f"{m.group(1)}{m.group(2)}{mask(m.group(3))}{m.group(2)}", out)
    return _replace_runs(out, _URL_USERINFO, lambda m: f"{m.group(1)}{mask(m.group(2))}{m.group(3)}")


_SECRET_KEY_PARTS: Final = ("token", "secret", "password", "passwd", "apikey", "api_key", "authorization", "auth_token")
_KEYS_SUFFIX: Final = re.compile(r"(?:^|[_.-])keys?\Z")


@functools.lru_cache(maxsize=4096)
def is_secret_name(name: str) -> bool:
    """server/redact.ts isSecretName: a name whose value is a credential."""
    lower = name.lower()
    if lower in ("omb_gate_upstream", "omb_remote_mcp_server") or lower.startswith("omb_remote_mcp_config_"):
        return True
    if any(part in lower for part in _SECRET_KEY_PARTS):
        return True
    return bool(_KEYS_SUFFIX.search(lower))


class TextRedactor:
    """`redact_secrets_in_text(text, held)` and `redact_secrets(value, held)` for the rows of one report, each distinct
    text redacted once."""

    __slots__ = ("_held", "_redacted")
    _REMEMBERED: Final = 1 << 17

    def __init__(self, held: Held = identity) -> None:
        self._held = held
        self._redacted: dict[str, str] = {}

    def __call__(self, text: str) -> str:
        redacted = self._redacted.get(text)
        if redacted is None:
            redacted = redact_secrets_in_text(text, self._held)
            if len(self._redacted) >= self._REMEMBERED:
                self._redacted.clear()
            self._redacted[text] = redacted
        return redacted

    def value(self, value: object, depth: int = 0) -> object:
        """redact_secrets(value, held, depth)."""
        if isinstance(value, str):
            return self(value)
        if depth > 12 or not isinstance(value, dict | list):
            return value
        if isinstance(value, list):
            out_list: list[object] = []
            for item in cast(list[object], value):
                if isinstance(item, dict):
                    entry = cast(dict[str, object], item)
                    name, entry_value = entry.get("name"), entry.get("value")
                    if isinstance(name, str) and isinstance(entry_value, str):
                        # A non-secret name does not clear the value: it still gets the content pass.
                        replaced = mask(entry_value) if is_secret_name(name) else self(entry_value)
                        out_list.append({key: (replaced if key == "value" else entry[key]) for key in js_keys(entry)})
                        continue
                out_list.append(self.value(cast(object, item), depth + 1))
            return out_list
        source = cast(Mapping[str, object], value)
        redacted = self._redacted
        out: dict[str, object] = {}
        for key in js_key_order(source):
            child = source[key]
            if isinstance(child, str):
                if is_secret_name(key):
                    out[key] = mask(child)
                else:
                    done = redacted.get(child)
                    out[key] = self(child) if done is None else done
            else:
                out[key] = self.value(child, depth + 1)
        return out


def redact_secrets(
    value: object, held: Held = identity, depth: int = 0, *, texts: TextRedactor | None = None
) -> object:
    """server/redact.ts redactSecrets: every string redacted, a credential-named field masked whole, to depth 12.
    `texts`, when given, redacts for the rows of one report (it holds its own `held`)."""
    return (texts or TextRedactor(held)).value(value, depth)


def texts_for_held_scrub(value: object, depth: int = 0) -> list[str]:
    """Every text `redact_secrets(value)` hands to the held-secret scrub, for the Node server to scrub in one call."""
    if isinstance(value, str):
        return [value] if value else []
    if depth > 12 or not isinstance(value, dict | list):
        return []
    found: list[str] = []
    if isinstance(value, list):
        for item in cast(list[object], value):
            if isinstance(item, dict):
                entry = cast(dict[str, object], item)
                name, entry_value = entry.get("name"), entry.get("value")
                if isinstance(name, str) and isinstance(entry_value, str):
                    if not is_secret_name(name) and entry_value:
                        found.append(entry_value)
                    continue
            found.extend(texts_for_held_scrub(cast(object, item), depth + 1))
        return found
    for key, child in cast(Mapping[str, object], value).items():
        if isinstance(child, str):
            if child and not is_secret_name(key):
                found.append(child)
        elif isinstance(child, dict | list):
            found.extend(texts_for_held_scrub(cast(object, child), depth + 1))
    return found
