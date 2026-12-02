"""The SQL guard port (agentplatform/sqlguard.py) against the Node server's own (sql_guard_driver.ts over
be/ai/server/agent-platform/sql-guard.ts): every statement accepted or refused alike, with the same message, the same
rewritten statement, objects, columns and parameters, byte for byte as JSON.stringify writes them.

sql_guard_corpus.py says what the cases hold: every statement of the guard's own test file, every refusal it can give,
every word it refuses, comments, quotes, brackets, batches, Unicode lookalikes, the length limit counted in UTF-16
units, the review's probes and fuzzers, random statements from a SELECT grammar, mutated, and random statements built
to reach the guard's scopes, CTE order, joins, calls, TOP and statement boundaries. The test also asserts that Node's own answers show the variety the
corpus is for (each of the guard's messages, accepted statements of each shape), so a corpus that stopped reaching a
branch is noticed, and that the port's word lists are the TypeScript's.
"""

from __future__ import annotations

import json
import re
import subprocess
import tempfile
from collections import Counter
from pathlib import Path
from typing import Final, cast

import pytest

from clinicle_app.agentplatform import sqlguard
from clinicle_app.core.jscompat import js_json_dumps, js_len

from ..contract.launcher import REPO, node_24
from .sql_guard_corpus import POLICIES, SCOPES, guard_test_statements, request

pytestmark = pytest.mark.crosslang

