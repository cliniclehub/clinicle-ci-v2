"""Math.log as V8 computes it. tests/crosslang/test_router_parity.py holds it to the Node beside it; this holds the two
fdlibm builds apart and the calibration to what the server sends."""

from __future__ import annotations

import math
from collections.abc import Iterator

import pytest

from clinicle_app.core import jsmath


@pytest.fixture(autouse=True)
def _keep_the_variant() -> Iterator[None]:
    before = jsmath.log_variant()
    yield
    jsmath.calibrate([(x, jsmath.VARIANTS[before](x)) for x in jsmath.LOG_PROBES])
    assert jsmath.log_variant() == before


@pytest.mark.parametrize("name", list(jsmath.VARIANTS))
def test_both_builds_keep_fdlibms_special_cases(name: str) -> None:
    fn = jsmath.VARIANTS[name]
    assert fn(1.0) == 0.0 and fn(0.0) == -math.inf and fn(-0.0) == -math.inf and fn(math.inf) == math.inf
    assert math.isnan(fn(-1.0)) and math.isnan(fn(math.nan)) and math.isnan(fn(-math.inf))
    assert fn(5e-324) == math.log(5e-324) and fn(2.0**-1030) == math.log(2.0**-1030)  # subnormals
    assert fn(math.e) == 1.0 and fn(2.0) == 0.6931471805599453 and fn(10.0) == 2.302585092994046
    for x in (1.0000001, 0.9999999, 1 + 2**-21, 1.5, 123456.789, 1e300, 1e-300):
        assert abs(fn(x) - math.log(x)) <= 2 * math.ulp(math.log(x)), x


def test_the_probes_tell_the_two_builds_apart() -> None:
    plain, fused = jsmath.VARIANTS["fdlibm"], jsmath.VARIANTS["fdlibm-fma"]
    assert [x for x in jsmath.LOG_PROBES if plain(x) != fused(x)]


def test_calibration_uses_the_build_that_gives_the_servers_values() -> None:
    for name, log in jsmath.VARIANTS.items():
        assert jsmath.calibrate([(x, log(x)) for x in jsmath.LOG_PROBES]) == name
        assert jsmath.log_variant() == name
        assert jsmath.js_math_log(14.0) == log(14.0)


def test_calibration_keeps_the_build_when_the_pairs_do_not_decide() -> None:
    jsmath.calibrate([(x, jsmath.VARIANTS["fdlibm"](x)) for x in jsmath.LOG_PROBES])
    assert jsmath.calibrate([(2.0, 0.6931471805599453), (1.0, 0.0)]) == "fdlibm"
    assert jsmath.calibrate([(2.0, 0.7)]) is None
    assert jsmath.calibrate([]) is None
    assert jsmath.log_variant() == "fdlibm"
