"""core/jsregex.py gives a JavaScript pattern its JavaScript meaning in Python, and refuses what it does not cover."""

from __future__ import annotations

import pytest

from clinicle_app.core.jsregex import UnsupportedPattern, js_regex


def test_digits_words_and_boundaries_are_ascii_and_whitespace_is_javascripts() -> None:
    assert not js_regex(r"\d").search("\u0661")  # Arabic-Indic one: Python's \d would take it
    assert js_regex(r"^\s+$").search("\u00a0\u2028\ufeff")
    assert not js_regex(r"^\s$").search("\u0085")  # NEL is not JavaScript whitespace
    assert js_regex(r"\bcafe\b", "u").search("\u00e9cafe")  # \u00e9 is not an ASCII word character
    assert not js_regex(r"\bcafe\b", "u").search("xcafe")


def test_case_insensitive_letters_fold_as_node_folds_them() -> None:
    assert js_regex(r"^ssn$", "iu").search("\u017fSN")  # long s folds to s under i and u
    assert not js_regex(r"^ssn$", "i").search("\u017fSN")  # but not without u
    assert js_regex(r"^mrk$", "iu").search("MR\u212a")  # Kelvin sign
    assert js_regex("^\u00b5g$", "iu").search("\u03bcG")  # micro sign and Greek mu
    assert not js_regex(r"^id$", "iu").search("\u0130D")  # dotted capital I has no simple folding to i
    assert js_regex(r"\bs\b", "iu").search("x \u017f y")
    assert not js_regex(r"\bs\b", "iu").search("\u017fs")  # \u017f is a word character under i and u
    assert js_regex(r"^[A-Z]+$", "iu").search("ab\u017f\u212a")
    assert not js_regex(r"^[A-Z]+$", "u").search("ab")


def test_unicode_properties_are_nodes() -> None:
    assert js_regex(r"^\p{L}+$", "u").search("Zo\u00eb\u0623\u062d\u0645\u062f")
    assert js_regex(r"^\p{Lu}$", "u").search("\u00c9")
    assert js_regex(r"^\p{Script=Arabic}+$", "u").search("\u0627\u0644\u0645\u0631\u064a\u0636")
    assert not js_regex(r"^\p{Script=Arabic}$", "u").search("\u064b")  # a mark of the Inherited script


def test_the_end_anchor_is_the_end_of_the_text() -> None:
    assert not js_regex(r"^a$").search("a\n")  # Python's $ would also match before a final newline


@pytest.mark.parametrize(
    ("source", "flags"),
    [
        (r"[^\s\S]", "u"),
        (r"[^a]", "iu"),
        (r"\cA", ""),
        (r"(?<name>a)", ""),
        (r"a", "m"),
        ("\u03bb", "iu"),
        (r"\p{L}", ""),
    ],
)
def test_what_it_does_not_cover_is_refused(source: str, flags: str) -> None:
    with pytest.raises(UnsupportedPattern):
        js_regex(source, flags)
