# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""PDF renderer for a DocumentSpec: HTML from a Jinja template, laid out by WeasyPrint."""

import base64
from pathlib import Path

from jinja2 import Environment, FileSystemLoader
from markupsafe import Markup, escape
from PIL import Image
from weasyprint import HTML  # pyright: ignore[reportMissingTypeStubs]

from . import brand, charts, design, rtl
from .messages import Problem
from .specs import DocumentSpec, inline, local_file
from .themes import readable, tint

ENV = Environment(loader=FileSystemLoader(Path(__file__).parent), autoescape=True)


def render(spec: DocumentSpec, out: Path, base: Path) -> list[Problem]:
    """Write `out`; return the problems found (missing images and the like)."""
    problems: list[Problem] = []
    images: dict[str, str] = {}
    for block in spec.blocks:
        if block.type == "image":
            file = local_file(base, block.path)
            if file is None:
                problems.append(Problem("image.missing", {"path": block.path}))
            elif not png_or_jpeg(file):  # WeasyPrint would leave it out without a word
                problems.append(Problem("image.type", {"path": block.path}))
            else:
                images[block.path] = file.as_uri()
    doc_rtl, theme = spec.is_rtl(), spec.resolved()
    chart_images = {  # by block index
        i: "data:image/png;base64," + base64.b64encode(charts.png(b, theme, doc_rtl)).decode()
        for i, b in enumerate(spec.blocks)
        if b.type == "chart"
    }

    def attrs(text: str) -> Markup:
        return Markup(rtl.html_attrs(rtl.is_rtl(text, doc_rtl)))  # noqa: S704 - html_attrs builds a fixed attribute string

    html = ENV.get_template("pdf.html").render(
        spec=spec,
        theme=theme,
        c=design.roles(theme),
        design=design,
        words={key: pair[doc_rtl] for key, pair in spec.words().items()},
        images=images,
        chart_images=chart_images,
        doc_rtl=doc_rtl,
        has_arabic=rtl.has_arabic,  # a number keeps its order ("+6%") in an Arabic line
        attrs=attrs,
        rich=rich,
        css_string=css_string,
        tint=tint,
        brand=brand if theme.brand else None,  # the Clinicle letterhead and cover logo
        label_colour=readable(theme.accent, "#FFFFFF"),
        readable=readable,
    )
    HTML(string=html, base_url=str(base)).write_pdf(out)
    return problems


def png_or_jpeg(file: Path) -> bool:
    try:
        with Image.open(file) as image:
            image.verify()
            return image.format in {"PNG", "JPEG"}
    except (OSError, SyntaxError, ValueError):  # Pillow's ways of saying "not an image"
        return False


def rich(text: str) -> Markup:
    """Inline **bold** and *italic* as escaped HTML."""
    tags = {(True, False): "strong", (False, True): "em"}
    return Markup("").join(
        Markup(f"<{tags[b, i]}>{escape(span)}</{tags[b, i]}>") if (b or i) else escape(span)  # noqa: S704 - spans are escaped
        for span, b, i in inline(text)
    )


def css_string(text: str) -> Markup:
    """A quoted CSS string; anything but letters, digits and spaces is escaped.

    The space after each escape ends it and is consumed, so a real space that follows survives.
    """
    return Markup('"' + "".join(c if c.isalnum() or c == " " else f"\\{ord(c):06X} " for c in text) + '"')  # noqa: S704 - every character that is not a letter, digit or space is escaped
