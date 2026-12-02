"""One document's sections, read by Docling in a process of its own (docling_read.py starts it): the file on stdin, then
one JSON record a line on stdout: `{"pages": n}` once the pages are counted, each section as soon as it is read
(`{"page", "text", "ocr", "label"?}`), and last `{"done": true}`; `{"refused": ...}` ends it at any point. Exit 0.

A watcher thread kills the process once its peak resident memory passes the cap, and ends it with TIME_UP_EXIT once its
time is up, which grows with the pages once they are counted: the sections already written stand, so a slow read keeps
its finished pages. Docling is imported here alone, offline: its models come from the folder named on the command line,
sockets are refused from the start, and programs are refused once the models are loaded.

Arguments: the kind, the most pages accepted, the memory cap in bytes, the seconds before the pages are counted, the
seconds added per page, the most text characters (UTF-16 code units, as the Node reader counts them), the models
folder ("" when there is none: PDFs and images are then "unsupported").
"""

from __future__ import annotations

import importlib
import importlib.util
import io
import json
import os
import resource
import signal
import sys
import threading
import time
import zipfile
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Any, Final

from .docling_read import TIME_UP_EXIT

# ru_maxrss is in bytes on macOS and in KiB on Linux (getrusage(2) of each).
_MAXRSS_UNIT: Final = 1 if sys.platform == "darwin" else 1024
_SOCKET_EVENTS: Final = ("socket.",)
_PROGRAM_EVENTS: Final = ("subprocess.", "os.system", "os.exec", "os.posix_spawn", "os.fork", "os.spawn")
_ZIP_ENTRIES_MAX: Final = 10_000
_ZIP_BYTES_MAX: Final = 512 * 1024 * 1024
_IMAGE_PIXELS_MAX: Final = 64_000_000
_THREADS: Final = 4
_TEXT_LAYER_CHARS: Final = 16
_OCR_LANGUAGES: Final = ["ar", "en"]
_FILE_NAMES: Final = {
    "pdf": "document.pdf",
    "docx": "document.docx",
    "xlsx": "document.xlsx",
    "pptx": "document.pptx",
    "html": "document.html",
}
_IMAGE_NAMES: Final = {"PNG": "image.png", "JPEG": "image.jpg", "TIFF": "image.tiff"}


def optional(module: str) -> Any:
    """A module of the `docling` extra, which the app's type checking runs without."""
    return importlib.import_module(module)


class Refused(Exception):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass(frozen=True)
class Limits:
    max_pages: float
    text_chars_max: int


class _Clock:
    """The watcher's deadline, pushed back once the pages are counted."""

    def __init__(self, deadline: float) -> None:
        self.deadline = deadline


class _Guard:
    """The audit hook: sockets refused always, programs once `close_programs` ran."""

    def __init__(self) -> None:
        self.programs_closed = False

    def __call__(self, event: str, _: tuple[object, ...]) -> None:
        if event.startswith(_SOCKET_EVENTS) or (self.programs_closed and event.startswith(_PROGRAM_EVENTS)):
            raise PermissionError(f"{event} is not allowed while reading a document")


def _watch(memory_bytes: int, clock: _Clock) -> None:
    while True:
        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * _MAXRSS_UNIT
        if peak > memory_bytes:
            os.kill(os.getpid(), signal.SIGKILL)
        if time.monotonic() > clock.deadline:
            os._exit(TIME_UP_EXIT)
        time.sleep(0.05)


def utf16_length(text: str) -> int:
    return len(text) + sum(1 for char in text if ord(char) > 0xFFFF)


def checked_zip(data: bytes) -> zipfile.ZipFile:
    """An Office file's zip, refused as "unreadable" when it is none or would expand past the caps."""
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except (zipfile.BadZipFile, ValueError, OSError) as error:
        raise Refused("unreadable") from error
    entries = archive.infolist()
    if len(entries) > _ZIP_ENTRIES_MAX or sum(entry.file_size for entry in entries) > _ZIP_BYTES_MAX:
        raise Refused("unreadable")
    return archive


def _parts(archive: zipfile.ZipFile, folder: str) -> int:
    return sum(
        1
        for name in archive.namelist()
        if name.startswith(folder) and name.count("/") == folder.count("/") and name.endswith(".xml")
    )


