"""Designed decks: HTML + CSS slides laid out by Chromium and redrawn as native PowerPoint shapes."""

import io
import json
from pathlib import Path

import pytest
from PIL import Image, ImageDraw
from pptx import Presentation
from pptx.oxml.ns import qn

from clinicle_app.documents import html_deck
from clinicle_app.documents.api import DesignLimits
from clinicle_app.documents.messages import text
from clinicle_app.documents.specs import DesignedDeckSpec

from .conftest import DESIGN_LIMITS
from .conftest import design as design_job

DESIGNED = Path(__file__).resolve().parent / "fixtures" / "designed"
EMU = 9525
UPLOAD = "0123456789abcdef0123456789abcdef"


LIMITS = DesignLimits.model_validate(DESIGN_LIMITS)


def deck(tmp_path, *slides, css="", direction="ltr", uploads=None):
    """Render the slides; the presentation and the problems, as the sentences the model reads."""
    spec = DesignedDeckSpec(title="t", direction=direction, css=css, slides=[{"html": h} for h in slides])  # pyright: ignore[reportArgumentType]
    out = tmp_path / "deck.pptx"
    problems = html_deck.render(spec, out, uploads or tmp_path / "assets", LIMITS, None)
    return Presentation(out), [text(p, {}, 200) for p in problems]


def geometry(shape):
    geom = shape._element.find(".//" + qn("a:prstGeom"))
    return None if geom is None else geom.get("prst")


def shapes(slide):
    """The drawn shapes (not text boxes, not pictures)."""
    return [s for s in slide.shapes if s.shape_type == 1]


def texts(slide):
    return [s for s in slide.shapes if s.has_text_frame and s.text_frame.text]


def runs(shape):
    return shape._element.findall(".//" + qn("a:r"))


def px(v):
    return v / EMU


def upload(folder, image, ext="png", file_id=UPLOAD):
    folder.mkdir(exist_ok=True)
    image.save(folder / f"{file_id}.{ext}")
    return folder


def picture_image(pic):
    return Image.open(io.BytesIO(pic.image.blob))


def test_shapes_fills_shadow_and_text_match_the_browser(tmp_path):
    prs, problems = deck(
        tmp_path,
        """
        <div style="position:absolute;left:64px;top:64px;width:400px;height:240px;background:#fff;
          border-radius:24px;box-shadow:0 10px 30px rgba(0,0,0,.2)"></div>
        <div style="position:absolute;left:520px;top:64px;width:160px;height:40px;
          border-radius:20px;background:#2563eb"></div>
        <div style="position:absolute;left:720px;top:64px;width:120px;height:120px;
          border-radius:50%;background:#f59e0b"></div>
        <div style="position:absolute;left:0;top:600px;width:1280px;height:120px;
          background:linear-gradient(90deg,#2563eb,#9333ea)"></div>
        <h1 style="position:absolute;left:64px;top:340px;margin:0;font:700 48px Inter">Heading</h1>
        <p style="position:absolute;left:64px;top:420px;margin:0;font:400 20px Inter">Paragraph</p>
        """,
    )

    assert problems == []
    slide = prs.slides[0]
    card, pill, circle, band = shapes(slide)
    assert [geometry(s) for s in (card, pill, circle, band)] == [
        "roundRect",
        "roundRect",
        "ellipse",
        "rect",
    ]
    assert card._element.spPr.find(qn("a:solidFill")) is not None
    assert card._element.spPr.find(".//" + qn("a:outerShdw")) is not None
    assert band._element.spPr.find(qn("a:gradFill")) is not None
    for shape, (x, y, w, h) in [
        (card, (64, 64, 400, 240)),
        (pill, (520, 64, 160, 40)),
        (circle, (720, 64, 120, 120)),
        (band, (0, 600, 1280, 120)),
    ]:
        got = (px(shape.left), px(shape.top), px(shape.width), px(shape.height))
        assert all(abs(g - e) <= 2 for g, e in zip(got, (x, y, w, h), strict=False)), (got, (x, y, w, h))
    heading, paragraph = texts(slide)
    assert heading.text_frame.text == "Heading" and paragraph.text_frame.text == "Paragraph"  # pyright: ignore[reportAttributeAccessIssue]
    for box, size in [(heading, 48), (paragraph, 20)]:
        (run,) = runs(box)
        assert run.find(qn("a:rPr")).get("sz") == str(int(size * 0.75 * 100))  # pyright: ignore[reportOptionalMemberAccess]
        assert run.find(qn("a:rPr")).find(qn("a:latin")).get("typeface") == "Inter"  # pyright: ignore[reportOptionalMemberAccess]
        assert abs(px(box.left) - 64) <= 2
    assert runs(heading)[0].find(qn("a:rPr")).get("b") == "1"  # pyright: ignore[reportOptionalMemberAccess]


