"""Convert a local Data Room document to Markdown using prefetched Docling models."""

from __future__ import annotations

import argparse
import io
import json
import sys
from contextlib import redirect_stdout
from importlib import import_module
from pathlib import Path
from typing import Any

MAX_FILE = 50 * 1024 * 1024
MAX_PAGES = 200
MAX_TEXT = 2 * 1024 * 1024
FORMATS = ("pdf", "pptx", "png", "jpeg", "tiff", "bmp", "webp")


def extract(data: bytes, suffix: str, artifacts: Path) -> list[str]:
    accelerator: Any = import_module("docling.datamodel.accelerator_options")
    models: Any = import_module("docling.datamodel.base_models")
    pipeline: Any = import_module("docling.datamodel.pipeline_options")
    converters: Any = import_module("docling.document_converter")
    formats = models.InputFormat
    options = pipeline.PdfPipelineOptions(
        artifacts_path=artifacts,
        do_ocr=True,
        do_table_structure=True,
        enable_remote_services=False,
        allow_external_plugins=False,
        accelerator_options=accelerator.AcceleratorOptions(device=accelerator.AcceleratorDevice.CPU),
        ocr_options=(
            pipeline.OcrMacOptions(lang=["en-US", "ar-SA"], force_full_page_ocr=True)
            if sys.platform == "darwin"
            else pipeline.TesseractCliOcrOptions(lang=["eng", "ara"], force_full_page_ocr=True)
        ),
    )
    converter = converters.DocumentConverter(
        allowed_formats=[formats.PDF, formats.IMAGE, formats.PPTX],
        format_options={
            formats.PDF: converters.PdfFormatOption(pipeline_options=options),
            formats.IMAGE: converters.ImageFormatOption(pipeline_options=options),
        },
    )
    result = converter.convert(
        models.DocumentStream(name=f"document.{suffix}", stream=io.BytesIO(data)),
        max_file_size=MAX_FILE,
        max_num_pages=MAX_PAGES,
    )
    document = result.document
    if suffix == "pptx":
        return [document.export_to_markdown(image_placeholder="").strip()]
    count = len(result.pages) or len(document.pages)
    return [document.export_to_markdown(page_no=page, image_placeholder="").strip() for page in range(1, count + 1)]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("suffix", choices=FORMATS)
    parser.add_argument("artifacts", type=Path)
    args = parser.parse_args()
    if not args.artifacts.is_absolute() or not args.artifacts.is_dir():
        return 2
    data = sys.stdin.buffer.read(MAX_FILE + 1)
    if len(data) > MAX_FILE:
        return 3
    try:
        with redirect_stdout(sys.stderr):
            pages = extract(data, args.suffix, args.artifacts)
    except Exception:
        return 2
    if len(pages) > MAX_PAGES or sum(len(page) for page in pages) > MAX_TEXT:
        return 3
    sys.stdout.write(json.dumps(pages, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