DRIVER: Final = Path(__file__).with_name("sql_guard_driver.ts")
GUARD_TS: Final = REPO / "be" / "ai" / "server" / "agent-platform" / "sql-guard.ts"
MIN_CASES: Final = 30_000
SHOWN: Final = 5
QUALIFY: Final = re.escape(sqlguard.QUALIFY)
# Every message the guard can refuse with (its tokenizer's and its own), as Node words it: each must occur.
MESSAGES: Final = {
    "comments": r"Comments are not allowed\. Remove them and send only the SELECT statement\.",
    "binary": r"Binary literals are not allowed\.",
    "unclosed string": r"A string literal is not closed\.",
    "unclosed identifier": r"A quoted identifier is not closed\.",
    "system variable": r"System variables are not allowed\.",
    "variable": r"Variables are not allowed\.",
    "temporary table": r"Temporary tables are not allowed\.",
    "unexpected character": r'Unexpected character ".+"\.',
    "unexpected half of a pair": r'Unexpected character "\\ud[89ab][0-9a-f]{2}"\.',
    "unexpected last unit of the BMP": 'Unexpected character "\uffff"\\.',
    "empty": r"Send one SELECT statement\.",
    "too long": r"The statement is too long\.",
    "no row limit": r"This agent has no row limit configured\.",
    "one statement": r"Send exactly one statement\.",
    "scope qualifier": r"Scope qualifiers are not allowed\.",
    "parameter": r"@\w+ is not a parameter of this query\.",
    "reserved": r".+ is not allowed: only a read-only SELECT over approved views can run\. Put a column with this name in \[brackets\]\.",
    "system procedure": r"System procedures and functions are not allowed\.",
    "with": r"WITH is allowed only at the start, for common table expressions; table hints are not allowed\.",
    "cte name": r"Name each common table expression: WITH name AS \(SELECT \.\.\.\)\.",
    "cte columns": r"List CTE columns as plain names\.",
    "cte form": r"Write each CTE as name AS \(SELECT \.\.\.\)\.",
    "parentheses": r"Parentheses are not balanced\.",
    "with then select": r"A WITH clause must be followed by one SELECT\.",
    "select only": r"Only a SELECT statement can run\.",
    "subquery": r"Send exactly one statement: a subquery must be in parentheses\.",
    "derived alias": r"Give each subquery in FROM an alias, for example \(SELECT \.\.\.\) AS t\.",
    "comma join": r"Join views with JOIN \.\.\. ON, not commas\.",
    "top": r"Use TOP \(n\) with n of at most .+\.",
    "top in e notation": r"Use TOP \(n\) with n of at most 1e\+21\.",
    "top on a set operator's part": r"Remove TOP: a query with UNION, EXCEPT or INTERSECT is limited to .+ rows as a "
    r"whole\. A TOP of its own goes in a subquery in FROM\.",
    "view after": r"Name an approved view after (FROM|JOIN)\.",
    "three-part name": r"Use schema\.view names only; database and server names are not allowed\.",
    "not approved view": r".+ is not an approved view for this agent\. Approved: .+\.",
    "no approved view": r".+ is not an approved view for this agent\. Approved: none\.",
    "alias after as": r"Name the alias after AS\.",
    "star": r"Name the columns you need; \* is not allowed\.",
    "function": r".+ is not an allowed function\.",
    "table alias": r".+ is not a table alias in this SELECT or one around it\. " + QUALIFY,
    "joined after on": r".+ is joined after this ON: an ON can use only the views joined before it\.",
    "not visible": r".+ is not visible here: a subquery in FROM cannot use the other views or subqueries of that FROM\.",
    "two aliases": r".+ names two views or subqueries in one FROM: give each its own alias\.",
    "cte twice": r"Give each common table expression its own name: .+ is used twice\.",
    "cte named like a view": r".+ is the name of the approved view .+: give the common table expression another name\.",
    "cte names itself": r"A common table expression can name itself only in its recursive part, after UNION ALL\.",
    "subquery placement": re.escape(sqlguard.SUBQUERY_PLACE),
    "column list": re.escape(sqlguard.COLUMN_LIST),
    "case left open": r"Close each CASE with END\.",
    "case word": r"(WHEN|THEN|ELSE) is allowed only inside a CASE expression\.",
    "end": r"END is allowed only to close a CASE expression\.",
    "from in a call": r"FROM is allowed only in a SELECT\.",
    "nested join": r"Write each JOIN with its own ON right after it\.",
    "parenthesized join": r"Write a subquery after (FROM|JOIN) as \(SELECT \.\.\.\) AS alias; parenthesized joins are not allowed\.",
    "on without join": r"Put ON right after the JOIN it belongs to\.",
    "qualified function": r"[^ .]+\.[^ ]+ is not an allowed function\.",
    "bracketed function": r"\S+ is not an allowed function\.",
    "column after": r"Name a column after .+\.",
    "alias.column": r"Qualify columns as alias\.column\.",
    "column of": r".+ is not an approved column of .+\.",
    "column": r".+ is not an approved column\.",
    "single source": r".+ is not an approved column of .+\. Use AS before a column alias\.",
    "qualified": r".+ must be qualified\. " + QUALIFY,
}
# The places the TypeScript refuses (its `fail(` calls, the helper and the tokenizer's pass-through among them): a new
# one is a refusal MESSAGES may not cover yet.
FAIL_CALLS: Final = 57


def _answers(node: str, asked: dict[str, object]) -> dict[str, list[str]]:
    with tempfile.TemporaryDirectory(prefix="omb-sql-") as home:
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps(asked, ensure_ascii=True), capture_output=True, text=True, timeout=600, check=False,
            env={"HOME": home, "PATH": str(Path(node).parent)}, cwd=DRIVER.parent,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, list[str]], json.loads(result.stdout))


@pytest.fixture(scope="module")
def judged() -> tuple[dict[str, object], dict[str, list[str]]]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    asked = request()
    return asked, _answers(node, asked)


def python_answer(text: str, policy: object) -> str:
    try:
        return cast(str, js_json_dumps(sqlguard.guard_sql_query(text, sqlguard.policy_from(policy))))
    except Exception as error:  # shown as the driver shows a throw, so a fault is a difference, not a crash
        return f"threw {type(error).__name__}: {error}"


