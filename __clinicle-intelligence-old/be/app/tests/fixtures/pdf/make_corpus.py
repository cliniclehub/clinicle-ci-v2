"""Writes the PDF reading corpus (corpus.json and the *.pdf beside it) that tests/crosslang/test_kb_pdf_parity.py
reads. Run by hand on macOS, from be/app, with the app's virtualenv:

    DYLD_FALLBACK_LIBRARY_PATH=/opt/homebrew/lib .venv/bin/python tests/fixtures/pdf/make_corpus.py

Producers: Chromium's headless shell (Skia PDF, as Chrome's "Save as PDF"; set CHROME to its binary), WeasyPrint
(cairo/HarfBuzz, logical-order Arabic), macOS cupsfilter (Quartz cgtexttopdf) and a hand-written PDF shaped like
be/ai/server/testing/pdf-fixture.ts. corpus.json holds each document's ground truth, page by page, and questions taken
from it. The damaged, hostile and image-only PDFs the test builds itself.
"""

from __future__ import annotations

import html
import io
import json
import os
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).parent
CHROME = os.environ.get("CHROME", "chrome-headless-shell")

EN_PAGES = [
    [
        "Hand hygiene is required before and after every patient contact on the surgical ward.",
        "Alcohol rub with at least 70 percent ethanol is placed beside each bed and refilled every Monday.",
        "Staff with chapped skin may ask occupational health for a fragrance-free emollient.",
        "Gloves never replace washing; they are removed and discarded between two patients.",
        "The infection control nurse audits compliance on a random weekday each month.",
    ],
    [
        "Sterile instruments are packed in the central sterilisation unit on the basement level.",
        "Each tray carries a barcode label recording the autoclave cycle number and the operator initials.",
        "An instrument dropped on the floor of theatre is sent back for reprocessing, never wiped.",
        "Biological indicators are incubated for 24 hours before the weekly load is released.",
        "A failed indicator triggers a recall of every tray from that autoclave since the last pass.",
    ],
    [
        "Insulin pens are stored in the pharmacy refrigerator between 2 and 8 degrees Celsius.",
        "Once opened, a pen stays at room temperature for no longer than 28 days and is dated by hand.",
        "Temperature excursions are logged on the yellow chart taped to the refrigerator door.",
        "The pharmacist on call decides whether stock exposed to warmth may still be dispensed.",
        "Expired pens go into the purple sharps bin, not the general waste.",
    ],
    [
        "Night shift starts at seven in the evening and ends at seven the next morning.",
        "Handover takes place at the bedside using the SBAR format for every patient.",
        "A nurse may not work more than three consecutive night shifts without a rest day.",
        "Agency staff receive a badge from security that expires at the end of their shift.",
        "Breaks are covered by the floating nurse assigned on the roster.",
    ],
    [
        "Penicillin allergy must be recorded in the electronic record before any antibiotic is prescribed.",
        "A red wristband marks every patient with a documented severe allergy.",
        "Anaphylaxis kits are checked on Fridays by the ward sister and the seal number is written down.",
        "Adrenaline auto-injectors older than their printed date are returned to pharmacy.",
        "Suspected reactions are reported through the incident system within one working day.",
    ],
]
EN_HEADER = "Clinicle Medical Centre - Infection Control Policy 2026"

AR_PAGES = [
    [
        "خلال شهر رمضان تعمل جميع الفروع من الساعة 8 مساء حتى الساعة 2 صباحا، وتغلق يوم الجمعة.",
        "يجب على الممرضة غسل اليدين بالماء والصابون قبل كل زيارة للمريض.",
        "يتم تعقيم الأدوات الجراحية في وحدة التعقيم المركزية كل صباح.",
        "يحتفظ قسم الصيدلية بمخزون الأنسولين في ثلاجة مخصصة بدرجة حرارة بين 2 و 8 درجات.",
    ],
    [
        "تبدأ مناوبة التمريض الليلية في الساعة السابعة مساء وتنتهي في السابعة صباحا.",
        "يمنع إدخال الطعام إلى غرفة العمليات تحت أي ظرف.",
        "يجب تسجيل حساسية المريض من البنسلين في الملف الطبي الإلكتروني.",
        "يستقبل فرع الرياض (Allure Riyadh) المراجعين من الأحد إلى الخميس.",
    ],
    [
        "تجرى مراجعة سياسة مكافحة العدوى مرة كل سنة بإشراف مدير الجودة.",
        "رقم الطوارئ الداخلي هو 5555 ويعمل على مدار الساعة.",
        "يحصل الموظف الجديد على تدريب الإنعاش القلبي خلال أول 30 يوما من التعيين.",
        "تحفظ عينات الدم في المختبر لمدة 72 ساعة قبل التخلص منها.",
    ],
]
AR_HEADER = "مركز كلينيكل الطبي - دليل السياسات والإجراءات"

