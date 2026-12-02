"""`String.prototype.localeCompare` as Node runs it: ICU's own collator, through ICU's C API.

V8 answers `a.localeCompare(b)` (no locales, no options) with the collator of the default locale at ICU's default
strength (tertiary) with normalization on, which the ECMAScript spec requires. This module opens the ICU library of
exactly the version the Node server names in its handshake (`libicui18n.<major>`, whose functions ICU names with the
`_<major>` suffix), the locale it names and the same two settings, and uses it only once it gives the server's own
answer to every probe the handshake carries (be/ai/server/python-app/sidecar.ts COLLATION_PROBES). Otherwise
`locale_compare` raises CollationUnavailable, and a comparison that needs it is not made.

A Homebrew Node links Homebrew's ICU (`/opt/homebrew/opt/icu4c@<major>`): then this is the very library Node runs.
Strings go to ICU as UTF-16, lone surrogates included, as JavaScript holds them; only a sign comes back.
"""

from __future__ import annotations

import ctypes
import sys
import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Final

# ucol.h: UColAttribute UCOL_NORMALIZATION_MODE and UColAttributeValue UCOL_ON; uloc.h: ULOC_VALID_LOCALE (ICU 79.1).
_NORMALIZATION_MODE: Final = 4
_ON: Final = 17
_VALID_LOCALE: Final = 1
_LOCALE_CAPACITY: Final = 157
_ROOT: Final = (b"", b"root")


class CollationUnavailable(Exception):
    """No ICU here gives Node's collation, so an order that needs it cannot be known."""


def _candidates(major: str) -> list[str]:
    if sys.platform == "darwin":
        return [
            f"{prefix}/opt/{formula}/lib/libicui18n.{major}.dylib"
            for prefix in ("/opt/homebrew", "/usr/local")
            for formula in (f"icu4c@{major}", "icu4c")
        ]
    return [f"libicui18n.so.{major}"]


def _uc_beside(path: str, major: str) -> str:
    if sys.platform == "darwin":
        return path.replace(f"libicui18n.{major}.dylib", f"libicuuc.{major}.dylib")
    return f"libicuuc.so.{major}"


def _version_text(fields: Sequence[int]) -> str:
    """u_versionToString: dotted, trailing zero fields dropped down to major.minor."""
    parts = list(fields)
    while len(parts) > 2 and parts[-1] == 0:
        parts.pop()
    return ".".join(str(part) for part in parts)


