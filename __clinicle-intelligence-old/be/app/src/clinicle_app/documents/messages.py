"""Problems found in a file, as data (a code and its parameters), and the sentences that word them.

A renderer reports `Problem(code, params)`. `text` turns one into the sentence the model reads: the template is the
installation's override for that code, else the reference sentence in `DEFAULT_MESSAGES`. Parameters are cut and
quoted first (S-3), because they can carry strings taken from files.
"""

import json
from dataclasses import dataclass, field
from string import Formatter

DEFAULT_MESSAGES = {
    "problem.slide": "slide {slide}: ",
    "problems.more": "and {count} more problems",
    "template.missing": "template not found: {template}",
    "template.type": "template must be a {ext} file: {template}",
    "template.styles": "template lacks the styles {styles}; the theme was used",
    "template.title_picture": "a template's title slide does not show the picture",
    "image.missing": "image not found: {path}",
    "image.type": "image is not a PNG or JPEG: {path}",
    "check.open": "the file does not open: {error}",
    "check.empty_document": "the document has no content",
    "check.empty_sheet": "sheet {sheet} has no rows",
    "check.arabic_font": "the preview does not embed the Arabic font {font}",
    "check.formula": "{cell}: {formula} gives {result}",
    "check.recalculation": "recalculation failed: {error}",
    "check.preview_failed": "preview failed: {error}",
    "facts.unsupported": "these numbers are not in what the user gave: {numbers}; remove them, or, if the user asked for examples, mark them as example figures",
    "deck.forbidden": "{tag} is not allowed and was removed",
    "deck.icon": "unknown icon: {name}; use one of the icon names the skill lists",
    "deck.logo": "unknown logo: {name}; use logo:horizontal or logo:stacked",
    "deck.upload_missing": "uploaded file not found: {id}",
    "deck.upload_bad": "uploaded file {id} is not a picture that opens: {error}",
    "deck.image_bad": "image {src} is not a picture that opens: {error}",
    "deck.crop": 'data-crop={crop} is not four percentages "left top width height", e.g. "55 5 40 90"',
    "deck.cutout": "the background of {id} could not be removed: {error}",
    "deck.external": "external or local files are not allowed: {url}",
    "deck.deck_late": "the deck took longer than {seconds} s to lay out; this slide is empty: make the slides simpler",
    "deck.slide_late": "the slide took longer than {seconds} s to lay out and is empty; make it simpler",
    "deck.fonts": "fonts not available: {fonts}; use one of the fonts the skill lists",
    "deck.transform3d": "3D transforms are not converted ({what})",
    "deck.text_cut": "text is cut off in {what}: give it more room or shorten it (it needs {needs}; box at {box})",
    "deck.text_off_slide": "text runs off the slide: {what} (text at {box}; the slide is 1280x720: {moves}, making room for it)",
    "deck.pseudo_element": "::before/::after are not drawn in PowerPoint; use a real element ({what})",
    "deck.clip_mask": "clip-path and mask are not converted ({what})",
    "deck.text_overlap": "text overlaps other text: {first} and {second} (first at {firstBox}, second at {secondBox}: they share {shareX}x{shareY} px; separate them by at least {vertical} px vertically or {sideways} px sideways)",
    "deck.box_overlap": "boxes overlap: {first} and {second} (first at {firstBox}, second at {secondBox}: they share {shareX}x{shareY} px; separate them by at least {vertical} px vertically or {sideways} px sideways)",
    "deck.box_off_slide": "a box runs off the slide: {what} (box at {box}; the slide is 1280x720: {moves}, making room for it)",
    "deck.covers_text": "{what} covers the text {text}: move one of them (the covering element at {coverBox}, the text at {textBox})",
    "deck.top_heavy": "everything sits in the top part (content ends at y={bottom} of 720): use the space below or centre the content vertically",
    "deck.too_large": "the slide content is larger than 1280x720 ({width}x{height}); everything must fit on the slide",
    "output.not_regular": "not a regular file",
    "output.type": "not a {types} file",
    "output.too_large": "larger than {mb} MB",
    "output.too_many": "more than {count} files",
    "sandbox.timeout": "The code ran longer than {seconds} s and was stopped.",
    "sandbox.cpu": "The code used more than {seconds} s of CPU time and was stopped.",
    "sandbox.memory": "The code was stopped for using more than {mb} MB of memory.",
    "sandbox.file_size": "The code tried to write a file larger than {mb} MB.",
}  # fmt: skip

Param = str | int | float


@dataclass(frozen=True)
class Problem:
    code: str
    params: dict[str, Param] = field(default_factory=dict[str, Param])
    slide: int | None = None


def _fields(template: str) -> set[str]:
    return {name for _, name, _, _ in Formatter().parse(template) if name is not None}


def _fill(template: str, params: dict[str, Param]) -> str | None:
    """The template with its placeholders filled, or None when it names a parameter that does not exist or leaves
    one out."""
    try:
        if _fields(template) != set(params):
            return None
        return template.format(**params)
    except (ValueError, IndexError, KeyError):
        return None


def _cut(params: dict[str, Param], param_chars: int) -> dict[str, Param]:
    """Each string cut, then quoted as JSON, so a quote or a line break in it cannot end the quoted span."""
    return {k: json.dumps(v[:param_chars], ensure_ascii=False) if isinstance(v, str) else v for k, v in params.items()}


def text(problem: Problem, overrides: dict[str, str], param_chars: int) -> str:
    """The sentence for `problem`: the override for its code when it fits, else the default."""
    params = _cut(problem.params, param_chars)
    default = DEFAULT_MESSAGES.get(problem.code, problem.code)
    sentence = (_fill(overrides.get(problem.code, ""), params) if problem.code in overrides else None) or _fill(
        default, params
    )
    if sentence is None:  # a reference sentence that does not fit its own parameters: say the code and parameters
        sentence = f"{problem.code} {params}"
    if problem.slide is None:
        return sentence
    prefix = _fill(overrides.get("problem.slide", ""), {"slide": problem.slide}) or DEFAULT_MESSAGES[
        "problem.slide"
    ].format(slide=problem.slide)
    return prefix + sentence


def words(
    problems: list[Problem], overrides: dict[str, str], param_chars: int, max_problems: int
) -> list[dict[str, object]]:
    """The API shape of `problems`: `{code, text, slide?}`, at most `max_problems` of them; when there are more, the
    last one counts the rest (`problems.more`)."""
    if len(problems) > max_problems:
        kept = problems[: max_problems - 1]
        problems = [*kept, Problem("problems.more", {"count": len(problems) - len(kept)})]
    return [
        {"code": p.code, "text": text(p, overrides, param_chars), **({} if p.slide is None else {"slide": p.slide})}
        for p in problems
    ]
