"""The message of the SyntaxError `JSON.parse` throws in Node 24 (V8 13.6, src/json/json-parser.cc), for a text that
is not JSON.

A ported pipeline that tells a model why its reply was refused (agent-platform/analytics/ollama.ts: "Your previous
reply was rejected: <message>") has to send V8's own words: which error, at which UTF-16 position, on which line and
column, and the ten units of context either side. This walks the text as V8's parser does, iteratively (V8 keeps its
own stacks, so any depth is read), and names the first problem as V8 reports it:

- a character no value may start with, or a stray `:`, `,`, `]` or `}`: "Unexpected token 'x', "..." is not valid JSON",
  with the whole text when it is shorter than 21 units, else the ten units before and after (marked `...`); the whole
  text itself when it is one of "[object Object]", "undefined", "Infinity" or "NaN"; "Unexpected number" or
  "Unexpected string" (with the position) when the character starts a number or a string; "Unexpected end of JSON
  input" at the end;
- the named errors, each "... at position N (line L column C)": a property name or `}` expected after `{`, a
  double-quoted name after `,`, `:` after a name, `,` or
  `]` after an element, `,` or `}` after a value, an unterminated string, a control character in one, a bad escape or
  `\\u` escape, no digit after `-`, `.` or an exponent, and anything but whitespace after the value.

Line breaks are `\\r`, `\\n` and `\\r\\n` (one), as V8 counts them.
"""

from __future__ import annotations

from typing import Final

from .jscompat import merge_surrogate_pairs, utf16_units

__all__ = ["json_parse_error"]

_EOS: Final = "EOS"
_STRING: Final = "STRING"
_NUMBER: Final = "NUMBER"
_TOKENS: Final = {
    '"': _STRING, "-": _NUMBER, **dict.fromkeys("0123456789", _NUMBER), "t": "TRUE", "f": "FALSE", "n": "NULL",
    " ": "WS", "\t": "WS", "\r": "WS", "\n": "WS", ":": "COLON", ",": "COMMA", "[": "LBRACK", "]": "RBRACK",
    "{": "LBRACE", "}": "RBRACE",
}  # fmt: skip
_SPECIAL: Final = frozenset({"[object Object]", "undefined", "Infinity", "NaN"})
_CONTEXT: Final = 10
_ESCAPES: Final = frozenset('"\\/bfnrt')
_HEX: Final = frozenset("0123456789abcdefABCDEF")

EXPECT_PROPERTY_OR_BRACE: Final = "Expected property name or '}' in JSON"
EXPECT_COMMA_OR_BRACKET: Final = "Expected ',' or ']' after array element in JSON"
EXPECT_COMMA_OR_BRACE: Final = "Expected ',' or '}' after property value in JSON"
UNTERMINATED_STRING: Final = "Unterminated string in JSON"
EXPECT_COLON: Final = "Expected ':' after property name in JSON"
EXPECT_DOUBLE_QUOTED: Final = "Expected double-quoted property name in JSON"
EXPONENT_MISSING: Final = "Exponent part is missing a number in JSON"
UNTERMINATED_FRACTION: Final = "Unterminated fractional number in JSON"
NO_NUMBER_AFTER_MINUS: Final = "No number after minus sign in JSON"
BAD_CONTROL: Final = "Bad control character in string literal in JSON"
BAD_UNICODE_ESCAPE: Final = "Bad Unicode escape in JSON"
BAD_ESCAPE: Final = "Bad escaped character in JSON"
NON_WHITESPACE_AFTER: Final = "Unexpected non-whitespace character after JSON"


class _Failed(Exception):
    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


def _token(char: str) -> str:
    return _TOKENS.get(char, "ILLEGAL") if ord(char) <= 0xFF else "ILLEGAL"


