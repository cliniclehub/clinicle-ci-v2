"""De-identification and redaction take time linear in the text, up to 2 MiB, on text crafted to make a backtracking
engine retry: the cases of deidentify-linear.test.ts and redact-linear.test.ts, and those only Python's `re` or string
slicing would be slow on. tests/crosslang/test_deidentify_linear_parity.py checks the output against Node's.

Each case runs at 32 KiB, 256 KiB and 2 MiB, each under a deadline, so a pattern gone super-linear fails at a small size
instead of running for hours at the large one (`re` looks for signals too seldom to rely on a deadline there). The
deadlines are far above what the linear code takes (about 0.1, 1 and 6 s at worst), to hold on a loaded machine.
"""

from __future__ import annotations

import signal
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from types import FrameType

import pytest

from clinicle_app.core.redact import redact_secrets_in_text
from clinicle_app.dataprotection.deidentify import deidentify

pytestmark = pytest.mark.skipif(not hasattr(signal, "SIGALRM"), reason="the deadline needs SIGALRM")

KIB = 1024
STEPS = ((32 * KIB, 3), (256 * KIB, 8), (2048 * KIB, 40))  # (characters, seconds)


class _TooSlow(Exception):
    pass


@contextmanager
def _deadline(seconds: int) -> Iterator[None]:
    assert threading.current_thread() is threading.main_thread()

    def expired(_signum: int, _frame: FrameType | None) -> None:
        raise _TooSlow(f"still running after {seconds} s")

    previous = signal.signal(signal.SIGALRM, expired)  # Python's `re` checks for signals while it backtracks
    signal.alarm(seconds)
    try:
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)


def _filled(unit: str, size: int) -> str:
    return (unit * (size // len(unit) + 1))[:size]


def _run(unit: str, head: str = "", tail: str = "") -> Callable[[int], str]:
    return lambda size: head + _filled(unit, size) + tail


def _after(label: str) -> Callable[[int], str]:
    return _run(" ", label, "x")


def _takes_linear_time(work: Callable[[str], object], build: Callable[[int], str]) -> None:
    for size, seconds in STEPS:
        text = build(size)
        started = time.perf_counter()
        with _deadline(seconds):
            work(text)
        assert time.perf_counter() - started < seconds, f"{size} characters"


_ARABIC_PATIENT = "\u0627\u0644\u0645\u0631\u064a\u0636 \u0645\u062d\u0645\u062f "

REDACTION: dict[str, Callable[[int], str]] = {
    "jwt starts": _run("eyJ-"),
    "jwt starts then parts": lambda size: _filled("eyJ-", size) + "." + _filled("a", size // 32),
    "key=value starts": _run("a-", tail="token: x"),
    "secret names": _run("token-", tail=" token=x"),
    "key=value unclosed quote": lambda size: _filled("a_", size) + 'secret="' + _filled("b", size // 32) + "'",
    "key suffix": _run("a-key", tail=" a-key=x"),
    "key suffix unclosed quote": _run("a-", tail='key="x'),
    "url scheme starts": _run("a.", tail=" ://b:c@"),
    "url password": lambda size: "a://" + _filled("b.", size) + ":" + _filled("c", size // 32) + " x://u:p@",
    "pem begins": _run("-----BEGIN PRIVATE KEY-----"),
    "bearer spaces": _after("Bearer"),
    "authorization spaces": _after("Authorization"),
    "secret flag spaces": _after("--token"),
}

DEIDENTIFICATION: dict[str, Callable[[int], str]] = {
    "letters": _run("a"),
    "letters then @": _run("a", tail="@"),
    "local @ domain": lambda size: _filled("a", size // 2) + "@" + _filled("b", size // 2),
    "@ then domain": _run("b", "a@"),
    "repeated @": _run("a@"),
    "astral letters then @": _run("\U0001d400", tail="@"),
    "arabic mrn spaces": _after("\u0631\u0642\u0645 \u0627\u0644\u0645\u0644\u0641"),
    "arabic id spaces": _after("\u0631\u0642\u0645 \u0627\u0644\u0647\u0648\u064a\u0629"),
    "arabic birth date spaces": _after("\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u0645\u064a\u0644\u0627\u062f"),
    "arabic admission spaces": _after("\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u062f\u062e\u0648\u0644"),
    "file spaces": _after("File"),
    "arabic age spaces": _after("\u0627\u0644\u0639\u0645\u0631"),
    "mrn spaces": _after("MRN"),
    "arabic names": _run("\u0627\u0644\u0645\u0631\u064a\u0636 \u0645\u062d\u0645\u062f \u0639\u0644\u064a. "),
    "arabic names on one identified line": _run(_ARABIC_PATIENT, "[MRN] "),
    # Node slices the text around each number run for nothing; copying it would be quadratic here.
    "phone numbers": _run("050-1234567 x "),
    "number runs": _run("1234567 - 7654321; "),
    "bracket runs": _run("1("),
    "digits then a letter": _run("1", tail="a"),
    "building spaces": _after("Building"),
    "building number spaces": _after("Building 1 "),  # the slowest linear case
    "doctor spaces": _after("Dr."),
}


@pytest.mark.parametrize("name", REDACTION)
def test_redaction_is_linear(name: str) -> None:
    _takes_linear_time(redact_secrets_in_text, REDACTION[name])


@pytest.mark.parametrize("name", DEIDENTIFICATION)
def test_deidentification_is_linear(name: str) -> None:
    _takes_linear_time(deidentify, DEIDENTIFICATION[name])
