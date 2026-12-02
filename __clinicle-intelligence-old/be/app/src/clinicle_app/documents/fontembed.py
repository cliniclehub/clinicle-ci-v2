# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""Embed a deck's fonts in the .pptx, so PowerPoint shows them on a PC that does not have them.

PowerPoint keeps embedded fonts as Embedded OpenType (EOT) data in `/ppt/fonts/fontN.fntdata`
(content type application/x-fontdata), listed in presentation.xml's `<p:embeddedFontLst>`. Each
font is cut down to the characters the deck uses (fontTools subset, all layout features kept for
Arabic shaping) and wrapped in an uncompressed, unencrypted EOT 2.1 header."""

import io
import logging
import struct
import subprocess
from collections import defaultdict
from functools import cache

from fontTools import subset  # pyright: ignore[reportMissingTypeStubs]
from fontTools.ttLib import TTFont  # pyright: ignore[reportMissingTypeStubs]
from lxml import etree
from pptx.opc.constants import RELATIONSHIP_TYPE as RT
from pptx.opc.package import Part
from pptx.opc.packuri import PackURI
from pptx.oxml.ns import qn
from pptx.presentation import Presentation as PresentationType

CONTENT_TYPE = "application/x-fontdata"
logging.getLogger("fontTools.subset").setLevel(logging.ERROR)  # "meta NOT subset" notes
# children of p:presentation that come after embeddedFontLst (schema order)
AFTER = ("custShowLst", "photoAlbum", "custDataLst", "kinsoku", "defaultTextStyle", "modifyVerifier", "extLst")


@cache
def font_files() -> dict[tuple[str, str], str]:
    """(family, style) -> file, for each family name with the style name fontconfig gives it."""
    out = subprocess.run(
        ["/usr/bin/fc-list", "--format", "%{family}\t%{style}\t%{file}\n"],
        capture_output=True,
        text=True,
        check=False,
    ).stdout
    files: dict[tuple[str, str], str] = {}
    for line in out.splitlines():
        families, styles, file = line.split("\t")
        if not file.endswith((".ttf", ".otf")):
            continue
        # the lists pair up by position: "Montserrat,Montserrat SemiBold" / "SemiBold,Regular"
        for family, style in zip(families.split(","), styles.split(","), strict=False):
            files.setdefault((family.strip(), style.strip()), file)
    return files


def face_file(typeface: str, bold: bool) -> str | None:
    files = font_files()
    styles = ("Bold",) if bold else ("Regular", "Normal", "Book")
    return next((files[(typeface, s)] for s in styles if (typeface, s) in files), None)


def used_text(prs: PresentationType) -> dict[tuple[str, bool], set[str]]:
    """(typeface, bold) -> the characters drawn with it, from every run of every slide."""
    used: dict[tuple[str, bool], set[str]] = defaultdict(set)
    for slide in prs.slides:
        for run in slide._element.iter(qn("a:r")):  # pyright: ignore[reportPrivateUsage]
            rpr = run.find(qn("a:rPr"))
            text = "".join(t.text or "" for t in run.iter(qn("a:t")))
            if rpr is None or not text:
                continue
            bold = rpr.get("b") in ("1", "true")
            for tag in ("a:latin", "a:cs"):
                face = rpr.find(qn(tag))
                if face is not None and face.get("typeface"):
                    used[(face.get("typeface"), bold)] |= set(text)  # pyright: ignore[reportArgumentType]
    return used


def eot(ttf: bytes) -> bytes:
    """An uncompressed, unencrypted EOT (version 0x00020001) around `ttf`."""
    font = TTFont(io.BytesIO(ttf))
    os2, name = font["OS/2"], font["name"]

    def text(name_id: int) -> bytes:
        value = name.getDebugName(name_id) or ""  # pyright: ignore[reportAttributeAccessIssue]
        return value.encode("utf-16-le")

    panose = os2.panose  # pyright: ignore[reportAttributeAccessIssue]
    head = struct.pack(
        "<4L10sBBLHH4L2LL4LH",
        0,  # EOTSize, filled in below
        len(ttf),
        0x00020001,
        0,  # Flags: no subsetting info, no compression, no XOR
        bytes(
            [
                panose.bFamilyType,
                panose.bSerifStyle,
                panose.bWeight,
                panose.bProportion,
                panose.bContrast,
                panose.bStrokeVariation,
                panose.bArmStyle,
                panose.bLetterForm,
                panose.bMidline,
                panose.bXHeight,
            ]
        ),
        1,  # Charset: DEFAULT_CHARSET
        1 if os2.fsSelection & 1 else 0,  # pyright: ignore[reportAttributeAccessIssue]
        os2.usWeightClass,  # pyright: ignore[reportAttributeAccessIssue]
        os2.fsType,  # pyright: ignore[reportAttributeAccessIssue]
        0x504C,  # MagicNumber
        os2.ulUnicodeRange1,  # pyright: ignore[reportAttributeAccessIssue]
        os2.ulUnicodeRange2,  # pyright: ignore[reportAttributeAccessIssue]
        os2.ulUnicodeRange3,  # pyright: ignore[reportAttributeAccessIssue]
        os2.ulUnicodeRange4,  # pyright: ignore[reportAttributeAccessIssue]
        getattr(os2, "ulCodePageRange1", 0),
        getattr(os2, "ulCodePageRange2", 0),
        font["head"].checkSumAdjustment,  # pyright: ignore[reportAttributeAccessIssue]
        0,
        0,
        0,
        0,  # Reserved1-4
        0,  # Padding1
    )
    names = b""
    for i, name_id in enumerate((1, 2, 5, 4)):  # family, style, version, full name
        value = text(name_id)
        names += (struct.pack("<H", 0) if i else b"") + struct.pack("<H", len(value)) + value
    names += struct.pack("<HH", 0, 0)  # Padding5, RootStringSize (no root string)
    data = head + names + ttf
    return struct.pack("<L", len(data)) + data[4:]


def subset_ttf(file: str, chars: set[str]) -> bytes:
    options = subset.Options()
    options.layout_features = ["*"]  # Arabic joining forms, ligatures, kerning
    options.name_IDs = ["*"]  # pyright: ignore[reportAttributeAccessIssue]
    options.name_languages = ["*"]  # pyright: ignore[reportAttributeAccessIssue]
    options.notdef_outline = True
    options.recalc_bounds = True
    font = subset.load_font(file, options)
    sub = subset.Subsetter(options)
    sub.populate(unicodes={ord(c) for c in chars | {" "}})
    sub.subset(font)
    out = io.BytesIO()
    font.save(out)
    return out.getvalue()


def embed(prs: PresentationType) -> list[str]:
    """Embed every font the slides use; return the typefaces that could not be embedded."""
    pres_part = prs.part
    faces: dict[str, dict[str, str]] = defaultdict(dict)  # typeface -> {"regular"|"bold": rId}
    skipped: list[str] = []
    for n, ((typeface, bold), chars) in enumerate(sorted(used_text(prs).items()), 1):
        file = face_file(typeface, bold) or (face_file(typeface, False) if bold else None)
        if file is None or TTFont(file, lazy=True)["OS/2"].fsType & 0x0002:  # restricted licence  # pyright: ignore[reportAttributeAccessIssue]
            skipped.append(typeface)
            continue
        blob = eot(subset_ttf(file, chars))
        part = Part(PackURI(f"/ppt/fonts/font{n}.fntdata"), CONTENT_TYPE, pres_part.package, blob)
        faces[typeface]["bold" if bold else "regular"] = pres_part.relate_to(part, RT.FONT)
    if faces:
        root = pres_part._element  # pyright: ignore[reportPrivateUsage]
        root.set("embedTrueTypeFonts", "1")
        root.set("saveSubsetFonts", "1")  # the fonts hold only the deck's characters
        lst = etree.Element(qn("p:embeddedFontLst"))
        for typeface, ids in faces.items():
            entry = etree.SubElement(lst, qn("p:embeddedFont"))
            etree.SubElement(entry, qn("p:font")).set("typeface", typeface)
            for kind in ("regular", "bold"):  # schema order: regular, bold, italic, boldItalic
                if kind in ids:
                    etree.SubElement(entry, qn(f"p:{kind}")).set(qn("r:id"), ids[kind])
        after = next((root.find(qn(f"p:{t}")) for t in AFTER if root.find(qn(f"p:{t}")) is not None), None)
        if after is not None:
            after.addprevious(lst)
        else:
            root.append(lst)
    return sorted(set(skipped))


def fntdata_ttf(blob: bytes) -> bytes:
    """The TrueType data inside an uncompressed EOT (for tests)."""
    size, font_size = struct.unpack_from("<LL", blob)
    return blob[size - font_size :]