@dataclass
class Collation:
    """One ICU collator, as V8 opens the default one."""

    library: str
    locale: str
    icu_version: str
    _compare: Callable[..., int] = field(repr=False)
    _close: Callable[..., None] = field(repr=False)
    _collator: int = field(repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def compare(self, a: str, b: str) -> int:
        """`a.localeCompare(b)`: -1, 0 or 1."""
        left = a.encode("utf-16-le", "surrogatepass")
        right = b.encode("utf-16-le", "surrogatepass")
        with self._lock:
            if not self._collator:
                raise CollationUnavailable
            order = int(self._compare(self._collator, left, len(left) // 2, right, len(right) // 2))
        return (order > 0) - (order < 0)

    def close(self) -> None:
        """Frees ICU's collator; this collation compares no more."""
        with self._lock:
            if self._collator:
                self._close(self._collator)
                self._collator = 0


def open_collation(icu_version: str, locale: str) -> Collation | None:
    """ICU's collator for `locale` (a BCP 47 tag, as Intl resolves it, of a locale ICU has) from the ICU library of
    exactly `icu_version`, tertiary strength and normalization on; None when no such library or locale is here."""
    major = icu_version.split(".", 1)[0]
    if not major.isdigit():
        return None
    for path in _candidates(major):
        try:
            i18n = ctypes.CDLL(path)
            uc = ctypes.CDLL(_uc_beside(path, major))
        except OSError:
            continue
        opened = _open(i18n, uc, major, path, locale, icu_version)
        if opened is not None:
            return opened
    return None


def _open(i18n: ctypes.CDLL, uc: ctypes.CDLL, major: str, path: str, locale: str, icu_version: str) -> Collation | None:
    try:
        get_version = getattr(uc, f"u_getVersion_{major}")
        for_language_tag = getattr(uc, f"uloc_forLanguageTag_{major}")
        ucol_open = getattr(i18n, f"ucol_open_{major}")
        ucol_close = getattr(i18n, f"ucol_close_{major}")
        valid_locale = getattr(i18n, f"ucol_getLocaleByType_{major}")
        set_attribute = getattr(i18n, f"ucol_setAttribute_{major}")
        strcoll = getattr(i18n, f"ucol_strcoll_{major}")
    except AttributeError:
        return None
    version = (ctypes.c_uint8 * 4)()
    get_version.argtypes = [ctypes.c_uint8 * 4]
    get_version.restype = None
    get_version(version)
    if _version_text(list(version)) != icu_version:
        return None
    status = ctypes.c_int(0)
    parsed = ctypes.c_int32(0)
    name = ctypes.create_string_buffer(_LOCALE_CAPACITY)
    for_language_tag.argtypes = [
        ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int32, ctypes.POINTER(ctypes.c_int32), ctypes.POINTER(ctypes.c_int)
    ]  # fmt: skip
    for_language_tag.restype = ctypes.c_int32
    for_language_tag(
        locale.encode("ascii", "replace"), name, _LOCALE_CAPACITY, ctypes.byref(parsed), ctypes.byref(status)
    )
    if status.value > 0:
        return None
    ucol_open.argtypes = [ctypes.c_char_p, ctypes.POINTER(ctypes.c_int)]
    ucol_open.restype = ctypes.c_void_p
    ucol_close.argtypes = [ctypes.c_void_p]
    ucol_close.restype = None
    collator = ucol_open(name.value, ctypes.byref(status))
    if status.value > 0 or not collator:
        return None
    valid_locale.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
    valid_locale.restype = ctypes.c_char_p
    valid = valid_locale(collator, _VALID_LOCALE, ctypes.byref(status))
    if status.value <= 0 and valid in _ROOT and name.value not in _ROOT:  # ICU has no data for that locale
        status.value = 1
    if status.value <= 0:
        set_attribute.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
        set_attribute.restype = None
        set_attribute(collator, _NORMALIZATION_MODE, _ON, ctypes.byref(status))
    if status.value > 0:
        ucol_close(collator)
        return None
    strcoll.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int32, ctypes.c_char_p, ctypes.c_int32]
    strcoll.restype = ctypes.c_int
    return Collation(
        library=path, locale=locale, icu_version=icu_version, _compare=strcoll, _close=ucol_close, _collator=collator
    )


def matches(collation: Collation, probes: Sequence[tuple[str, str, int]]) -> bool:
    """Whether `collation` answers every probe as Node did."""
    return all(collation.compare(a, b) == sign for a, b, sign in probes)


_active: Collation | None = None


def calibrate(icu_version: str | None, locale: str, probes: Sequence[tuple[str, str, int]]) -> tuple[bool, str]:
    """Uses Node's collation from here on when ICU `icu_version` here answers `probes` as Node did; whether it does,
    and what to log."""
    global _active
    _active = None
    if icu_version is None:
        return False, "the server named no ICU version"
    if not probes:
        return False, "the server sent no probes"
    collation = open_collation(icu_version, locale)
    if collation is None:
        return False, f"no ICU {icu_version} collator for {locale} here"
    if not matches(collation, probes):
        collation.close()
        return False, f"ICU {icu_version} at {collation.library} orders the probes otherwise"
    _active = collation
    return True, f"ICU {icu_version} at {collation.library}, {locale}"


def use(collation: Collation | None) -> None:
    """Uses `collation` from here on (None: none)."""
    global _active
    _active = collation


def active() -> Collation | None:
    return _active


def locale_compare(a: str, b: str) -> int:
    """`a.localeCompare(b)` as the Node server answers it."""
    if _active is None:
        raise CollationUnavailable
    return _active.compare(a, b)
