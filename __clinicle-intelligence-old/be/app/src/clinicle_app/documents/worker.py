"""One job, in its own process (`python -I -m clinicle_app.documents job <dir>`): `<dir>/job.json` in, files and
`<dir>/report.json` out. Port of the reference `cli.py`: a spec error is data the model fixes, not a crash.

`job.json` is the request (api.py) with its file contents left out: the template is `<dir>/template.<ext>`, each
asset `<dir>/assets/<id>.<ext>`, a file to check `<dir>/input/<name>`. Files made go to `<dir>/out`.
"""

import json
import re
import traceback
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

from pydantic import BaseModel, ValidationError
from pypdf import PdfReader

from . import checks, deckplan, document, facts, html_deck, pdf, presentation, workbook
from .api import CheckRequest, DesignRequest, Overrides, RenderLimits, RenderRequest
from .design import merged_words
from .messages import Problem, words
from .specs import SPECS, DesignedDeckSpec
from .themes import THEMES

Renderer = Callable[[Any, Path, Path], list[Problem]]  # (spec, out file, spec folder) -> problems
RENDERERS: dict[str, tuple[Renderer, str]] = {
    "document": (document.render, "docx"),
    "pdf": (pdf.render, "pdf"),
    "workbook": (workbook.render, "xlsx"),
    "presentation": (presentation.render, "pptx"),
}
KINDS = {f".{ext}": kind for kind, (_, ext) in RENDERERS.items()}  # for files made by code


def run(job: Path) -> None:
    """Do the job in `job` and write its `report.json`."""
    request: dict[str, Any] = json.loads((job / "job.json").read_text(encoding="utf-8"))
    command = request.pop("command")
    try:
        report = {"render": render, "design": design, "check": check}[command](job, request)
    except Exception as e:
        traceback.print_exc()  # stderr, for the logs
        verb = {"render": "render", "design": "render", "check": "check"}[command]
        report = invalid([f"could not {verb}: {str(e)[:200] or type(e).__name__}"])
    (job / "report.json").write_text(json.dumps(report, ensure_ascii=False), encoding="utf-8")


def context(overrides: Overrides, limits: RenderLimits | None = None) -> dict[str, Any]:
    """The pydantic validation context: this request's themes and words, and the deck bounds."""
    return {
        "themes": {**THEMES, **overrides.themes},
        "words": merged_words(overrides.words),
        "defaultTheme": overrides.default_theme,
        "limits": limits,
    }


def invalid(errors: list[str]) -> dict[str, Any]:
    return {"ok": False, "errors": errors}


def load(model: type[BaseModel], data: dict[str, Any], validation_context: dict[str, Any]) -> Any:
    """The validated spec, or the list of readable errors."""
    try:
        return model.model_validate(data, context=validation_context)
    except ValidationError as e:
        return [plain(err, data) for err in e.errors()]


def plain(error: Any, data: Any) -> str:
    """A pydantic error as `blocks[2].level: Input should be ...`, without union tags."""
    path, after_index = "", False
    node: Any = data
    for part in error["loc"]:
        if after_index and isinstance(node, dict) and part == cast(dict[str, Any], node).get("type"):
            after_index = False  # the discriminator tag pydantic adds, not a field
            continue
        path += f"[{part}]" if isinstance(part, int) else f".{part}" if path else part
        after_index = isinstance(part, int)
        try:
            node = cast(Any, node[part])
        except (KeyError, IndexError, TypeError):
            node = None
    message = error["msg"].removeprefix("Value error, ")
    return f"{path}: {message}" if path else message


def slug(title: str, fallback: str) -> str:
    """A file name from the title; Arabic letters are kept."""
    return re.sub(r"\W+", "-", title.lower()).strip("-_")[:60].strip("-_") or fallback


def use_assets(node: Any, assets: dict[str, str]) -> Any:
    """`upload:<id>` image paths of a spec, rewritten to the request's asset files; an id that is not one of the
    assets stays as it is, and is reported as a missing image."""
    if isinstance(node, dict):
        return {
            k: assets.get(v[7:], v)
            if k == "path" and isinstance(v, str) and v.startswith("upload:")
            else use_assets(v, assets)
            for k, v in cast(dict[str, Any], node).items()
        }
    if isinstance(node, list):
        return [use_assets(item, assets) for item in cast(list[Any], node)]
    return node


def asset_files(job: Path) -> dict[str, str]:
    return {file.stem: f"assets/{file.name}" for file in sorted((job / "assets").glob("*"))}


def pages_of(pdf_file: Path | None) -> int:
    return len(PdfReader(pdf_file).pages) if pdf_file else 0


