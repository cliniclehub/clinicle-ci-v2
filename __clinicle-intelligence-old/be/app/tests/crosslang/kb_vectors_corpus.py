"""The cases test_kb_vectors_parity.py runs through Node's own vector client and the Python one, seeded so every run
sends both the same inputs. Each case is a script for the stub (kb_vectors_stub.py: what Ollama and Milvus answer, and
how) and a list of operations: rank, cached, prepare, status, the store's has, put, similarities and ping, `advance`
(the case's clock) and `together` (operations at once).

Special characters are built with chr() so this file stays ASCII.
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import math
import random
import re
import struct
from array import array
from collections.abc import Callable
from typing import Any

Case = dict[str, Any]

CLOCK = 1_800_000_000_000
QWEN = "qwen3-embedding:0.6b"
NOMIC = "nomic-embed-text:latest"
UNKNOWN = "all-minilm:l6-v2"
ODD_MODELS = [
    "QWEN3-EMBEDDING:0.6b", ":x", "", "m" * 126 + ":abc", "constructor", "__proto__", "toString", "hasOwnProperty",
    "qwen3-embedding", "nomic-embed-text:v1.5", "a b/c.d", "__" + "x" * 130 + "__", "nomic-embed-text", "valueOf:1",
]  # fmt: skip
KEEP_ALIVE = [None, None, -1, 0, "30m"]

C = chr
EMOJI, LONE_HIGH, LONE_LOW = C(0x1F600), C(0xD83D), C(0xDE00)
ZWJ_FAMILY = C(0x1F468) + C(0x200D) + C(0x1F469) + C(0x200D) + C(0x1F467)
EXTRAS = [
    EMOJI, LONE_HIGH, LONE_LOW, C(0x2028), C(0x2029), C(0), C(0xFEFF), C(0x5E9) + C(0x5DC) + C(0x5D5) + C(0x5DD),
    C(0x645) + C(0x631) + C(0x62D) + C(0x628) + C(0x627), C(0x4E2D) + C(0x6587), ZWJ_FAMILY, "e" + C(0x301), C(0x200D),
    C(0xA0), '"quoted"', "back\\slash", "tab\there", "new\nline", C(0x1D400), C(0x10FFFF), C(0xFFFD), C(0x85),
]  # fmt: skip
WORDS = [
    "vacation",
    "notice",
    "sick",
    "leave",
    "certificate",
    "badge",
    "reception",
    "fire",
    "safety",
    "training",
    "expense",
    "claims",
    "finance",
    "hotel",
    "mileage",
    "parking",
    "defibrillator",
    "calibration",
    "crash",
    "cart",
    "ward",
    "nurse",
    "hygiene",
    "audit",
    "infection",
    "control",
    "clinic",
]

# Questions for the floor rule: Latin, digits, punctuation, symbols and JavaScript's whitespace take the Latin floor;
# anything else (Arabic, CJK, Greek, a zero-width joiner, a combining mark, NUL, U+0085, a lone surrogate) the other.
FLOOR_QUESTIONS = [
    "How much notice do vacation requests need?", "Hotel cap?", "Rate: 0.45 USD/km (approved).", "Ca" + C(0xF1) + "on?",
    C(0xBF) + "Cu" + C(0xE1) + "nto puedo reclamar?", "Price " + C(0x20AC) + "150 + tax = ?", "A" + C(0xA0) + "B",
    "line" + C(0x2028) + "break", "x" + C(0xFEFF) + "y", "a" + C(0x3000) + "b", "a" + C(0x1680) + "b", "\t\v\f\r\n",
    "Score " + EMOJI, "copyright " + C(0xA9) + " 2026", "Roman " + C(0x216B), "squared " + C(0xB2), C(0x663) + " days",
    C(0x645) + C(0x62A) + C(0x649) + "?", "Arabic " + C(0x627), C(0x4E2D) + C(0x6587), "Greek " + C(0x3B1),
    "Cyrillic " + C(0x430), "Hebrew " + C(0x5D0), "zero" + C(0x200D) + "width", "combining e" + C(0x301), "nul" + C(0),
    "nel" + C(0x85), "lone " + LONE_HIGH, "lone " + LONE_LOW, "pair " + LONE_HIGH + LONE_LOW, "math " + C(0x1D400),
    "tatweel " + C(0x640), "mongolian" + C(0x180E), C(0x2E3A) + " dash", C(0x300C) + "quote" + C(0x300D),
    C(0xAB) + "guillemets" + C(0xBB), "_under_score_", "{braces} [brackets] (parens)", "~tilde^caret`grave|pipe",
    "dollar$ plus+ less< equal= greater>", "ellipsis" + C(0x2026), "bullet" + C(0x2022), "degree" + C(0xB0) + "C",
    "fullwidth" + C(0xFF01), "ZWNJ" + C(0x200C), "LRM" + C(0x200E), "private" + C(0xE000), "ligature " + C(0xFB01),
    "", " ", "1234567890", C(0x2160) + C(0x2161), "ae" + C(0xE6) + "oe" + C(0x153), "Kelvin " + C(0x212A),
]  # fmt: skip


def js_utf8_reference(text: str) -> bytes:
    """The UTF-8 Node makes of a string, written out from its UTF-16 units (independent of core/jscompat.py)."""
    units = text.encode("utf-16-le", "surrogatepass")
    codes = struct.unpack(f"<{len(units) // 2}H", units)
    out = bytearray()
    index = 0
    while index < len(codes):
        code = codes[index]
        if 0xD800 <= code <= 0xDBFF and index + 1 < len(codes) and 0xDC00 <= codes[index + 1] <= 0xDFFF:
            point = 0x10000 + ((code - 0xD800) << 10) + (codes[index + 1] - 0xDC00)
            index += 2
        elif 0xD800 <= code <= 0xDFFF:
            point = 0xFFFD
            index += 1
        else:
            point = code
            index += 1
        out += C(point).encode("utf-8")
    return bytes(out)


def ref_id(text: str) -> str:
    return hashlib.sha256(js_utf8_reference(text)).hexdigest()


def ref_collection(model: str) -> str:
    slug = re.sub(r"^_+|_+$", "", re.sub(r"[^a-z0-9]+", "_", model.lower()))[:120]
    return f"knowledge_{slug or 'model'}"


def _passage(rng: random.Random, index: int, unicode: float = 0.3) -> str:
    words = [rng.choice(WORDS) for _ in range(rng.randint(2, 12))]
    if rng.random() < unicode:
        words.insert(rng.randint(0, len(words)), rng.choice(EXTRAS))
    return f"{index}: " + " ".join(words)


def _passages(rng: random.Random, count: int, unicode: float = 0.3) -> list[str]:
    start = rng.randint(0, 10**6)
    return [_passage(rng, start + index, unicode) for index in range(count)]


def _questions(rng: random.Random, count: int) -> list[str]:
    return [
        rng.choice(FLOOR_QUESTIONS) if rng.random() < 0.5 else _passage(rng, rng.randint(0, 99), 0.4)
        for _ in range(count)
    ]


def _keep(rng: random.Random) -> dict[str, Any]:
    keep = rng.choice(KEEP_ALIVE)
    return {} if keep is None else {"keepAlive": keep}


def _seeded(model: str, passages: list[str], known: list[bool], dim: int | None = 4) -> dict[str, Any]:
    ids = [ref_id(text) for text, is_known in zip(passages, known, strict=True) if is_known]
    return {ref_collection(model): {"dim": dim, "ids": ids}}


def _float32(value: float) -> float:
    return array("f", [value])[0]


# --- sum traps: inputs where a compensated sum (Python's sum(), math.fsum) and JavaScript's left-to-right sum differ --


def _first_naive(numbers: list[float]) -> float:
    total = 0.0
    for number in numbers:
        total = total + number * number
    return _float32(numbers[0] / math.sqrt(total))


def _first_compensated(numbers: list[float]) -> float:
    return _float32(numbers[0] / math.sqrt(sum(number * number for number in numbers)))


def length_traps(rng: random.Random, count: int) -> list[list[float]]:
    """Vectors whose first float32 component comes out differently with a compensated length (Python's sum() or
    math.fsum): the second component is bisected until the first sits on a float32 rounding boundary, and small
    components follow whose squares the left-to-right sum rounds away."""
    found: list[list[float]] = []
    while len(found) < count:
        tail = [rng.uniform(0.9, 1.1) * 2**-27 for _ in range(rng.randint(500, 3000))]
        base = rng.uniform(0.3, 0.9)
        low, high = 0.1, 2.0
        first = _first_naive([base, low, *tail])
        for _ in range(110):
            middle = (low + high) / 2
            if _first_naive([base, middle, *tail]) == first:
                low = middle
            else:
                high = middle
        for second in (low, high):
            numbers = [base, second, *tail]
            if _first_naive(numbers) != _first_compensated(numbers):
                found.append(numbers)
                break
    return found


def _z(values: list[float], naive: bool) -> float:
    if naive:
        total = 0.0
        for value in values:
            total = total + value
        mean = total / len(values)
        squares = 0.0
        for value in values:
            squares = squares + (value - mean) * (value - mean)
    else:
        mean = sum(values) / len(values)
        squares = sum((value - mean) * (value - mean) for value in values)
    return (values[-1] - mean) / math.sqrt(squares / len(values))


def distinctive_traps(rng: random.Random, count: int) -> list[list[float]]:
    """Similarity rows whose last value is 2.2 population standard deviations above the mean by a left-to-right sum
    and not by a compensated one, or the reverse: the outlier is bisected to the threshold."""
    found: list[list[float]] = []
    while len(found) < count:
        size = rng.randint(8, 60)
        rest = [rng.choice((0.1, 0.2, 0.3, 0.7, 0.55, 0.61, 0.33)) + rng.randint(0, 9) * 0.01 for _ in range(size - 1)]
        low, high = 0.5, 9.0
        for _ in range(120):
            middle = (low + high) / 2
            if _z([*rest, middle], True) >= 2.2:
                high = middle
            else:
                low = middle
        for outlier in (low, high):
            values = [*rest, outlier]
            if (_z(values, True) >= 2.2) != (_z(values, False) >= 2.2):
                found.append(values)
                break
    return found


# --- the cases -------------------------------------------------------------------------------------------------------


def _case(kind: str, name: str, ops: list[dict[str, Any]], **parts: Any) -> Case:
    case: Case = {"kind": kind, "name": name, "ops": ops}
    case.update(parts)
    return case


def _rank(queries: list[str], passages: list[str], **fields: Any) -> dict[str, Any]:
    return {"op": "rank", "queries": queries, "passages": passages, **fields}


LITERALS = [
    "0", "-0", "1", "-1", "5e-324", "1e-45", "7.1e-46", "7e-46", "1e-7", "1e-6", "1e21", "1e154", "1e200", "1e400",
    "9007199254740993", "1000000000000000", '"1"', "null", "true", "false", "[1]", "{}", "1.0", "-1e-310", "0.1",
    "1.401298464324817e-45", "2.1e-45", "1e-38", "3.4028235e38",
]  # fmt: skip


def rank_cases(rng: random.Random) -> list[Case]:
    cases: list[Case] = []
    # Ordinary rankings over every model, keep_alive, size and batch boundary.
    for index in range(220):
        model = rng.choice([QWEN, QWEN, QWEN, NOMIC, NOMIC, UNKNOWN, rng.choice(ODD_MODELS)])
        query_count = rng.choice([0, 1, 1, 2, 3, 5, 23, 24, 25])
        passage_count = rng.choice([0, 1, 2, 3, 7, 8, 9, 12, 30, 47])
        passages = _passages(rng, passage_count)
        if passages and rng.random() < 0.2:
            passages += [rng.choice(passages) for _ in range(rng.randint(1, 4))]
        exists = rng.random() < 0.7
        known = [rng.random() < rng.choice([0, 0.5, 0.9, 1]) for _ in passages]
        dim = rng.choice([1, 2, 4, 8, 16, 64])
        milvus: dict[str, Any] = {"collections": _seeded(model, passages, known, dim) if exists else {}}
        milvus["distance"] = rng.choice(
            [{"mode": "ip"}, {"mode": "hash"}, {"mode": "hash", "low": 0.4, "high": 0.99, "power": 6}]
        )
        ollama = {"embed": {"dim": dim, "style": rng.choice(["plain", "plain", "wide", "ints", "positive"])}}
        cases.append(
            _case(
                "rank",
                f"rank {index}",
                [_rank(_questions(rng, query_count), passages, model=model, **_keep(rng))],
                ollama=ollama,
                milvus=milvus,
            )
        )
    # Batch boundaries exactly: 0, 1, 23, 24, 25, 48, 49 inputs.
    for total in (0, 1, 23, 24, 25, 48, 49, 72, 73):
        for queries in sorted({count for count in (0, 1, min(total, 5), total) if count <= total}):
            missing = total - queries
            passages = _passages(rng, missing + 3)
            known = [False] * missing + [True] * 3
            cases.append(
                _case(
                    "rank",
                    f"batches {total} ({queries} queries)",
                    [_rank(_questions(rng, queries), passages)],
                    milvus={"collections": _seeded(QWEN, passages, known)},
                )
            )
    # 95, 96, 97 missing; 199, 200, 201 and 450 ids.
    for missing in (95, 96, 97):
        for extra in (0, 5, 40):
            passages = _passages(rng, missing + extra, 0.1)
            known = [False] * missing + [True] * extra
            rng.shuffle(known)
            cases.append(
                _case(
                    "rank",
                    f"{missing} missing of {missing + extra}",
                    [_rank(_questions(rng, 2), passages)],
                    milvus={"collections": _seeded(QWEN, passages, known)},
                )
            )
    for count in (199, 200, 201, 450):
        for queries in (1, 3):
            passages = _passages(rng, count, 0.05)
            known = [index >= 40 for index in range(count)]
            cases.append(
                _case(
                    "rank",
                    f"{count} ids",
                    [_rank(_questions(rng, queries), passages)],
                    milvus={"collections": _seeded(QWEN, passages, known), "distance": {"mode": "hash"}},
                )
            )
    # Vector components and lengths.
    for index in range(70):
        literal = LITERALS[index % len(LITERALS)]
        dim = rng.choice([1, 2, 3, 8])
        embed: dict[str, Any] = {"dim": dim, "set": {str(rng.randrange(dim)): literal}}
        cases.append(
            _case(
                "rank", f"component {literal}", [_rank(_questions(rng, 2), _passages(rng, 3))], ollama={"embed": embed}
            )
        )
    for length in (0, 1, 4096, 4097):
        for at in (0, 2):
            vector = "[" + ",".join(["0.5"] * length) + "]"
            cases.append(
                _case(
                    "rank",
                    f"a vector of {length}",
                    [_rank(["q", "r"], _passages(rng, 2))],
                    ollama={"embed": {"dim": 3, "vectors": {str(at): vector}}},
                )
            )
    for literal in ("null", '"x"', "[]", "[[1,2]]", "{}", "1", "[1,null]", '[1,"2"]', "[true]", "[1e400]", "[-1e400]"):
        cases.append(
            _case(
                "rank",
                f"a vector {literal}",
                [_rank(["q"], _passages(rng, 2))],
                ollama={"embed": {"dim": 3, "vectors": {"1": literal}}},
            )
        )
    for numbers in length_traps(rng, 12):
        vector = "[" + ",".join(repr(number) for number in numbers) + "]"
        cases.append(
            _case(
                "rank",
                "a length a compensated sum gets wrong",
                [_rank(["q"], _passages(rng, 1))],
                ollama={"embed": {"dim": 3, "vectors": {"1": vector, "0": vector}}},
            )
        )
    for numbers in (
        [0.6, 0.8],
        [0.5 + 2**-25, math.sqrt(1 - (0.5 + 2**-25) ** 2)],
        [1, 2.5 * 2**-149],
        [1, 3.5 * 2**-149],
        [1, 2**-126 * 1.5],
        [3, 4],
        [1e-200, 1e-200],
        [1e154, 1e154],
        [1e-160, 1],
    ):
        vector = "[" + ",".join(repr(float(number)) for number in numbers) + "]"
        cases.append(
            _case(
                "rank",
                f"a halfway or edge vector {vector[:40]}",
                [_rank(["q"], _passages(rng, 2))],
                ollama={"embed": {"dim": 2, "vectors": {"0": vector, "1": vector}}},
            )
        )
    # Ollama's replies.
    for status in (200, 204, 299, 300, 301, 302, 307, 308, 404, 500, 503):
        spec: dict[str, Any] = {"status": status}
        if status in (301, 302, 307, 308):
            spec["location"] = "/api/embed"
        for at in (0, 1):
            cases.append(
                _case(
                    "rank",
                    f"embed {status} at {at}",
                    [_rank(_questions(rng, 3), _passages(rng, 30))],
                    ollama={"script": {f"/api/embed#{at}": spec}},
                )
            )
    for label, spec in _bad_replies():
        cases.append(
            _case(
                "rank",
                f"embed {label}",
                [_rank(["q", "r"], _passages(rng, 2))],
                ollama={"script": {"/api/embed#0": spec}},
            )
        )
    for change in (-1, 1, -3):
        cases.append(
            _case(
                "rank",
                f"embeddings count {change:+}",
                [_rank(["q", "r"], _passages(rng, 3))],
                ollama={"embed": {"count": change}},
            )
        )
    for literal in (
        '{"embeddings":null}',
        '{"embeddings":{}}',
        "{}",
        "null",
        "[]",
        '"x"',
        '{"embeddings":"abc"}',
        "{" + C(0xFEFF) + "}",
    ):
        cases.append(
            _case(
                "rank",
                f"embed reply {literal}",
                [_rank(["q"], _passages(rng, 1))],
                ollama={"script": {"/api/embed#0": {"text": literal}}},
            )
        )
    cases.append(
        _case("rank", "ragged batch", [_rank(["q", "r", "s"], _passages(rng, 3))], ollama={"embed": {"ragged": True}})
    )
    cases.append(
        _case(
            "rank",
            "ragged across batches",
            [_rank(_questions(rng, 20), _passages(rng, 10))],
            ollama={"script": {"/api/embed#1": {"embed": {"dim": 5}}}},
        )
    )
    # Milvus's replies during a ranking.
    for path in (
        "collections/has",
        "entities/query",
        "collections/create",
        "collections/load",
        "entities/upsert",
        "entities/search",
    ):
        for label, spec in _milvus_failures():
            exists = path not in ("collections/create", "collections/load")
            passages = _passages(rng, 4)
            known = [True, False, True, False]
            milvus = {
                "collections": _seeded(QWEN, passages, known) if exists else {},
                "script": {f"/v2/vectordb/{path}#0": spec},
            }
            cases.append(_case("rank", f"milvus {path} {label}", [_rank(_questions(rng, 2), passages)], milvus=milvus))
    # The floor: Latin, digits, punctuation, symbols and whitespace against other scripts.
    for index in range(len(FLOOR_QUESTIONS)):
        questions = FLOOR_QUESTIONS[index : index + 6]
        for model, value in ((NOMIC, 0.7), (NOMIC, 0.66), (NOMIC, 0.81), (QWEN, 0.55), (UNKNOWN, 0.8)):
            passages = _passages(rng, rng.choice([1, 3]))
            milvus = {
                "collections": _seeded(model, passages, [True] * len(passages)),
                "distance": {"mode": "fixed", "value": value},
            }
            if index % 3 == 0 or model == NOMIC:
                cases.append(
                    _case(
                        "rank",
                        f"floor {model} {value} {index}",
                        [_rank(questions, passages, model=model)],
                        milvus=milvus,
                    )
                )
    # distinctive(): small pools, spreads of zero, z near 2.2, and sums a compensated sum gets wrong.
    pools: list[list[float]] = [
        [0.6] * 7, [0.6] * 8, [0.6] * 9, [0.5] * 7 + [0.9], [0.5] * 6 + [0.9], [0.5] * 5 + [0.95], [0.55, 0.56, 0.57, 0.58, 0.59, 0.6, 0.61, 0.99],
        [0.49] * 8, [0.48999999999999994, 0.49, 0.5, 0.51, 0.52, 0.53, 0.54, 0.95], [0.1] * 20 + [0.7], [0.3] * 4 + [0.7] * 4,
        [1e16, 0.9, -1e16, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6], [0.0] * 7 + [0.54], [0.0] * 6 + [0.54], [0.0] * 6 + [0.5399999999999999],
    ]  # fmt: skip
    pools += distinctive_traps(rng, 25)
    for pool in pools:
        passages = _passages(rng, len(pool), 0.1)
        milvus = {
            "collections": _seeded(QWEN, passages, [True] * len(pool)),
            "distance": {"mode": "list", "values": pool},
        }
        cases.append(_case("rank", f"pool of {len(pool)}", [_rank(["q", "Hotel cap?"], passages)], milvus=milvus))
    # Search hits: string distances, ids not asked, duplicates.
    for label, hits in _hit_variants():
        passages = _passages(rng, 3)
        passages.append(passages[0])
        milvus = {
            "collections": _seeded(QWEN, passages, [True] * 4),
            "script": {"/v2/vectordb/entities/search#0": with_id(hits, ref_id(passages[0]))},
        }
        cases.append(_case("rank", f"hits {label}", [_rank(["q", "r"], passages)], milvus=milvus))
    cases.extend(_rank_state_cases(rng))
    cases.extend(_rank_timing_cases(rng))
    return cases


def _bad_replies() -> list[tuple[str, dict[str, Any]]]:
    ok = '{"embeddings":[[1,0],[0,1]]}'
    return [
        ("not JSON", {"text": "<html>no</html>"}),
        ("a BOM", {"raw": base64.b64encode(b"\xef\xbb\xbf" + ok.encode()).decode()}),
        ("two BOMs", {"raw": base64.b64encode(b"\xef\xbb\xbf\xef\xbb\xbf" + ok.encode()).decode()}),
        ("three BOMs", {"raw": base64.b64encode(b"\xef\xbb\xbf" * 3 + ok.encode()).decode()}),
        ("a BOM after a space", {"raw": base64.b64encode(b" \xef\xbb\xbf" + ok.encode()).decode()}),
        ("bad UTF-8 in a string", {"raw": base64.b64encode(b'{"x":"\xff\xfe","embeddings":[[1,0],[0,1]]}').decode()}),
        ("bad UTF-8 outside", {"raw": base64.b64encode(b'{"embeddings":[[1,0],[0,1]]}\xff').decode()}),
        ("gzip", {"text": ok, "encoding": "gzip"}),
        ("deflate", {"text": ok, "encoding": "deflate"}),
        ("raw deflate", {"text": ok, "encoding": "deflate-raw"}),
        ("an unknown encoding", {"text": ok, "encoding": "identity"}),
        ("truncated", {"text": ok, "truncate": 10}),
        ("reset", {"reset": True}),
        ("garbage", {"garbage": "NOT HTTP AT ALL\r\n\r\n"}),
        ("dripped in time", {"text": ok, "drip": {"size": 5, "interval": 0.01}}),
        ("an empty 200", {"text": ""}),
        ("a duplicate key", {"text": '{"embeddings":[[9]],"embeddings":[[1,0],[0,1]]}'}),
        ("deep", {"text": '{"embeddings":[[1,0],[0,1]],"x":' + "[" * 900 + "]" * 900 + "}"}),
    ]


def _milvus_failures() -> list[tuple[str, dict[str, Any]]]:
    return [
        ("code 1", {"reply": {"code": 1, "message": "boom"}}),
        ("code 0.0", {"text": '{"code":0.0,"data":{"has":true}}'}),
        ("code -0", {"text": '{"code":-0,"data":[]}'}),
        ("code false", {"reply": {"code": False, "data": {}}}),
        ('code "0"', {"reply": {"code": "0", "data": {}}}),
        ("no code", {"reply": {"data": {}}}),
        ("a message object", {"reply": {"code": 5, "message": {"a": 1}}}),
        ("a message list", {"reply": {"code": 5, "message": [1, None, [2, 3]]}}),
        ("a null message", {"reply": {"code": 5, "message": None}, "status": 500}),
        ("HTTP 500", {"reply": {"code": 0, "data": {}}, "status": 500}),
        ("HTTP 299", {"reply": {"code": 0, "data": {"has": True}}, "status": 299}),
        ("HTTP 301", {"reply": {"code": 0}, "status": 301, "location": "/v2/vectordb/collections/list"}),
        ("an empty 204", {"text": "", "status": 204}),
        ("not JSON", {"text": "upstream connect error"}),
        ("a null reply", {"text": "null"}),
        ("a number", {"text": "7"}),
        ("a BOM", {"raw": base64.b64encode(b'\xef\xbb\xbf{"code":0,"data":{"has":true}}').decode()}),
        ("reset", {"reset": True}),
        ("truncated", {"text": '{"code":0,"data":{"has":true}}', "truncate": 5}),
        ("gzip", {"text": '{"code":0,"data":{"has":true}}', "encoding": "gzip"}),
    ]


def with_id(spec: Any, id_: str) -> Any:
    """`spec` with each QID placeholder made the id of a passage the case asks for."""
    if isinstance(spec, str):
        return spec.replace("QID", id_)
    if isinstance(spec, list):
        return [with_id(item, id_) for item in spec]
    if isinstance(spec, dict):
        return {key: with_id(value, id_) for key, value in spec.items()}
    return spec


def _hit_variants() -> list[tuple[str, dict[str, Any]]]:
    def text(items: str) -> dict[str, Any]:
        return {"text": '{"code":0,"data":[' + items + "]}"}

    return [
        ("string distances", {"reply": {"code": 0, "data": [{"id": "QID", "distance": "0.9"}]}}),
        (
            "an id not asked",
            {"reply": {"code": 0, "data": [{"id": "f" * 64, "distance": 0.9}, {"id": "QID", "distance": 0.7}]}},
        ),
        ("a numeric id", {"reply": {"code": 0, "data": [{"id": 7, "distance": 0.9}]}}),
        ("data a string", {"reply": {"code": 0, "data": "abc"}}),
        ("data an object", {"reply": {"code": 0, "data": {"id": "a"}}}),
        ("data null", {"reply": {"code": 0, "data": None}}),
        ("no data", {"reply": {"code": 0}}),
        ("a null hit", {"reply": {"code": 0, "data": [None]}}),
        ("numbers as hits", {"reply": {"code": 0, "data": [1, "two", [3], True]}}),
        ("distance 1e400", text('{"id":"QID","distance":1e400}')),
        ("distance -0", text('{"id":"QID","distance":-0}')),
        ("distance 2", text('{"id":"QID","distance":2}')),
        ("the same id twice", text('{"id":"QID","distance":0.9},{"id":"QID","distance":0.95}')),
    ]


def _rank_state_cases(rng: random.Random) -> list[Case]:
    """The back-off: set by a failure (not by the caller's abort), read at its exact end, per url#model, 16 keys."""
    cases: list[Case] = []
    fail = {"script": {"/api/embed#0": {"status": 500}}}
    for wait in (0, 1, 29_999, 30_000, 30_001, 60_000):
        passages = _passages(rng, 2)
        ops = [_rank(["q"], passages), {"op": "advance", "ms": wait}, _rank(["q"], passages), _rank(["r"], passages)]
        cases.append(_case("rank", f"backed off, then {wait} ms", ops, ollama=fail))
    for other in (NOMIC, UNKNOWN, QWEN.upper()):
        passages = _passages(rng, 2)
        ops = [
            _rank(["q"], passages),
            _rank(["q"], passages, model=other),
            _rank(["q"], passages),
            {"op": "prepare", "passages": passages},
            {"op": "prepare", "passages": passages, "model": other},
        ]
        cases.append(_case("rank", f"one url, two models ({other})", ops, ollama=fail))
    for count in (15, 16, 17, 18):
        models = [f"model-{at}" for at in range(count)]
        script = {f"/api/embed#{at}": {"status": 500} for at in range(count)}
        ops = [_rank(["q"], ["p"], model=model) for model in models]
        ops += [_rank(["q"], ["p"], model=model) for model in models[:3]]
        cases.append(_case("rank", f"{count} runtimes backed off", ops, ollama={"script": script}))
    for wait in (0, 30_000):
        ops = [_rank(["q"], ["p"]), {"op": "advance", "ms": wait}, _rank(["q"], ["p"])]
        cases.append(_case("rank", f"fails twice ({wait})", ops, ollama={"script": {"/api/embed#*": {"status": 404}}}))
    ops = [_rank(["q"], ["p"]), {"op": "cached", "passages": ["p", "x"]}, {"op": "cached", "passages": []}]
    cases.append(
        _case("rank", "cached while backed off", ops, ollama=fail, milvus={"collections": _seeded(QWEN, ["p"], [True])})
    )
    for label, spec in (("has fails", {"status": 500, "reply": {"code": 1}}), ("ok", None)):
        milvus = {"collections": _seeded(QWEN, ["p", "q"], [True, False])}
        if spec is not None:
            milvus["script"] = {"/v2/vectordb/collections/has#*": spec}
        ops = [
            {"op": "cached", "passages": ["p", "q", "p"]},
            {"op": "cached", "passages": ["p"], "model": NOMIC},
            {"op": "cached", "passages": ["p"], "model": "constructor"},
        ]
        cases.append(_case("rank", f"cached ({label})", ops, milvus=milvus))
    for model in ("constructor", "__proto__", "toString", "valueOf:x", "hasOwnProperty"):
        ops = [
            _rank(["q"], ["p"], model=model),
            _rank([], [], model=model),
            {"op": "prepare", "passages": ["p", "q"], "model": model},
        ]
        cases.append(_case("rank", f"Object.prototype model {model}", ops))
    for queries, passages in (([], []), ([], ["a", "b"]), (["q"], []), (["q", "q"], ["a", "a"])):
        cases.append(_case("rank", f"empty {len(queries)} {len(passages)}", [_rank(queries, passages)]))
    for form in ("query", "hash", "userinfo", "path", "bad", "badport", "upper"):
        cases.append(
            _case(
                "rank",
                f"url {form}",
                [_rank(["q"], ["p"], url=f"embed-{form}"), _rank(["q"], ["p"], url=f"embed-{form}")],
            )
        )
    return cases


def _rank_timing_cases(rng: random.Random) -> list[Case]:
    """Time limits and the caller's abort, with margins of several hundred milliseconds."""
    cases: list[Case] = []
    slow_embed = {"script": {"/api/embed#0": {"delay": 0.9}}}
    for timeout in (300, 2_000):
        ops = [_rank(["q"], ["p"], timeoutMs=timeout), _rank(["q"], ["p"])]
        cases.append(_case("rank", f"own timeout {timeout} during embed", ops, ollama=slow_embed, timed=True))
    ops = [_rank(["q"], ["p"], timeoutMs=300), {"op": "advance", "ms": 30_000}, _rank(["q"], ["p"], timeoutMs=300)]
    cases.append(_case("rank", "own timeout, back off, retry", ops, ollama=slow_embed, timed=True))
    drip = {"script": {"/api/embed#0": {"drip": {"size": 4, "interval": 0.08}}}}
    cases.append(
        _case(
            "rank",
            "slow drip past the budget",
            [_rank(["q"], ["p"], timeoutMs=500), _rank(["q"], ["p"])],
            ollama=drip,
            timed=True,
        )
    )
    slow_has = {"script": {"/v2/vectordb/collections/has#0": {"delay": 0.8}}}
    cases.append(
        _case(
            "rank",
            "budget spent during has",
            [_rank(["q"], ["p"], timeoutMs=300), _rank(["q"], ["p"])],
            milvus=slow_has,
            timed=True,
        )
    )
    cases.append(
        _case(
            "rank",
            "abort during has",
            [_rank(["q"], ["p"], abort=300), _rank(["q"], ["p"])],
            milvus=slow_has,
            timed=True,
        )
    )
    cases.append(_case("rank", "abort before", [_rank(["q"], ["p"], abort="before"), _rank(["q"], ["p"])]))
    cases.append(
        _case(
            "rank",
            "abort during embed",
            [_rank(["q"], ["p"], abort=300), _rank(["q"], ["p"])],
            ollama=slow_embed,
            timed=True,
        )
    )
    slow_upsert = {"script": {"/v2/vectordb/entities/upsert#0": {"delay": 0.9}}}
    cases.append(
        _case(
            "rank",
            "abort during upsert: Milvus is cut",
            [_rank(["q", "r"], ["p", "s"], abort=300), _rank(["q"], ["p"])],
            milvus=slow_upsert,
            timed=True,
        )
    )
    slow_search = {"script": {"/v2/vectordb/entities/search#0": {"delay": 0.8}}}
    cases.append(
        _case(
            "rank",
            "abort during search: Milvus is cut",
            [_rank(["q", "r"], ["p"], abort=300)],
            milvus=slow_search,
            timed=True,
        )
    )
    cases.append(
        _case(
            "rank",
            "budget spent during search: not cut",
            [_rank(["q"], ["p"], timeoutMs=300)],
            milvus=slow_search,
            timed=True,
        )
    )
    cases.append(
        _case(
            "rank",
            "budget spent during upsert: not cut",
            [_rank(["q"], ["p"], timeoutMs=300)],
            milvus=slow_upsert,
            timed=True,
        )
    )
    store_timeout = {"script": {"/v2/vectordb/entities/search#0": {"delay": 0.9}}}
    cases.append(
        _case(
            "rank",
            "Milvus's own time limit",
            [_rank(["q"], ["p"]), _rank(["q"], ["p"])],
            milvus=store_timeout,
            store={"timeoutMs": 300},
            timed=True,
        )
    )
    slow_second = {"script": {"/api/embed#1": {"delay": 0.9}}}
    cases.append(
        _case(
            "rank",
            "budget spent in the second batch",
            [_rank(_questions(rng, 30), ["p"], timeoutMs=400)],
            ollama=slow_second,
            timed=True,
        )
    )
    cases.append(
        _case(
            "rank",
            "abort in the second batch",
            [_rank(_questions(rng, 30), ["p"], abort=300)],
            ollama=slow_second,
            timed=True,
        )
    )
    return cases


def prepare_cases(rng: random.Random) -> list[Case]:
    cases: list[Case] = []
    for index in range(170):
        model = rng.choice([QWEN, QWEN, NOMIC, UNKNOWN, rng.choice(ODD_MODELS)])
        count = rng.choice([0, 1, 2, 5, 23, 24, 25, 40, 48, 49, 50, 73])
        passages = _passages(rng, count)
        if passages and rng.random() < 0.3:
            passages += [rng.choice(passages) for _ in range(rng.randint(1, 6))]
            rng.shuffle(passages)
        known = [rng.random() < rng.choice([0, 0.3, 1]) for _ in passages]
        exists = rng.random() < 0.6
        dim = rng.choice([1, 2, 4, 32])
        milvus = {"collections": _seeded(model, passages, known, dim) if exists else {}}
        ollama = {"embed": {"dim": dim, "style": rng.choice(["plain", "wide", "ints"])}}
        op = {"op": "prepare", "passages": passages, "model": model, **_keep(rng)}
        cases.append(
            _case(
                "prepare",
                f"prepare {index}",
                [op, {"op": "prepare", "passages": passages, "model": model}],
                ollama=ollama,
                milvus=milvus,
            )
        )
    for at in (0, 1, 2):
        for label, spec in [
            ("500", {"status": 500}),
            ("count", {"embed": {"count": -1}}),
            ("ragged", {"embed": {"ragged": True}}),
            ("null vector", {"embed": {"vectors": {"3": "null"}}}),
            *_bad_replies()[:6],
        ]:
            passages = _passages(rng, 60)
            cases.append(
                _case(
                    "prepare",
                    f"embed {label} at batch {at}",
                    [{"op": "prepare", "passages": passages}, {"op": "prepare", "passages": passages}],
                    ollama={"script": {f"/api/embed#{at}": spec}},
                )
            )
    for path in ("collections/has", "entities/query", "collections/create", "collections/load", "entities/upsert"):
        for label, spec in _milvus_failures()[::3]:
            passages = _passages(rng, 30)
            exists = path not in ("collections/create", "collections/load")
            milvus = {
                "collections": _seeded(QWEN, passages, [False] * 30) if exists else {},
                "script": {f"/v2/vectordb/{path}#1" if path == "entities/upsert" else f"/v2/vectordb/{path}#0": spec},
            }
            cases.append(
                _case("prepare", f"milvus {path} {label}", [{"op": "prepare", "passages": passages}], milvus=milvus)
            )
    for count in (3584, 3585, 3600):
        passages = [f"p{index}" for index in range(count)]
        cases.append(
            _case(
                "prepare",
                f"{count} to prepare",
                [{"op": "prepare", "passages": passages}],
                ollama={"embed": {"dim": 1, "style": "positive"}},
            )
        )
    passages = [f"p{index}" for index in range(3590)]
    cases.append(
        _case(
            "prepare",
            "3,590 with 10 known",
            [{"op": "prepare", "passages": passages}],
            ollama={"embed": {"dim": 1, "style": "positive"}},
            milvus={"collections": _seeded(QWEN, passages, [index % 359 == 0 for index in range(3590)], 1)},
        )
    )
    for wait in (0, 29_999, 30_000):
        passages = _passages(rng, 5)
        ops = [
            _rank(["q"], ["p"]),
            {"op": "advance", "ms": wait},
            {"op": "prepare", "passages": passages},
            {"op": "prepare", "passages": passages, "model": NOMIC},
        ]
        cases.append(
            _case(
                "prepare",
                f"backed off, prepare after {wait}",
                ops,
                ollama={"script": {"/api/embed#0": {"status": 500}}},
            )
        )
    for documents in (32, 33):
        for deidentify in (False, True):
            library = [
                {"id": f"{index:064x}", "name": f"Doc {index}.md", "passages": _passages(rng, rng.randint(1, 4), 0.4)}
                for index in range(documents)
            ]
            ops = [
                {"op": "prepare", "library": library, "deidentify": deidentify},
                _rank(["Hotel cap?"], [], library=library, deidentify=deidentify),
            ]
            cases.append(_case("prepare", f"{documents} documents (deidentify {deidentify})", ops))
    slow = {"script": {"/api/embed#1": {"delay": 0.9}}}
    cases.append(
        _case(
            "prepare",
            "a batch past its time",
            [{"op": "prepare", "passages": _passages(rng, 60), "batchTimeoutMs": 300}],
            ollama=slow,
            timed=True,
        )
    )
    cases.append(
        _case(
            "prepare",
            "a batch dripping past its time",
            [{"op": "prepare", "passages": _passages(rng, 30), "batchTimeoutMs": 400}],
            ollama={"script": {"/api/embed#0": {"drip": {"size": 8, "interval": 0.1}}}},
            timed=True,
        )
    )
    # More preparations: libraries growing between runs, the same passages under other models, odd texts.
    for index in range(60):
        model = rng.choice([QWEN, NOMIC, UNKNOWN])
        first = _passages(rng, rng.randint(1, 30), 0.5)
        grown = first + _passages(rng, rng.randint(0, 30), 0.5)
        ops: list[dict[str, Any]] = [
            {"op": "prepare", "passages": first, "model": model},
            {"op": "prepare", "passages": grown, "model": model},
            {"op": "cached", "passages": grown[:5], "model": model},
            {"op": "prepare", "passages": grown, "model": rng.choice([QWEN, NOMIC, "constructor"])},
        ]
        cases.append(
            _case(
                "prepare",
                f"a growing library {index}",
                ops,
                ollama={"embed": {"dim": rng.choice([2, 3, 8]), "style": rng.choice(["plain", "positive", "wide"])}},
            )
        )
    long_text = "x" * 64_999 + EMOJI + "tail"
    cases.append(
        _case(
            "prepare",
            "a text cut at 65,000 through a pair",
            [{"op": "prepare", "passages": [long_text, "y" * 65_001, LONE_LOW + "z" * 70_000]}],
        )
    )
    for extra in (LONE_HIGH, LONE_LOW, LONE_HIGH + LONE_LOW, LONE_LOW + LONE_HIGH, EMOJI, C(0xFFFD)):
        passages = [f"a{extra}b", "a" + C(0xFFFD) + "b", extra]
        cases.append(
            _case(
                "prepare",
                f"ids of {extra.encode('utf-16-le', 'surrogatepass').hex()}",
                [{"op": "prepare", "passages": passages}, {"op": "cached", "passages": passages}],
            )
        )
    return cases


def _tags(rng: random.Random, model: str) -> list[Any]:
    wanted = model
    pool: list[Any] = [
        {"name": wanted, "model": wanted}, {"name": f"{wanted}:latest"}, {"model": wanted.removesuffix(":latest")},
        {"name": "llama3:8b", "model": "llama3:8b"}, {"name": 5}, None, [wanted], wanted, {"name": wanted.upper()},
        {"model": f"{wanted}:latest"}, {"name": wanted + " "}, {"name": None, "model": wanted},
    ]  # fmt: skip
    return rng.sample(pool, rng.randint(0, 4))


def status_cases(rng: random.Random) -> list[Case]:
    cases: list[Case] = []
    for index in range(80):
        model = rng.choice(
            [None, None, QWEN, NOMIC, "nomic-embed-text", UNKNOWN, "qwen3-embedding:latest", rng.choice(ODD_MODELS)]
        )
        wanted = model if model is not None else QWEN
        op: dict[str, Any] = {"op": "status"} if model is None else {"op": "status", "model": model}
        cases.append(_case("status", f"tags {index}", [op], ollama={"tags": _tags(rng, wanted)}))
    for literal in (
        '{"models":null}',
        '{"models":{}}',
        "{}",
        "null",
        "[]",
        '{"models":"qwen3-embedding:0.6b"}',
        '{"models":[{"name":"qwen3-embedding:0.6b"}]}',
    ):
        cases.append(
            _case(
                "status",
                f"tags reply {literal}",
                [{"op": "status"}],
                ollama={"script": {"/api/tags#0": {"text": literal}}},
            )
        )
    for status in (200, 204, 299, 300, 301, 302, 303, 304, 404, 500):
        spec: dict[str, Any] = {"status": status, "reply": {"models": [{"name": QWEN}]}}
        if status in (301, 302, 303):
            spec["location"] = "/api/tags"
        cases.append(_case("status", f"tags {status}", [{"op": "status"}], ollama={"script": {"/api/tags#0": spec}}))
    for label, spec in _bad_replies():
        spec = dict(spec)
        if "text" in spec:
            spec["text"] = '{"models":[{"name":"qwen3-embedding:0.6b"}]}'
        cases.append(_case("status", f"tags {label}", [{"op": "status"}], ollama={"script": {"/api/tags#0": spec}}))
    for host in ("127.0.0.1", "[::1]", "localhost"):
        for state in ("closed", "up"):
            for model in (None, NOMIC):
                op = {"op": "status"} if model is None else {"op": "status", "model": model}
                cases.append(
                    _case(
                        "status",
                        f"{host} {state}",
                        [op, {"op": "rank", "queries": ["q"], "passages": ["p"]}],
                        ollama={"host": host, "state": state, "tags": [{"name": QWEN}]},
                    )
                )
    for wait in (0, 4_999, 5_000, 5_001):
        ops = [{"op": "status"}, {"op": "advance", "ms": wait}, {"op": "status"}, {"op": "status", "model": NOMIC}]
        cases.append(
            _case(
                "status",
                f"reused for {wait} ms",
                ops,
                ollama={"tags": [{"name": QWEN}], "script": {"/api/tags#1": {"reply": {"models": []}}}},
            )
        )
    for offset in (-1, 0, 4_999, 5_000, -10_000):
        ops = [{"op": "status"}, {"op": "status", "now": offset}, {"op": "status", "now": offset}]
        cases.append(
            _case(
                "status",
                f"explicit now {offset}",
                ops,
                ollama={"script": {"/api/tags#1": {"reply": {"models": [{"name": QWEN}]}}}},
            )
        )
    cases.append(
        _case(
            "status",
            "a failure is reused too",
            [{"op": "status"}, {"op": "status"}],
            ollama={"script": {"/api/tags#0": {"status": 500}}},
        )
    )
    for count in (16, 17, 18):
        models = [f"model-{at}" for at in range(count)]
        ops = [{"op": "status", "model": model} for model in models] + [
            {"op": "status", "model": models[0]},
            {"op": "status", "model": models[1]},
            {"op": "status", "model": models[-1]},
        ]
        cases.append(_case("status", f"{count} keys", ops))
    reuse = [
        {"op": "status", "model": "a"},
        {"op": "status", "model": "b"},
        {"op": "advance", "ms": 6_000},
        {"op": "status", "model": "a"},
    ]
    cases.append(
        _case(
            "status",
            "an expired key set again in place",
            reuse
            + [{"op": "status", "model": f"k{at}"} for at in range(15)]
            + [{"op": "status", "model": "a"}, {"op": "status", "model": "b"}],
        )
    )
    reused = [{"op": "status", "model": "a"}, {"op": "status", "model": "b"}, {"op": "status", "model": "a"}]
    cases.append(
        _case(
            "status",
            "a reused key keeps its place",
            reused
            + [{"op": "status", "model": f"k{at}"} for at in range(15)]
            + [{"op": "status", "model": "b"}, {"op": "status", "model": "a"}],
        )
    )
    shared = {"script": {"/api/tags#0": {"delay": 0.4}}}
    cases.append(
        _case(
            "status",
            "callers share the request",
            [{"op": "together", "ops": [{"op": "status"}] * 3}, {"op": "status"}],
            ollama=shared,
            timed=True,
        )
    )
    cases.append(
        _case(
            "status",
            "callers share a failing request",
            [{"op": "together", "ops": [{"op": "status"}, {"op": "status"}, {"op": "status", "model": NOMIC}]}],
            ollama={"script": {"/api/tags#0": {"delay": 0.4, "status": 500}}},
            timed=True,
        )
    )
    cases.append(
        _case(
            "status",
            "past the 2 s limit",
            [{"op": "status"}, {"op": "advance", "ms": 5_000}, {"op": "status"}],
            ollama={"script": {"/api/tags#0": {"delay": 2.6}}},
            timed=True,
        )
    )
    cases.append(
        _case(
            "status",
            "dripping past the 2 s limit",
            [{"op": "status"}],
            ollama={
                "script": {
                    "/api/tags#0": {
                        "text": '{"models":[{"name":"qwen3-embedding:0.6b"}]}',
                        "drip": {"size": 4, "interval": 0.3},
                    }
                }
            },
            timed=True,
        )
    )
    for form in ("query", "hash", "userinfo", "path", "bad", "badport", "upper"):
        cases.append(
            _case(
                "status", f"url {form}", [{"op": "status", "url": f"embed-{form}"}], ollama={"tags": [{"name": QWEN}]}
            )
        )
    return cases


def _id(n: int) -> str:
    return f"{n:064x}"


def store_cases(rng: random.Random) -> list[Case]:
    cases: list[Case] = []
    names = [
        "knowledge_m",
        "a; drop",
        "9abc",
        "_x",
        "x" * 255,
        "x" * 256,
        "knowledge_m\n",
        "",
        "k" + C(0x130),
        "A_b_9",
        "knowledge-m",
    ]
    for name in names:
        ops = [
            {"op": "has", "collection": name, "ids": [_id(1)]},
            {"op": "has", "collection": name, "ids": []},
            {"op": "similarities", "collection": name, "queries": [[1, 0]], "ids": [_id(1)]},
            {"op": "put", "collection": name, "rows": [{"id": _id(1), "vector": [1, 0], "text": "a"}]},
        ]
        cases.append(
            _case(
                "store",
                f"collection {name[:20]!r}",
                ops,
                milvus={"collections": {"knowledge_m": {"dim": 2, "ids": [_id(1)]}}},
            )
        )
    bad_ids = [_id(1) + "\n", _id(1).upper(), _id(1)[:63], 'x" or id != "', _id(1) + "0", "", _id(1)[:-1] + C(0x661)]
    for bad in bad_ids:
        ops = [
            {"op": "has", "collection": "knowledge_m", "ids": [_id(2), bad]},
            {"op": "similarities", "collection": "knowledge_m", "queries": [], "ids": [bad]},
            {"op": "put", "collection": "knowledge_m", "rows": [{"id": bad, "vector": [1], "text": "a"}]},
            {"op": "put", "collection": "knowledge_m", "rows": []},
        ]
        cases.append(_case("store", f"id {bad[-3:]!r}", ops))
    for label, data in (
        ("true", {"has": True}),
        ("1", {"has": 1}),
        ('"x"', {"has": "x"}),
        ("false", {"has": False}),
        ("0", {"has": 0}),
        ("null", {"has": None}),
        ("{}", {"has": {}}),
        ("absent", {}),
        ("data null", None),
        ("data a string", "abc"),
        ("data a list", [1]),
    ):
        reply = {"code": 0, "data": data} if label != "absent data" else {"code": 0}
        ops = [
            {"op": "has", "collection": "knowledge_m", "ids": [_id(1), _id(2)]},
            {"op": "has", "collection": "knowledge_m", "ids": [_id(1)]},
            {"op": "put", "collection": "knowledge_m", "rows": [{"id": _id(3), "vector": [0.5, 0.5], "text": "c"}]},
            {"op": "similarities", "collection": "knowledge_m", "queries": [[1, 0]], "ids": [_id(1), _id(3)]},
        ]
        cases.append(
            _case(
                "store",
                f"has {label}",
                ops,
                milvus={
                    "collections": {"knowledge_m": {"dim": 2, "ids": [_id(1)]}},
                    "script": {"/v2/vectordb/collections/has#0": {"reply": reply}},
                },
            )
        )
    cases.append(
        _case(
            "store",
            "has with no data key",
            [{"op": "has", "collection": "knowledge_m", "ids": [_id(1)]}],
            milvus={"script": {"/v2/vectordb/collections/has#0": {"reply": {"code": 0}}}},
        )
    )
    for label, rows in (
        ("a string", "abc"),
        ("an object", {"id": _id(1)}),
        ("null", None),
        ("null rows", [None]),
        ("odd rows", [1, "x", [_id(1)], {"id": 5}, {"id": _id(1)}]),
        ("ids not asked", [{"id": _id(9)}, {"id": _id(1)}]),
    ):
        ops = [{"op": "has", "collection": "knowledge_m", "ids": [_id(1), _id(2), _id(9)]}]
        cases.append(
            _case(
                "store",
                f"query rows {label}",
                ops,
                milvus={
                    "collections": {"knowledge_m": {"dim": 2, "ids": [_id(1)]}},
                    "script": {"/v2/vectordb/entities/query#0": {"reply": {"code": 0, "data": rows}}},
                },
            )
        )
    for count in (199, 200, 201, 450, 401):
        ids = [_id(index) for index in range(count)]
        known = [_id(index) for index in range(0, count, 3)]
        ops = [
            {"op": "has", "collection": "knowledge_m", "ids": ids},
            {"op": "similarities", "collection": "knowledge_m", "queries": [[1, 0], [0, 1]], "ids": ids},
        ]
        cases.append(
            _case(
                "store",
                f"{count} ids",
                ops,
                milvus={"collections": {"knowledge_m": {"dim": 2, "ids": known}}, "distance": {"mode": "hash"}},
            )
        )
    for count in (1, 99, 100, 101, 250):
        rows = [
            {"id": _id(index), "vector": [rng.uniform(-1, 1) for _ in range(3)], "text": _passage(rng, index)}
            for index in range(count)
        ]
        cases.append(
            _case(
                "store",
                f"put {count} rows",
                [
                    {"op": "put", "collection": "knowledge_m", "rows": rows},
                    {"op": "has", "collection": "knowledge_m", "ids": [_id(0), _id(count)]},
                ],
            )
        )
    vectors = [[0.1, 1e-7, -0.0, 1e-46, 3.4e38, -1.5, 0.3333333333333333, 1e-39, 16777217.0, 2.5 * 2**-149]]
    cases.append(
        _case(
            "store",
            "float32 values",
            [
                {"op": "put", "collection": "knowledge_m", "rows": [{"id": _id(1), "vector": vectors[0], "text": "v"}]},
                {"op": "similarities", "collection": "knowledge_m", "queries": vectors, "ids": [_id(1)]},
            ],
        )
    )
    cases.append(
        _case(
            "store",
            "vectors of different sizes",
            [
                {
                    "op": "put",
                    "collection": "knowledge_m",
                    "rows": [{"id": _id(1), "vector": [1, 0], "text": "a"}, {"id": _id(2), "vector": [1], "text": "b"}],
                }
            ],
        )
    )
    texts = [
        "x" * 64_999 + EMOJI,
        "x" * 65_000 + EMOJI,
        "y" * 64_999 + LONE_LOW + "z",
        "q" * 65_001,
        "",
        C(0x2028) + C(0) + C(0xFEFF),
    ]
    cases.append(
        _case(
            "store",
            "texts cut at 65,000",
            [
                {
                    "op": "put",
                    "collection": "knowledge_m",
                    "rows": [{"id": _id(index), "vector": [1], "text": text} for index, text in enumerate(texts)],
                }
            ],
        )
    )
    for exists, create in (("error", "error"), ("ok", "ok")):
        ops = [
            {
                "op": "together",
                "ops": [
                    {"op": "put", "collection": "knowledge_r", "rows": [{"id": _id(1), "vector": [1, 0], "text": "a"}]},
                    {"op": "put", "collection": "knowledge_r", "rows": [{"id": _id(2), "vector": [0, 1], "text": "b"}]},
                ],
            },
            {"op": "has", "collection": "knowledge_r", "ids": [_id(1), _id(2)]},
        ]
        cases.append(_case("store", f"a create race ({exists})", ops, milvus={"create_exists": create}, unordered=True))
    for has_after in (True, False):
        script = {
            "/v2/vectordb/collections/create#0": {"reply": {"code": 1100, "message": "exists"}},
            "/v2/vectordb/collections/has#1": {"reply": {"code": 0, "data": {"has": has_after}}},
        }
        cases.append(
            _case(
                "store",
                f"create fails, then has {has_after}",
                [
                    {"op": "put", "collection": "knowledge_c", "rows": [{"id": _id(1), "vector": [1], "text": "a"}]},
                    {"op": "put", "collection": "knowledge_c", "rows": [{"id": _id(2), "vector": [1], "text": "b"}]},
                ],
                milvus={"script": script},
            )
        )
    cases.append(
        _case(
            "store",
            "load fails",
            [
                {"op": "put", "collection": "knowledge_l", "rows": [{"id": _id(1), "vector": [1], "text": "a"}]},
                {"op": "has", "collection": "knowledge_l", "ids": [_id(1)]},
            ],
            milvus={"script": {"/v2/vectordb/collections/load#0": {"status": 500, "reply": {"code": 1}}}},
        )
    )
    for label, spec in _milvus_failures():
        for path in ("entities/upsert", "entities/search", "collections/list"):
            op: dict[str, Any] = {"op": "ping"}
            if path == "entities/upsert":
                op = {"op": "put", "collection": "knowledge_m", "rows": [{"id": _id(1), "vector": [1, 0], "text": "a"}]}
            elif path == "entities/search":
                op = {"op": "similarities", "collection": "knowledge_m", "queries": [[1, 0]], "ids": [_id(1)]}
            cases.append(
                _case(
                    "store",
                    f"{path} {label}",
                    [op, {"op": "ping"}],
                    milvus={
                        "collections": {"knowledge_m": {"dim": 2, "ids": [_id(1)]}},
                        "script": {f"/v2/vectordb/{path}#0": spec},
                    },
                )
            )
    for label, hits in _hit_variants():
        hits = with_id(hits, _id(1))
        ops = [
            {
                "op": "similarities",
                "collection": "knowledge_m",
                "queries": [[1, 0], [0, 1]],
                "ids": [_id(1), _id(2), _id(1)],
            }
        ]
        cases.append(
            _case(
                "store",
                f"hits {label}",
                ops,
                milvus={
                    "collections": {"knowledge_m": {"dim": 2, "ids": [_id(1), _id(2)]}},
                    "script": {"/v2/vectordb/entities/search#0": hits},
                },
            )
        )
    for form in ("path", "trailing", "userinfo", "invalid", "badport", "query"):
        ops = [
            {"op": "ping"},
            {"op": "has", "collection": "knowledge_m", "ids": [_id(1)]},
            {"op": "rank", "queries": ["q"], "passages": ["p"]},
        ]
        cases.append(
            _case(
                "store",
                f"store url {form}",
                ops,
                store={"form": form},
                milvus={"collections": {"knowledge_m": {"dim": 2, "ids": [_id(1)]}}},
            )
        )
    cases.append(
        _case(
            "store",
            "Milvus closed",
            [
                {"op": "ping"},
                {"op": "has", "collection": "knowledge_m", "ids": [_id(1)]},
                {"op": "rank", "queries": ["q"], "passages": ["p"]},
            ],
            milvus={"state": "closed"},
        )
    )
    cases.append(
        _case(
            "store",
            "a call past its time",
            [{"op": "ping"}, {"op": "ping"}],
            milvus={"script": {"/v2/vectordb/collections/list#0": {"delay": 0.9}}},
            store={"timeoutMs": 300},
            timed=True,
        )
    )
    cases.append(
        _case(
            "store",
            "a call dripping past its time",
            [{"op": "ping"}],
            milvus={"script": {"/v2/vectordb/collections/list#0": {"drip": {"size": 3, "interval": 0.1}}}},
            store={"timeoutMs": 500},
            timed=True,
        )
    )
    # Store calls in sequence over a Milvus that fills up.
    for index in range(40):
        ids = [_id(rng.randrange(400)) for _ in range(rng.choice([1, 3, 30, 210]))]
        rows = [
            {"id": id_, "vector": [rng.uniform(-1, 1) for _ in range(3)], "text": _passage(rng, at, 0.5)}
            for at, id_ in enumerate(ids[: rng.randint(0, len(ids))])
        ]
        ops = [
            {"op": "has", "collection": "knowledge_s", "ids": ids},
            {"op": "put", "collection": "knowledge_s", "rows": rows},
            {"op": "has", "collection": "knowledge_s", "ids": ids},
            {
                "op": "similarities",
                "collection": "knowledge_s",
                "queries": [[1, 0, 0], [0.2, -0.4, 0.9]][: rng.randint(0, 2)],
                "ids": ids,
            },
            {"op": "ping"},
        ]
        exists = rng.random() < 0.5
        cases.append(
            _case(
                "store",
                f"a store in use {index}",
                ops,
                milvus={"collections": {"knowledge_s": {"dim": 3, "ids": ids[::2]}} if exists else {}},
            )
        )
    cases.append(
        _case(
            "store",
            "ready is never invalidated",
            [
                {"op": "has", "collection": "knowledge_m", "ids": [_id(1)]},
                {"op": "has", "collection": "knowledge_m", "ids": [_id(1)]},
            ],
            milvus={
                "collections": {"knowledge_m": {"dim": 2, "ids": [_id(1)]}},
                "script": {"/v2/vectordb/collections/has#1": {"reply": {"code": 0, "data": {"has": False}}}},
            },
        )
    )
    return cases


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _gzip_member(data: bytes) -> bytes:
    return gzip.compress(data, mtime=0)


# What follows a gzip member inside the body: Node's Gunzip takes a NUL as padding (the body ends there) and anything
# else as the start of another member.
GZIP_TAILS = [
    ("one NUL", b"\x00"),
    ("three NULs", b"\x00\x00\x00"),
    ("NULs then garbage", b"\x00\x00garbage"),
    ("a NUL then a member", b"\x00" + _gzip_member(b"garbage")),
    ("a member of whitespace", _gzip_member(b" \n")),
    ("a member of garbage", _gzip_member(b"garbage")),
    ("garbage", b"garbage"),
    ("a lone 1f", b"\x1f"),
    ("a gzip header only", _gzip_member(b"")[:10]),
]
TAGS_JSON = '{"models":[{"name":"qwen3-embedding:0.6b"}]}'
HAS_JSON = '{"code":0,"data":{"has":true}}'


def framing_cases(rng: random.Random) -> list[Case]:
    """Replies framed as undici frames them: null-body statuses with a body, bytes past a reply's Content-Length (the
    next request on that server must not read them), gzip followed by padding or another member, and Set-Cookie
    (fetch keeps no cookie, so no later request carries one)."""
    cases: list[Case] = []
    for status in (204, 205, 304):
        for encoding in (None, "gzip"):
            spec: dict[str, Any] = {"status": status, "text": TAGS_JSON}
            if encoding:
                spec["encoding"] = encoding
            label = f"{status} with a body" + (f", {encoding}" if encoding else "")
            ops = [{"op": "status"}, {"op": "advance", "ms": 5_001}, {"op": "status"}]
            cases.append(_case("status", f"tags {label}, then again", ops, ollama={"script": {"/api/tags#0": spec}}))
            store_spec = {**spec, "text": HAS_JSON}
            milvus = {"collections": {"knowledge_m": {"dim": 2, "ids": [_id(1)]}}}
            cases.append(
                _case(
                    "store",
                    f"has {label}, then again",
                    [
                        {"op": "has", "collection": "knowledge_m", "ids": [_id(1)]},
                        {"op": "has", "collection": "knowledge_m", "ids": [_id(1)]},
                    ],
                    milvus={**milvus, "script": {"/v2/vectordb/collections/has#0": store_spec}},
                )
            )
            cases.append(
                _case(
                    "store",
                    f"ping {label}, then again",
                    [{"op": "ping"}, {"op": "ping"}],
                    milvus={"script": {"/v2/vectordb/collections/list#0": {**spec, "text": '{"code":0,"data":[]}'}}},
                )
            )
            for at in (0, 1):
                cases.append(
                    _case(
                        "rank",
                        f"embed {label} at {at}, then a status",
                        [_rank(_questions(rng, 3), _passages(rng, 30)), {"op": "status"}],
                        ollama={"script": {f"/api/embed#{at}": {"status": status}}, "tags": [{"name": QWEN}]},
                    )
                )
    for label, overrun in (
        ("garbage", b"garbage"),
        ("a whole reply", b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}"),
    ):
        ops = [{"op": "status"}, {"op": "advance", "ms": 5_001}, {"op": "status"}]
        cases.append(
            _case(
                "status",
                f"tags with {label} past its length, then again",
                ops,
                ollama={"tags": [{"name": QWEN}], "script": {"/api/tags#0": {"overrun": _b64(overrun)}}},
            )
        )
        cases.append(
            _case(
                "store",
                f"list with {label} past its length, then again",
                [{"op": "ping"}, {"op": "ping"}],
                milvus={"script": {"/v2/vectordb/collections/list#0": {"overrun": _b64(overrun)}}},
            )
        )
        cases.append(
            _case(
                "rank",
                f"embed with {label} past its length, then more",
                [_rank(_questions(rng, 30), _passages(rng, 3))],
                ollama={"script": {"/api/embed#0": {"overrun": _b64(overrun)}}},
            )
        )

    def coded(encoding: str, text: str, tail: bytes) -> dict[str, Any]:
        if encoding == "x-gzip":
            raw = _gzip_member(text.encode("utf-8")) + tail
            return {"raw": _b64(raw), "headers": [["content-encoding", "x-gzip"]]}
        return {"encoding": encoding, "text": text, "pad": _b64(tail)}

    for label, tail in GZIP_TAILS:
        for encoding in ("gzip", "x-gzip", "deflate", "deflate-raw"):
            tags = coded(encoding, TAGS_JSON, tail)
            cases.append(
                _case(
                    "status",
                    f"tags {encoding} and {label}",
                    [{"op": "status"}],
                    ollama={"script": {"/api/tags#0": tags}},
                )
            )
            cases.append(
                _case(
                    "store",
                    f"has {encoding} and {label}",
                    [{"op": "has", "collection": "knowledge_m", "ids": [_id(1), _id(2)]}],
                    milvus={
                        "collections": {"knowledge_m": {"dim": 2, "ids": [_id(1)]}},
                        "script": {"/v2/vectordb/collections/has#0": coded(encoding, HAS_JSON, tail)},
                    },
                )
            )
            embeddings = '{"embeddings":[[1,0],[0,1],[0.6,0.8],[3,4]]}'
            cases.append(
                _case(
                    "rank",
                    f"embed {encoding} and {label}",
                    [_rank(["q", "r"], _passages(rng, 2))],
                    ollama={"script": {"/api/embed#0": coded(encoding, embeddings, tail)}},
                )
            )
    cookie = [["set-cookie", "omb=1; Path=/"], ["set-cookie", "kept=2; Path=/; Max-Age=600"]]
    cases.append(
        _case(
            "status",
            "a cookie from Ollama",
            [{"op": "status"}, {"op": "advance", "ms": 5_001}, {"op": "status"}, {"op": "ping"}],
            ollama={"tags": [{"name": QWEN}], "script": {"/api/tags#0": {"headers": cookie}}},
        )
    )
    for host in ("127.0.0.1", "localhost"):
        passages = _passages(rng, 5)
        cases.append(
            _case(
                "rank",
                f"a cookie from Milvus, Ollama on {host}",
                [_rank(["q"], passages), {"op": "advance", "ms": 31_000}, _rank(["r"], passages), {"op": "status"}],
                ollama={"host": host, "tags": [{"name": QWEN}], "script": {"/api/embed#0": {"headers": cookie}}},
                milvus={"script": {"/v2/vectordb/collections/has#0": {"headers": cookie}}},
            )
        )
    return cases


def _wire(status: int, header_lines: list[bytes], body: bytes) -> str:
    """A whole reply as given, for the stub's `wire`."""
    head = b"HTTP/1.1 %d X\r\n" % status + b"".join(line + b"\r\n" for line in header_lines) + b"\r\n"
    return _b64(head + body)


def _chunked(body: bytes) -> bytes:
    return b"%x\r\n" % len(body) + body + b"\r\n0\r\n\r\n"


def _sized(total: int, body: bytes) -> list[bytes]:
    """Header lines whose names and values come to `total` bytes, as undici counts them against its 16 KiB."""
    length = b"%d" % len(body)
    filler = total - len(b"x-a") - len(b"content-length") - len(length)
    return [b"x-a: " + b"a" * filler, b"content-length: " + length]


HEADS: list[tuple[str, Callable[[bytes], str]]] = [
    ("Content-Length then Transfer-Encoding",
     lambda body: _wire(200, [b"content-length: 3", b"transfer-encoding: chunked"], _chunked(body))),
    ("Transfer-Encoding then Content-Length",
     lambda body: _wire(200, [b"transfer-encoding: chunked", b"content-length: 3"], _chunked(body))),
    ("chunked alone", lambda body: _wire(200, [b"transfer-encoding: chunked"], _chunked(body))),
    ("16,383 bytes of headers", lambda body: _wire(200, _sized(16_383, body), body)),
    ("16,384 bytes of headers", lambda body: _wire(200, _sized(16_384, body), body)),
    ("SOH in a value", lambda body: _wire(200, [b"x-a: a\x01b", b"content-length: %d" % len(body)], body)),
    ("US in a value", lambda body: _wire(200, [b"x-a: a\x1f", b"content-length: %d" % len(body)], body)),
    ("DEL in a value", lambda body: _wire(200, [b"x-a: \x7fa", b"content-length: %d" % len(body)], body)),
    ("tab and high bytes in a value",
     lambda body: _wire(200, [b"x-a: a\tb\x80\xff", b"content-length: %d" % len(body)], body)),
    ("Content-Encoding C2 A0 gzip", lambda body: _wire(
        200, [b"content-encoding: \xc2\xa0gzip", b"content-length: %d" % len(_gzip_member(body))], _gzip_member(body))),
    ("Content-Encoding E2 80 80 gzip", lambda body: _wire(
        200, [b"content-encoding: \xe2\x80\x80gzip", b"content-length: %d" % len(_gzip_member(body))],
        _gzip_member(body))),
    ("Content-Encoding A0 gzip", lambda body: _wire(
        200, [b"content-encoding: \xa0gzip", b"content-length: %d" % len(_gzip_member(body))], _gzip_member(body))),
    *((f"{status} with six codings", lambda body, status=status: _wire(
        status, [b"content-encoding: gzip, gzip, gzip, gzip, gzip, gzip", b"content-length: 0"], b""))
      for status in (204, 205, 304)),
]  # fmt: skip


def head_cases(rng: random.Random) -> list[Case]:
    """Heads llhttp refuses and h11 takes (Content-Length with Transfer-Encoding, 16 KiB of header names and values, a
    control character in a value), Content-Encoding read as latin-1, and null-body statuses whose codings fetch never
    reads, each sent whole by the stub and read once through the status request and once through the store."""
    cases: list[Case] = []
    for label, wire in HEADS:
        tags = {"/api/tags#0": {"wire": wire(TAGS_JSON.encode())}}
        cases.append(_case("status", f"tags: {label}", [{"op": "status"}], ollama={"script": tags}))
        milvus = {
            "collections": {"knowledge_m": {"dim": 2, "ids": [_id(1)]}},
            "script": {"/v2/vectordb/collections/has#0": {"wire": wire(HAS_JSON.encode())}},
        }
        has = {"op": "has", "collection": "knowledge_m", "ids": [_id(1)]}
        cases.append(_case("store", f"has: {label}", [has, has], milvus=milvus))
    return cases


def corpus(seed: int = 4041) -> list[Case]:
    rng = random.Random(seed)
    builders: list[Callable[[random.Random], list[Case]]] = [
        rank_cases, prepare_cases, status_cases, store_cases, framing_cases, head_cases,
    ]  # fmt: skip
    cases = [case for build in builders for case in build(rng)]
    for index, case in enumerate(cases):
        case["id"] = index
    return cases