class _Parser:
    def __init__(self, source: str) -> None:
        self.units = utf16_units(source)
        self.length = len(self.units)

    def token_at(self, at: int) -> str:
        return _EOS if at >= self.length else _token(self.units[at])

    def skip(self, at: int) -> int:
        while at < self.length and self.units[at] in " \t\r\n":
            at += 1
        return at

    def where(self, at: int) -> str:
        line, last, cursor = 1, 0, 0
        while cursor < at:
            if self.units[cursor] == "\r" and cursor < at - 1 and self.units[cursor + 1] == "\n":
                cursor += 1
            if self.units[cursor] in "\r\n":
                line += 1
                last = cursor + 1
            cursor += 1
        return f"at position {at} (line {line} column {1 + cursor - last})"

    def fail(self, at: int, token: str, message: str | None = None) -> _Failed:
        if message is not None:
            return _Failed(f"{message} {self.where(at)}")
        if token == _EOS:
            return _Failed("Unexpected end of JSON input")
        if token == _NUMBER:
            return _Failed(f"Unexpected number in JSON {self.where(at)}")
        if token == _STRING:
            return _Failed(f"Unexpected string in JSON {self.where(at)}")
        source = self.units
        if source in _SPECIAL:
            return _Failed(f'"{source}" is not valid JSON')
        char = source[at]
        if self.length < 2 * _CONTEXT + 1:
            return _Failed(f"Unexpected token '{char}', \"{source}\" is not valid JSON")
        if at < _CONTEXT:
            return _Failed(f"Unexpected token '{char}', \"{source[: at + _CONTEXT]}\"... is not valid JSON")
        if at < self.length - _CONTEXT:
            return _Failed(
                f"Unexpected token '{char}', ...\"{source[at - _CONTEXT : at + _CONTEXT]}\"... is not valid JSON"
            )
        return _Failed(f"Unexpected token '{char}', ...\"{source[at - _CONTEXT :]}\" is not valid JSON")

    def unexpected_character(self, at: int) -> _Failed:
        return self.fail(at, self.token_at(at))

    def string(self, at: int) -> int:
        """A string's body from `at` (after its opening quote); where its closing quote ends."""
        units = self.units
        while True:
            while at < self.length and units[at] != '"' and units[at] != "\\" and ord(units[at]) >= 0x20:
                at += 1
            if at >= self.length:
                raise self.fail(at, "ILLEGAL", UNTERMINATED_STRING)
            char = units[at]
            if char == '"':
                return at + 1
            if char == "\\":
                at += 1
                if at >= self.length or ord(units[at]) > 0xFF:
                    raise self.unexpected_character(at)  # the end, or a character past Latin-1 after the backslash
                escaped = units[at]
                if escaped == "u":
                    for _ in range(4):
                        at += 1
                        if at >= self.length or units[at] not in _HEX:
                            raise self.fail(at, "ILLEGAL", BAD_UNICODE_ESCAPE)
                elif escaped not in _ESCAPES:
                    raise self.fail(at, "ILLEGAL", BAD_ESCAPE)
                at += 1
                continue
            raise self.fail(at, "ILLEGAL", BAD_CONTROL)

    def digits(self, at: int) -> int:
        while at < self.length and self.units[at] in "0123456789":
            at += 1
        return at

    def number(self, at: int) -> int:
        units = self.units
        if units[at] == "-":
            at += 1
        if at < self.length and units[at] == "0":
            at += 1
            if at < self.length and units[at] in "0123456789":
                raise self.fail(at, _NUMBER)
        else:
            start = at
            at = self.digits(at)
            if at == start:
                raise self.fail(at, "ILLEGAL", NO_NUMBER_AFTER_MINUS)
        if at < self.length and units[at] == ".":
            at += 1
            if at >= self.length or units[at] not in "0123456789":
                raise self.fail(at, "ILLEGAL", UNTERMINATED_FRACTION)
            at = self.digits(at)
        if at < self.length and units[at] in "eE":
            at += 1
            if at < self.length and units[at] in "+-":
                at += 1
            if at >= self.length or units[at] not in "0123456789":
                raise self.fail(at, "ILLEGAL", EXPONENT_MISSING)
            at = self.digits(at)
        return at

    def literal(self, at: int, word: str) -> int:
        units = self.units
        if units[at : at + len(word)] == word:
            return at + len(word)
        at += 1
        for expected in word[1 : 1 + max(0, min(len(word) - 1, self.length - at))]:
            if units[at] != expected:
                raise self.unexpected_character(at)
            at += 1
        raise self.fail(at, _EOS)

    def parse(self) -> None:
        stack: list[str] = []
        at = 0
        while True:
            at = self.skip(at)
            kind = self.token_at(at)
            if kind == _STRING:
                at = self.string(at + 1)
            elif kind == _NUMBER:
                at = self.number(at)
            elif kind == "LBRACE":
                after = self.skip(at + 1)
                if self.token_at(after) == "RBRACE":
                    at = after + 1
                else:
                    if self.token_at(after) != _STRING:
                        raise self.fail(after, self.token_at(after), EXPECT_PROPERTY_OR_BRACE)
                    at = self.skip(self.string(after + 1))
                    if self.token_at(at) != "COLON":
                        raise self.fail(at, self.token_at(at), EXPECT_COLON)
                    stack.append("object")
                    at += 1
                    continue
            elif kind == "LBRACK":
                after = self.skip(at + 1)
                if self.token_at(after) == "RBRACK":
                    at = after + 1
                else:
                    stack.append("array")
                    at = after
                    continue
            elif kind in ("TRUE", "FALSE", "NULL"):
                at = self.literal(at, {"TRUE": "true", "FALSE": "false", "NULL": "null"}[kind])
            else:
                raise self.unexpected_character(at)
            # A value was produced: close what it completes.
            while True:
                at = self.skip(at)
                if not stack:
                    if at < self.length:
                        raise self.fail(at, self.token_at(at), NON_WHITESPACE_AFTER)
                    return
                if stack[-1] == "object":
                    if self.token_at(at) == "COMMA":
                        key = self.skip(at + 1)
                        if self.token_at(key) != _STRING:
                            raise self.fail(key, self.token_at(key), EXPECT_DOUBLE_QUOTED)
                        at = self.skip(self.string(key + 1))
                        if self.token_at(at) != "COLON":
                            raise self.fail(at, self.token_at(at), EXPECT_COLON)
                        at += 1
                        break
                    if self.token_at(at) != "RBRACE":
                        raise self.fail(at, self.token_at(at), EXPECT_COMMA_OR_BRACE)
                else:
                    if self.token_at(at) == "COMMA":
                        at += 1
                        break
                    if self.token_at(at) != "RBRACK":
                        raise self.fail(at, self.token_at(at), EXPECT_COMMA_OR_BRACKET)
                stack.pop()
                at += 1


def json_parse_error(text: str) -> str | None:
    """The message of the SyntaxError `JSON.parse(text)` throws, or None when `text` is JSON."""
    try:
        _Parser(text).parse()
    except _Failed as failed:
        return merge_surrogate_pairs(failed.message)
    return None
