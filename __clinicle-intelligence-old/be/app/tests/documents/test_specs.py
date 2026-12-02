import pytest
from pydantic import ValidationError

from clinicle_app.documents.specs import WorkbookSpec, inline


def test_spaced_asterisks_are_literal_not_italic():
    text = "Total 5 * 3 * 2 equals thirty."

    assert inline(text) == [(text, False, False)]


def test_bold_and_italic_markup_still_split():
    assert inline("a **b** and *c*") == [
        ("a ", False, False),
        ("b", True, False),
        (" and ", False, False),
        ("c", False, True),
    ]


def test_duplicate_sheet_names_are_a_spec_error():
    columns = [{"header": "A", "type": "number"}]
    sheets = [{"name": "Data", "columns": columns, "rows": [[1]]}]
    sheets.append({"name": "data", "columns": columns, "rows": [[2]]})

    with pytest.raises(ValidationError, match="sheet names must be unique: data"):
        WorkbookSpec.model_validate({"title": "T", "sheets": sheets})
