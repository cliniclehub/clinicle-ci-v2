import json
import re
import shutil
import unicodedata
from pathlib import Path

import docx
import openpyxl
import pytest
from pptx import Presentation
from pypdf import PdfReader

from clinicle_app.documents.themes import THEMES

from .conftest import render

SAMPLES = Path(__file__).resolve().parent / "samples"
OPENERS = {
    "document": docx.Document,
    "pdf": PdfReader,
    "workbook": openpyxl.load_workbook,
    "presentation": Presentation,
}


def render_sample(job, tmp_path, name, theme):
    shutil.copytree(SAMPLES, tmp_path, dirs_exist_ok=True)  # the images the specs name
    spec = json.loads((SAMPLES / name).read_text(encoding="utf-8"))
    spec["theme"] = theme
    done = render(job, name.split("-")[0], spec)
    assert "errors" not in done.report, done.report
    return done.out, done.report


@pytest.mark.parametrize("theme", THEMES)
@pytest.mark.parametrize("name", [p.name for p in sorted(SAMPLES.glob("*.json"))])
def test_every_sample_renders_in_every_theme(job, tmp_path, name, theme):
    out, report = render_sample(job, tmp_path, name, theme)

    kind = name.split("-")[0]
    assert report["ok"], report["problems"]
    assert report["kind"] == kind
    OPENERS[kind](out / report["file"])
    preview = out / report["preview"]
    assert preview.exists()
    assert report["pages"] == len(PdfReader(preview).pages) > 0


def embedded_fonts(reader):
    return {str(font["/BaseFont"]) for page in reader.pages for font in page["/Resources"].get("/Font", {}).values()}


def most_forms_of_one_letter(reader, font_name):
    """The most glyphs one embedded font draws for a single Arabic letter (by its ToUnicode map).

    Shaped text uses an initial, medial, final or isolated glyph for a letter, each a different
    glyph mapped back to that letter; unshaped text draws one glyph per letter.
    """
    most = 0
    for page in reader.pages:
        for font in page["/Resources"].get("/Font", {}).values():
            font = font.get_object()
            if font_name not in str(font["/BaseFont"]).replace("-", "") or "/ToUnicode" not in font:
                continue
            cmap = font["/ToUnicode"].get_object().get_data().decode("latin-1")
            glyphs = {}
            for block in re.findall(r"beginbfchar(.*?)endbfchar", cmap, re.DOTALL):
                for code, target in re.findall(r"<(\w+)>\s*<(\w+)>", block):
                    letter = unicodedata.normalize("NFKC", bytes.fromhex(target).decode("utf-16-be"))
                    if len(letter) == 1 and "\u0621" <= letter <= "\u064a":
                        glyphs.setdefault(letter, set()).add(code)
            most = max([most, *map(len, glyphs.values())])
    return most


@pytest.mark.parametrize("theme", THEMES)
@pytest.mark.parametrize("kind", ["document", "pdf"])
def test_arabic_preview_embeds_arabic_font_and_keeps_words(job, tmp_path, kind, theme):
    out, report = render_sample(job, tmp_path, f"{kind}-ar.json", theme)

    reader = PdfReader(out / report["preview"])
    arabic_font = THEMES[theme].font_arabic.replace(" ", "")
    # LibreOffice writes IBMPlexSansArabic, WeasyPrint IBM-Plex-Sans-Arabic.
    fonts = {font.replace("-", "") for font in embedded_fonts(reader)}
    assert any(arabic_font in font for font in fonts), fonts
    assert most_forms_of_one_letter(reader, arabic_font) >= 2  # letters joined, so shaped
    text = unicodedata.normalize("NFKC", "".join(page.extract_text() for page in reader.pages))
    title = json.loads((SAMPLES / f"{kind}-ar.json").read_text(encoding="utf-8"))["title"]
    for word in title.split():
        assert word in text