def differences(asked: dict[str, object], theirs: list[str]) -> list[tuple[str, int, str, str]]:
    cases = cast(list[list[object]], asked["cases"])
    out: list[tuple[str, int, str, str]] = []
    for (text, policy), node_answer in zip(cases, theirs, strict=True):
        ours = python_answer(cast(str, text), POLICIES[cast(int, policy)])
        if ours != node_answer:
            out.append((cast(str, text), cast(int, policy), node_answer, ours))
    return out


def test_every_statement_is_accepted_or_refused_as_node_does(
    judged: tuple[dict[str, object], dict[str, list[str]]],
) -> None:
    asked, answers = judged
    theirs = answers["answers"]
    assert len(theirs) >= MIN_CASES, len(theirs)
    assert not [one for one in theirs if one.startswith("threw")], "Node threw"
    differ = differences(asked, theirs)
    shown = "\n".join(f"{text[:200]!r} under policy {policy}:\n  node {node[:300]}\n  port {ours[:300]}"
                      for text, policy, node, ours in differ[:SHOWN])  # fmt: skip
    assert not differ, f"{len(differ)} of {len(theirs)} differ:\n{shown}"


def test_the_corpus_reaches_every_refusal_and_every_shape(
    judged: tuple[dict[str, object], dict[str, list[str]]],
) -> None:
    asked, answers = judged
    results = [cast(dict[str, object], json.loads(one)) for one in answers["answers"]]
    reasons = Counter(str(one["reason"]) for one in results if one["ok"] is False)
    missing = [
        name for name, pattern in MESSAGES.items() if not any(re.fullmatch(pattern, reason) for reason in reasons)
    ]
    assert not missing, f"no case refused with: {missing}"
    assert GUARD_TS.read_text("utf-8").count("fail(") == FAIL_CALLS, "the guard refuses somewhere new: cover it"
    accepted = [one for one in results if one["ok"] is True]
    assert len(accepted) >= len(results) // 5, (len(accepted), len(results))
    sql = [cast(str, one["sql"]) for one in accepted]
    features = {
        "row filter": any(
            "(SELECT * FROM [dbo].[vw_DeliveryDaily] WHERE [TenantId] = @rf_tenant)" in text for text in sql
        ),
        "TOP added": any(re.search(r"^SELECT TOP \(\d+\) ", text) for text in sql),
        "TOP after DISTINCT": any(text.startswith("SELECT DISTINCT TOP (") for text in sql),
        "TOP kept": any(re.search(r"^SELECT TOP \d+ ", text) for text in sql),
        "TOP in e notation": any("TOP (1e+21)" in text for text in sql),
        "a CTE": any(text.startswith("WITH ") for text in sql),
        "a set operator": any(" UNION " in text for text in sql),
        "a join": any(" JOIN " in text for text in sql),
        "a derived table": any(") AS t" in text for text in sql),
        "a parameter": any(one["parameters"] and "from" in cast(list[str], one["parameters"]) for one in accepted),
        "a Unicode column": any(
            any(not column.isascii() for column in cast(list[str], one["columns"])) for one in accepted
        ),
        "a final sigma": any("\u03c2" in text for text in sql),
        "a recursive CTE": any(
            re.search(r"^WITH .* UNION ALL SELECT \w+\.\w+ \+ 1 FROM (\w+) AS \w+ WHERE", text) for text in sql
        ),
        "CTEs in order": any(re.search(r"^WITH \w+ AS \(.*\), \w+ AS \(SELECT .* FROM \w+", text) for text in sql),
        "an alias reused inside": any(re.search(r"AS \[(\w+)\] WHERE .*\(SELECT .* AS \[\1\]", text) for text in sql),
        "a correlated subquery": any(re.search(r"\(SELECT .* WHERE (\w+)\.\w+ = (\w+)\.\w+\)", text) for text in sql),
        "OVER (ORDER BY ...)": any("OVER (ORDER BY " in text for text in sql),
        "ORDER BY a select alias": any(re.search(r" AS (\w+) FROM .* ORDER BY \1( DESC| ASC)?$", text) for text in sql),
        "TOP (n) before a subquery": any(re.search(r"^SELECT TOP \(\d+\) \(SELECT ", text) for text in sql),
        "nvarchar(max)": any("nvarchar (max)" in text.lower() for text in sql),
        "a parenthesized UNION part": any(re.search(r" UNION (ALL )?\(SELECT ", text) for text in sql),
        "window words in OVER": any(" ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW" in text for text in sql),
        "a row-filter parameter bound as written, listed in lower case": any(
            "WHERE [TenantId] = @RF_Tenant) AS " in cast(str, one["sql"])
            and "rf_tenant" in cast(list[str], one["parameters"])
            for one in accepted
        ),
    }
    assert all(features.values()), [name for name, seen in features.items() if not seen]
    texts = [cast(str, case[0]) for case in cast(list[list[object]], asked["cases"])]
    assert any(len(text) <= 20_000 < js_len(text) for text in texts), "too long only in UTF-16"