def test_text_keeps_the_browsers_line_breaks_spacing_case_and_gradient(tmp_path):
    prs, problems = deck(
        tmp_path,
        """
        <p style="position:absolute;left:64px;top:64px;width:260px;margin:0;font:20px Inter;
          line-height:1.4">One two three four five six seven eight nine ten eleven twelve</p>
        <h2 style="position:absolute;left:64px;top:300px;margin:0;font:600 24px Inter;
          letter-spacing:2px;text-transform:uppercase">Label</h2>
        <h1 style="position:absolute;left:64px;top:400px;margin:0;font:800 64px Inter;
          background:linear-gradient(90deg,#ff7f50,#9370db);-webkit-background-clip:text;
          -webkit-text-fill-color:transparent">Glow</h1>
        """,
    )

    assert problems == []
    paragraph, label, glow = texts(prs.slides[0])
    assert len(paragraph._element.findall(".//" + qn("a:br"))) == 2
    assert paragraph.text_frame._txBody.find(qn("a:bodyPr")).get("wrap") == "none"  # pyright: ignore[reportAttributeAccessIssue]
    (run,) = runs(label)
    assert run.find(qn("a:t")).text == "LABEL"  # pyright: ignore[reportOptionalMemberAccess]
    assert run.find(qn("a:rPr")).get("spc") == "150"  # pyright: ignore[reportOptionalMemberAccess]
    (run,) = runs(glow)
    assert run.find(qn("a:rPr")).find(qn("a:gradFill")) is not None  # pyright: ignore[reportOptionalMemberAccess]


def test_rtl_paragraphs_are_right_aligned_arabic_and_keep_the_mirrored_layout(tmp_path):
    prs, problems = deck(
        tmp_path,
        """
        <div style="display:flex;gap:40px;padding:64px">
          <div style="width:300px;height:200px;background:#fde68a"><p style="margin:0;font-size:28px">أولاً</p></div>
          <div style="width:300px;height:200px;background:#bfdbfe"><p style="margin:0;font-size:28px">ثانياً</p></div>
        </div>
        """,
        direction="rtl",
    )

    assert problems == []
    slide = prs.slides[0]
    first, second = shapes(slide)
    assert first.left > second.left  # the first box sits on the right, as in the browser
    for box in texts(slide):
        ppr = box._element.find(".//" + qn("a:pPr"))
        assert ppr.get("rtl") == "1" and ppr.get("algn") == "r"  # pyright: ignore[reportOptionalMemberAccess]
        assert all(r.find(qn("a:rPr")).get("lang") == "ar-SA" for r in runs(box))  # pyright: ignore[reportOptionalMemberAccess]
    one, two = texts(slide)
    assert one.text_frame.text == "أولاً" and one.left > two.left  # pyright: ignore[reportAttributeAccessIssue]


