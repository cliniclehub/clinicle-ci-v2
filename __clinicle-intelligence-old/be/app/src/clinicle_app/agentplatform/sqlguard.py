"""The fence every statement passes before it reaches SQL Server: a port of be/ai/server/agent-platform/sql-guard.ts,
line for line, with the same answers and the same messages byte for byte.

A statement is accepted only if every token is accounted for: one SELECT (optionally behind CTEs), no comments, no
variables but server-bound parameters, only approved objects and approved columns, only listed functions, and no T-SQL
reserved word outside the SELECT grammar. What is accepted comes back rewritten: each approved object behind its row
filter, a TOP added, the tokens spaced as the TypeScript spaces them.

JavaScript's meaning is kept where it shows:
- the patterns are the TypeScript literals, compiled by core/jsregex.py (JavaScript's `\\s`, ASCII `\\d`, `\\p{L}` and
  `\\p{N}` from Node's own tables, `/iu` folding as Node folds: `\u017fp_` is a system procedure there);
- `toLowerCase` and `toUpperCase` are Node's own (core/jscase.py), never Python's older tables;
- the length limit counts UTF-16 units, `trim` is JavaScript's, and the character an error names is the first UTF-16
  unit, as `JSON.stringify(rest[0])` writes it (half of a pair, escaped);
- `Number.isInteger`, `Number()` and the way a number prints in a message (`1e+21`) are JavaScript's;
- Map and Set keep insertion order, as the lists returned do.

One difference in method, not in answer: the TypeScript slices the rest of the statement for every token; this matches
at the position instead (no pattern looks behind it), which is linear rather than quadratic.
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Final, cast

from ..core.jscase import to_lower, to_upper
from ..core.jscompat import (
    is_js_number,
    js_is_integer,
    js_json_dumps,
    js_len,
    js_string_to_number,
    js_to_string,
    js_trim,
)
from ..core.jsregex import js_regex


@dataclass(frozen=True, slots=True)
class RowFilter:
    column: str
    parameter: str


@dataclass(frozen=True, slots=True)
class ApprovedSqlObject:
    """`name` is schema-qualified, as `schema.object`; `row_filter` is injected as `[column] = @parameter` around every
    reference to the object."""

    name: str
    columns: Sequence[str]
    row_filter: RowFilter | None = None


@dataclass(frozen=True, slots=True)
class SqlGuardPolicy:
    objects: Sequence[ApprovedSqlObject]
    # A number as the TypeScript is given one (any JSON value here: Number.isInteger decides).
    max_rows: object
    # Server-bound parameter names (without `@`) the statement may use; None as `undefined`.
    parameters: Sequence[str] | None = None


@dataclass(frozen=True, slots=True)
class _Token:
    kind: str  # word, quoted, string, number, param or punct
    text: str
    value: str


def _words(text: str) -> frozenset[str]:
    return frozenset(text.split())


# fmt: off
# Transact-SQL reserved keywords (SQL Server 2022 documentation, "Reserved keywords").
RESERVED: Final = _words("""
add all alter and any as asc authorization backup begin between break browse bulk by cascade case check checkpoint
close clustered coalesce collate column commit compute constraint contains containstable continue convert create
cross current current_date current_time current_timestamp current_user cursor database dbcc deallocate declare
default delete deny desc disk distinct distributed double drop dump else end errlvl escape except exec execute
exists exit external fetch file fillfactor for foreign freetext freetexttable from full function goto grant group
having holdlock identity identity_insert identitycol if in index inner insert intersect into is join key kill left
like lineno load merge national nocheck nonclustered not null nullif of off offsets on open opendatasource openquery
openrowset openxml option or order outer over percent pivot plan precision primary print proc procedure public
raiserror read readtext reconfigure references replication restore restrict return revert revoke right rollback
rowcount rowguidcol rule save schema securityaudit select semantickeyphrasetable semanticsimilaritydetailstable
semanticsimilaritytable session_user set setuser shutdown some statistics system_user table tablesample textsize
then to top tran transaction trigger truncate try_convert tsequal union unique unpivot update updatetext use user
values varying view waitfor when where while with within writetext""")

ALLOWED_RESERVED: Final = _words("""
all and any as asc between by case coalesce convert cross current current_timestamp desc distinct else end escape
except exists from full group having in inner intersect is join left like not null nullif on or order outer over
right select some then top try_convert union when where with""")

EXTRA_FORBIDDEN: Final = frozenset([
    "offset", "next", "apply", "throw", "go", "send", "receive", "enable", "disable", "move", "nolock",
    "readpast", "tablock", "xlock", "updlock", "rowlock", "paglock", "readuncommitted", "serializable",
])

# Not reserved in T-SQL: keywords only inside OVER (...), and anywhere else the name of a column.
WINDOW_WORDS: Final = frozenset(["rows", "range", "row", "unbounded", "preceding", "following", "partition"])
KEYWORDS: Final = ALLOWED_RESERVED | WINDOW_WORDS

FUNCTIONS: Final = frozenset([
    "count", "count_big", "sum", "avg", "min", "max", "stdev", "stdevp", "var", "varp", "string_agg", "cast",
    "try_cast", "convert", "try_convert", "coalesce", "isnull", "nullif", "iif", "choose", "abs", "ceiling",
    "floor", "round", "power", "sqrt", "sign", "exp", "log", "log10", "len", "datalength", "lower", "upper",
    "ltrim", "rtrim", "trim", "left", "right", "substring", "replace", "concat", "concat_ws", "charindex",
    "patindex", "reverse", "replicate", "format", "str", "stuff", "space", "getdate", "getutcdate", "sysdatetime",
    "sysutcdatetime", "dateadd", "datediff", "datediff_big", "datepart", "datename", "datetrunc", "datefromparts",
    "eomonth", "year", "month", "day", "isdate", "isnumeric", "row_number", "rank", "dense_rank", "ntile", "lag",
    "lead", "first_value", "last_value", "percent_rank", "cume_dist",
])

DATEPART_FUNCTIONS: Final = frozenset([
    "dateadd", "datediff", "datediff_big", "datepart", "datename", "datetrunc",
])
DATEPARTS: Final = frozenset([
    "year", "yy", "yyyy", "quarter", "qq", "q", "month", "mm", "m", "dayofyear", "dy", "y", "day", "dd", "d",
    "week", "wk", "ww", "weekday", "dw", "hour", "hh", "minute", "mi", "n", "second", "ss", "s", "millisecond",
    "ms", "iso_week", "isowk",
])
TYPES: Final = frozenset([
    "int", "bigint", "smallint", "tinyint", "bit", "decimal", "numeric", "money", "smallmoney", "float", "real",
    "date", "datetime", "datetime2", "smalldatetime", "datetimeoffset", "time", "char", "varchar", "nchar",
    "nvarchar", "uniqueidentifier",
])
# fmt: on

# The tokenizer's patterns, each the TypeScript literal without its leading `^`: matched at the position.
_PUNCT: Final = js_regex(r"(?:<>|!=|>=|<=|!<|!>|::|[(),.;*+\-/%=<>~&|^!])", "u")
_SPACE: Final = js_regex(r"\s+", "u")
_BINARY: Final = js_regex(r"0x", "iu")
_STRING: Final = js_regex(r"N?'(?:[^']|'')*'", "u")
_STRING_OPEN: Final = js_regex(r"N?'", "u")
_BRACKET: Final = js_regex(r"\[((?:[^\]]|\]\])+)\]", "u")
_QUOTED: Final = js_regex(r'"((?:[^"]|"")+)"', "u")
_PARAM: Final = js_regex(r"@([A-Za-z_][A-Za-z0-9_]*)", "u")
_NUMBER: Final = js_regex(r"(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?", "u")
_WORD: Final = js_regex(r"[\p{L}_][\p{L}\p{N}_$]*", "u")
_SYSTEM: Final = js_regex(r"^(?:sp|xp|fn)_", "iu")
_DIGITS: Final = js_regex(r"^\d+$", "u")
_UNBRACKET: Final = js_regex(r"^\[(.*)\]$", "u")


def _first_unit(char: str) -> str:
    """`rest[0]`: the first UTF-16 unit of a character (the high half of one outside the BMP)."""
    code = ord(char)
    return chr(0xD800 + ((code - 0x10000) >> 10)) if code > 0xFFFF else char


def _tokenize(text: str) -> list[_Token] | str:
    tokens: list[_Token] = []
    at = 0
    while at < len(text):
        space = _SPACE.match(text, at)
        if space:
            at = space.end()
            continue
        if text.startswith("--", at) or text.startswith("/*", at):
            return "Comments are not allowed. Remove them and send only the SELECT statement."
        if _BINARY.match(text, at):
            return "Binary literals are not allowed."
        string = _STRING.match(text, at)
        if string:
            tokens.append(_Token("string", string[0], string[0]))
            at = string.end()
            continue
        if _STRING_OPEN.match(text, at):
            return "A string literal is not closed."
        bracket = _BRACKET.match(text, at)
        if bracket:
            tokens.append(_Token("quoted", bracket[0], bracket[1].replace("]]", "]")))
            at = bracket.end()
            continue
        quoted = _QUOTED.match(text, at)
        if quoted:
            tokens.append(_Token("quoted", quoted[0], quoted[1].replace('""', '"')))
            at = quoted.end()
            continue
        if text.startswith("[", at) or text.startswith('"', at):
            return "A quoted identifier is not closed."
        if text.startswith("@@", at):
            return "System variables are not allowed."
        param = _PARAM.match(text, at)
        if param:
            tokens.append(_Token("param", param[0], param[1]))
            at = param.end()
            continue
        if text.startswith("@", at):
            return "Variables are not allowed."
        number = _NUMBER.match(text, at)
        if number:
            tokens.append(_Token("number", number[0], number[0]))
            at = number.end()
            continue
        if text.startswith("#", at):
            return "Temporary tables are not allowed."
        word = _WORD.match(text, at)
        if word:
            tokens.append(_Token("word", word[0], word[0]))
            at = word.end()
            continue
        punct = _PUNCT.match(text, at)
        if punct:
            tokens.append(_Token("punct", punct[0], punct[0]))
            at = punct.end()
            continue
        return f"Unexpected character {js_json_dumps(_first_unit(text[at]))}."
    return tokens


_lower = to_lower


def _get(tokens: Sequence[_Token], index: int) -> _Token | None:
    """`tokens[index]`: undefined outside the array, a negative index included."""
    return tokens[index] if 0 <= index < len(tokens) else None


def _is_word(token: _Token | None, value: str | None = None) -> bool:
    return token is not None and token.kind == "word" and (value is None or _lower(token.value) == value)


def _is_punct(token: _Token | None, value: str) -> bool:
    return token is not None and token.kind == "punct" and token.value == value


def _is_name(token: _Token | None) -> bool:
    return token is not None and (
        token.kind == "quoted" or (token.kind == "word" and _lower(token.value) not in KEYWORDS)
    )


def _unbracket(part: str) -> str:
    """`.replace(/^\\[(.*)\\]$/u, "$1")`."""
    match = _UNBRACKET.match(part)
    return match[1] if match else part


def sql_object_key(name: str) -> str:
    """The normalized `schema.object` key; a bare name means `dbo`."""
    parts = [_unbracket(js_trim(part)) for part in name.split(".")]
    return ".".join(_lower(part) for part in (["dbo", parts[0]] if len(parts) == 1 else parts))


def _spaced(parts: Sequence[str]) -> str:
    """Tokens back to text: no space inside parentheses or before a comma or dot, so the statement reads as written."""
    out = ""
    for index, part in enumerate(parts):
        previous = parts[index - 1] if index > 0 else None
        tight = index == 0 or part in (")", ",", ".") or previous in ("(", ".")
        out += ("" if tight else " ") + part
    return out


def _quote(name: str) -> str:
    return "[" + name.replace("]", "]]") + "]"


@dataclass(slots=True)
class _Reference:
    start: int
    end: int
    after: int
    key: str
    alias: str | None


@dataclass(slots=True)
class _Call:
    fn: str
    depth: int
    arg: int


@dataclass(slots=True)
class _Alias:
    target: str | None
    at: int


@dataclass(slots=True, eq=False, repr=False)
class _Scope:
    """One SELECT: the aliases its FROM defines and the names its select list gives. SQL Server resolves
    `alias.column` from the innermost SELECT outward, so each SELECT keeps its own aliases. `hidden` are the scopes
    skipped on the way to `parent` (a subquery in FROM cannot see the other views of that FROM); `parent_cutoff` is
    where the ON clause this scope sits in begins in `parent`; `head` is the first SELECT of a UNION, EXCEPT or
    INTERSECT chain, whose select list names the columns an ORDER BY sorts."""

    parent: _Scope | None
    hidden: tuple[_Scope, ...]
    parent_cutoff: float
    aliases: dict[str, _Alias] = field(default_factory=lambda: {})
    select_aliases: set[str] = field(default_factory=lambda: set[str]())
    head: _Scope | None = None


@dataclass(slots=True)
class _Paren:
    """What a parenthesis holds, for the SELECT that may open inside it: an expression (a subquery sees the SELECT
    around it), a subquery in FROM ("derived"), a CTE body (sees no SELECT) or a parenthesized part of a UNION
    ("member")."""

    fn: str
    depth: int
    arg: int
    derived: bool
    kind: str
    base: _Scope
    base_cutoff: float


@dataclass(slots=True)
class _Level:
    scope: _Scope
    cutoff: float
    pending_on: bool
    cases: int


@dataclass(slots=True, frozen=True)
class _Cte:
    name: str
    open: int
    close: int
    recursive_from: int


QUALIFY: Final = (
    "Qualify each column with its view alias, for example d.DeliveredCount, when a query reads more than one view or"
    " subquery."
)
ONE_STATEMENT: Final = "Send exactly one statement: a subquery must be in parentheses."
SUBQUERY_PLACE: Final = (
    "Send exactly one statement: put a subquery in parentheses after an operator, a comma, IN, EXISTS, FROM or JOIN."
)
COLUMN_LIST: Final = (
    "Name columns in the select list with AS: a column list or table hints after a view or subquery are not allowed."
)

# What may come right before a parenthesized subquery. After anything else (a name, a value, a closing parenthesis,
# END) T-SQL ends the statement and runs `(SELECT ...)` as a second one.
# fmt: off
BEFORE_SUBQUERY: Final = frozenset([
    "in", "exists", "from", "join", "all", "any", "some", "not", "and", "or", "case", "when", "then", "else", "select",
    "distinct", "by", "on", "where", "having", "between", "like", "escape", "union", "except", "intersect",
])
OPERATORS: Final = frozenset(["=", "<>", "!=", "<", ">", "<=", ">=", "!<", "!>", "+", "-", "*", "/", "%", "&", "|", "^",
                              "~", ","])
# fmt: on

_NO_CUTOFF: Final = math.inf

SqlGuardResult = dict[str, object]


def _fail(reason: str) -> SqlGuardResult:
    return {"ok": False, "reason": reason}


def _fn_of(previous: _Token | None) -> str:
    return _lower(previous.value) if previous is not None and previous.kind == "word" else ""


def _new_scope(parent: _Scope | None, hidden: tuple[_Scope, ...], parent_cutoff: float) -> _Scope:
    return _Scope(parent, hidden, parent_cutoff)


def guard_sql_query(text: str, policy: SqlGuardPolicy) -> SqlGuardResult:
    """`guardSqlQuery`: `{ok: true, sql, objects, columns, parameters}` or `{ok: false, reason}`, keys in that order."""
    if not js_trim(text):
        return _fail("Send one SELECT statement.")
    if js_len(text) > 20_000:
        return _fail("The statement is too long.")
    if not js_is_integer(policy.max_rows) or cast(float, policy.max_rows) < 1:
        return _fail("This agent has no row limit configured.")
    max_rows = cast(float, policy.max_rows)
    lexed = _tokenize(text)
    if isinstance(lexed, str):
        return _fail(lexed)
    tokens = lexed[:-1] if _is_punct(lexed[-1] if lexed else None, ";") else lexed
    if not tokens:
        return _fail("Send one SELECT statement.")

    def get(index: int) -> _Token | None:
        return _get(tokens, index)

    approved: dict[str, ApprovedSqlObject] = {}
    for one in policy.objects:
        approved[sql_object_key(one.name)] = one
    given: Sequence[str] = policy.parameters if policy.parameters is not None else []
    allowed_parameters = {_lower(name) for name in given}

    for at, token in enumerate(tokens):
        if _is_punct(token, ";"):
            return _fail("Send exactly one statement.")
        if _is_punct(token, "::"):
            return _fail("Scope qualifiers are not allowed.")
        if token.kind == "param" and _lower(token.value) not in allowed_parameters:
            return _fail(f"@{token.value} is not a parameter of this query.")
        if token.kind in ("word", "quoted") and _SYSTEM.match(token.value):
            return _fail("System procedures and functions are not allowed.")
        if token.kind != "word":
            continue
        word = _lower(token.value)
        if (word in RESERVED and word not in ALLOWED_RESERVED) or word in EXTRA_FORBIDDEN:
            return _fail(
                f"{to_upper(token.value)} is not allowed: only a read-only SELECT over approved views can run. Put a"
                " column with this name in [brackets]."
            )
        if word == "with" and at != 0:
            return _fail(
                "WITH is allowed only at the start, for common table expressions; table hints are not allowed."
            )

    name_tokens: set[int] = set()
    ctes: list[_Cte] = []
    cte_columns: set[str] = set()
    cte_as: set[int] = set()
    object_names = {key.split(".")[-1]: one.name for key, one in approved.items()}
    index = 0
    if _is_word(get(0), "with"):
        index = 1
        while True:
            if not _is_name(get(index)):
                return _fail("Name each common table expression: WITH name AS (SELECT ...).")
            shown = tokens[index].value
            name = _lower(shown)
            if any(cte.name == name for cte in ctes):
                return _fail(f"Give each common table expression its own name: {shown} is used twice.")
            view = object_names.get(name)
            if view:
                return _fail(
                    f"{shown} is the name of the approved view {view}: give the common table expression another name."
                )
            name_tokens.add(index)
            index += 1
            if _is_punct(get(index), "("):
                index += 1
                while index < len(tokens) and not _is_punct(get(index), ")"):
                    if _is_name(get(index)):
                        cte_columns.add(_lower(tokens[index].value))
                        name_tokens.add(index)
                    elif not _is_punct(get(index), ","):
                        return _fail("List CTE columns as plain names.")
                    index += 1
                index += 1
            if not _is_word(get(index), "as") or not _is_punct(get(index + 1), "("):
                return _fail("Write each CTE as name AS (SELECT ...).")
            cte_as.add(index)
            index += 1
            opened = index
            recursive_from = -1
            depth = 0
            while True:  # do { ... } while (index < tokens.length && depth > 0)
                if _is_punct(get(index), "("):
                    depth += 1
                elif _is_punct(get(index), ")"):
                    depth -= 1
                elif (
                    depth == 1
                    and recursive_from < 0
                    and _is_word(get(index), "union")
                    and _is_word(get(index + 1), "all")
                ):
                    recursive_from = index
                index += 1
                if not (index < len(tokens) and depth > 0):
                    break
            if depth != 0:
                return _fail("Parentheses are not balanced.")
            ctes.append(_Cte(name, opened, index - 1, recursive_from))
            if _is_punct(get(index), ","):
                index += 1
                continue
            break
        if not _is_word(get(index), "select"):
            return _fail("A WITH clause must be followed by one SELECT.")
    elif not _is_word(get(0), "select"):
        return _fail("Only a SELECT statement can run.")
    main_select = index

    def after_set_operator(at: int) -> bool:
        return (
            _is_word(get(at - 1), "union")
            or _is_word(get(at - 1), "except")
            or _is_word(get(at - 1), "intersect")
            or (_is_word(get(at - 1), "all") and _is_word(get(at - 2), "union"))
        )

    def ends_top(at: int) -> bool:
        """`TOP n` or `TOP (n)` ending at `at`, so a subquery may follow it as the first select item."""
        here, before = get(at), get(at - 1)
        if here is not None and here.kind == "number" and _is_word(before, "top"):
            return True
        return (
            _is_punct(here, ")")
            and before is not None
            and before.kind == "number"
            and _is_punct(get(at - 2), "(")
            and _is_word(get(at - 3), "top")
        )

    for at, token in enumerate(tokens):
        if not _is_word(token, "select") or at == main_select or after_set_operator(at):
            continue
        if not _is_punct(get(at - 1), "("):
            return _fail(ONE_STATEMENT)
        first = at - 1
        while _is_punct(get(first - 1), "("):
            first -= 1
        lead = get(first - 1)
        fits = (
            ends_top(first - 1)
            or (lead is not None and lead.kind == "punct" and lead.value in OPERATORS)
            or (
                lead is not None
                and lead.kind == "word"
                and (_lower(lead.value) in BEFORE_SUBQUERY or _lower(lead.value) in FUNCTIONS or (first - 1) in cte_as)
            )
        )
        if not fits:
            return _fail(SUBQUERY_PLACE)

    def cte_at(name: str, at: int) -> str:
        """How a single-part name after FROM or JOIN at `at` resolves: "cte" for a CTE defined before that point (or
        the one being defined, in its recursive part after UNION ALL), "object" for an object, else the refusal. SQL
        Server does not let a CTE see a later one."""
        inside = next((number for number, cte in enumerate(ctes) if cte.open < at < cte.close), -1)
        if any(cte.name == name for cte in (ctes if inside < 0 else ctes[:inside])):
            return "cte"
        own = ctes[inside] if inside >= 0 else None
        if own is None or own.name != name:
            return "object"
        if own.recursive_from >= 0 and at > own.recursive_from:
            return "cte"
        return "A common table expression can name itself only in its recursive part, after UNION ALL."

    references: list[_Reference] = []
    all_select_aliases: set[str] = set()
    levels: dict[int, _Level] = {0: _Level(_new_scope(None, (), _NO_CUTOFF), _NO_CUTOFF, False, 0)}
    scope_at: dict[int, _Scope] = {}
    cutoff_at: dict[int, float] = {}
    clause: dict[int, str] = {0: "select"}
    parens: list[_Paren] = []
    derived_count = 0
    depth = 0
    set_operator_at_top = False
    order_at_top = False
    top_at_main = False
    # A TOP in a SELECT of the statement itself, or of a parenthesized part of its set operators.
    top_in_part = False

    def define(name: str, shown: str, target: str | None, at: int) -> str | None:
        aliases = levels[depth].scope.aliases
        if name in aliases:
            return f"{shown} names two views or subqueries in one FROM: give each its own alias."
        aliases[name] = _Alias(target, at)
        return None

    at = 0
    while at < len(tokens):
        token = tokens[at]
        word = _lower(token.value) if token.kind == "word" else ""
        level = levels[depth]
        scope_at[at] = level.scope
        cutoff_at[at] = level.cutoff
        if _is_punct(token, "("):
            previous = get(at - 1)
            outer = parens[-1] if parens else None
            derived = _is_word(previous, "from") or _is_word(previous, "join")
            kind = (
                "derived"
                if derived
                else "cte"
                if (at - 1) in cte_as
                else "member"
                if after_set_operator(at)
                else "expression"
            )
            base = level.scope
            base_cutoff = level.cutoff
            if _is_punct(previous, "(") and outer is not None and outer.depth == depth:
                kind, base, base_cutoff = outer.kind, outer.base, outer.base_cutoff
            depth += 1
            parens.append(_Paren(_fn_of(previous), depth, 0, derived, kind, base, base_cutoff))
            levels[depth] = _Level(level.scope, level.cutoff, False, 0)
            clause[depth] = "expression"
            at += 1
            continue
        if _is_punct(token, ")"):
            if level.cases:
                return _fail("Close each CASE with END.")
            closing = parens.pop() if parens and parens[-1].depth == depth else None
            depth -= 1
            if depth < 0:
                return _fail("Parentheses are not balanced.")
            if closing is not None and closing.derived:
                derived_count += 1
                following = at + 1
                if _is_word(get(following), "as"):
                    following += 1
                if not _is_name(get(following)):
                    return _fail("Give each subquery in FROM an alias, for example (SELECT ...) AS t.")
                if _is_punct(get(following + 1), "("):
                    return _fail(COLUMN_LIST)
                problem = define(_lower(tokens[following].value), tokens[following].value, None, following)
                if problem:
                    return _fail(problem)
                name_tokens.add(following)
                clause[depth] = "from-next"
                at = following
            at += 1
            continue
        if _is_punct(token, ","):
            paren = parens[-1] if parens else None
            if paren is not None and paren.depth == depth:
                paren.arg += 1
            if clause.get(depth) in ("from-next", "on"):
                return _fail("Join views with JOIN ... ON, not commas.")
            at += 1
            continue
        if word == "select":
            if level.cases:
                return _fail("Close each CASE with END.")
            if after_set_operator(at):
                scope = _new_scope(level.scope.parent, level.scope.hidden, level.scope.parent_cutoff)
                scope.head = level.scope.head
            elif depth == 0:
                scope = _new_scope(None, (), _NO_CUTOFF)
            else:
                paren = parens[-1] if parens else None
                if paren is None or paren.depth != depth:
                    return _fail(ONE_STATEMENT)
                base = paren.base
                if paren.kind == "cte":
                    scope = _new_scope(None, (), _NO_CUTOFF)
                elif paren.kind == "derived":
                    scope = _new_scope(base.parent, (base, *base.hidden), base.parent_cutoff)
                elif paren.kind == "member":
                    scope = _new_scope(base.parent, base.hidden, base.parent_cutoff)
                else:
                    scope = _new_scope(base, (), paren.base_cutoff)
            if scope.head is None:
                scope.head = scope
            levels[depth] = _Level(scope, _NO_CUTOFF, False, 0)
            scope_at[at] = scope
            clause[depth] = "select"
            top = at + 2 if _is_word(get(at + 1), "distinct") or _is_word(get(at + 1), "all") else at + 1
            if _is_word(get(top), "top") and all(one.kind == "member" for one in parens):
                top_in_part = True
            if at == main_select:
                following = at + 1
                if _is_word(get(following), "distinct") or _is_word(get(following), "all"):
                    following += 1
                if _is_word(get(following), "top"):
                    top_at_main = True
                    # Exactly `TOP n` or `TOP (n)`: an expression such as (1 + 999999999) would pass a check of its
                    # first number.
                    bracketed = _is_punct(get(following + 1), "(")
                    value = get(following + (2 if bracketed else 1))
                    after = get(following + (4 if bracketed else 2))
                    if (
                        value is None
                        or value.kind != "number"
                        or not _DIGITS.match(value.value)
                        or js_string_to_number(value.value) > max_rows
                        or (bracketed and not _is_punct(get(following + 3), ")"))
                        or _is_word(after, "percent")
                    ):
                        return _fail(f"Use TOP (n) with n of at most {js_to_string(max_rows)}.")
            at += 1
            continue
        if word in ("union", "except", "intersect"):
            if depth == 0:
                set_operator_at_top = True
            at += 1
            continue
        if word == "case":
            level.cases += 1
            at += 1
            continue
        if word in ("when", "then", "else"):
            if not level.cases:
                return _fail(f"{to_upper(token.value)} is allowed only inside a CASE expression.")
            at += 1
            continue
        if word == "end":
            if not level.cases:
                return _fail("END is allowed only to close a CASE expression.")
            level.cases -= 1
            at += 1
            continue
        if word in ("from", "join"):
            if word == "from" and clause.get(depth) == "expression":
                return _fail("FROM is allowed only in a SELECT.")
            if word == "from":
                level.pending_on = False
            elif not _is_word(get(at - 1), "cross"):
                # `a JOIN b JOIN c ON ... ON ...` nests the joins, and the inner ON sees fewer views than their order
                # suggests.
                if level.pending_on:
                    return _fail("Write each JOIN with its own ON right after it.")
                level.pending_on = True
            clause[depth] = "from"
            level.cutoff = _NO_CUTOFF
            start = at + 1
            if _is_punct(get(start), "("):
                if not _is_word(get(start + 1), "select"):
                    return _fail(
                        f"Write a subquery after {to_upper(word)} as (SELECT ...) AS alias; parenthesized joins are not"
                        " allowed."
                    )
                at += 1
                continue
            parts: list[_Token] = []
            end = start
            while end < len(tokens) and _is_name(tokens[end]):
                parts.append(tokens[end])
                if not _is_punct(get(end + 1), "."):
                    end += 1
                    break
                end += 2
            if not parts:
                return _fail(f"Name an approved view after {to_upper(word)}.")
            if len(parts) > 2:
                return _fail("Use schema.view names only; database and server names are not allowed.")
            for part in range(start, end):
                name_tokens.add(part)
            raw = ".".join(part.value for part in parts)
            resolved = cte_at(_lower(parts[0].value), at) if len(parts) == 1 else "object"
            if resolved not in ("cte", "object"):
                return _fail(resolved)
            cte = resolved == "cte"
            key = f"cte:{_lower(parts[0].value)}" if cte else sql_object_key(raw)
            if not cte and key not in approved:
                listed = ", ".join(one.name for one in approved.values())
                return _fail(f"{raw} is not an approved view for this agent. Approved: {listed or 'none'}.")
            alias: str | None = None
            after_name = end
            if _is_word(get(after_name), "as"):
                after_name += 1
            if _is_name(get(after_name)):
                alias = _lower(tokens[after_name].value)
                name_tokens.add(after_name)
                after_name += 1
            elif after_name != end:
                return _fail("Name the alias after AS.")
            # The row filter reads the view as (SELECT * ...) AS alias: a column list after it would rename every
            # column.
            if _is_punct(get(after_name), "("):
                return _fail(COLUMN_LIST)
            references.append(_Reference(start, end, after_name, key, alias))
            exposed = parts[-1] if alias is None else tokens[after_name - 1]
            problem = define(_lower(exposed.value), exposed.value, None if cte else key, start)
            if problem:
                return _fail(problem)
            clause[depth] = "from-next"
            at = after_name
            continue
        if word == "on":
            if not level.pending_on:
                return _fail("Put ON right after the JOIN it belongs to.")
            level.pending_on = False
            level.cutoff = at
            clause[depth] = word
            at += 1
            continue
        if word in ("where", "group", "having", "order"):
            if word == "order" and depth == 0:
                order_at_top = True
            clause[depth] = word
            level.cutoff = _NO_CUTOFF
            at += 1
            continue
        if word == "as":
            if at in cte_as:
                at += 1
                continue
            paren = parens[-1] if parens else None
            if paren is not None and paren.depth == depth and paren.fn in ("cast", "try_cast"):
                at += 1
                continue
            if not _is_name(get(at + 1)):
                return _fail("Name the alias after AS.")
            level.scope.select_aliases.add(_lower(tokens[at + 1].value))
            all_select_aliases.add(_lower(tokens[at + 1].value))
            name_tokens.add(at + 1)
            at += 2
            continue
        if _is_punct(token, "*"):
            previous = get(at - 1)
            following_token = get(at + 1)
            if _is_punct(previous, "(") and _is_punct(following_token, ")"):
                at += 1
                continue
            if (
                _is_punct(previous, ".")
                or _is_punct(previous, ",")
                or _is_word(previous, "select")
                or _is_word(previous, "distinct")
                or _is_word(previous, "all")
                or _is_word(following_token, "from")
                or _is_punct(following_token, ",")
            ):
                return _fail("Name the columns you need; * is not allowed.")
        at += 1
    if depth != 0:
        return _fail("Parentheses are not balanced.")
    if levels[0].cases:
        return _fail("Close each CASE with END.")
    # The row limit of a UNION, EXCEPT or INTERSECT goes on its whole result, as OFFSET ... FETCH, which takes no TOP
    # beside it and would not be bounded by a TOP on one part.
    if set_operator_at_top and top_in_part:
        return _fail(
            "Remove TOP: a query with UNION, EXCEPT or INTERSECT is limited to"
            f" {js_to_string(max_rows)} rows as a whole. A TOP of its own goes in a subquery in FROM."
        )

    def resolve(name: str, shown: str, start: _Scope | None, cutoff: float) -> _Alias | str:
        """The alias `name` as SQL Server binds it at a token: the innermost SELECT that defines it, walking outward.
        Refused where a FROM subquery would skip a SELECT that also defines it, or where an ON comes before the view
        is joined."""
        limit = cutoff
        scope = start
        while scope is not None:
            found = scope.aliases.get(name)
            if found is not None:
                if found.at < limit:
                    return found
                return f"{shown} is joined after this ON: an ON can use only the views joined before it."
            if any(name in hidden.aliases for hidden in scope.hidden):
                return (
                    f"{shown} is not visible here: a subquery in FROM cannot use the other views or subqueries of that"
                    " FROM."
                )
            limit = scope.parent_cutoff
            scope = scope.parent
        return f"{shown} is not a table alias in this SELECT or one around it. {QUALIFY}"

    def whole_order_item(at: int) -> bool:
        """A bare name that is the whole ORDER BY item, the only place SQL Server reads it as a select-list alias."""
        before, after = get(at - 1), get(at + 1)
        return (_is_punct(before, ",") or (_is_word(before, "by") and _is_word(get(at - 2), "order"))) and (
            after is None
            or _is_punct(after, ",")
            or _is_punct(after, ")")
            or _is_word(after, "asc")
            or _is_word(after, "desc")
        )

    single_source = (
        approved.get(references[0].key) if len(references) == 1 and derived_count == 0 and len(ctes) == 0 else None
    )
    referenced = [approved[reference.key] for reference in references if reference.key in approved]

    known: dict[str, set[str]] = {}

    def columns_of(key: str) -> set[str]:
        # Built once per object here, where the TypeScript builds the set at every use: the same set either way.
        if key not in known:
            known[key] = {_lower(column) for column in approved[key].columns}
        return known[key]

    any_column = {_lower(column) for one in referenced for column in one.columns}
    used_columns: dict[str, None] = {}

    calls: list[_Call] = []
    depth = 0
    clause = {0: "select"}
    at = 0
    while at < len(tokens):
        token = tokens[at]
        if _is_punct(token, "("):
            depth += 1
            calls.append(_Call(_fn_of(get(at - 1)), depth, 0))
            clause[depth] = "expression"
            at += 1
            continue
        if _is_punct(token, ")"):
            if calls and calls[-1].depth == depth:
                calls.pop()
            depth -= 1
            at += 1
            continue
        if _is_punct(token, ","):
            if calls and calls[-1].depth == depth:
                calls[-1].arg += 1
            at += 1
            continue
        if token.kind not in ("word", "quoted"):
            at += 1
            continue
        value = _lower(token.value)
        if token.kind == "word" and value in ("select", "from", "where", "group", "having", "order", "on", "join"):
            clause[depth] = value
            at += 1
            continue
        if at in name_tokens:
            at += 1
            continue
        call = calls[-1] if calls else None
        in_call = call is not None and call.depth == depth
        fn = call.fn if call is not None and in_call else ""
        if token.kind == "quoted" and _is_punct(get(at + 1), "("):
            return _fail(f"{token.value} is not an allowed function.")
        if token.kind == "word":
            if value in KEYWORDS and (value not in WINDOW_WORDS or fn == "over"):
                at += 1
                continue
            if in_call and fn in DATEPART_FUNCTIONS and cast(_Call, call).arg == 0 and value in DATEPARTS:
                at += 1
                continue
            if in_call and fn in ("convert", "try_convert") and cast(_Call, call).arg == 0 and value in TYPES:
                at += 1
                continue
            if in_call and fn in ("cast", "try_cast") and _is_word(get(at - 1), "as") and value in TYPES:
                at += 1
                continue
            if _is_punct(get(at + 1), "("):
                if value not in FUNCTIONS:
                    return _fail(f"{token.value} is not an allowed function.")
                at += 1
                continue
            two_back = get(at - 2)
            if (
                value == "max"
                and _is_punct(get(at - 1), "(")
                and _is_punct(get(at + 1), ")")
                and two_back is not None
                and two_back.kind == "word"
                and _lower(two_back.value) in TYPES
            ):
                at += 1
                continue
        if _is_punct(get(at + 1), "."):
            column = get(at + 2)
            if column is None or column.kind not in ("word", "quoted"):
                return _fail(f"Name a column after {token.value}.")
            # `alias.name(...)` is how T-SQL calls a schema's function, whatever the alias names.
            if _is_punct(get(at + 3), "("):
                return _fail(f"{token.value}.{column.value} is not an allowed function.")
            if _is_punct(get(at + 3), "."):
                return _fail("Qualify columns as alias.column.")
            found = resolve(value, token.value, scope_at.get(at), cutoff_at.get(at, math.nan))
            if isinstance(found, str):
                return _fail(found)
            column_name = _lower(column.value)
            target = found.target
            refused = (
                column_name not in columns_of(target)
                if target
                else column_name not in any_column
                and column_name not in cte_columns
                and column_name not in all_select_aliases
            )
            if refused:
                of = f" of {approved[target].name}" if target else ""
                return _fail(f"{column.value} is not an approved column{of}.")
            used_columns[column_name] = None
            at += 3
            continue
        if single_source is not None and value in columns_of(sql_object_key(single_source.name)):
            used_columns[value] = None
            at += 1
            continue
        # A select alias only as a whole ORDER BY item of its own SELECT (or the first SELECT of its UNION), never in
        # OVER: anywhere else SQL Server reads the name as a column of the views.
        scope = scope_at[at]
        if (
            clause.get(depth) == "order"
            and fn != "over"
            and whole_order_item(at)
            and value in (scope.head or scope).select_aliases
        ):
            at += 1
            continue
        if single_source is not None:
            return _fail(
                f"{token.value} is not an approved column of {single_source.name}. Use AS before a column alias."
            )
        return _fail(f"{token.value} must be qualified. {QUALIFY}")

    out: list[str] = []
    # `references.find(({ start }) => start === at)`, looked up rather than searched for each token.
    first_at: dict[int, _Reference] = {}
    for one in references:
        first_at.setdefault(one.start, one)
    parameters = dict.fromkeys(_lower(token.value) for token in tokens if token.kind == "param")
    at = 0
    while at < len(tokens):
        reference = first_at.get(at)
        if reference is not None:
            found = approved.get(reference.key)
            if found is None:
                out.append(" ".join(part.text for part in tokens[reference.start : reference.after]))
            else:
                target_name = ".".join(_quote(_unbracket(js_trim(part))) for part in found.name.split("."))
                alias_name = reference.alias if reference.alias is not None else _lower(tokens[reference.end - 1].value)
                if found.row_filter is not None:
                    parameters[_lower(found.row_filter.parameter)] = None
                    # The guard's own rewrite of a statement it has checked, as the TypeScript writes it.
                    out.append(
                        f"(SELECT * FROM {target_name} WHERE {_quote(found.row_filter.column)} ="  # noqa: S608
                        f" @{found.row_filter.parameter}) AS {_quote(alias_name)}"
                    )
                else:
                    out.append(f"{target_name} AS {_quote(alias_name)}")
            at = reference.after
            continue
        out.append(tokens[at].text)
        if at == main_select and not top_at_main and not set_operator_at_top:
            if _is_word(_get(tokens, at + 1), "distinct") or _is_word(_get(tokens, at + 1), "all"):
                at += 1
                out.append(tokens[at].text)
            out.append(f"TOP ({js_to_string(max_rows)})")
        at += 1
    # OFFSET ... FETCH needs an ORDER BY, and after a set operator it may name only a selected column: the first one.
    # It asks one past the cap, so the driver, which keeps `max_rows`, can say the result was cut.
    if set_operator_at_top:
        if not order_at_top:
            out.extend(("ORDER", "BY", "1"))
        out.extend(("OFFSET", "0", "ROWS", "FETCH", "NEXT", js_to_string(max_rows + 1), "ROWS", "ONLY"))

    return {
        "ok": True,
        "sql": _spaced(out),
        "objects": list(dict.fromkeys(one.name for one in referenced)),
        "columns": list(used_columns),
        "parameters": list(parameters),
    }


class MalformedPolicy(ValueError):
    """A shown policy that is not what the server's callers build."""


