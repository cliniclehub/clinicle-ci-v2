"""jscompat against what Node itself computed (tests/fixtures/jscompat-goldens.json)."""

from __future__ import annotations

import json
import math
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

from clinicle_app.core.jscompat import (
    UNDEFINED,
    iso_ms,
    js_includes,
    js_json_dumps,
    js_len,
    js_lower,
    js_number,
    js_round,
    js_slice,
    merge_surrogate_pairs,
    utf16_units,
)

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"
CASES: dict[str, Any] = json.loads((FIXTURES / "jscompat-cases.json").read_text("utf-8"))
GOLDENS: dict[str, Any] = json.loads((FIXTURES / "jscompat-goldens.json").read_text("utf-8"))


@pytest.mark.parametrize(("value", "golden"), list(zip(CASES["numbers"], GOLDENS["numbers"], strict=True)))
def test_numbers_print_as_javascript_prints_them(value: float, golden: dict[str, str]) -> None:
    assert js_number(value) == golden["toString"]
    assert js_number(value, for_json=True) == golden["json"]


def test_non_finite_numbers() -> None:
    assert js_number(math.nan) == "NaN"
    assert js_number(math.inf) == "Infinity"
    assert js_number(-math.inf) == "-Infinity"
    assert js_json_dumps([math.nan, math.inf]) == "[null,null]"


def test_integers_past_the_double_range_are_infinite_as_json_parse_reads_them() -> None:
    """Node's JSON.parse of these digits (probed with Node 24): Infinity from 2**1024 - 2**970 up, the largest double
    just below it."""
    assert js_json_dumps([10**400, -(10**400), 2**1024 - 2**970]) == "[null,null,null]"
    assert js_number(2**1024 - 2**970 - 1, for_json=True) == "1.7976931348623157e+308"
    assert (js_number(10**400), js_number(-(10**400))) == ("Infinity", "-Infinity")


@pytest.mark.parametrize(("value", "golden"), list(zip(CASES["rounds"], GOLDENS["rounds"], strict=True)))
def test_round_matches_math_round(value: float, golden: int) -> None:
    assert js_round(value) == golden


def test_round_differs_from_python_round_on_halves() -> None:
    assert (js_round(2.5), round(2.5)) == (3, 2)
    assert (js_round(-2.5), round(-2.5)) == (-2, -2)


@pytest.mark.parametrize(("ms", "golden"), list(zip(CASES["iso"], GOLDENS["iso"], strict=True)))
def test_iso_matches_to_iso_string(ms: int, golden: str) -> None:
    assert iso_ms(ms) == golden


def test_iso_refuses_times_javascript_cannot_hold() -> None:
    with pytest.raises(ValueError, match="Invalid time value"):
        iso_ms(8_640_000_000_000_001)


@pytest.mark.parametrize(("case", "golden"), list(zip(CASES["strings"], GOLDENS["strings"], strict=True)))
def test_length_and_slice_count_utf16_units(case: list[Any], golden: dict[str, Any]) -> None:
    text, start, end = case
    assert js_len(text) == golden["length"]
    assert js_slice(text, start, end) == golden["slice"]


def test_length_differs_from_python_len_outside_the_bmp() -> None:
    assert (js_len("😀"), len("😀")) == (2, 1)


@pytest.mark.parametrize(("value", "golden"), list(zip(CASES["values"], GOLDENS["values"], strict=True)))
def test_json_matches_stringify_byte_for_byte(value: object, golden: dict[str, str]) -> None:
    assert js_json_dumps(value) == golden["compact"]
    assert js_json_dumps(value, indent=2) == golden["indented"]


def test_undefined_is_left_out_of_objects_and_null_in_arrays() -> None:
    assert js_json_dumps({"a": UNDEFINED, "b": None}) == '{"b":null}'
    assert js_json_dumps([UNDEFINED, 1]) == "[null,1]"
    assert js_json_dumps(UNDEFINED) is None


def test_json_keeps_arabic_unescaped_where_python_would_escape_it() -> None:
    assert js_json_dumps("مرحبا") == '"مرحبا"'
    assert json.dumps("مرحبا") != '"مرحبا"'


def test_json_refuses_values_javascript_would_not_print_the_same() -> None:
    with pytest.raises(TypeError):
        js_json_dumps({1: "x"})
    with pytest.raises(TypeError):
        js_json_dumps(object())


@pytest.mark.crosslang
def test_goldens_are_what_node_computes_today() -> None:
    """The committed goldens still match Node, so nobody edited them by hand to make a change pass."""
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not on PATH")
    script = str(FIXTURES / "gen-jscompat-goldens.mjs")
    fresh = subprocess.run([node, script], capture_output=True, text=True, check=True)
    assert json.loads(fresh.stdout) == GOLDENS


def test_date_parse_reads_only_the_iso_format() -> None:
    """V8 reads other shapes with an older, lenient parser (as local time); the port gives NaN for them. The Node
    server writes every date it logs with toISOString, so its logs hold only the ISO format."""
    from clinicle_app.core.jscompat import js_date_parse

    for text in ("275760-09-13", "Nov 24 2026", "2026/11/24", "2026-11-24 10:00", "24 November 2026"):
        assert math.isnan(js_date_parse(text)), text
    assert js_date_parse("2026-02-30") == js_date_parse("2026-03-02")


def test_utf16_units_are_javascripts_indexes_and_includes_finds_a_half_of_a_pair() -> None:
    units = utf16_units("a\U0001f600b")
    assert [hex(ord(char)) for char in units] == ["0x61", "0xd83d", "0xde00", "0x62"]
    assert merge_surrogate_pairs(units[1:3]) == "\U0001f600" and units[1] == "\ud83d"
    assert utf16_units("plain") == "plain"
    assert js_includes("x\U0001f600", "\ud83d") and js_includes("x\U0001f600", "\ude00")
    assert js_includes("abc", "bc") and not js_includes("abc", "\ud83d")


def test_lower_is_nodes_where_pythons_tables_are_older() -> None:
    # Letters given a lower case in Unicode 16 (Node's tables, core/jscase.py), alone and beside a capital sigma.
    assert js_lower("\ua7cb\u1c89\U00010d50") == "\u0264\u1c8a\U00010d70"
    assert js_lower("\u039f\u0394\u039f\u03a3 \ua7cb") == "\u03bf\u03b4\u03bf\u03c2 \u0264"
    assert js_lower("Ward \ua7dc") == "ward \u019b"
    assert js_lower("WARD") == "ward"