MIXED_PAGES = [
    [
        "Clinic hours for the Jeddah branch are listed below in Arabic and English.",
        "يستقبل فرع جدة المراجعين من الساعة 9 صباحا حتى الساعة 10 مساء.",
        "The dental clinic consultation fee is 250 SAR including the first x-ray.",
        "تبلغ رسوم الاستشارة في عيادة الأسنان 250 ريالا شاملة الأشعة الأولى.",
        "للحجز اتصل على الرقم 920012345 أو راسلنا عبر booking@clinicle.example",
    ],
    [
        "Patients parking closes at midnight; the barrier code changes every Sunday.",
        "يغلق موقف السيارات الخاص بالمرضى عند منتصف الليل ويتغير رمز البوابة كل أحد.",
        "Antibiotics are dispensed only against a prescription from a licensed doctor.",
        "يتم صرف المضادات الحيوية بوصفة طبية فقط من طبيب مرخص.",
    ],
]

EN_TABLE = [
    ["Department", "Extension", "Opening hours", "Manager"],
    ["Radiology", "4410", "07:00-22:00", "Dr. Hana Saleh"],
    ["Physiotherapy", "4532", "08:00-16:00", "Omar Khalil"],
    ["Dermatology", "4671", "09:00-17:00", "Dr. Lina Farouk"],
    ["Paediatrics", "4789", "24 hours", "Dr. Sami Odeh"],
    ["Ophthalmology", "4815", "08:30-15:30", "Dr. Rania Aziz"],
]
CSV_GRID = [
    ["Code", "Item", "Dose", "Unit", "Stock"],
    ["AMX500", "Amoxicillin capsules", "500", "mg", "1200"],
    ["PCM1G", "Paracetamol tablets", "1000", "mg", "3400"],
    ["IBU400", "Ibuprofen tablets", "400", "mg", "860"],
    ["OMP20", "Omeprazole capsules", "20", "mg", "975"],
    ["MTF850", "Metformin tablets", "850", "mg", "2150"],
]
AR_TABLE = [
    ["الفرع", "الهاتف", "ساعات العمل", "المدير"],
    ["الرياض", "0114567890", "8:00-22:00", "سارة العتيبي"],
    ["جدة", "0126543210", "9:00-23:00", "خالد الحربي"],
    ["الدمام", "0138765432", "7:30-21:30", "منى القحطاني"],
]


def _doc(name: str, producer: str, kind: str, pages: list[list[str]], questions: bool = True) -> dict[str, object]:
    asked = (
        [{"q": sentence, "page": index + 1} for index, page in enumerate(pages) for sentence in page[1:3]]
        if questions
        else []
    )
    return {
        "name": name,
        "producer": producer,
        "kind": kind,
        "pages": ["\n".join(page) for page in pages],
        "questions": asked,
    }


def _page_html(lines: list[str], header: str | None, number: int, total: int, rtl: bool) -> str:
    body = "".join(f"<p>{html.escape(line)}</p>" for line in lines)
    head = f"<div class=h>{html.escape(header)}</div>" if header else ""
    foot = f"<div class=f>Page {number} of {total}</div>" if header else ""
    return f"<section{' dir=rtl' if rtl else ''}>{head}{body}{foot}</section>"


