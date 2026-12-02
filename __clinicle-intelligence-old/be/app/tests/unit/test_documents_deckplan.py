"""The designed deck's coverage check: which planned points the slides lost (ported from the reference deckplan)."""

from clinicle_app.documents import deckplan

COVERAGE = deckplan.Coverage(words_needed=0.5, words_with_numbers=1 / 3, min_word=3)


def slides(*htmls):
    return [{"html": h} for h in htmls]


PLAN = [
    {
        "title": "Treatment ladder",
        "points": ["SPF 50 three times a day", "TXA 250 mg twice daily for 12 weeks"],
    },
    {"title": "Prices", "points": ["DER-MEL SAR 1,200 per session"]},
]


def test_points_on_the_slides_are_covered_even_reworded_or_moved():
    deck = slides(
        "<div class='slide'><h1>Prices</h1><p>DER-MEL: <b>SAR 1,200</b> a session</p></div>",
        "<div class='slide'><h2>Ladder</h2><p>Sunscreen SPF 50, three times every day</p>"
        "<p>Oral TXA <span>250 mg</span> twice daily, 12 weeks</p></div>",
    )

    assert deckplan.missing(PLAN, deck, COVERAGE) == []


def test_a_dropped_point_or_a_changed_number_is_missing():
    deck = slides(
        "<div class='slide'><p>SPF 50 three times a day</p><p>TXA 500 mg twice daily for 12 weeks</p></div>",
        "<div class='slide'><p>Prices on request</p></div>",
    )

    assert deckplan.missing(PLAN, deck, COVERAGE) == [
        (1, "TXA 250 mg twice daily for 12 weeks"),
        (2, "DER-MEL SAR 1,200 per session"),
    ]


def test_text_in_css_notes_or_attributes_does_not_count():
    deck = [
        {
            "html": "<style>p::after{content:'SPF 50 three times a day'}</style>"
            "<img alt='TXA 250 mg twice daily for 12 weeks'>",
            "notes": "DER-MEL SAR 1,200 per session",
        },
    ]

    assert len(deckplan.missing(PLAN, deck, COVERAGE)) == 3


def test_arabic_matches_across_prefixes_spelling_and_digits():
    plan = [{"title": "الأسعار", "points": ["جلسة الليزر بسعر ١٢٠٠ ريال", "واقي الشمس بعد الجلسة"]}]
    deck = slides("<div class='slide'><p>سعر جلسة ليزر: 1200 ريال</p><p>استخدم الواقي من الشمس بعد كل جلسة</p></div>")

    assert deckplan.missing(plan, deck, COVERAGE) == []


def test_a_point_with_numbers_is_covered_by_its_numbers_whatever_the_wording():
    plan = [
        {
            "title": "Ladder",
            "points": ["SPF 50 three times a day", "TXA 250 mg twice daily for 12 weeks"],
        }
    ]
    deck = slides("<p>SPF 50 applied 3x daily</p><p>250 mg, 2× a day, 12 weeks</p>")

    assert deckplan.missing(plan, deck, COVERAGE) == []


def test_a_point_without_numbers_needs_half_its_words():
    plan = [{"title": "Rules", "points": ["No ablative lasers", "Classify epidermal dermal or mixed"]}]
    deck = slides("<p>Ablative lasers are never used</p><p>Types: epidermal</p>")

    assert deckplan.missing(plan, deck, COVERAGE) == [(1, "Classify epidermal dermal or mixed")]


def test_text_of_keeps_inline_tags_inside_a_word_and_blocks_apart():
    assert deckplan.text_of("<p>TXA <span>2</span>50 mg</p><p>daily</p>") == "TXA 250 mg daily"


def test_numbers_elsewhere_in_the_deck_do_not_cover_a_point_without_its_words():
    plan = [
        {
            "title": "Steps",
            "points": ["Step 2: apply hydroquinone at night", "Hydroquinone 4% cream"],
        }
    ]
    deck = slides("<p>Slide 4</p><p>Apply sunscreen twice</p>")

    assert len(deckplan.missing(plan, deck, COVERAGE)) == 2


def test_filler_words_do_not_count():
    plan = [{"title": "Rules", "points": ["Do not use on broken skin"]}]

    assert deckplan.missing(plan, slides("<p>Do not use the cream</p>"), COVERAGE) == [(1, "Do not use on broken skin")]


def test_number_formats_match():
    plan = [
        {
            "title": "T",
            "points": ["Open 08:30", "Dose 1.50 mg", "Spot size 3×4 cm", "السعر ۱۲۰۰ ريال"],
        }
    ]
    deck = slides("<p>Opens at 8:30</p><p>Dose: 1.5 mg</p><p>Spot size 3 × 4 cm</p><p>السعر ١٢٠٠ ريال</p>")

    assert deckplan.missing(plan, deck, COVERAGE) == []
    assert deckplan.missing([{"title": "T", "points": ["34 patients enrolled"]}], deck, COVERAGE) != []


def test_a_point_with_no_countable_words_is_missing_unless_its_text_is_on_the_slides():
    plan = [{"title": "Imaging", "points": ["CT", "ECG"]}]

    assert deckplan.missing(plan, slides("<p>Brain MRI and ECG at triage</p>"), COVERAGE) == [(1, "CT")]
    assert deckplan.missing(plan, slides("<p>CT head</p><p>ECG</p>"), COVERAGE) == []


def test_the_installations_lists_and_thresholds_replace_the_reference_ones():
    plan = [{"title": "Rules", "points": ["Apply sunscreen daily"]}]
    deck = slides("<p>Apply sunscreen</p>")
    strict = deckplan.Coverage(words_needed=1.0, words_with_numbers=1.0, min_word=3)
    fillers = deckplan.Coverage(words_needed=1.0, words_with_numbers=1.0, min_word=3, filler=["daily"])

    assert deckplan.missing(plan, deck, strict) == [(1, "Apply sunscreen daily")]
    assert deckplan.missing(plan, deck, fillers) == []