def _strings(value: object, what: str) -> list[str]:
    if not isinstance(value, list) or not all(isinstance(item, str) for item in cast(list[object], value)):
        raise MalformedPolicy(f"{what} must be a list of strings")
    return cast(list[str], value)


def policy_from(value: object) -> SqlGuardPolicy:
    """A policy as the server shows it (JSON: objects with name, columns and an optional rowFilter, maxRows, and an
    optional parameters list)."""
    if not isinstance(value, dict):
        raise MalformedPolicy("policy must be an object")
    fields = cast(dict[str, object], value)
    objects = fields.get("objects")
    if not isinstance(objects, list):
        raise MalformedPolicy("policy.objects must be a list")
    approved: list[ApprovedSqlObject] = []
    for one in cast(list[object], objects):
        if not isinstance(one, dict):
            raise MalformedPolicy("each object must be an object")
        shown = cast(dict[str, object], one)
        name, row_filter = shown.get("name"), shown.get("rowFilter")
        if not isinstance(name, str):
            raise MalformedPolicy("an object's name must be a string")
        columns = _strings(shown.get("columns"), "an object's columns")
        if row_filter is None:
            approved.append(ApprovedSqlObject(name, columns))
            continue
        if not isinstance(row_filter, dict):
            raise MalformedPolicy("a rowFilter must be an object")
        bound = cast(dict[str, object], row_filter)
        column, parameter = bound.get("column"), bound.get("parameter")
        if not isinstance(column, str) or not isinstance(parameter, str):
            raise MalformedPolicy("a rowFilter's column and parameter must be strings")
        approved.append(ApprovedSqlObject(name, columns, RowFilter(column, parameter)))
    parameters = fields.get("parameters")
    max_rows = fields.get("maxRows")
    if max_rows is not None and not is_js_number(max_rows):
        raise MalformedPolicy("policy.maxRows must be a number")
    return SqlGuardPolicy(approved, max_rows, None if parameters is None else _strings(parameters, "policy.parameters"))


