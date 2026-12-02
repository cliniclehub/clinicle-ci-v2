"""The fact check: numbers in a file's visible text that the person did not give."""

from clinicle_app.documents import facts, worker
from clinicle_app.documents.api import RenderRequest
from clinicle_app.documents.deckplan import NUMBER_WORDS
from clinicle_app.documents.messages import Problem

LABELS = ("Example figures", "أرقام توضيحية")


def unsupported(
    output: str, given: str, limit: int = 40, small: int = 10, year_window: int = 10, this_year: int | None = None
) -> list[str]:
    return facts.unsupported(
        output, given, LABELS, NUMBER_WORDS, limit, small=small, year_window=year_window, this_year=this_year
    )


def test_a_number_the_person_gave_passes_however_it_is_written():
    given = "The session costs SAR 1,200; we open at 8:30, 2.50 ml twice daily, call 050-123-4567"

    assert unsupported("Session: SAR 1200 | opens 08:30 | 2.5 ml | 0501234567", given) == []
    assert unsupported("Price 1,200 SAR", "the price is 1200") == []


def test_arabic_indic_digits_are_the_same_numbers():
    assert unsupported("السعر ١٬٢٠٠ ريال، الجرعة ٢٫٥ مل", "price 1,200 and dose 2.5 ml") == []
    assert unsupported("Price 1,200, dose 2.5 ml", "السعر ١٢٠٠ والجرعة ٢٫٥") == []
    assert unsupported("السعر ١٥٠٠ ريال", "السعر ١٢٠٠") == ["١٥٠٠"]


def test_a_phone_number_price_time_or_dose_not_given_is_reported_as_written_once():
    given = "Make a price list: consultation 200, cleaning 350"

    found = unsupported(
        "Consultation 200. Cleaning 350. Whitening 1,500. Call +966 11 234 5678 or 0501234567. "
        "Open 09:30-17:00. Take 500mg. Whitening 1,500.",
        given,
    )

    assert found == ["1,500", "+966", "11", "234", "5678", "0501234567", "09:30-17:00", "500mg"]
    assert unsupported("a b 11 12 13", "", limit=2) == ["11", "12"]


def test_small_counts_are_not_checked_and_years_only_when_the_person_gave_a_year():
    assert unsupported("Step 1 of 3: wait 10 minutes; 0 complaints", "") == []
    assert unsupported("Report 2026", "a report for this month") == ["2026"]
    assert unsupported("Report 2026, since 2019", "the 2025 report") == []
    assert unsupported("Report 2026, wait 45", "the 2025 report") == ["45"]


def test_a_file_that_marks_example_figures_is_not_checked():
    assert unsupported("Revenue 48,000. Example figures: replace them with your own", "a report") == []
    assert unsupported("الإيرادات ٤٨٠٠٠ (أرقام توضيحية)", "تقرير") == []
    assert unsupported("Revenue 48,000. Some figures are examples", "a report") == ["48,000"]


def test_a_specs_visible_text_and_numbers_count_and_its_settings_and_formulas_do_not():
    spec = {
        "title": "Prices 2026",
        "theme": "clinic",
        "style": {"base_size": 11, "primary": "#123456"},
        "blocks": [
            {"type": "heading", "level": 2, "text": "Fees"},
            {"type": "table", "columns": ["Item", "SAR"], "rows": [["Cleaning", 350], ["Whitening", 1500.0]]},
            {"type": "image", "path": "assets/a12.png", "width_cm": 14},
            {"type": "callout", "callout": {"title": "Call", "text": "0501234567"}},
        ],
        "sheets": [{"name": "S", "columns": [{"header": "Total", "width": 18}], "rows": [["=SUM(B2:B25)"]]}],
    }

    text = facts.spec_text(spec)

    assert unsupported(text, "") == ["2026", "350", "1500", "0501234567"]


