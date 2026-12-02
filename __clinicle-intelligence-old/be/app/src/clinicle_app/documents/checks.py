# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""Checks on a rendered file and its preview. Each problem is a code and its parameters (messages.py)."""

import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any, cast

import docx
import openpyxl
from pptx import Presentation
from pypdf import PdfReader

from .messages import Problem
from .rtl import has_arabic
from .specs import Common, DocumentSpec, WorkbookSpec

OPENERS = {
    ".docx": docx.Document,
    ".xlsx": openpyxl.load_workbook,
    ".pptx": Presentation,
    ".pdf": PdfReader,
}
ERRORS = {"#REF!", "#DIV/0!", "#NAME?", "#VALUE!", "#N/A", "#NUM!", "#NULL!"}


def run(spec: Common, file: Path, preview: Path | None, timeout: float) -> list[Problem]:
    """The problems found in `file` (rendered from `spec`) and its `preview` PDF."""
    problems = opens(file)
    if problems:
        return problems
    problems += empty(spec)
    # A template's own fonts replace the theme's, so only a themed file has a known Arabic font.
    # The preview's own text decides: speaker notes and sheet names never reach it.
    if preview and spec.template is None and has_arabic(text(preview)):
        font = spec.resolved().font_arabic
        if not embeds(preview, font):
            problems.append(Problem("check.arabic_font", {"font": font}))
    if file.suffix == ".xlsx":
        problems += formula_errors(file, timeout)
    return problems


def opens(file: Path) -> list[Problem]:
    try:
        OPENERS[file.suffix](str(file))
    except Exception as e:
        return [Problem("check.open", {"error": str(e)})]
    return []


def empty(spec: Common) -> list[Problem]:
    if isinstance(spec, DocumentSpec) and not spec.blocks:
        return [Problem("check.empty_document")]
    if isinstance(spec, WorkbookSpec):
        return [Problem("check.empty_sheet", {"sheet": s.name}) for s in spec.sheets if not s.rows]
    return []


def text(pdf: Path) -> str:
    return " ".join(page.extract_text() for page in PdfReader(pdf).pages)


def embeds(pdf: Path, font: str) -> bool:
    """True when a page of `pdf` uses `font` (LibreOffice writes IBMPlexSansArabic, WeasyPrint
    IBM-Plex-Sans-Arabic, both after a subset tag like ABCDEF+)."""
    wanted = font.replace(" ", "")
    return any(
        wanted in str(f["/BaseFont"]).replace("-", "")
        for page in PdfReader(pdf).pages
        for f in cast(dict[str, Any], page["/Resources"]).get("/Font", {}).values()
    )


def formula_errors(file: Path, timeout: float) -> list[Problem]:
    """Recalculate through LibreOffice; every formula that ends in an error value."""
    formulas = openpyxl.load_workbook(file)
    with tempfile.TemporaryDirectory() as tmp:
        try:
            values = openpyxl.load_workbook(libreoffice(file, "xlsx", Path(tmp), timeout), data_only=True)
        except (OSError, subprocess.SubprocessError) as e:
            return [Problem("check.recalculation", {"error": str(e)})]
    return [
        Problem(
            "check.formula", {"cell": f"{sheet.title}!{cell.coordinate}", "formula": str(cell.value), "result": value}
        )
        for sheet in formulas.worksheets
        for row in sheet.iter_rows()
        for cell in row
        if cell.data_type == "f" and (value := values[sheet.title][cell.coordinate].value) in ERRORS
    ]


def preview(file: Path, problems: list[Problem], timeout: float, outdir: Path | None = None) -> Path | None:
    """`<stem>.preview.pdf` in `outdir` (default: next to `file`), converted by LibreOffice; None
    if that fails."""
    with tempfile.TemporaryDirectory() as tmp:
        try:
            converted = libreoffice(file, "pdf", Path(tmp), timeout)
        except (OSError, subprocess.SubprocessError) as e:
            problems.append(Problem("check.preview_failed", {"error": str(e)}))
            return None
        result = (outdir or file.parent) / f"{file.stem}.preview.pdf"
        shutil.move(converted, result)
    return result


def item(path: str, name: str, value: str) -> str:
    return f'<item oor:path="{path}"><prop oor:name="{name}" oor:op="fuse"><value>{value}</value></prop></item>\n'


def write_profile(profile: Path) -> None:
    """A fresh LibreOffice profile for one run. Files from outside are untrusted, so macros are off (security level 3,
    execution disabled), linked files are never updated, and a link to a local file (`file:///…`) is never followed
    (S-7)."""
    scripting, misc = "/org.openoffice.Office.Common/Security/Scripting", "/org.openoffice.Office.Common/Misc"
    items = [
        item(scripting, "MacroSecurityLevel", "3"),
        item(scripting, "DisableMacrosExecution", "true"),
        item(scripting, "BlockUntrustedRefererLinks", "true"),
        item(misc, "UpdateLinkMode", "0"),
        item(misc, "LinkUpdateMode", "0"),
        item("/org.openoffice.Office.Writer/Content/Update", "Link", "2"),
        item("/org.openoffice.Office.Calc/Content/Update", "Link", "2"),
    ]
    (profile / "user").mkdir(parents=True, exist_ok=True)
    (profile / "user" / "registrymodifications.xcu").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<oor:items xmlns:oor="http://openoffice.org/2001/registry"'
        ' xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n'
        + "".join(items)
        + "</oor:items>\n",
        encoding="utf-8",
    )


def libreoffice(file: Path, fmt: str, outdir: Path, timeout: float) -> Path:
    """Convert `file` to `fmt` in `outdir` with headless LibreOffice (which recalculates)."""
    with tempfile.TemporaryDirectory() as profile:
        write_profile(Path(profile))
        command = [
            "/usr/bin/soffice",
            f"-env:UserInstallation={Path(profile).as_uri()}",
            "--headless",
            "--norestore",
            "--convert-to",
            fmt,
            "--outdir",
            str(outdir),
            str(file),
        ]
        subprocess.run(command, capture_output=True, timeout=timeout, check=True)
    converted = outdir / f"{file.stem}.{fmt}"
    if not converted.exists():
        raise subprocess.SubprocessError(f"LibreOffice wrote no {fmt.upper()}")
    return converted
