"""core/jscollate.py opens ICU's collator only for exactly the server's ICU version and a locale ICU has, refuses a
handshake with no probes, and frees what it opened but does not use. Its agreement with Node's localeCompare is
tests/crosslang/test_collation_parity.py's."""

from __future__ import annotations

from collections.abc import Iterator

import pytest

from clinicle_app.core import jscollate, nodetables

PROBES = [("a_x", "a-x", -1), ("a", "a\u0000", 0), ("å", "z", -1)]


@pytest.fixture(autouse=True)
def icu() -> Iterator[None]:
    opened = jscollate.open_collation(nodetables.ICU, "en-US")
    if opened is None:
        pytest.skip(f"no ICU {nodetables.ICU} library here")
    opened.close()
    yield
    jscollate.use(None)


@pytest.mark.parametrize("version", ["79.2", "79.0", "79", "79.1.1", "78.1", "x"])
def test_only_the_exact_icu_version_is_opened(version: str) -> None:
    assert jscollate.open_collation(version, "en-US") is None
    assert jscollate.calibrate(version, "en-US", PROBES) == (False, f"no ICU {version} collator for en-US here")
    assert jscollate.active() is None


def test_a_locale_icu_has_no_data_for_is_not_opened() -> None:
    assert jscollate.open_collation(nodetables.ICU, "zz-ZZ") is None
    assert not jscollate.calibrate(nodetables.ICU, "zz-ZZ", PROBES)[0]
    swedish = jscollate.open_collation(nodetables.ICU, "sv-SE")
    assert swedish is not None and swedish.compare("å", "z") == 1
    swedish.close()


def test_a_handshake_with_no_probes_proves_nothing() -> None:
    assert jscollate.calibrate(nodetables.ICU, "en-US", []) == (False, "the server sent no probes")
    assert jscollate.active() is None
    assert jscollate.calibrate(nodetables.ICU, "en-US", PROBES)[0]
    assert jscollate.locale_compare("a_x", "a-x") == -1


def test_a_collation_the_probes_refuse_is_freed_and_an_earlier_one_dropped(monkeypatch: pytest.MonkeyPatch) -> None:
    assert jscollate.calibrate(nodetables.ICU, "en-US", PROBES)[0]
    opened: list[jscollate.Collation] = []
    real = jscollate.open_collation

    def keep(version: str, locale: str) -> jscollate.Collation | None:
        found = real(version, locale)
        if found is not None:
            opened.append(found)
        return found

    monkeypatch.setattr(jscollate, "open_collation", keep)
    matched, said = jscollate.calibrate(nodetables.ICU, "en-US", [("å", "z", 1)])
    assert not matched and "orders the probes otherwise" in said
    assert jscollate.active() is None
    with pytest.raises(jscollate.CollationUnavailable):
        opened[0].compare("a", "b")
    opened[0].close()
