"""`check_children.py`: starts each Knowledge Base reader's child the way the app does, from the `clinicle_app` on
PYTHONPATH (the compiled tree in the image build), and fails unless each answered as only a running child can.

Run it on a copy of the compiled tree: the children run with `python -I`, which writes bytecode beside the launchers.
"""

from __future__ import annotations

import asyncio
import io

from pypdf import PdfWriter

from clinicle_app.knowledgebase import docling_read, pdf_text

# Without the docling extra the child says "unsupported", with it "too-many-pages" (an HTML file is one page): the
# parent says neither for HTML.
DOCLING_ANSWERS = ("unsupported", "too-many-pages")


def empty_page_pdf() -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(10, 10)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


async def failures() -> list[str]:
    found: list[str] = []
    pdf = await pdf_text.read_pdf_pages(empty_page_pdf(), timeout_s=60)
    if pdf.texts != [""]:
        found.append(f"pdf_text_process: {pdf}")
    document = await docling_read.read_document("html", b"<p>check</p>", 0, timeout_s=60, models="")
    if document.refused not in DOCLING_ANSWERS:
        found.append(f"docling_process: {document}")
    return found


def main() -> None:
    found = asyncio.run(failures())
    if found:
        raise SystemExit("a Knowledge Base reader's child did not start:\n" + "\n".join(found))
    print("the Knowledge Base readers' children start")


if __name__ == "__main__":
    main()
