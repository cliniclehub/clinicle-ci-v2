import json
from pathlib import Path

import docx
import openpyxl
import pytest

from clinicle_app.documents.specs import SPECS

from .conftest import LIMITS, render, texts

SAMPLES = Path(__file__).resolve().parent / "samples"
KINDS = ["document", "pdf", "workbook", "presentation"]


def test_invalid_spec_gives_readable_errors_and_no_file(job):
    done = render(job, "document", {"blocks": [{"type": "heading", "level": 7, "text": "x"}]})

    assert done.report["ok"] is False
    assert "title: Field required" in done.report["errors"]
    assert "blocks[0].level: Input should be less than or equal to 3" in done.report["errors"]
    assert not done.out.exists()


@pytest.mark.parametrize("kind", KINDS)
def test_the_samples_are_valid_specs(kind):
    for sample in SAMPLES.glob(f"{kind}-*.json"):
        SPECS[kind].model_validate(json.loads(sample.read_text(encoding="utf-8")))


@pytest.mark.parametrize("kind", ["document", "pdf"])
def test_text_with_a_control_character_is_a_readable_spec_error(job, kind):
    text = "Line one\u000bvertical tab \u0001"

    done = render(job, kind, {"title": "t", "blocks": [{"type": "paragraph", "text": text}]})

    assert done.report["ok"] is False
    assert done.report["errors"] == ["blocks[0].text: contains the control character U+000B; remove it"], done.report


def test_a_corrupt_template_is_a_json_error_with_the_traceback_on_stderr_only(job, tmp_path, capsys):
    (tmp_path / "broken.docx").write_bytes(b"not a zip file")

    done = render(job, "document", {"title": "t", "template": "broken.docx", "blocks": []})

    assert done.report["ok"] is False
    assert len(done.report["errors"]) == 1 and done.report["errors"][0].startswith("could not render: ")
    assert "Traceback" not in json.dumps(done.report)
    assert "Traceback" in capsys.readouterr().err


def check(job, name):
    return job("check", {"file": {"name": name, "mime": "x", "base64": ""}, "limits": LIMITS})


def test_check_writes_the_preview_and_report_of_a_file_made_by_code(job, tmp_path):
    (tmp_path / "input").mkdir()
    made = docx.Document()
    made.add_paragraph("Opening hours: 8 to 4.")
    made.save(tmp_path / "input" / "letter.docx")

    done = check(job, "letter.docx")

    assert done.report == {
        "ok": True,
        "kind": "document",
        "file": "letter.docx",
        "preview": "letter.preview.pdf",
        "pages": 1,
        "problems": [],
    }
    assert (done.out / "letter.preview.pdf").stat().st_size > 0


def test_check_reports_formula_errors_and_files_that_do_not_open(job, tmp_path):
    (tmp_path / "input").mkdir()
    made = openpyxl.Workbook()
    made.active["A1"] = "=1/0"  # pyright: ignore[reportOptionalSubscript]
    made.save(tmp_path / "input" / "sums.xlsx")
    sums = check(job, "sums.xlsx")
    (tmp_path / "input" / "sums.xlsx").unlink()
    (tmp_path / "input" / "deck.pptx").write_bytes(b"not a zip file")
    deck = check(job, "deck.pptx")

    assert (sums.report["ok"], sums.report["kind"]) == (False, "workbook")
    assert texts(sums.report) == ['"Sheet!A1": "=1/0" gives "#DIV/0!"']
    assert (sums.report["preview"], sums.report["pages"]) == ("sums.preview.pdf", 1)  # it opens, so it is shown
    assert (sums.out / "sums.preview.pdf").is_file()
    assert (deck.report["ok"], deck.report["kind"], deck.report["preview"]) == (False, "presentation", None)
    assert deck.report["problems"][0]["code"] == "check.open"


def test_a_render_reports_the_numbers_the_person_did_not_give_only_when_their_text_comes_with_it(job):
    spec = {"title": "Prices", "blocks": [{"type": "paragraph", "text": "Cleaning SAR 350. Call 0501234567."}]}

    checked = render(job, "pdf", spec, userText="a price list: cleaning costs 350")
    unchecked = render(job, "pdf", spec)

    assert checked.report["ok"] is False
    assert [p for p in checked.report["problems"] if p["code"] == "facts.unsupported"] == [
        {
            "code": "facts.unsupported",
            "text": 'these numbers are not in what the user gave: "0501234567"; remove them, or, if the user asked '
            "for examples, mark them as example figures",
        }
    ]
    assert all(p["code"] != "facts.unsupported" for p in unchecked.report["problems"])
