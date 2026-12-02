"""`Math.log` as V8 computes it: fdlibm's `__ieee754_log` (v8/src/base/ieee754.cc, from FreeBSD's e_log.c), bit for
bit. The C library's `log`, which Python's `math.log` calls, rounds differently in the last place for about one value
in twelve, and the router's thresholds compare such values.

Which fdlibm Node runs depends on how it was compiled: clang's `-ffp-contract=on` fuses each `a*b+c` of one expression
into a fused multiply-add (Node 24 on Apple Silicon does), which rounds differently again. Both are here; the Node
server sends a few of its own `Math.log` values when it starts the app (`calibrate`), and the one that reproduces them
is used. Without them the fused one is used on arm64 and the plain one elsewhere.
"""

from __future__ import annotations

import math
import platform
import struct
from collections.abc import Callable, Sequence
from fractions import Fraction
from typing import Final

_LN2_HI: Final = 6.93147180369123816490e-01  # 3fe62e42 fee00000
_LN2_LO: Final = 1.90821492927058770002e-10  # 3dea39ef 35793c76
_TWO54: Final = 1.80143985094819840000e16  # 43500000 00000000
_LG1: Final = 6.666666666666735130e-01  # 3FE55555 55555593
_LG2: Final = 3.999999999940941908e-01  # 3FD99999 9997FA04
_LG3: Final = 2.857142874366239149e-01  # 3FD24924 94229359
_LG4: Final = 2.222219843214978396e-01  # 3FCC71C5 1D8E78AF
_LG5: Final = 1.818357216161805012e-01  # 3FC74664 96CB03DE
_LG6: Final = 1.531383769920937332e-01  # 3FC39A09 D078C69F
_LG7: Final = 1.479819860511658591e-01  # 3FC2F112 DF3E5244


def _words(value: float) -> tuple[int, int]:
    bits = struct.unpack("<Q", struct.pack("<d", value))[0]
    high = bits >> 32
    return (high - (1 << 32) if high & 0x80000000 else high), bits & 0xFFFFFFFF


def _with_high(value: float, high: int) -> float:
    bits = struct.unpack("<Q", struct.pack("<d", value))[0]
    return struct.unpack("<d", struct.pack("<Q", ((high & 0xFFFFFFFF) << 32) | (bits & 0xFFFFFFFF)))[0]


def _log_plain(x: float) -> float:
    """fdlibm's log, every operation rounded on its own."""
    high, low = _words(x)
    k = 0
    if high < 0x00100000:  # x < 2**-1022
        if ((high & 0x7FFFFFFF) | low) == 0:
            return -math.inf  # log(+-0)
        if high < 0:
            return math.nan  # log of a negative number
        k -= 54
        x *= _TWO54  # a subnormal: scale it up
        high, _ = _words(x)
    if high >= 0x7FF00000:
        return x + x
    k += (high >> 20) - 1023
    high &= 0x000FFFFF
    i = (high + 0x95F64) & 0x100000
    x = _with_high(x, high | (i ^ 0x3FF00000))  # normalize x or x/2
    k += i >> 20
    f = x - 1.0
    if (0x000FFFFF & (2 + high)) < 3:  # -2**-20 <= f < 2**-20
        if f == 0.0:
            if k == 0:
                return 0.0
            dk = float(k)
            return dk * _LN2_HI + dk * _LN2_LO
        r = f * f * (0.5 - 0.33333333333333333 * f)
        if k == 0:
            return f - r
        dk = float(k)
        return dk * _LN2_HI - ((r - dk * _LN2_LO) - f)
    s = f / (2.0 + f)
    dk = float(k)
    z = s * s
    i = high - 0x6147A
    w = z * z
    j = 0x6B851 - high
    t1 = w * (_LG2 + w * (_LG4 + w * _LG6))
    t2 = z * (_LG1 + w * (_LG3 + w * (_LG5 + w * _LG7)))
    i |= j
    r = t2 + t1
    if i > 0:
        hfsq = 0.5 * f * f
        if k == 0:
            return f - (hfsq - s * (hfsq + r))
        return dk * _LN2_HI - ((hfsq - (s * (hfsq + r) + dk * _LN2_LO)) - f)
    if k == 0:
        return f - s * (f - r)
    return dk * _LN2_HI - ((s * (f - r) - dk * _LN2_LO) - f)