def guard_answer(asked: Mapping[str, object]) -> SqlGuardResult:
    """The port's answer for a shown input: `{text, policy}`."""
    text = asked.get("text")
    if not isinstance(text, str):
        raise MalformedPolicy("text must be a string")
    return guard_sql_query(text, policy_from(asked.get("policy")))


# The parts of an accepted answer, in the order they are named when they differ.
ANSWER_PARTS: Final = ("sql", "objects", "columns", "parameters")


def differing_parts(ours: Mapping[str, object], theirs: object) -> list[str]:
    """Which parts of the server's answer (`theirs`) the port's (`ours`) does not agree with: "decision" when one
    accepts and the other refuses, "reason" when both refuse with other words, else the accepted answer's parts that
    differ. None for a match, which is byte for byte as JSON."""
    if js_json_dumps(ours) == js_json_dumps(theirs):
        return []
    answer: Mapping[str, object] = cast(Mapping[str, object], theirs) if isinstance(theirs, dict) else {}
    if ours.get("ok") is not answer.get("ok"):
        return ["decision"]
    if ours.get("ok") is not True:
        return ["reason"]
    named = [part for part in ANSWER_PARTS if js_json_dumps(ours.get(part)) != js_json_dumps(answer.get(part))]
    return named or ["answer"]  # the same parts, in another order or beside other keys