def test_the_corpus_holds_every_statement_of_the_guards_own_tests(
    judged: tuple[dict[str, object], dict[str, list[str]]],
) -> None:
    asked, _ = judged
    texts = {cast(str, case[0]) for case in cast(list[list[object]], asked["cases"])}
    own = guard_test_statements()
    assert len(own) >= 110, "sql-guard.test.ts read as expected"
    assert (
        "SELECT p.patient_id AS conversation FROM dbo.ci_patients AS p ORDER BY p.patient_id END CONVERSATION @rf_dbo_ci_patients"
        in own
    )
    assert "SELECT TRIM('x' FROM p.gender) AS g FROM dbo.ci_patients AS p" in own, "the second commit's statements too"
    missing = [text for text in [*own, *SCOPES] if text not in texts]
    assert not missing, missing[:SHOWN]


def test_object_keys_are_nodes(judged: tuple[dict[str, object], dict[str, list[str]]]) -> None:
    asked, answers = judged
    names = cast(list[str], asked["names"])
    ours = [cast(str, js_json_dumps(sqlguard.sql_object_key(name))) for name in names]
    differ = [(name, node, mine) for name, node, mine in zip(names, answers["keys"], ours, strict=True) if node != mine]
    assert len(names) >= 3_000 and not differ, differ[:SHOWN]


def _set_in_ts(source: str, name: str) -> frozenset[str]:
    match = re.search(rf"const {name} = new Set\((?:`([^`]*)`\.split\(/\\s\+/u\)|\[(.*?)\])\)", source, re.S)
    assert match, name
    if match.group(1) is not None:
        return frozenset(match.group(1).split())
    return frozenset(re.findall(r'"([^"]*)"', match.group(2)))


def test_the_word_lists_are_the_typescripts() -> None:
    source = GUARD_TS.read_text("utf-8")
    for name in (
        "RESERVED",
        "ALLOWED_RESERVED",
        "EXTRA_FORBIDDEN",
        "FUNCTIONS",
        "DATEPART_FUNCTIONS",
        "DATEPARTS",
        "TYPES",
    ):
        assert getattr(sqlguard, name) == _set_in_ts(source, name), name
    for name in ("WINDOW_WORDS", "BEFORE_SUBQUERY", "OPERATORS"):
        assert getattr(sqlguard, name) == _set_in_ts(source, name), name
    assert "const KEYWORDS = new Set([...ALLOWED_RESERVED, ...WINDOW_WORDS]);" in source, "KEYWORDS"
    assert sqlguard.ALLOWED_RESERVED | sqlguard.WINDOW_WORDS == sqlguard.KEYWORDS
    for name in ("QUALIFY", "ONE_STATEMENT", "COLUMN_LIST"):
        assert f'const {name} = "{getattr(sqlguard, name)}";' in source, name
    assert f'"{sqlguard.SUBQUERY_PLACE}"' in source, "SUBQUERY_PLACE"