def test_the_label_can_be_the_installations_word_and_a_request_without_the_persons_text_is_not_checked():
    limits = {"timeoutMs": 120_000, "convertTimeoutMs": 120_000, "maxFileBytes": 52_428_800, "queueMs": 0}
    request = RenderRequest.model_validate(
        {
            "kind": "pdf",
            "spec": {},
            "limits": {**limits, "maxProblems": 40, "paramChars": 200},
            "userText": "a report",
            "overrides": {"words": {"en": {"example_figures": "Sample numbers"}}},
        }
    )

    assert worker.fact_problems("Revenue 48,000 (sample numbers)", request) == []
    assert worker.fact_problems("Revenue 48,000; 52,000", request) == [
        Problem("facts.unsupported", {"numbers": "48,000; 52,000"})
    ]
    assert worker.fact_problems("Revenue 48,000", request.model_copy(update={"user_text": None})) == []


def test_a_percent_column_is_read_as_the_percent_it_shows():
    spec = {
        "sheets": [
            {
                "name": "Rooms",
                "columns": [{"header": "Room", "type": "text"}, {"header": "Used", "type": "percent"}],
                "rows": [["Room A", 0.94], ["Room B", 0.875], ["Room C", 0.4]],
            }
        ]
    }

    assert unsupported(facts.spec_text(spec), "Room A 94%, Room B 87.5%") == ["40"]


def test_a_phone_number_passes_however_its_digit_groups_are_spaced_or_its_country_code_written():
    assert unsupported("call 050 123 4567", "call 0501234567") == []
    assert unsupported("call 0501234567", "call 050 123 4567") == []
    assert unsupported("Phone +966 50 123 4567", "phone 0501234567") == []
    assert unsupported("call 0501234567", "call +966 50 123 4567") == []
    assert unsupported("call 050 123 4568", "call 0501234567") == ["050", "123", "4568"]


def test_a_date_in_words_or_a_12_hour_time_is_the_same_as_its_numbers():
    assert unsupported("Appointment 2026-11-26", "appointment on 26 November 2026") == []
    assert unsupported("Clinic hours 08:00-14:00", "we open 8am to 2pm") == []
    assert unsupported("Clinic hours 08:30-17:30", "we open 8:30 am to 5:30 pm") == []
    assert unsupported("12/30", "30 Dec") == []
    assert unsupported("الموعد 2026-11-26", "الموعد يوم ٢٦ نوفمبر", this_year=2026) == []
    assert unsupported("Appointment 2026-11-26", "appointment on 26 November", this_year=2026) == []
    assert unsupported("Clinic hours 08:00-15:00", "we open 8am to 2pm") == ["08:00-15:00"]


def test_a_total_of_the_numbers_before_it_passes():
    spec = {"rows": [["Consultation", 200], ["Cleaning", 350], ["Total", 550], ["Tax", 82.5]]}

    assert unsupported(facts.spec_text(spec), "consultation 200, cleaning 350, add a total") == ["82.5"]


def test_the_small_count_and_the_years_near_the_persons_can_be_set():
    assert unsupported("1950 SAR", "budget 2000 SAR") == ["1950"]
    assert unsupported("Report 2026, since 2019", "the 2025 report", year_window=3) == ["2019"]
    assert unsupported("Take 5 mg, wait 12 minutes", "", small=3) == ["5", "12"]
    assert unsupported("Take 5 mg, wait 12 minutes", "", small=20) == []


def test_the_installations_cutoffs_and_month_and_afternoon_words_reach_the_check():
    limits = {"timeoutMs": 120_000, "convertTimeoutMs": 120_000, "maxFileBytes": 52_428_800, "queueMs": 0}
    request = RenderRequest.model_validate(
        {
            "kind": "pdf",
            "spec": {},
            "limits": {**limits, "maxProblems": 40, "paramChars": 200, "factSmallCount": 3, "factYearWindow": 0},
            "userText": "on 26 Brumaire 2025 at 2 noonish",
            "overrides": {"coverage": {"monthWords": {"brumaire": "11"}, "pmWords": ["noonish"]}},
        }
    )

    assert worker.fact_problems("2025-11-26 14:00, 5 mg, since 2024", request) == [
        Problem("facts.unsupported", {"numbers": "5; 2024"})
    ]