def _table_html(rows: list[list[str]], rtl: bool) -> str:
    head = "".join(f"<th>{html.escape(cell)}</th>" for cell in rows[0])
    body = "".join("<tr>" + "".join(f"<td>{html.escape(cell)}</td>" for cell in row) + "</tr>" for row in rows[1:])
    return f"<section{' dir=rtl' if rtl else ''}><table><tr>{head}</tr>{body}</table></section>"


def _html(sections: list[str], font: str, running: str | None = None) -> str:
    margin = ""
    if running:
        margin = (
            f'@top-center {{ content: "{running}"; font-family: {font}; font-size: 9pt }}'
            '@bottom-center { content: "Page " counter(page) " of " counter(pages); font-size: 9pt }'
        )
    return (
        "<!doctype html><html><head><meta charset=utf-8><style>"
        f"@page {{ size: A4; margin: 20mm; {margin} }}"
        f"body {{ font-family: {font}; font-size: 12pt }} section {{ break-after: page }}"
        ".h, .f { font-size: 9pt; color: #555 } table { border-collapse: collapse }"
        "td, th { border: 1px solid #999; padding: 4px }"
        "</style></head><body>" + "".join(sections) + "</body></html>"
    )


def _chrome(markup: str, out: Path) -> None:
    with tempfile.TemporaryDirectory() as folder:
        page = Path(folder) / "page.html"
        page.write_text(markup, "utf-8")
        subprocess.run(
            [CHROME, "--headless", "--no-sandbox", "--disable-gpu", "--no-pdf-header-footer",
             f"--print-to-pdf={out}", page.as_uri()],
            check=True, capture_output=True, timeout=120,
        )  # fmt: skip


def _weasy(markup: str, out: Path) -> None:
    from weasyprint import HTML  # pyright: ignore[reportMissingTypeStubs]

    HTML(string=markup).write_pdf(out)


def _cups(text: str, out: Path) -> None:
    with tempfile.TemporaryDirectory() as folder:
        source = Path(folder) / "page.txt"
        source.write_text(text, "utf-8")
        out.write_bytes(
            subprocess.run(
                ["/usr/sbin/cupsfilter", "-m", "application/pdf", str(source)],
                check=True,
                capture_output=True,
                timeout=120,
            ).stdout
        )


