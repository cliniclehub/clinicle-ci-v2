import openpyxl
import pytest
from pydantic import ValidationError

from clinicle_app.documents import workbook
from clinicle_app.documents.specs import WorkbookSpec


def test_numeric_text_in_number_columns_is_written_as_numbers(tmp_path):
    """The chat model's tool calls can arrive with every value as text: "5000" in a currency
    column must still add up in the totals row and the chart."""
    spec = WorkbookSpec.model_validate(
        {
            "title": "Budget",
            "sheets": [
                {
                    "name": "Budget",
                    "columns": [
                        {"header": "Year"},
                        {"header": "Items", "type": "number"},
                        {"header": "Planned", "type": "currency"},
                        {"header": "Used", "type": "percent"},
                    ],
                    "rows": [["2027", "12", "4800.5", "0.94"], ["2028", "x", "nan", "=C2"]],
                    "totals_row": True,
                }
            ],
        }
    )
    path = tmp_path / "book.xlsx"
    workbook.render(spec, path, tmp_path)

    sheet = openpyxl.load_workbook(path).active
    assert [c.value for c in sheet[2]] == ["2027", 12, 4800.5, 0.94]  # pyright: ignore[reportOptionalSubscript]
    assert [c.value for c in sheet[3]] == ["2028", "x", "nan", "=C2"]  # pyright: ignore[reportOptionalSubscript]


def book(rows, **sheet):
    return WorkbookSpec.model_validate(
        {
            "title": "B",
            "sheets": [
                {
                    "name": "S",
                    "columns": [{"header": "Item"}, {"header": "Amount", "type": "currency"}],
                    "rows": rows,
                    **sheet,
                }
            ],
        }
    )


def test_null_none_and_blank_text_are_empty_cells(tmp_path):
    path = tmp_path / "book.xlsx"
    workbook.render(book([["null", "None"], ["", " NULL "], ["x", "3"]]), path, tmp_path)

    sheet = openpyxl.load_workbook(path).active
    assert [c.value for c in sheet[2]] == [None, None]  # pyright: ignore[reportOptionalSubscript]
    assert [c.value for c in sheet[3]] == [None, None]  # pyright: ignore[reportOptionalSubscript]
    assert [c.value for c in sheet[4]] == ["x", 3]  # pyright: ignore[reportOptionalSubscript]


def test_row_styles_make_total_rows_bold_with_a_top_border_and_section_rows_bold(tmp_path):
    path = tmp_path / "book.xlsx"
    rows = [["Revenue", None], ["Visits", 10], ["Total", "=B3"]]
    workbook.render(book(rows, row_styles={"0": "section", "2": "total"}), path, tmp_path)

    sheet = openpyxl.load_workbook(path).active
    assert sheet["A2"].font.bold  # pyright: ignore[reportOptionalSubscript]
    assert not sheet["A3"].font.bold  # pyright: ignore[reportOptionalSubscript]
    assert all(c.font.bold and c.border.top.style == "medium" for c in sheet[4])  # pyright: ignore[reportOptionalSubscript]


def test_a_row_style_past_the_last_row_or_not_a_number_is_refused():
    for bad in ({"5": "total"}, {"x": "total"}, {"0": "bold"}):
        with pytest.raises(ValidationError):
            book([["a", 1]], row_styles=bad)


def test_none_is_kept_as_text_in_a_text_column(tmp_path):
    """A "None" is a real answer in a text column (no allergies); only a number or date column treats it as empty."""
    path = tmp_path / "book.xlsx"
    workbook.render(book([["None", "None"], ["Penicillin", "3"]]), path, tmp_path)

    sheet = openpyxl.load_workbook(path).active
    assert [c.value for c in sheet[2]] == ["None", None]  # pyright: ignore[reportOptionalSubscript]
    assert [c.value for c in sheet[3]] == ["Penicillin", 3]  # pyright: ignore[reportOptionalSubscript]
