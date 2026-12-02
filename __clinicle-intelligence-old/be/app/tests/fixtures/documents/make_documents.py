"""Writes the Docling reading tests' documents into this folder from ../pdf: python make_documents.py

Needs pypdfium2, Pillow, python-docx, openpyxl and python-pptx (the `docling` and `documents` extras). The scan and the
photo are pictures of ../pdf's Arabic pages, so only OCR can read them.
"""

import importlib
import random
from pathlib import Path
from typing import Any

import docx
import openpyxl
import pptx
from PIL import Image, ImageFilter
from pptx.util import Inches

HERE = Path(__file__).resolve().parent
PDFS = HERE.parent / "pdf"

EN = [
    "Clinicle Medical Centre - Pharmacy Handbook",
    "Insulin pens are stored in the pharmacy refrigerator between 2 and 8 degrees Celsius.",
    "Expired pens go into the purple sharps bin, not the general waste.",
]
AR = [
    "دليل الصيدلية في مركز كلينيكل الطبي",
    "تحفظ أقلام الأنسولين في ثلاجة الصيدلية بين درجتين وثماني درجات مئوية.",
    "توضع الأقلام المنتهية في حاوية الأدوات الحادة البنفسجية وليس في النفايات العامة.",
]
TABLE = [
    ["Branch", "الفرع", "Phone", "Hours"],
    ["Riyadh", "الرياض", "0114567890", "8:00-22:00"],
    ["Jeddah", "جدة", "0126543210", "9:00-23:00"],
    ["Dammam", "الدمام", "0138765432", "7:30-21:30"],
]


def render(name: str, scale: float) -> list[Image.Image]:
    pdfium: Any = importlib.import_module("pypdfium2")
    pdf = pdfium.PdfDocument(str(PDFS / f"{name}.pdf"))
    return [pdf[index].render(scale=scale).to_pil().convert("RGB") for index in range(len(pdf))]


def scans() -> None:
    pages = render("ar_table_chrome", 200 / 72)
    pages[0].save(HERE / "scan_ar_table.pdf", "PDF", resolution=200, save_all=True, append_images=pages[1:])
    random.seed(7)
    page = render("ar_policy_weasy", 150 / 72)[0]
    page = page.rotate(2.5, expand=True, fillcolor=(235, 232, 225), resample=Image.Resampling.BICUBIC)
    page = Image.eval(page, lambda value: int(value * 0.9 + 20)).filter(ImageFilter.GaussianBlur(0.8))
    page = Image.blend(page, Image.effect_noise(page.size, 18).convert("RGB"), 0.08)
    page.save(HERE / "photo_ar.jpg", quality=70)


def office() -> None:
    document = docx.Document()
    document.add_heading(EN[0], 1)
    for line in EN[1:] + AR:
        document.add_paragraph(line)
    table = document.add_table(rows=len(TABLE), cols=4)
    for row_index, row in enumerate(TABLE):
        for column, cell in enumerate(row):
            table.cell(row_index, column).text = cell
    document.save(str(HERE / "word_mixed.docx"))

    book = openpyxl.Workbook()
    sheet = book.active
    assert sheet is not None
    sheet.title = "Branches"
    for row in TABLE:
        sheet.append(row)
    notes = book.create_sheet("Notes")
    for line in EN[1:] + AR[1:]:
        notes.append([line])
    book.save(HERE / "sheet_mixed.xlsx")

    deck: Any = pptx.Presentation()
    for lines in (EN, AR):
        slide = deck.slides.add_slide(deck.slide_layouts[1])
        slide.shapes.title.text = lines[0]
        slide.placeholders[1].text = "\n".join(lines[1:])
    slide = deck.slides.add_slide(deck.slide_layouts[5])
    slide.shapes.title.text = "Branches"
    shape = slide.shapes.add_table(len(TABLE), 4, Inches(0.5), Inches(1.5), Inches(9), Inches(2))
    for row_index, row in enumerate(TABLE):
        for column, cell in enumerate(row):
            shape.table.cell(row_index, column).text = cell
    deck.save(str(HERE / "slides_mixed.pptx"))


def html() -> None:
    rows = "".join(
        "<tr>" + "".join(f"<{tag}>{cell}</{tag}>" for cell in row) + "</tr>"
        for tag, row in (("th" if index == 0 else "td", row) for index, row in enumerate(TABLE))
    )
    page = (
        "<!doctype html><html><head><meta charset='utf-8'><title>Handbook</title><style>p{color:#333}</style>"
        f"<script>var tracking='not text';</script></head><body><nav>Home | About</nav><h1>{EN[0]}</h1>"
        + "".join(f"<p>{line}</p>" for line in EN[1:])
        + f"<div dir='rtl'><h2>{AR[0]}</h2>"
        + "".join(f"<p>{line}</p>" for line in AR[1:])
        + f"</div><table>{rows}</table></body></html>"
    )
    (HERE / "page_mixed.html").write_text(page, "utf-8")


if __name__ == "__main__":
    scans()
    office()
    html()
