"""CJK tokens for search and routing: a port of cjkTokenParts in be/ai/server/cjk-search.ts.

A run of Han, Hiragana or Katakana becomes its overlapping bigrams (after particles and filler words are cut out); a
run with no bigram keeps its lone Han characters; anything else stays one token.
"""

from __future__ import annotations

from typing import Final

from .jsregex import js_regex

CJK: Final = r"\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc\uff70\uff9e\uff9f"
CJK_CHAR: Final = js_regex(f"[{CJK}]", "u")
HAN: Final = js_regex(r"\p{Script=Han}", "u")
CJK_RUNS: Final = js_regex(f"[{CJK}]+|[^{CJK}]+", "gu")
FILLER: Final = js_regex(
    "[\u30fc\uff70]{2,}|\u6211\u4eec|\u4f60\u4eec|\u4ed6\u4eec|\u5979\u4eec|\u5b83\u4eec|\u8fd9\u4e2a|\u90a3\u4e2a|\u4e00\u4e0b|\u4e00\u4e2a|\u53ef\u4ee5|\u65f6\u5019|\u73b0\u5728|\u77e5\u9053|\u544a\u8bc9|\u8bb0\u5f97|\u8fd8\u662f|\u5c31\u662f|\u4e0d\u662f|\u6ca1\u6709|\u5df2\u7ecf|\u56e0\u4e3a|\u6240\u4ee5|\u4f46\u662f|\u5982\u679c|\u7136\u540e|\u8fd8\u6709|\u8bf7\u95ee|\u5e2e\u6211|\u600e\u6837|\u8fd9\u6837|\u90a3\u6837|\u54ea\u91cc|\u54ea\u4e2a|\u5e94\u8be5|\u4e00\u4e9b|[\u7684\u4e86\u662f\u5417\u5462\u5427\u554a\u5440\u54e6\u55ef\u4e48]",
    "gu",
)


def has_cjk(text: str) -> bool:
    return CJK_CHAR.search(text) is not None


def cjk_token_parts(token: str) -> tuple[list[str], list[str]]:
    """(the token's runs that hold no CJK, the bigrams and lone Han characters of its CJK runs)."""
    other: list[str] = []
    bigrams: list[str] = []
    for run in CJK_RUNS.findall(token):
        if not has_cjk(run):
            other.append(run)
            continue
        segments = [list(segment) for segment in FILLER.sub(" ", run).split(" ")]
        for chars in segments:
            bigrams.extend(chars[index] + chars[index + 1] for index in range(len(chars) - 1))
        # A run with no bigram at all still asks for its Han characters; a leftover beside bigrams is noise.
        if all(len(chars) < 2 for chars in segments):
            bigrams.extend(chars[0] for chars in segments if len(chars) == 1 and HAN.search(chars[0]))
    return other, bigrams
