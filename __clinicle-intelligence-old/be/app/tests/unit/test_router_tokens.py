"""The router's subject stems, as router.ts's tokens.ts gives them (the cross-language test holds the rest)."""

from __future__ import annotations

from clinicle_app.chiefrouter.tokens import routing_terms, stem


def test_words_shorter_than_three_are_dropped_before_stemming_not_after() -> None:
    # tokens.ts: terms.filter((term) => term.length >= 3).map(stem): a five-letter -ing word is kept as two letters.
    assert stem("going") == "go" and stem("doing") == "do"
    assert routing_terms("who is going") == ["go"]
    assert routing_terms("What is everyone doing today?") == ["everyone", "do", "today"]
    assert routing_terms("being using a thing to bring") == ["be", "us", "th", "br"]
    assert routing_terms("go do it up") == [], "a word shorter than three is never a subject"
    assert routing_terms("doing done doings dosed") == ["do", "done", "doing", "dos"], "kept once, in the order met"
    assert routing_terms("Doing what we're DOING") == ["do"]
