# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""Right-to-left helpers: script detection, and the RTL markup each format needs.

Direction is decided per paragraph from its letters, so a mostly-English paragraph in an Arabic
document stays left to right (and vice versa). Inside a paragraph, text is split into Arabic and
Latin/digit runs: only Arabic runs are marked RTL, so numbers and Latin words keep their order.
"""

from typing import Any

from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.text.paragraph import Paragraph
from openpyxl.styles import Alignment
from pptx.oxml.xmlchemy import OxmlElement as PptxElement

ARABIC_RANGES = [
    (0x0600, 0x06FF),
    (0x0750, 0x077F),
    (0x08A0, 0x08FF),
    (0xFB50, 0xFDFF),
    (0xFE70, 0xFEFF),
]


def is_arabic_letter(ch: str) -> bool:
    return ch.isalpha() and any(lo <= ord(ch) <= hi for lo, hi in ARABIC_RANGES)


def has_arabic(text: str) -> bool:
    return any(is_arabic_letter(ch) for ch in text)


def is_rtl(text: str, default: bool) -> bool:
    """True when most letters are Arabic; `default` when the text has no letters (or a tie)."""
    arabic = sum(is_arabic_letter(ch) for ch in text)
    other = sum(ch.isalpha() for ch in text) - arabic
    return default if arabic == other else arabic > other


def script_runs(text: str, default: bool) -> list[tuple[str, bool]]:
    """Split text into (chunk, rtl) where Arabic letters meet Latin letters or digits.

    Digits go with Latin (an RTL run would show "3%" as "%3"). Spaces and punctuation stay with the
    chunk they follow (leading ones with the first chunk); a chunk of only those takes `default`.
    """
    runs: list[tuple[str, bool | None]] = []
    for ch in text:
        script = is_arabic_letter(ch) if ch.isalpha() else False if ch in "0123456789" else None
        if runs and (script is None or runs[-1][1] in (None, script)):
            chunk, current = runs[-1]
            runs[-1] = (chunk + ch, current if script is None else script)
        else:
            runs.append((ch, script))
    return [(chunk, default if rtl is None else rtl) for chunk, rtl in runs]


# --- docx -------------------------------------------------------------------------------------

DOCX_ALIGN = {
    "start": "left",
    "center": "center",
    "end": "right",
}  # left/right are logical in bidi paragraphs


def docx_paragraph(paragraph: Paragraph, rtl: bool, align: str = "start") -> None:
    """Paragraph direction (`w:bidi`) and alignment; "start" is right in an RTL paragraph."""
    ppr = paragraph._p.get_or_add_pPr()  # pyright: ignore[reportPrivateUsage]
    if rtl:
        child(ppr, "w:bidi", PPR)
    if align != "start":
        child(ppr, "w:jc", PPR).set(qn("w:val"), DOCX_ALIGN[align])


def docx_run(run: Any, rtl: bool) -> None:
    """Mark an Arabic run RTL. Bold/italic also need their complex-script twins (`w:bCs`, `w:iCs`):
    Arabic, and digits next to it, are complex script."""
    for tag, on in (("w:bCs", run.bold), ("w:iCs", run.italic), ("w:rtl", rtl)):
        if on:
            child(run._r.get_or_add_rPr(), tag, RPR)


def docx_fonts(rpr: Any, latin: str, arabic: str, size_pt: float, rtl: bool, bold: bool = False) -> None:
    """Latin and complex-script (`w:cs`) fonts, sizes, languages and bold on a style's `w:rPr`."""
    fonts = rpr.get_or_add_rFonts()
    for attr in [a for a in fonts.attrib if a.lower().endswith("theme")]:  # w:asciiTheme ... w:cstheme win otherwise
        del fonts.attrib[attr]
    for attr, name in (
        ("w:ascii", latin),
        ("w:hAnsi", latin),
        ("w:eastAsia", latin),
        ("w:cs", arabic),
    ):
        fonts.set(qn(attr), name)
    for tag in ("w:sz", "w:szCs"):
        child(rpr, tag, RPR).set(qn("w:val"), str(round(size_pt * 2)))
    lang = child(rpr, "w:lang", RPR)
    lang.set(qn("w:val"), "ar-SA" if rtl else "en-US")
    lang.set(qn("w:bidi"), "ar-SA")
    if bold:
        child(rpr, "w:b", RPR)
        child(rpr, "w:bCs", RPR)


def docx_table(table: Any, rtl: bool) -> None:
    """`w:bidiVisual`: the first column is on the right."""
    if rtl:
        child(table._tbl.tblPr, "w:bidiVisual", TBLPR)


def docx_section(section: Any, rtl: bool) -> None:
    if rtl:
        child(section._sectPr, "w:bidi", SECTPR)


def child(parent: Any, tag: str, order: tuple[str, ...]) -> Any:
    """`parent`'s child `tag`, added in its schema position (`order`) when missing."""
    found = parent.find(qn(tag))
    if found is None:
        found = OxmlElement(tag)
        parent.insert_element_before(found, *order[order.index(tag) + 1 :])
    return found


