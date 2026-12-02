"""The documents engine's own rules: limits, per-request themes and words, assets, review sheets and the LibreOffice
profile. None needs LibreOffice or Chromium."""

from pathlib import Path

import pytest
from pydantic import ValidationError

from clinicle_app.documents import checks, html_deck, presentation, worker
from clinicle_app.documents.api import Overrides, RenderRequest
from clinicle_app.documents.messages import Problem
from clinicle_app.documents.specs import DocumentSpec, PresentationSpec

LIMITS = {
    "timeoutMs": 120_000,
    "convertTimeoutMs": 120_000,
    "maxFileBytes": 52_428_800,
    "queueMs": 30_000,
    "maxProblems": 40,
    "paramChars": 200,
}
SPEC = {"title": "t", "blocks": [{"type": "paragraph", "text": "x"}]}


def test_a_request_without_its_limits_or_with_one_out_of_range_is_refused():
    RenderRequest.model_validate({"kind": "pdf", "spec": SPEC, "limits": LIMITS})
    without = {k: v for k, v in LIMITS.items() if k != "queueMs"}

    for limits in [without, {**LIMITS, "timeoutMs": 10}, {**LIMITS, "maxProblems": 1000}, {**LIMITS, "extra": 1}]:
        with pytest.raises(ValidationError):
            RenderRequest.model_validate({"kind": "pdf", "spec": SPEC, "limits": limits})
    with pytest.raises(ValidationError):
        RenderRequest.model_validate({"kind": "pdf", "spec": SPEC})


def test_a_theme_from_the_overrides_is_usable_by_name_and_can_be_the_default():
    clinic = worker.context(Overrides())["themes"]["clinic"]
    overrides = Overrides.model_validate(
        {"themes": {"brand": {**clinic.model_dump(), "primary": "#112233"}}, "defaultTheme": "brand"}
    )

    named = DocumentSpec.model_validate({**SPEC, "theme": "brand"}, context=worker.context(overrides))
    default = DocumentSpec.model_validate(SPEC, context=worker.context(overrides))

    assert named.resolved().primary == default.resolved().primary == "#112233"
    assert DocumentSpec.model_validate(SPEC).theme == "clinic"


def test_an_unknown_theme_error_lists_the_merged_names():
    overrides = Overrides.model_validate({"themes": {"brand": worker.THEMES["clinic"].model_dump()}})

    with pytest.raises(ValidationError) as caught:
        DocumentSpec.model_validate({**SPEC, "theme": "nope"}, context=worker.context(overrides))

    message = worker.plain(caught.value.errors()[0], {"theme": "nope"})
    assert message.startswith("unknown theme 'nope'; use one of: clinic, ") and message.endswith(
        ", midnight, charcoal, brand"
    )


def test_the_installations_words_replace_the_fixed_words_of_a_document():
    overrides = Overrides.model_validate({"words": {"en": {"summary": "At a glance"}}})

    spec = DocumentSpec.model_validate(SPEC, context=worker.context(overrides))

    assert spec.words()["summary"] == ("At a glance", "أبرز النقاط")
    assert spec.words()["page"] == ("Page {} of {}", "صفحة {} من {}")


def test_a_block_with_its_fields_nested_under_its_type_name_is_read_as_a_flat_block():
    blocks = [
        {"type": "callout", "callout": {"title": "Note", "text": "Bring the form."}},
        {"type": "paragraph", "paragraph": "Hello"},
        {"type": "bullets", "bullets": ["a", "b"]},
        {"type": "heading", "level": 2, "heading": {"level": 2, "text": "Head"}},
    ]

    spec = DocumentSpec.model_validate({"title": "t", "blocks": blocks})

    assert [b.model_dump(exclude_none=True) for b in spec.blocks] == [
        {"type": "callout", "title": "Note", "text": "Bring the form.", "tone": "info"},
        {"type": "paragraph", "text": "Hello"},
        {"type": "bullets", "items": ["a", "b"]},
        {"type": "heading", "level": 2, "text": "Head"},
    ]


def test_a_nested_block_that_conflicts_with_its_flat_fields_is_refused():
    block = {"type": "paragraph", "text": "one", "paragraph": {"text": "two"}}

    with pytest.raises(ValidationError):
        DocumentSpec.model_validate({"title": "t", "blocks": [block]})


def test_a_documents_content_is_read_as_its_blocks_unless_it_has_blocks_too():
    spec = DocumentSpec.model_validate({"title": "t", "content": [{"type": "paragraph", "text": "x"}]})

    assert [b.model_dump() for b in spec.blocks] == [{"type": "paragraph", "text": "x"}]
    with pytest.raises(ValidationError):
        DocumentSpec.model_validate({**SPEC, "content": [{"type": "paragraph", "text": "y"}]})


def test_a_string_under_the_type_name_is_refused_when_the_block_has_no_text_field():
    with pytest.raises(ValidationError):
        DocumentSpec.model_validate({"title": "t", "blocks": [{"type": "divider", "divider": "x"}]})


def test_an_upload_that_is_not_one_of_the_assets_is_a_missing_image_and_is_not_read(tmp_path: Path):
    (tmp_path / "assets").mkdir()
    (tmp_path / "assets" / "abc.png").write_bytes(b"x")
    (tmp_path / "secret.png").write_bytes(b"x")
    assets = worker.asset_files(tmp_path)
    slide = {"type": "image", "title": "T", "path": "upload:abc"}
    unknown = worker.use_assets({"title": "t", "slides": [{**slide, "path": "upload:secret"}]}, assets)

    assert assets == {"abc": "assets/abc.png"}
    assert worker.use_assets({"slides": [slide]}, assets) == {"slides": [{**slide, "path": "assets/abc.png"}]}
    spec = PresentationSpec.model_validate(unknown)
    assert presentation.render(spec, tmp_path / "out.pptx", tmp_path) == [
        Problem("image.missing", {"path": "upload:secret"})
    ]


@pytest.mark.parametrize("pages", [1, 4, 5, 17, 20])
def test_every_page_is_on_exactly_one_of_at_most_k_review_images(pages: int):
    groups = html_deck.sheets(pages, 4)

    assert 1 <= len(groups) <= 4
    assert sorted(page for group in groups for page in group) == list(range(pages))
    assert all(len(group) == 1 for group in groups) == (pages <= 4)


def test_the_libreoffice_profile_turns_macros_off_and_never_updates_links(tmp_path: Path):
    checks.write_profile(tmp_path)

    xcu = (tmp_path / "user" / "registrymodifications.xcu").read_text(encoding="utf-8")

    assert '<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value>' in xcu
    assert '<prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value>' in xcu
    for name in ("UpdateLinkMode", "LinkUpdateMode"):
        assert f'<prop oor:name="{name}" oor:op="fuse"><value>0</value>' in xcu