def test_images_crop_round_resolve_uploads_cut_out_and_report_missing(tmp_path):
    wide = Image.new("RGB", (400, 200), "#2563eb")
    ImageDraw.Draw(wide).rectangle([200, 0, 399, 199], fill="#f59e0b")
    uploads = upload(tmp_path / "assets", wide)
    circle = Image.new("RGB", (300, 300), "white")
    ImageDraw.Draw(circle).ellipse([60, 60, 240, 240], fill="red")
    other = "fedcba9876543210fedcba9876543210"
    upload(uploads, circle, "jpg", other)
    missing = "00000000000000000000000000000000"

    prs, problems = deck(
        tmp_path,
        f"""
        <img src="upload:{UPLOAD}" style="position:absolute;left:64px;top:64px;width:200px;
          height:200px;object-fit:cover;border-radius:16px">
        <img src="upload:{UPLOAD}" data-crop="50 0 50 100" style="position:absolute;left:300px;
          top:64px;width:200px;height:200px">
        <img src="upload:{other}" data-cutout style="position:absolute;left:540px;top:64px;
          width:300px;height:300px">
        <img src="upload:{missing}" style="position:absolute;left:900px;top:64px;width:100px">
        """,
        uploads=uploads,
    )

    cover, cropped, cutout = [s for s in prs.slides[0].shapes if s.shape_type == 13]
    assert (cover.crop_left, cover.crop_right) == (pytest.approx(0.25), pytest.approx(0.25))  # pyright: ignore[reportAttributeAccessIssue]
    assert (cover.crop_top, cover.crop_bottom) == (0, 0)  # pyright: ignore[reportAttributeAccessIssue]
    assert geometry(cover) == "roundRect"
    part = picture_image(cropped).convert("RGB")
    assert part.size == (200, 200) and part.getpixel((100, 100)) == (245, 158, 11)
    cut = picture_image(cutout).convert("RGBA")
    assert cut.getpixel((2, 2))[3] == 0 and cut.getpixel((cut.width - 3, cut.height - 3))[3] == 0  # pyright: ignore[reportIndexIssue, reportOptionalSubscript]
    assert cut.getpixel((cut.width // 2, cut.height // 2))[3] > 240  # pyright: ignore[reportIndexIssue, reportOptionalSubscript]
    assert problems == [f'slide 1: uploaded file not found: "{missing}"']


def test_icons_become_pictures_and_an_unknown_icon_is_a_problem(tmp_path):
    prs, problems = deck(
        tmp_path,
        """
        <img src="icon:heart" style="position:absolute;left:64px;top:64px;width:64px;height:64px;color:#e11d48">
        <img src="icon:no-such-icon" style="position:absolute;left:200px;top:64px;width:64px;height:64px">
        """,
    )

    (heart,) = [s for s in prs.slides[0].shapes if s.shape_type == 13]
    assert abs(px(heart.left) - 64) <= 2 and abs(px(heart.width) - 64) <= 2
    assert problems == ['slide 1: unknown icon: "no-such-icon"; use one of the icon names the skill lists']


@pytest.mark.parametrize(
    "html, css, problem",
    [
        (
            (
                '<div style="width:200px;height:40px;overflow:hidden;font-size:24px">'
                "A sentence that is much too long for this small box to hold</div>"
            ),
            "",
            ("text is cut off in \"<div> 'A sentence that is much too lo'\": give it more room or shorten it"),
        ),
        (
            ('<h1 style="position:absolute;left:1200px;top:64px;margin:0;white-space:nowrap">Off the slide</h1>'),
            "",
            'text runs off the slide: "<h1> \'Off the slide\'" (text at "x 1200-',
        ),
        (
            ('<a style="position:absolute;left:40px;top:700px;font-size:20px">Request a Demo</a>'),
            "",
            'the slide is 1280x720: "move it up by ',
        ),
        (
            (
                '<div style="width:200px;height:40px;overflow:hidden;font-size:16px;white-space:nowrap">'
                "A line that is far too wide for its box</div>"
            ),
            "",
            'more width"; box at',
        ),
        (
            (
                '<h1 style="position:absolute;left:64px;top:64px;margin:0">First heading</h1>'
                '<h1 style="position:absolute;left:70px;top:70px;margin:0">Second heading</h1>'
            ),
            "",
            'text overlaps other text: "<h1> \'First heading\'" and "<h1> \'Second heading\'" (first at "x 64-',
        ),
        (
            '<div class="tag">x</div>',
            '.tag::before { content: "*"; }',
            "::before/::after are not drawn in PowerPoint; use a real element (\"<div.tag> 'x'\")",
        ),
        (
            '<div style="width:100px;height:100px;background:red;clip-path:circle(40%)"></div>',
            "",
            'clip-path and mask are not converted ("<div>")',
        ),
        (
            "<h1 style=\"font-family:'Comic Neue'\">Hello</h1>",
            "",
            'fonts not available: "Comic Neue"; use one of the fonts the skill lists',
        ),
        (
            '<img src="http://example.com/logo.png" style="width:100px;height:100px">',
            "",
            'external or local files are not allowed: "http://example.com/logo.png"',
        ),
        (
            '<img src="file:///etc/hostname" style="width:100px;height:100px">',
            "",
            'external or local files are not allowed: "file:///etc/hostname"',
        ),
        (
            '<iframe src="file:///etc/passwd"></iframe>',
            "",
            '"<iframe>" is not allowed and was removed',
        ),
        (
            (
                '<p style="position:absolute;left:64px;top:300px;margin:0;font-size:20px">'
                "A paragraph under a card</p>"
                '<div class="card" style="position:absolute;left:100px;top:280px;width:300px;'
                'height:120px;background:#fff;box-shadow:0 8px 24px rgba(0,0,0,.2)"></div>'
            ),
            "",
            (
                '"<div.card>" covers the text "<p> \'A paragraph under a card\'": move one of them (the'
                ' covering element at "x 100-400, y 280-400", the text at "x 64-'
            ),
        ),
        (
            (
                '<h1 style="position:absolute;left:64px;top:48px;margin:0;font-size:48px">Title</h1>'
                + "".join(
                    f'<div style="position:absolute;left:{64 + 300 * i}px;top:160px;width:260px;'
                    f'height:200px;background:#eef">Card {i}</div>'
                    for i in range(3)
                )
            ),
            "",
            "everything sits in the top part (content ends at y=360 of 720)",
        ),
        (
            (
                '<div class="card" style="position:absolute;left:80px;top:250px;width:540px;height:180px">'
                '<p style="margin:40px;font-size:24px">WhatsApp Booking</p></div>'
                '<div class="card" style="position:absolute;left:80px;top:376px;width:540px;height:184px">'
                '<p style="margin:40px;font-size:24px">Front Desk</p></div>'
            ),
            ".card { background: #fff; border-radius: 24px; box-shadow: 0 20px 50px rgba(0,0,0,.06) }",
            (
                "boxes overlap: \"<div.card> 'WhatsApp Booking'\" and \"<div.card> 'Front Desk'\" (first at"
                ' "x 80-620, y 250-430", second at "x 80-620, y 376-560": they share 540x54 px; separate them by'
                " at least 62 px vertically or 548 px sideways)"
            ),
        ),
        (
            (
                '<div style="position:absolute;left:80px;top:640px">'
                '<div class="pill" style="position:absolute;background:#fff;border-radius:24px;padding:16px 32px;'
                'font-size:20px;box-shadow:0 20px 50px rgba(0,0,0,.06)">Session Duration: 45 Minutes</div></div>'
            ),
            "",
            'a box runs off the slide: "<div.pill> \'Session Duration: 45 Minutes\'" (box at "x 80-',
        ),
    ],
)
def test_problems_are_reported(tmp_path, html, css, problem):
    _, problems = deck(tmp_path, html, css=css)

    assert any(problem in p for p in problems), problems


def test_text_on_a_card_and_translucent_or_glow_shapes_are_not_covering(tmp_path):
    _, problems = deck(
        tmp_path,
        """
        <div style="position:absolute;left:64px;top:200px;width:500px;height:300px;background:#fff">
          <p style="margin:40px;font-size:20px">Text on its own card</p></div>
        <p style="position:absolute;left:700px;top:300px;margin:0;font-size:20px">Under a veil</p>
        <div style="position:absolute;left:680px;top:280px;width:300px;height:80px;
          background:rgba(255,255,255,.3)"></div>
        <div style="position:absolute;left:680px;top:280px;width:300px;height:80px;
          background:#f0f;filter:blur(40px)"></div>
        """,
    )

    assert not [p for p in problems if "covers the text" in p], problems


def test_nested_cards_touching_cards_bleeds_and_glows_are_not_box_problems(tmp_path):
    _, problems = deck(
        tmp_path,
        """
        <div style="position:absolute;left:-40px;top:-40px;width:1360px;height:800px;
          background:linear-gradient(#fff,#eef)"><h1 style="margin:80px 120px">A full-bleed background</h1></div>
        <div style="position:absolute;left:-20px;top:640px;width:1320px;height:100px;background:#123;color:#fff">
          <p style="margin:30px 84px">A band across the slide</p></div>
        <div style="position:absolute;right:-120px;top:-120px;width:360px;height:360px;border-radius:50%;
          background:#f5e6c8"></div>
        <div style="position:absolute;left:-100px;bottom:-100px;width:400px;height:400px;background:#d4af37;
          filter:blur(80px)">Glow</div>
        <div class="card" style="left:64px;top:200px;width:360px;height:300px">
          <p style="margin:32px">A card</p>
          <div class="card" style="left:32px;top:120px;width:296px;height:200px;background:#f9f6f0">
            <p style="margin:24px">A card inside it, running past its bottom</p></div></div>
        <div class="card" style="left:450px;top:200px;width:360px;height:300px"><p style="margin:32px">Left</p></div>
        <div class="card" style="left:804px;top:200px;width:360px;height:300px"><p style="margin:32px">Right</p></div>
        <div class="card" style="left:450px;top:520px;width:714px;height:100px"><p style="margin:32px">Panel</p></div>
        <div class="card" style="left:900px;top:540px;width:200px;height:60px;background:#d4af37">
          <p style="margin:16px">On the panel</p></div>
        """,
        css=".card { position: absolute; background: #fff; border-radius: 24px; box-shadow: 0 8px 24px #0002 }",
    )

    assert not [p for p in problems if "boxes overlap" in p or "a box runs off" in p], problems


def test_circles_and_rounded_cards_whose_corners_do_not_meet_are_not_box_problems(tmp_path):
    circle = (
        '<div style="position:absolute;left:{}px;top:{}px;width:200px;height:200px;border-radius:50%;'
        'background:#e8f0ff"><p style="margin:80px 40px">{}</p></div>'
    )
    _, problems = deck(
        tmp_path,
        "".join(
            circle.format(x, y, t)
            for x, y, t in [(540, 60, "Assess"), (695, 215, "Treat"), (540, 370, "Review"), (385, 215, "Plan")]
        ),
        '<div class="round" style="left:100px;top:100px"><p style="margin:60px">One</p></div>'
        '<div class="round" style="left:490px;top:340px"><p style="margin:60px">Two</p></div>',
        css=".round { position: absolute; width: 400px; height: 250px; border-radius: 40px; background: #e8f0ff }",
    )

    assert not [p for p in problems if "boxes overlap" in p], problems


def test_circles_that_do_overlap_are_a_box_problem(tmp_path):
    _, problems = deck(
        tmp_path,
        '<div class="c" style="left:400px"><p style="margin:80px 40px">Assess</p></div>'
        '<div class="c" style="left:520px"><p style="margin:80px 40px">Treat</p></div>',
        css=".c { position: absolute; top: 200px; width: 200px; height: 200px; border-radius: 50%; background: #eef }",
    )

    assert [p for p in problems if "boxes overlap" in p], problems


def test_a_stack_pulled_together_by_negative_margins_is_deliberate(tmp_path):
    _, problems = deck(
        tmp_path,
        '<div style="position:absolute;left:400px;top:300px;display:flex">'
        + "".join(f'<div class="i">{t}</div>' for t in ("AK", "MS", "RT"))
        + "</div>",
        css=(
            ".i { width: 56px; height: 56px; border-radius: 50%; background: #123; color: #fff;"
            " line-height: 56px; text-align: center } .i + .i { margin-left: -16px }"
        ),
    )

    assert not [p for p in problems if "boxes overlap" in p], problems


def test_a_cluster_of_overlapping_boxes_is_not_reported_pair_by_pair(tmp_path):
    _, problems = deck(
        tmp_path,
        "".join(
            f'<div class="card" style="left:{100 + 40 * i}px;top:{100 + 40 * i}px">Card {i}</div>' for i in range(4)
        ),
        css=".card { position: absolute; width: 400px; height: 300px; background: #fff; box-shadow: 0 8px 24px #0002 }",
    )

    assert len([p for p in problems if "boxes overlap" in p]) == 3, problems  # each card named, not all 6 pairs


def test_the_box_overlap_allowed_is_a_limit(tmp_path):
    spec = DesignedDeckSpec(
        title="t",
        css=".card { position: absolute; left: 80px; width: 540px; height: 180px; background: #fff }",
        slides=[{"html": '<div class="card" style="top:250px">One</div><div class="card" style="top:400px">Two</div>'}],  # pyright: ignore[reportArgumentType]
    )

    def overlaps(allowed):
        limits = LIMITS.model_copy(update={"box_overlap_px": allowed})
        problems = html_deck.render(spec, tmp_path / "deck.pptx", tmp_path / "assets", limits, None)
        return [p for p in problems if p.code == "deck.box_overlap"]

    assert overlaps(29) and not overlaps(30)


def test_a_cutout_of_a_light_subject_is_solid():
    # the real case: a white character on a pale picture used to come out grey and see-through
    from clinicle_app.documents.html_deck import remove_background

    source = Image.open(Path(__file__).parent / "fixtures/designed/character.jpg")
    character = source.crop((150, 0, source.width, source.height))
    alpha = remove_background(character).getchannel("A")
    seen = [v for v in alpha.getdata() if v > 0]

    assert sum(v == 255 for v in seen) / len(seen) > 0.6, "mostly opaque"
    assert alpha.getpixel((2, 2)) == 0  # the corner is background
    # the pale face inside the ring has no holes
    face = [(x, y) for x in range(40, 91, 6) for y in range(40, 91, 6)]
    assert all(alpha.getpixel(p) == 255 for p in face)


def test_a_script_does_not_run_and_is_reported(tmp_path):
    prs, problems = deck(
        tmp_path,
        "<p>Kept</p><script>const d = document.createElement('div'); d.textContent = 'Added';"
        "d.style.cssText = 'width:100px;height:100px;background:red'; document.body.append(d)"
        "</script>",
    )

    assert [s.text_frame.text for s in texts(prs.slides[0])] == ["Kept"]  # pyright: ignore[reportAttributeAccessIssue]
    assert shapes(prs.slides[0]) == []
    assert problems == ['slide 1: "<script>" is not allowed and was removed']


def test_fidelity_corners_highlights_lists_breaks_shadows_and_alignment(tmp_path):
    prs, problems = deck(
        tmp_path,
        """
        <div style="position:absolute;left:64px;top:64px;width:300px;height:160px;
          background:#1e3a8a;border-radius:24px 24px 0 0"></div>
        <div style="position:absolute;left:400px;top:64px;width:300px;height:160px;
          background:#1e3a8a;border-radius:24px 8px 0 0"></div>
        <p style="position:absolute;left:64px;top:260px;margin:0;font-size:24px">A
          <span style="background:#fde68a;border-radius:12px;padding:2px 10px">pill</span> word</p>
        <ul style="position:absolute;left:64px;top:320px;margin:0;font-size:20px">
          <li>First</li><li>Second</li></ul>
        <ol style="position:absolute;left:400px;top:320px;margin:0;font-size:20px">
          <li>Alpha</li><li>Beta</li></ol>
        <p style="position:absolute;left:64px;top:440px;margin:0;font-size:20px">Line one<br>Line two</p>
        <p style="position:absolute;left:400px;top:440px;margin:0;font-size:28px;
          text-shadow:0 2px 6px rgba(0,0,0,.4)">Shadow</p>
        <p style="position:absolute;left:700px;top:440px;width:300px;margin:0;font-size:20px;
          text-align:justify">Justified words that wrap onto a second line here</p>
        <div style="position:absolute;left:64px;top:560px;opacity:.5">
          <div style="width:100px;height:60px;background:#000"></div></div>
        """,
    )

    assert problems == []
    slide = prs.slides[0]
    top_only, mixed, highlight, half = shapes(slide)
    assert geometry(top_only) == "round2SameRect"
    assert geometry(mixed) == "roundRect"
    assert geometry(highlight) == "roundRect"
    alpha = half._element.spPr.find(qn("a:solidFill")).find(".//" + qn("a:alpha"))  # pyright: ignore[reportOptionalMemberAccess]
    assert alpha.get("val") == "50000"  # pyright: ignore[reportOptionalMemberAccess]
    words = {s.text_frame.text: s for s in texts(slide)}  # pyright: ignore[reportAttributeAccessIssue]
    pill = words["A \xa0pill\xa0 word"]  # the span's padding: a no-break space each side
    assert {"• First", "• Second", "1. Alpha", "2. Beta"} <= set(words)
    assert pill.left < highlight.left < highlight.left + highlight.width < pill.left + pill.width
    assert abs(px(highlight.top + highlight.height / 2) - px(pill.top + pill.height / 2)) < 6
    assert words["Line one\x0bLine two"]._element.find(".//" + qn("a:br")) is not None
    shadow = runs(words["Shadow"])[0].find(qn("a:rPr"))
    assert shadow.find(".//" + qn("a:outerShdw")) is not None  # pyright: ignore[reportOptionalMemberAccess]
    justified = next(s for t, s in words.items() if t.startswith("Justified"))
    assert justified._element.find(".//" + qn("a:pPr")).get("algn") == "l"  # pyright: ignore[reportOptionalMemberAccess]


def test_object_position_and_background_images_are_cropped(tmp_path):
    uploads = upload(tmp_path / "assets", Image.new("RGB", (400, 200), "#2563eb"))

    prs, problems = deck(
        tmp_path,
        f"""
        <img src="upload:{UPLOAD}" style="position:absolute;left:64px;top:64px;width:200px;
          height:200px;object-fit:cover;object-position:left top">
        <div style="position:absolute;left:400px;top:64px;width:200px;height:200px;
          background:url(upload:{UPLOAD}) center/cover"></div>
        """,
        uploads=uploads,
    )

    assert problems == []
    left, background = [s for s in prs.slides[0].shapes if s.shape_type == 13]
    assert (left.crop_left, left.crop_right) == (0, pytest.approx(0.5))  # pyright: ignore[reportAttributeAccessIssue]
    assert (background.crop_left, background.crop_right) == (pytest.approx(0.25),) * 2  # pyright: ignore[reportAttributeAccessIssue]


def slides(n):
    return [
        {"html": f'<h1 style="margin:64px;font-size:64px">Slide {i}</h1>', "notes": f"n{i}"} for i in range(1, n + 1)
    ]


@pytest.mark.parametrize("count, images, size", [(3, 3, (1024, 576)), (9, 3, (1280, 720))])
def test_design_writes_the_deck_preview_review_images_and_report(job, count, images, size):
    done = design_job(job, {"title": "Q3 review", "slides": slides(count)})

    assert done.report == {
        "ok": True,
        "kind": "presentation",
        "file": "q3-review.pptx",
        "preview": "q3-review.preview.pdf",
        "pages": count,
        "problems": [],
        "images": [f"review-{i}.png" for i in range(1, images + 1)],
        "missing": [],
    }
    assert len(Presentation(done.out / "q3-review.pptx").slides) == count  # pyright: ignore[reportArgumentType]
    for name in done.report["images"]:
        assert Image.open(done.out / name).size == size
        assert (done.out / name).stat().st_size < 1.5 * 1024 * 1024


def test_design_reports_the_numbers_of_the_slides_the_person_did_not_give(job):
    html = '<h1 style="margin:64px;font-size:64px">Open 09:00 to 17:00</h1>'

    done = design_job(job, {"title": "Hours", "slides": [{"html": html}]}, userText="we open at nine")

    assert [p["text"] for p in done.report["problems"] if p["code"] == "facts.unsupported"] == [
        'these numbers are not in what the user gave: "17:00"; remove them, or, if the user asked for examples, '
        "mark them as example figures"
    ]
    assert done.report["ok"] is False


@pytest.mark.parametrize(
    "change, error",
    [
        ({"slides": slides(21)}, "the deck has 21 slides; at most 20 are allowed"),
        ({"slides": [{"html": ""}]}, "slides[0].html: String should have at least 1 character"),
        (
            {"slides": [{"html": "x" * 15001}]},
            "slides[0].html is longer than 15000 characters; shorten it",
        ),
        ({"css": "x" * 15001}, "css is longer than 15000 characters; shorten it"),
        (
            {"css": "x" * 15000, "slides": [{"html": "x" * 15000}] * 13},
            "the slides and css are longer than 200000 characters in all; shorten them",
        ),
    ],
)
def test_design_refuses_an_invalid_spec_with_readable_errors(job, change, error):
    done = design_job(job, {"title": "t", "slides": slides(1)} | change)

    assert done.report["ok"] is False and error in done.report["errors"], done.report


def test_the_designed_fixtures_are_valid_decks():
    for fixture in DESIGNED.glob("*.json"):
        DesignedDeckSpec.model_validate(json.loads(fixture.read_text(encoding="utf-8")))


def test_fonts_lists_the_families_and_they_reach_the_pptx(tmp_path):
    families = html_deck.fonts()
    added = {"Montserrat", "Noto Serif Display", "Cairo", "Tajawal"}
    assert "Playfair Display" not in families  # its licence reserves the name; see the Dockerfile
    assert added | {"Inter", "Nunito", "IBM Plex Sans", "IBM Plex Sans Arabic"} <= set(families)
    prs, problems = deck(
        tmp_path,
        """
        <h1 style="margin:64px;font:700 56px Montserrat">Montserrat</h1>
        <h2 style="margin:64px;font:600 48px Cairo">القاهرة</h2>
        """,
    )

    assert problems == []
    faces = [
        (r.find(qn("a:rPr")).find(qn("a:latin")).get("typeface"),  # pyright: ignore[reportOptionalMemberAccess]
         r.find(qn("a:rPr")).find(qn("a:cs")).get("typeface"))  # pyright: ignore[reportOptionalMemberAccess]
        for box in texts(prs.slides[0]) for r in runs(box)
    ]  # fmt: skip
    assert faces == [("Montserrat", "IBM Plex Sans Arabic"), ("Cairo SemiBold", "Cairo SemiBold")]


@pytest.mark.parametrize(
    "name, shapes_per_slide", [("dark-finance-en", [4, 18, 15, 18]), ("wellbeing-ar", [7, 15, 12])]
)
def test_the_prototype_decks_render_without_problems(tmp_path, name, shapes_per_slide):
    data = json.loads((DESIGNED / f"{name}.json").read_text(encoding="utf-8"))
    out = tmp_path / "deck.pptx"

    problems = html_deck.render(DesignedDeckSpec.model_validate(data), out, tmp_path / "assets", LIMITS, None)

    assert problems == []
    assert [len(s.shapes) for s in Presentation(out).slides] == shapes_per_slide


def test_a_background_image_outside_the_allowed_folders_is_not_embedded(tmp_path):
    outside = tmp_path / "outside.png"
    Image.new("RGB", (40, 40), "#dc2626").save(outside)

    prs, problems = deck(
        tmp_path,
        f'<div style="width:400px;height:300px;background-image:url({outside.as_uri()});background-size:cover"></div>',
    )

    assert [s for s in prs.slides[0].shapes if s.shape_type == 13] == []
    assert problems == [f'slide 1: external or local files are not allowed: "{outside.as_uri()}"']


def test_a_background_image_that_is_not_a_picture_is_a_problem_not_a_crash(tmp_path):
    (tmp_path / "assets").mkdir()
    (tmp_path / "assets" / f"{UPLOAD}.pdf").write_bytes(b"%PDF-1.4\n%not a picture\n")

    prs, problems = deck(
        tmp_path,
        f'<div style="width:400px;height:300px;background-image:url(upload:{UPLOAD});'
        'background-size:cover"></div><p>Kept</p>',
        uploads=tmp_path / "assets",
    )

    assert [s.text_frame.text for s in texts(prs.slides[0])] == ["Kept"]  # pyright: ignore[reportAttributeAccessIssue]
    assert [s for s in prs.slides[0].shapes if s.shape_type == 13] == []
    assert len(problems) == 1 and problems[0].startswith(
        f'slide 1: uploaded file "{UPLOAD}" is not a picture that opens'
    ), problems


def test_the_fonts_are_embedded_cut_to_the_deck_characters(tmp_path):
    from fontTools.ttLib import TTFont

    from clinicle_app.documents.fontembed import fntdata_ttf

    prs, problems = deck(
        tmp_path,
        '<h1 style="font-family:Nunito;font-weight:800">Headline</h1>'
        '<p style="font-family:Inter">Body <b>bold</b></p>'
        '<p style="font-family:Cairo">مرحبا</p>',
    )

    assert problems == []
    root = prs.part._element
    assert (root.get("embedTrueTypeFonts"), root.get("saveSubsetFonts")) == ("1", "1")
    listed = {
        e.find(qn("p:font")).get("typeface"): [c.tag.split("}")[1] for c in e][1:]  # pyright: ignore[reportOptionalMemberAccess]
        for e in root.find(qn("p:embeddedFontLst"))  # pyright: ignore[reportOptionalIterable]
    }
    assert listed["Nunito ExtraBold"] == ["regular"]
    assert listed["Inter"] == ["regular", "bold"]
    assert "Cairo" in listed
    parts = {rel.target_part.partname: rel.target_part for rel in prs.part.rels.values()
             if rel.reltype.endswith("/font")}  # fmt: skip
    assert parts and all(p.content_type == "application/x-fontdata" for p in parts.values())
    for part in parts.values():
        font = TTFont(io.BytesIO(fntdata_ttf(part.blob)))
        assert len(font.getGlyphOrder()) < 200  # a subset, not the whole font
    nunito = [p for p in parts.values() if b"N\x00u\x00n\x00i\x00t\x00o\x00" in p.blob[:400]]
    cmap = TTFont(io.BytesIO(fntdata_ttf(nunito[0].blob))).getBestCmap()
    assert {ord(c) for c in "Headline"} <= set(cmap) and ord("Z") not in cmap


@pytest.mark.parametrize("typeface", ["Montserrat", "Tajawal", "IBM Plex Sans Arabic", "Nunito"])
def test_the_embedded_regular_face_is_that_typeface_at_its_regular_weight(typeface):
    # fontconfig lists every weight file under the base family too; the right file must win
    from fontTools.ttLib import TTFont

    from clinicle_app.documents.fontembed import face_file

    font = TTFont(face_file(typeface, False))
    assert font["name"].getDebugName(1) == typeface  # pyright: ignore[reportAttributeAccessIssue]
    assert font["OS/2"].usWeightClass == 400  # pyright: ignore[reportAttributeAccessIssue]