def _hand_written(pages: list[str]) -> bytes:
    """pdf-fixture.ts's pdfOf: Helvetica, one Tj per line, no ToUnicode."""
    font = 3 + len(pages) * 2
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        f"<< /Type /Pages /Kids [{' '.join(f'{3 + i * 2} 0 R' for i in range(len(pages)))}] /Count {len(pages)} >>",
    ]
    for index, text in enumerate(pages):
        content = "BT /F1 10 Tf 12 TL 20 760 Td " + " ".join(f"({line}) Tj T*" for line in text.split("\n")) + " ET"
        objects += [
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {4 + index * 2} 0 R "
            f"/Resources << /Font << /F1 {font} 0 R >> >> >>",
            f"<< /Length {len(content)} >>\nstream\n{content}\nendstream",
        ]
    objects.append("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    out = "%PDF-1.4\n"
    offsets = []
    for index, body in enumerate(objects):
        offsets.append(len(out))
        out += f"{index + 1} 0 obj\n{body}\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n" + "".join(f"{at:010d} 00000 n \n" for at in offsets)
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF"
    return out.encode("latin-1")


def _scanned(lines: list[str], out: Path) -> None:
    image = Image.new("L", (1240, 600), 255)
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Times New Roman.ttf", 28)
    for index, line in enumerate(lines):
        draw.text((40, 40 + index * 44), line, fill=0, font=font)
    buffer = io.BytesIO()
    image.save(buffer, "PDF", resolution=150)
    out.write_bytes(buffer.getvalue())


def main() -> None:
    docs: list[dict[str, object]] = []

    def framed(pages: list[list[str]], header: str) -> list[list[str]]:
        return [[header, *page, f"Page {i + 1} of {len(pages)}"] for i, page in enumerate(pages)]

    def sections(pages: list[list[str]], header: str | None, rtl: bool) -> list[str]:
        return [_page_html(page, header, i + 1, len(pages), rtl) for i, page in enumerate(pages)]

    _chrome(_html(sections(EN_PAGES, EN_HEADER, False), "Helvetica"), HERE / "en_policy_chrome.pdf")
    docs.append(_doc("en_policy_chrome", "chromium", "english", framed(EN_PAGES, EN_HEADER)))
    _weasy(_html(sections(EN_PAGES, None, False), "Times New Roman", EN_HEADER), HERE / "en_policy_weasy.pdf")
    docs.append(_doc("en_policy_weasy", "weasyprint", "english", framed(EN_PAGES, EN_HEADER)))
    _cups(
        "\f".join("\n\n".join([EN_HEADER, *page, f"Page {i + 1} of 5"]) for i, page in enumerate(EN_PAGES)),
        HERE / "en_policy_cups.pdf",
    )
    docs.append(_doc("en_policy_cups", "cupsfilter", "english", framed(EN_PAGES, EN_HEADER)))
    hand = [[line.replace("(", "").replace(")", "") for line in page] for page in framed(EN_PAGES[:3], EN_HEADER)]
    (HERE / "en_policy_hand.pdf").write_bytes(_hand_written(["\n".join(page) for page in hand]))
    docs.append(_doc("en_policy_hand", "hand-written", "english", hand))

    table_lines = [[" ".join(row) for row in EN_TABLE]]
    _chrome(_html([_table_html(EN_TABLE, False)], "Helvetica"), HERE / "en_table_chrome.pdf")
    docs.append(_doc("en_table_chrome", "chromium", "table", table_lines, questions=False))
    _weasy(_html([_table_html(EN_TABLE, False)], "Times New Roman"), HERE / "en_table_weasy.pdf")
    docs.append(_doc("en_table_weasy", "weasyprint", "table", table_lines, questions=False))
    _cups("\n".join(",".join(row) for row in CSV_GRID), HERE / "csv_grid_cups.pdf")
    docs.append(_doc("csv_grid_cups", "cupsfilter", "table", [[",".join(row) for row in CSV_GRID]], questions=False))
    _chrome(_html([_table_html(AR_TABLE, True)], "'Geeza Pro'"), HERE / "ar_table_chrome.pdf")
    docs.append(
        _doc("ar_table_chrome", "chromium", "arabic-table", [[" ".join(row) for row in AR_TABLE]], questions=False)
    )

    for font, tag in (("'Geeza Pro'", "geeza"), ("'Times New Roman'", "times")):
        _chrome(_html(sections(AR_PAGES, AR_HEADER, True), font), HERE / f"ar_policy_chrome_{tag}.pdf")
        docs.append(_doc(f"ar_policy_chrome_{tag}", "chromium", "arabic", framed(AR_PAGES, AR_HEADER)))
    _weasy(_html(sections(AR_PAGES, AR_HEADER, True), "'Geeza Pro'"), HERE / "ar_policy_weasy.pdf")
    docs.append(_doc("ar_policy_weasy", "weasyprint", "arabic", framed(AR_PAGES, AR_HEADER)))

    mixed = ["<section>" + "".join(
        f"<p dir={'rtl' if any('؀' <= c <= 'ۿ' for c in line) else 'ltr'}>{html.escape(line)}</p>"
        for line in page) + "</section>" for page in MIXED_PAGES]  # fmt: skip
    _chrome(_html(mixed, "'Geeza Pro'"), HERE / "mixed_chrome.pdf")
    docs.append(_doc("mixed_chrome", "chromium", "mixed", MIXED_PAGES))
    _weasy(_html(mixed, "'Geeza Pro'"), HERE / "mixed_weasy.pdf")
    docs.append(_doc("mixed_weasy", "weasyprint", "mixed", MIXED_PAGES))

    _scanned(EN_PAGES[0], HERE / "scanned_image.pdf")
    docs.append(_doc("scanned_image", "pillow", "scanned", [EN_PAGES[0]], questions=False))

    (HERE / "corpus.json").write_text(json.dumps(docs, ensure_ascii=False, indent=1) + "\n", "utf-8")


if __name__ == "__main__":
    main()