def report_of(
    kind: str, file: Path, preview: Path | None, problems: list[Problem], limits: RenderLimits, overrides: Overrides
) -> dict[str, Any]:
    return {
        "ok": not problems,
        "kind": kind,
        "file": file.name,
        "preview": preview and preview.name,
        "pages": pages_of(preview),
        "problems": words(problems, overrides.messages, limits.param_chars, limits.max_problems),
    }


def fact_problems(shown: str, request: RenderRequest | DesignRequest) -> list[Problem]:
    """The numbers `shown` that the person's text does not hold, as one problem; none without their text."""
    if request.user_text is None:
        return []
    words = merged_words(request.overrides.words)
    labels = [*words["example_figures"], *words["example_data"]]
    number_words = request.overrides.coverage.number_words or deckplan.NUMBER_WORDS
    lists, limits = request.overrides.coverage, request.limits
    found = facts.unsupported(
        shown,
        request.user_text,
        labels,
        number_words,
        limits.max_problems,
        months=lists.month_words,
        pm=lists.pm_words,
        small=limits.fact_small_count,
        year_window=limits.fact_year_window,
    )
    return [Problem("facts.unsupported", {"numbers": "; ".join(found)})] if found else []


def render(job: Path, data: dict[str, Any]) -> dict[str, Any]:
    request = RenderRequest.model_validate(data)
    limits, kind = request.limits, request.kind
    spec_data = use_assets(request.spec, asset_files(job))
    if request.template is not None:
        spec_data["template"] = f"template.{RENDERERS[kind][1]}"
    spec = load(SPECS[kind], spec_data, context(request.overrides))
    if isinstance(spec, list):
        return invalid(cast(list[str], spec))
    renderer, ext = RENDERERS[kind]
    out = job / "out"
    out.mkdir(exist_ok=True)
    file = out / f"{slug(spec.title, kind)}.{ext}"
    timeout = limits.convert_timeout_ms / 1000
    problems = renderer(spec, file, job)
    preview = file if ext == "pdf" else checks.preview(file, problems, timeout)
    problems += checks.run(spec, file, preview, timeout)
    problems += fact_problems(facts.spec_text(request.spec), request)
    return report_of(kind, file, preview, problems, limits, request.overrides)


def design(job: Path, data: dict[str, Any]) -> dict[str, Any]:
    """A designed deck: the pptx, its preview PDF, review images of the preview, the planned points it lost."""
    request = DesignRequest.model_validate(data)
    limits = request.limits
    spec = load(DesignedDeckSpec, request.deck, context(request.overrides, limits))
    if isinstance(spec, list):
        return invalid(cast(list[str], spec))
    out = job / "out"
    out.mkdir(exist_ok=True)
    file = out / f"{slug(spec.title, 'presentation')}.pptx"
    timeout = limits.convert_timeout_ms / 1000
    problems = html_deck.render(spec, file, job / "assets", limits, request.overrides.fonts)
    problems += checks.opens(file)
    preview = checks.preview(file, problems, timeout)
    images = html_deck.review_images(preview, out, limits) if preview else []
    problems += fact_problems("\n".join(deckplan.text_of(s.html) for s in spec.slides), request)
    missing: list[tuple[int, str]] = []
    if request.plan:
        coverage = deckplan.Coverage(
            limits.coverage.words_needed,
            limits.coverage.words_with_numbers,
            limits.coverage.min_word,
            **request.overrides.coverage.model_dump(exclude_none=True, exclude={"month_words", "pm_words"}),
        )
        plan = [{"points": p.points} for p in request.plan]
        missing = deckplan.missing(plan, [{"html": s.html} for s in spec.slides], coverage)
    report = report_of("presentation", file, preview, problems, limits, request.overrides)
    return {
        **report,
        "ok": report["ok"] and not missing,
        "images": [image.name for image in images],
        "missing": [{"slide": n, "point": point} for n, point in missing],
    }


def check(job: Path, data: dict[str, Any]) -> dict[str, Any]:
    """The render report for a file made by code: the checks that need no spec, and a preview."""
    request = CheckRequest.model_validate(data)
    limits = request.limits
    (file,) = sorted((job / "input").iterdir())
    kind = KINDS[file.suffix]
    out = job / "out"
    out.mkdir(exist_ok=True)
    timeout = limits.convert_timeout_ms / 1000
    problems = checks.opens(file)
    preview = None
    if not problems:  # a file that does not open has no preview either
        preview = file if kind == "pdf" else checks.preview(file, problems, timeout, out)
        if kind == "workbook":
            problems += checks.formula_errors(file, timeout)
    return report_of(kind, file, preview, problems, limits, request.overrides)
