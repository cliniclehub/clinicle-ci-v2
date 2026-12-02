"""A JavaScript regular expression, as Node runs it, compiled for Python's `re`, for the subset the ported
libraries use.

The ported patterns are copied from the TypeScript source as they are, and this turns each into a Python pattern with
the same meaning:
- `\\d` is ASCII; `\\s` is JavaScript's whitespace; `\\w` and `\\b` are ASCII, and under the `i` and `u` flags also
  take what case-folds into them (U+017F and U+212A).
- `\\p{L}`, `\\p{Lu}`, `\\p{N}`, `\\p{Nd}`, `\\p{M}`, `\\p{Cc}`, `\\p{Cf}`, `\\p{Co}`, `\\p{P}`, `\\p{S}` and
  the Arabic, Han, Hiragana, Katakana, Latin, Cyrillic, Greek, Hebrew, Hangul, Devanagari and Thai scripts are Node's
  own tables (core/jsunicode.py); under `i` and `u` they also take what case-folds into them (U+0345 into `\\p{L}`).
- Under `i` with `u` a letter matches every character with its simple case folding, as Node folds; under `i` without
  `u` only its ASCII other case. Either way Python's own IGNORECASE is never used.
- `$` is the end of the text (no `m` flag), `.` stops at the four JavaScript line terminators, `[\\s\\S]` is any
  character, `\\uXXXX`, `\\u{X...}` and `\\xHH` are the characters they name.

Anything outside the subset raises at import, so a new construct in a ported pattern is noticed, not mistranslated.
"""

from __future__ import annotations

import re
from typing import Final

from .jscompat import JS_WHITESPACE
from .nodetables import jsunicode

_ASCII_WORD: Final = r"0-9A-Za-z_"
_WHITESPACE: Final = "".join(f"\\u{ord(char):04x}" for char in JS_WHITESPACE)
# Each property's table in core/jsunicode*.py; the `_IU` table is the same property under the i and u flags.
_PROPERTY_TABLES: Final = {
    "L": "LETTER", "Lu": "UPPER", "N": "NUMBER", "Nd": "DECIMAL", "M": "MARK", "Script=Arabic": "ARABIC",
    "Script=Han": "HAN", "Script=Hiragana": "HIRAGANA", "Script=Katakana": "KATAKANA", "Script=Latin": "LATIN",
    "Script=Cyrillic": "CYRILLIC", "Script=Greek": "GREEK", "Script=Hebrew": "HEBREW", "Script=Hangul": "HANGUL",
    "Script=Devanagari": "DEVANAGARI", "Script=Thai": "THAI", "Cc": "CONTROL", "Cf": "FORMAT", "Co": "PRIVATE_USE",
    "P": "PUNCTUATION", "S": "SYMBOL",
}  # fmt: skip
_SIMPLE_ESCAPES: Final = {"t": "\t", "n": "\n", "r": "\r", "f": "\f", "v": "\v", "0": "\0"}
_ANY: Final = r"[\x00-\U0010ffff]"
_COMPLEMENT: Final = "\x00"  # marks \D, \S or \W inside a class, resolved by char_class


class UnsupportedPattern(ValueError):
    """The pattern uses a construct this translator does not cover."""


def _escape(char: str) -> str:
    code = ord(char)
    return f"\\U{code:08x}" if code > 0xFFFF else f"\\u{code:04x}"


def _boundary(word: str) -> str:
    return f"(?:(?<=[{word}])(?![{word}])|(?<![{word}])(?=[{word}]))"


def _not_boundary(word: str) -> str:
    return f"(?:(?<=[{word}])(?=[{word}])|(?<![{word}])(?![{word}]))"


def _has_case(char: str) -> bool:
    return char.lower() != char or char.upper() != char