# Schema order of the children of w:pPr, w:rPr, w:tblPr, w:tcPr and w:sectPr (ECMA-376).
PPR = (
    "w:pStyle",
    "w:keepNext",
    "w:keepLines",
    "w:pageBreakBefore",
    "w:framePr",
    "w:widowControl",
    "w:numPr",
    "w:suppressLineNumbers",
    "w:pBdr",
    "w:shd",
    "w:tabs",
    "w:suppressAutoHyphens",
    "w:kinsoku",
    "w:wordWrap",
    "w:overflowPunct",
    "w:topLinePunct",
    "w:autoSpaceDE",
    "w:autoSpaceDN",
    "w:bidi",
    "w:adjustRightInd",
    "w:snapToGrid",
    "w:spacing",
    "w:ind",
    "w:contextualSpacing",
    "w:mirrorIndents",
    "w:suppressOverlap",
    "w:jc",
    "w:textDirection",
    "w:textAlignment",
    "w:textboxTightWrap",
    "w:outlineLvl",
    "w:divId",
    "w:cnfStyle",
    "w:rPr",
    "w:sectPr",
    "w:pPrChange",
)
RPR = (
    "w:rStyle",
    "w:rFonts",
    "w:b",
    "w:bCs",
    "w:i",
    "w:iCs",
    "w:caps",
    "w:smallCaps",
    "w:strike",
    "w:dstrike",
    "w:outline",
    "w:shadow",
    "w:emboss",
    "w:imprint",
    "w:noProof",
    "w:snapToGrid",
    "w:vanish",
    "w:webHidden",
    "w:color",
    "w:spacing",
    "w:w",
    "w:kern",
    "w:position",
    "w:sz",
    "w:szCs",
    "w:highlight",
    "w:u",
    "w:effect",
    "w:bdr",
    "w:shd",
    "w:fitText",
    "w:vertAlign",
    "w:rtl",
    "w:cs",
    "w:em",
    "w:lang",
    "w:eastAsianLayout",
    "w:specVanish",
    "w:oMath",
)
TBLPR = (
    "w:tblStyle",
    "w:tblpPr",
    "w:tblOverlap",
    "w:bidiVisual",
    "w:tblStyleRowBandSize",
    "w:tblStyleColBandSize",
    "w:tblW",
    "w:jc",
    "w:tblCellSpacing",
    "w:tblInd",
    "w:tblBorders",
    "w:shd",
    "w:tblLayout",
    "w:tblCellMar",
    "w:tblLook",
    "w:tblCaption",
    "w:tblDescription",
    "w:tblPrChange",
)
TCPR = (
    "w:cnfStyle",
    "w:tcW",
    "w:gridSpan",
    "w:hMerge",
    "w:vMerge",
    "w:tcBorders",
    "w:shd",
    "w:noWrap",
    "w:tcMar",
    "w:textDirection",
    "w:tcFitText",
    "w:vAlign",
    "w:hideMark",
    "w:headers",
    "w:cellIns",
    "w:cellDel",
    "w:cellMerge",
    "w:tcPrChange",
)
SECTPR = (
    "w:headerReference",
    "w:footerReference",
    "w:footnotePr",
    "w:endnotePr",
    "w:type",
    "w:pgSz",
    "w:pgMar",
    "w:paperSrc",
    "w:pgBorders",
    "w:lnNumType",
    "w:pgNumType",
    "w:cols",
    "w:formProt",
    "w:vAlign",
    "w:noEndnote",
    "w:titlePg",
    "w:textDirection",
    "w:bidi",
    "w:rtlGutter",
    "w:docGrid",
    "w:printerSettings",
    "w:sectPrChange",
)


# --- pdf (HTML) -------------------------------------------------------------------------------


def html_attrs(rtl: bool) -> str:
    """`dir` and `lang` for an HTML element; WeasyPrint shapes and orders the text from these."""
    return 'dir="rtl" lang="ar"' if rtl else 'dir="ltr" lang="en"'


# --- pptx -------------------------------------------------------------------------------------


def pptx_paragraph(paragraph: Any, rtl: bool) -> None:
    """`a:pPr rtl="1" algn="r"` in an RTL deck; left alignment otherwise."""
    ppr = paragraph._p.get_or_add_pPr()  # pyright: ignore[reportPrivateUsage]
    ppr.set("algn", "r" if rtl else "l")
    if rtl:
        ppr.set("rtl", "1")


def pptx_run(run: Any, rtl: bool) -> None:
    run._r.get_or_add_rPr().set("lang", "ar-SA" if rtl else "en-US")


def pptx_fonts(run: Any, latin: str, arabic: str) -> None:
    """Latin (`a:latin`) and complex-script (`a:cs`) typefaces; Arabic is complex script."""
    rpr = run._r.get_or_add_rPr()
    rpr.get_or_add_latin().set("typeface", latin)
    cs = rpr.find(qn("a:cs"))
    if cs is None:
        cs = PptxElement("a:cs")
        rpr.find(qn("a:latin")).addnext(cs)
    cs.set("typeface", arabic)


# --- xlsx -------------------------------------------------------------------------------------


def xlsx_sheet(sheet: Any, rtl: bool) -> None:
    """Column A on the right, as Arabic readers expect."""
    sheet.sheet_view.rightToLeft = rtl


def xlsx_text_alignment(rtl: bool) -> Alignment:
    return Alignment(horizontal="right" if rtl else "left", vertical="center")
