"""core/jscollate.py orders strings as Node's own `localeCompare` does (collation_driver.ts).

Node sorts each list with `localeCompare` (V8's sort) and says, for every neighbour in its order, whether it is less
or equal; the port must give the same sign for every such pair. Both orders are total preorders (ICU's sort keys), so
agreeing on every neighbour in Node's order is agreeing on every pair of the list. The lists: all 1,114,112 code
points alone (lone surrogates included), every two-character string of Latin-1, every contraction and expansion ICU's
collator lists with a letter before and after and a mark after, every Hangul syllable beside its jamo and random jamo
runs, two combining marks in both orders on six letters, a mark on every BMP code point, every completely ignorable
character between letters, and seeded random strings; then random pairs compared directly, and the handshake's probes.
"""

from __future__ import annotations

import json
import os
import random
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Final, cast

import pytest

from clinicle_app.core import jscollate

from ..contract.launcher import node_24
from . import collation_classes as classes

pytestmark = pytest.mark.crosslang

DRIVER: Final = Path(__file__).with_name("collation_driver.ts")
RANDOM_STRINGS: Final = 60_000
RANDOM_PAIRS: Final = 100_000


@pytest.fixture(scope="module")
def node() -> str:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    return binary


def _ask(node: str, request: dict[str, Any]) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="omb-collate-") as home:
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps(request, ensure_ascii=True), capture_output=True, text=True, timeout=600, check=False,
            env={"HOME": home, "PATH": str(Path(node).parent)}, cwd=DRIVER.parent,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-2000:]
    return cast(dict[str, Any], json.loads(result.stdout))


@pytest.fixture(scope="module")
def codes(node: str) -> dict[str, Any]:
    return _ask(node, {"codePoints": True})


@pytest.fixture(scope="module")
def collation(codes: dict[str, Any]) -> jscollate.Collation:
    versions = codes["versions"]
    opened = jscollate.open_collation(versions["icu"], versions["locale"])
    if opened is None:
        pytest.skip(f"no ICU {versions['icu']} library here to compare with")
    return opened


def _disagreements(collation: jscollate.Collation, texts: list[str], order: list[int], signs: str) -> list[str]:
    assert ">" not in signs
    wrong: list[str] = []
    for index in range(len(order) - 1):
        a, b = texts[order[index]], texts[order[index + 1]]
        theirs = -1 if signs[index] == "<" else 0
        if collation.compare(a, b) != theirs:
            wrong.append(f"{a!r} {b!r}: Node {theirs}")
    return wrong


def test_the_app_opens_the_very_icu_node_runs(codes: dict[str, Any], collation: jscollate.Collation) -> None:
    print(f"\nNode {codes['versions']}; Node's ICU {codes['libraries']}; the app's {collation.library}")
    assert collation.icu_version == codes["versions"]["icu"]
    if codes["libraries"]:  # a Node built against a shared ICU, as Homebrew's is
        nodes = {os.path.realpath(path) for path in codes["libraries"]}
        assert os.path.realpath(collation.library) in nodes


def test_every_code_point_alone_orders_as_in_node(codes: dict[str, Any], collation: jscollate.Collation) -> None:
    order, signs = codes["codePoints"]["order"], codes["codePoints"]["signs"]
    assert sorted(order) == list(range(0x110000))
    texts = [chr(code) for code in range(0x110000)]
    wrong = _disagreements(collation, texts, order, signs)
    print(f"\n{len(order) - 1:,} neighbouring code points, {signs.count('='):,} of them equal: {len(wrong)} differ")
    assert not wrong, wrong[:20]


def test_every_class_of_string_orders_as_in_node(
    node: str, codes: dict[str, Any], collation: jscollate.Collation
) -> None:
    order, signs = codes["codePoints"]["order"], codes["codePoints"]["signs"]
    ignorable = [chr(code) for code in order[: signs.index("<") + 1]]  # Node's first run: what collates as nothing
    contractions, expansions = classes.contractions_and_expansions(collation)
    lists = {
        "latin1 pairs": classes.ascii_and_latin1(),
        "contractions": classes.contracted(contractions),
        "expansions": classes.contracted(expansions),
        "hangul": classes.hangul(),
        "marks": classes.marked(),
        "ignorables": classes.ignorables_between(ignorable),
        "random": classes.random_strings(20261126, RANDOM_STRINGS),
    }
    names = list(lists)
    sorted_lists = _ask(node, {"lists": [lists[name] for name in names]})["lists"]
    total = 0
    for name, texts, answer in zip(names, (lists[name] for name in names), sorted_lists, strict=True):
        sent = [json.loads(json.dumps(text)) for text in texts]
        wrong = _disagreements(collation, sent, answer["order"], answer["signs"])
        total += len(texts) - 1
        print(f"\n{name}: {len(texts):,} strings, {answer['signs'].count('='):,} equal neighbours, {len(wrong)} differ")
        assert not wrong, (name, wrong[:20])
    print(f"{len(contractions):,} contractions and {len(expansions):,} expansions from ICU; {total:,} pairs in all")
    assert len(contractions) > 100 and len(expansions) > 1000 and len(ignorable) > 100


def test_random_pairs_compare_as_in_node(node: str, collation: jscollate.Collation) -> None:
    rng = random.Random(77)
    texts = classes.random_strings(1126, 4_000)
    pairs = [[rng.choice(texts), rng.choice(texts)] for _ in range(RANDOM_PAIRS)]
    pairs += [[text, text + suffix] for text in texts[:500] for suffix in ("", "\u0000", "a", "\u0301", " ")]
    signs = [int(sign) for sign in _ask(node, {"pairs": pairs})["pairs"].split(",")]
    sent = [[json.loads(json.dumps(text)) for text in pair] for pair in pairs]
    wrong = [pair for pair, sign in zip(sent, signs, strict=True) if collation.compare(pair[0], pair[1]) != sign]
    print(f"\n{len(pairs):,} pairs, {signs.count(0):,} equal: {len(wrong)} differ")
    assert not wrong, wrong[:20]


def test_the_handshake_probes_choose_nodes_collation(node: str, codes: dict[str, Any]) -> None:
    probes_driver = """
import { collationHandshake } from "../../../ai/server/python-app/sidecar.ts";
process.stdout.write(JSON.stringify(collationHandshake()));
"""
    with tempfile.TemporaryDirectory(prefix="omb-collate-") as home:
        script = Path(home) / "probes.ts"
        script.write_text(probes_driver.replace("../../../ai", str(DRIVER.parents[3] / "ai")), "utf-8")
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(script)], capture_output=True, text=True,
            timeout=120, check=False, env={"HOME": home, "PATH": str(Path(node).parent)}, cwd=DRIVER.parent,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-2000:]
    handshake = json.loads(result.stdout)
    probes = [(a, b, sign) for a, b, sign in handshake["probes"]]
    icu = codes["versions"]["icu"]
    try:
        assert jscollate.calibrate(icu, handshake["locale"], probes)[0]
        assert jscollate.locale_compare("a_x", "a-x") == -1
        flipped = [(a, b, -sign if sign else 1) for a, b, sign in probes[:1]] + probes[1:]
        matched, said = jscollate.calibrate(icu, handshake["locale"], flipped)
        assert not matched and "orders the probes otherwise" in said
        with pytest.raises(jscollate.CollationUnavailable):
            jscollate.locale_compare("a", "b")
        assert not jscollate.calibrate(icu, "sv-SE", probes)[0]
        assert not jscollate.calibrate("78.2", handshake["locale"], probes)[0]
        assert not jscollate.calibrate(None, handshake["locale"], probes)[0]
    finally:
        jscollate.use(None)