class _Translator:
    def __init__(self, source: str, flags: str) -> None:
        unknown = set(flags) - set("giu")
        if unknown:
            raise UnsupportedPattern(f"flags {''.join(sorted(unknown))}")
        self.source = source
        self.ignore_case = "i" in flags
        self.unicode = "u" in flags
        self.word = jsunicode.WORD_IU if self.ignore_case and self.unicode else _ASCII_WORD
        self.pos = 0

    def fail(self, what: str) -> UnsupportedPattern:
        return UnsupportedPattern(f"{what} at {self.pos} in /{self.source}/")

    def cased(self, char: str) -> str | None:
        """The class body a literal letter matches under the i flag, or None for a character without case."""
        if not self.ignore_case or not _has_case(char):
            return None
        lower = char.lower() if len(char.lower()) == 1 else char
        if self.unicode:
            if lower in jsunicode.FOLDED:
                return jsunicode.FOLDED[lower]
            raise self.fail(f"a case-insensitive {char!r} (add it to gen-jsunicode.mjs FOLDED)")
        if char.isascii():
            return _escape(char.lower()) + _escape(char.upper())
        raise self.fail(f"a case-insensitive non-ASCII {char!r} without the u flag")

    def property_body(self) -> str:
        if not self.unicode:
            raise self.fail("\\p without the u flag")
        if self.source[self.pos : self.pos + 1] != "{":
            raise self.fail("\\p without {")
        end = self.source.index("}", self.pos)
        name = self.source[self.pos + 1 : end]
        self.pos = end + 1
        if name not in _PROPERTY_TABLES:
            raise self.fail(f"\\p{{{name}}}")
        table = _PROPERTY_TABLES[name] + ("_IU" if self.ignore_case else "")
        return str(getattr(jsunicode, table))

    def code_escape(self, kind: str) -> str:
        """The character of a `\\uXXXX`, `\\u{X...}` (u flag) or `\\xHH` escape, its letter already read."""
        source = self.source
        if kind == "x":
            digits, width = source[self.pos : self.pos + 2], 2
        elif self.unicode and source[self.pos : self.pos + 1] == "{":
            end = source.index("}", self.pos)
            digits, width = source[self.pos + 1 : end], end + 1 - self.pos
        else:
            digits, width = source[self.pos : self.pos + 4], 4
        expected = len(digits) if kind == "u" and width != 4 else width
        if not digits or len(digits) != expected or any(char not in "0123456789abcdefABCDEF" for char in digits):
            raise self.fail(f"a malformed \\{kind} escape")
        self.pos += width
        return chr(int(digits, 16))

    def escape_outside(self) -> str:
        char = self.source[self.pos]
        self.pos += 1
        if char in "ux":
            return self.literal(self.code_escape(char))
        if char == "d":
            return "[0-9]"
        if char == "D":
            return "[^0-9]"
        if char == "s":
            return f"[{_WHITESPACE}]"
        if char == "S":
            return f"[^{_WHITESPACE}]"
        if char == "w":
            return f"[{self.word}]"
        if char == "W":
            return f"[^{self.word}]"
        if char == "b":
            return _boundary(self.word)
        if char == "B":
            return _not_boundary(self.word)
        if char == "p":
            return f"[{self.property_body()}]"
        if char.isdigit() and char != "0":
            return "\\" + char  # a backreference: the groups are numbered alike
        if char in _SIMPLE_ESCAPES:
            return _escape(_SIMPLE_ESCAPES[char])
        if char.isalnum():
            raise self.fail(f"\\{char}")
        return self.literal(char)

    def literal(self, char: str) -> str:
        folded = self.cased(char)
        return f"[{folded}]" if folded is not None else _escape(char)

    def class_item(self) -> tuple[str, str | None]:
        """One class member: (its class body, the single character it is, if it is one)."""
        char = self.source[self.pos]
        self.pos += 1
        if char != "\\":
            return (self.cased(char) or _escape(char)), char
        escaped = self.source[self.pos]
        self.pos += 1
        if escaped in "ux":
            code = self.code_escape(escaped)
            return (self.cased(code) or _escape(code)), code
        if escaped in "DSW":
            return _COMPLEMENT + escaped, None
        if escaped == "d":
            return "0-9", None
        if escaped == "s":
            return _WHITESPACE, None
        if escaped == "w":
            return self.word, None
        if escaped == "p":
            return self.property_body(), None
        if escaped in _SIMPLE_ESCAPES:
            return _escape(_SIMPLE_ESCAPES[escaped]), _SIMPLE_ESCAPES[escaped]
        if escaped.isalnum():
            raise self.fail(f"\\{escaped} in a class")
        return (self.cased(escaped) or _escape(escaped)), escaped

    def char_class(self) -> str:
        negated = self.source[self.pos : self.pos + 1] == "^"
        if negated:
            self.pos += 1
        parts: list[str] = []
        members: list[str] = []  # the single characters the class names, for the check below
        escapes = False  # \d, \s, \w or \p: sets, not single characters
        first = True
        while True:
            if self.pos >= len(self.source):
                raise self.fail("an unclosed class")
            if self.source[self.pos] == "]" and not first:
                self.pos += 1
                break
            first = False
            body, single = self.class_item()
            following = self.source[self.pos + 1 : self.pos + 2]
            if single is not None and self.source[self.pos : self.pos + 1] == "-" and following not in ("]", ""):
                self.pos += 1
                _, end_single = self.class_item()
                if end_single is None:
                    raise self.fail("a range to a class escape")
                parts.append(self.range_body(single, end_single))
                members.extend(chr(code) for code in range(ord(single), ord(end_single) + 1))
                continue
            parts.append(body)
            if single is None:
                escapes = True
            else:
                members.append(single)
        complements = [part[1] for part in parts if part.startswith(_COMPLEMENT)]
        if complements:
            # Only [\s\S] and its kin, which match any character: a complement beside anything else is refused.
            positives = {"D": "0-9", "S": _WHITESPACE, "W": self.word}
            rest = [part for part in parts if not part.startswith(_COMPLEMENT)]
            if negated or len(complements) != 1 or rest != [positives[complements[0]]]:
                raise self.fail("a class complement other than [\\s\\S], [\\d\\D] or [\\w\\W]")
            return _ANY
        letters = escapes or any(_has_case(char) for char in members)
        if negated and self.ignore_case and letters:
            raise self.fail("a negated class with letters or a class escape under the i flag")
        return f"[{'^' if negated else ''}{''.join(parts)}]"

    def range_body(self, start: str, end: str) -> str:
        span = f"{_escape(start)}-{_escape(end)}"
        if not self.ignore_case:
            return span
        extra: list[str] = []
        for code in range(ord(start), ord(end) + 1):
            folded = self.cased(chr(code))
            if folded:
                extra.append(folded)
        return span + "".join(extra)

    def group_open(self) -> str:
        rest = self.source[self.pos : self.pos + 3]
        for prefix in ("?:", "?=", "?!", "?<=", "?<!"):
            if rest.startswith(prefix):
                self.pos += len(prefix)
                return "(" + prefix
        if rest.startswith("?"):
            raise self.fail("a group kind")
        return "("

    def translate(self) -> str:
        out: list[str] = []
        source = self.source
        while self.pos < len(source):
            char = source[self.pos]
            self.pos += 1
            if char == "\\":
                out.append(self.escape_outside())
            elif char == "[":
                out.append(self.char_class())
            elif char == "(":
                out.append(self.group_open())
            elif char in ")|*+?":
                out.append(char)
            elif char == "{":
                end = source.index("}", self.pos)
                quantifier = source[self.pos : end]
                if not re.fullmatch(r"[0-9]+(?:,[0-9]*)?", quantifier):
                    raise self.fail("a literal {")
                out.append("{" + quantifier + "}")
                self.pos = end + 1
            elif char == "$":
                out.append(r"\Z")
            elif char == "^":
                out.append("^")
            elif char == ".":
                out.append(r"[^\n\r\u2028\u2029]")
            else:
                out.append(self.literal(char))
        return "".join(out)


def translate(source: str, flags: str = "") -> str:
    """The Python pattern for the JavaScript pattern `source` with `flags`."""
    return _Translator(source, flags).translate()


def js_regex(source: str, flags: str = "") -> re.Pattern[str]:
    """`new RegExp(source, flags)` for Python's `re`. The `g` flag is how the caller uses it (sub, finditer)."""
    return re.compile(translate(source, flags))