def pdf_text_layers(data: bytes) -> list[bool]:
    """Whether each page of the PDF has a text layer worth reading as it is; refused "unreadable" when pdfium cannot
    open it."""
    pdfium = optional("pypdfium2")
    try:
        document = pdfium.PdfDocument(data)
    except pdfium.PdfiumError as error:
        raise Refused("unreadable") from error
    layers: list[bool] = []
    for index in range(len(document)):
        text = document[index].get_textpage().get_text_range()
        layers.append(len(text.strip()) >= _TEXT_LAYER_CHARS)
    return layers


def image_frames(data: bytes) -> tuple[str, int]:
    """The image's file name for Docling and its frame count; refused "unreadable" for anything but PNG, JPEG or TIFF,
    or a frame past _IMAGE_PIXELS_MAX pixels."""
    from PIL import Image

    Image.MAX_IMAGE_PIXELS = _IMAGE_PIXELS_MAX
    try:
        with Image.open(io.BytesIO(data)) as image:
            name = _IMAGE_NAMES.get(image.format or "")
            frames = int(getattr(image, "n_frames", 1))
            for frame in range(frames):
                image.seek(frame)
                if image.width * image.height > _IMAGE_PIXELS_MAX:
                    raise Refused("unreadable")
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        raise Refused("unreadable") from error
    if name is None:
        raise Refused("unreadable")
    return name, frames


def page_count(kind: str, data: bytes) -> int:
    """The pages a read will give, counted before Docling is loaded: PDF pages, image frames, sheets, slides, else 1."""
    if kind == "pdf":
        return len(pdf_text_layers(data))
    if kind == "image":
        return image_frames(data)[1]
    if kind == "xlsx":
        archive = checked_zip(data)
        return _parts(archive, "xl/worksheets/") + _parts(archive, "xl/chartsheets/")
    if kind == "pptx":
        return _parts(checked_zip(data), "ppt/slides/")
    if kind == "docx":
        checked_zip(data)
    return 1


class Converters:
    """Docling's converters, each built on first use: OCR costs seconds of model loading that a text PDF never pays."""

    def __init__(self, models: str, guard: _Guard) -> None:
        self.models = models
        self.guard = guard
        self._built: dict[str, Any] = {}

    def _pdf_options(self, ocr: bool) -> Any:
        accelerator = optional("docling.datamodel.accelerator_options")
        pipeline = optional("docling.datamodel.pipeline_options")
        options = pipeline.PdfPipelineOptions(
            artifacts_path=self.models,
            accelerator_options=accelerator.AcceleratorOptions(device="cpu", num_threads=_THREADS),
            do_ocr=ocr,
            enable_remote_services=False,
        )
        if ocr:
            options.ocr_options = pipeline.EasyOcrOptions(
                lang=_OCR_LANGUAGES,
                model_storage_directory=os.path.join(self.models, "EasyOcr"),
                download_enabled=False,
            )
        return options

    def get(self, which: str) -> Any:
        built = self._built.get(which)
        if built is None:
            self.guard.programs_closed = False
            built = self._build(which)
            self.guard.programs_closed = True
            self._built[which] = built
        return built

    def _build(self, which: str) -> Any:
        formats = optional("docling.datamodel.base_models").InputFormat
        converters = optional("docling.document_converter")
        if which in ("pdf-text", "pdf-ocr"):
            option = converters.PdfFormatOption(pipeline_options=self._pdf_options(which == "pdf-ocr"))
            converter = converters.DocumentConverter(
                allowed_formats=[formats.PDF], format_options={formats.PDF: option}
            )
            converter.initialize_pipeline(formats.PDF)
            return converter
        if which == "image":
            option = converters.ImageFormatOption(pipeline_options=self._pdf_options(True))
            converter = converters.DocumentConverter(
                allowed_formats=[formats.IMAGE], format_options={formats.IMAGE: option}
            )
            converter.initialize_pipeline(formats.IMAGE)
            return converter
        if which == "html":
            backend = optional("docling.datamodel.backend_options").HTMLBackendOptions(
                enable_remote_fetch=False, enable_local_fetch=False, fetch_images=False
            )
            option = converters.HTMLFormatOption(backend_options=backend)
            return converters.DocumentConverter(allowed_formats=[formats.HTML], format_options={formats.HTML: option})
        office = {"docx": formats.DOCX, "xlsx": formats.XLSX, "pptx": formats.PPTX}[which]
        return converters.DocumentConverter(allowed_formats=[office])


def _markdown(document: Any, page: int | None = None) -> str:
    layer = optional("docling_core.types.doc.common.content_layer").ContentLayer
    layers = {layer.BODY, layer.FURNITURE}
    plain = {"included_content_layers": layers, "escape_underscores": False, "image_placeholder": ""}
    return str(document.export_to_markdown(page_no=page, **plain))