def _exact_fma(a: float, b: float, c: float) -> float:
    """`a*b+c` rounded once, for Python 3.12, which has no math.fma (the log never passes it an infinity or NaN)."""
    return float(Fraction(a) * Fraction(b) + Fraction(c))


_fma: Callable[[float, float, float], float] = getattr(math, "fma", None) or _exact_fma


def _log_fused(x: float) -> float:
    """fdlibm's log with each `a*b+c` of one source expression fused, as clang compiles it with -ffp-contract=on."""
    high, low = _words(x)
    k = 0
    if high < 0x00100000:
        if ((high & 0x7FFFFFFF) | low) == 0:
            return -math.inf
        if high < 0:
            return math.nan
        k -= 54
        x *= _TWO54
        high, _ = _words(x)
    if high >= 0x7FF00000:
        return x + x
    k += (high >> 20) - 1023
    high &= 0x000FFFFF
    i = (high + 0x95F64) & 0x100000
    x = _with_high(x, high | (i ^ 0x3FF00000))
    k += i >> 20
    f = x - 1.0
    if (0x000FFFFF & (2 + high)) < 3:
        if f == 0.0:
            if k == 0:
                return 0.0
            dk = float(k)
            return _fma(dk, _LN2_HI, dk * _LN2_LO)
        r = f * f * _fma(-0.33333333333333333, f, 0.5)
        if k == 0:
            return f - r
        dk = float(k)
        return _fma(dk, _LN2_HI, -(_fma(-dk, _LN2_LO, r) - f))
    s = f / (2.0 + f)
    dk = float(k)
    z = s * s
    i = high - 0x6147A
    w = z * z
    j = 0x6B851 - high
    t1 = w * _fma(w, _fma(w, _LG6, _LG4), _LG2)
    t2 = z * _fma(w, _fma(w, _fma(w, _LG7, _LG5), _LG3), _LG1)
    i |= j
    r = t2 + t1
    if i > 0:
        hfsq = 0.5 * f * f
        if k == 0:
            return f - _fma(-s, hfsq + r, hfsq)
        return _fma(dk, _LN2_HI, -((hfsq - _fma(s, hfsq + r, dk * _LN2_LO)) - f))
    if k == 0:
        return _fma(-s, f - r, f)
    return _fma(dk, _LN2_HI, -(_fma(s, f - r, -(dk * _LN2_LO)) - f))


VARIANTS: Final = {"fdlibm": _log_plain, "fdlibm-fma": _log_fused}
# Inputs the two variants round apart: the server sends Math.log of each (sidecar.ts) so `calibrate` can tell.
LOG_PROBES: Final = (
    14.0,
    1.2307692307692308,
    1.2666666666666666,
    1.2941176470588236,
    3.2857142857142856,
    1.4375,
    5.142857142857143,
    1.1612903225806452,
    1.3103448275862069,
    2.0,
    3.0,
    10.0,
)
_variant = "fdlibm-fma" if platform.machine().lower() in ("arm64", "aarch64") else "fdlibm"


def calibrate(pairs: Sequence[tuple[float, float]]) -> str | None:
    """Uses the variant that gives `Math.log(x) == y` for every pair the server sent; None (and no change) if none
    does."""
    global _variant
    matches = [name for name, log in VARIANTS.items() if pairs and all(log(x) == y for x, y in pairs)]
    if not matches:
        return None
    if _variant not in matches:  # pairs both reproduce say nothing, so they keep the current one
        _variant = matches[0]
    return _variant


def log_variant() -> str:
    return _variant


def js_math_log(x: float) -> float:
    """`Math.log(x)`, as the Node server beside this app computes it."""
    return VARIANTS[_variant](x)