def _converted(converter: Any, name: str, data: bytes, page: int | None = None) -> Any:
    models = optional("docling.datamodel.base_models")
    stream = models.DocumentStream(name=name, stream=io.BytesIO(data))
    try:
        if page is None:
            result = converter.convert(stream, raises_on_error=False)
        else:
            result = converter.convert(stream, raises_on_error=False, page_range=(page, page))
    except Exception as error:  # whatever a hostile file makes Docling raise
        raise Refused("unreadable") from error
    if result.status not in (models.ConversionStatus.SUCCESS, models.ConversionStatus.PARTIAL_SUCCESS):
        raise Refused("unreadable")
    return result.document


def _sheet_names(document: Any) -> dict[int, str]:
    names: dict[int, str] = {}
    for group in document.groups:
        if str(getattr(group.label, "value", group.label)) != "sheet":
            continue
        for child in group.children:
            for provenance in getattr(child.resolve(document), "prov", []):
                names.setdefault(int(provenance.page_no), str(group.name))
    return names


@dataclass(frozen=True)
class Section:
    page: int
    text: str
    ocr: bool
    label: str | None = None


def sections(kind: str, data: bytes, converters: Converters) -> Iterator[Section]:
    """The document's sections in order: a PDF page by page (OCR only on a page with no text layer), an image frame by
    frame, a sheet or a slide each, one for Word and HTML."""
    if kind == "pdf":
        for index, has_text in enumerate(pdf_text_layers(data)):
            page = index + 1
            converter = converters.get("pdf-text" if has_text else "pdf-ocr")
            yield Section(page, _markdown(_converted(converter, _FILE_NAMES["pdf"], data, page)), not has_text)
        return
    if kind == "image":
        name, frames = image_frames(data)
        for page in range(1, frames + 1):
            yield Section(page, _markdown(_converted(converters.get("image"), name, data, page)), True)
        return
    document = _converted(converters.get(kind), _FILE_NAMES[kind], data)
    if kind in ("docx", "html"):
        yield Section(1, _markdown(document), False)
        return
    labels = _sheet_names(document) if kind == "xlsx" else {}
    for page in sorted(document.pages):
        yield Section(int(page), _markdown(document, int(page)), False, labels.get(int(page)))


def records(
    kind: str, data: bytes, limits: Limits, models: str, guard: _Guard, on_pages: Callable[[int], None]
) -> Iterator[dict[str, object]]:
    """The reply, record by record, each section as soon as it is read."""
    try:
        if kind in ("pdf", "image") and not models:
            raise Refused("unsupported")
        if importlib.util.find_spec("docling") is None:
            raise Refused("unsupported")
        pages = page_count(kind, data)
        if pages > limits.max_pages:
            raise Refused("too-many-pages")
        on_pages(pages)
        yield {"pages": pages}
        converters = Converters(models, guard)
        chars = 0
        for section in sections(kind, data, converters):
            chars += utf16_length(section.text)
            if chars > limits.text_chars_max:
                raise Refused("too-much-text")
            entry: dict[str, object] = {"page": section.page, "text": section.text, "ocr": section.ocr}
            if section.label is not None:
                entry["label"] = section.label
            yield entry
        yield {"done": True}
    except Refused as refused:
        yield {"refused": refused.reason}
    except MemoryError:
        raise
    except Exception:  # whatever a hostile file makes a reader raise, RecursionError included
        yield {"refused": "unreadable"}


def main(argv: list[str]) -> None:
    kind, max_pages, memory_bytes = argv[0], float(argv[1]), int(argv[2])
    base_s, page_s, text_chars_max, models = float(argv[3]), float(argv[4]), int(argv[5]), argv[6]
    start = time.monotonic()
    clock = _Clock(start + base_s)
    threading.Thread(target=_watch, args=(memory_bytes, clock), daemon=True).start()
    guard = _Guard()
    sys.addaudithook(guard)

    def on_pages(pages: int) -> None:
        clock.deadline = start + base_s + page_s * pages

    data = sys.stdin.buffer.read()
    for record in records(kind, data, Limits(max_pages, text_chars_max), models, guard, on_pages):
        sys.stdout.buffer.write(json.dumps(record, ensure_ascii=False).encode("utf-8", "surrogatepass") + b"\n")
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main(sys.argv[1:])
