"""Removing identifiers from text before it reaches a model or a log: a port of
be/ai/server/data-protection/deidentify.ts.

The patterns are the TypeScript source's, character for character, compiled by core/jsregex.py with Node's meaning
(its Unicode tables, its case folding, ASCII `\\b` and `\\d`, JavaScript whitespace). Offsets and the 24-character
windows around a number run are measured as JavaScript measures them (UTF-16 code units) where it matters.

Every step takes time linear in the text (tests/unit/test_dataprotection_linear.py), as the TypeScript's does.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from functools import partial
from typing import Final

from ..core.jscompat import js_lower, js_slice, js_trim
from ..core.jsregex import js_regex, translate
from ..core.redact import Held, identity, redact_secrets_in_text

EMAIL_LOCAL: Final = js_regex(r"[\p{L}\p{N}_.%+-]+", "gu")
EMAIL_DOMAIN: Final = js_regex(r"[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+", "u")  # sticky in Node: used with .match


def mask_emails(text: str, on_email: Callable[[], None]) -> str:
    """deidentify.ts maskEmails: replaces exactly what
    `/[\\p{L}\\p{N}_.%+-]+@[\\p{L}\\p{N}-]+(?:\\.[\\p{L}\\p{N}-]+)+/gu` matches, in time linear in the text."""
    if "@" not in text:
        return text
    out: list[str] = []
    kept = 0
    local = EMAIL_LOCAL.search(text)
    while local:
        at = resume = local.end()
        if text.startswith("@", at):
            domain = EMAIL_DOMAIN.match(text, at + 1)
            if domain:
                out.append(f"{text[kept : local.start()]}[EMAIL]")
                kept = resume = domain.end()
                on_email()
        local = EMAIL_LOCAL.search(text, resume)
    out.append(text[kept:])
    return "".join(out)


PROTECTED: Final = js_regex(
    r"(\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b|\[[\da-z][\w.-]{0,79}[#:]v\d{1,6}:\d{1,6}\]"
    r"|\b(?:19|20)\d{2}([-/.])\d{1,2}\2\d{1,2}\b|\b\d{1,2}([-/.])\d{1,2}\3(?:19|20)\d{2}\b)",
    "gi",
)
LONG_ID: Final = js_regex(r"(?<![\p{L}\p{N}_+])(?<!\d\.)\d{9,}(?![\p{L}\p{N}_])(?!\.\d)", "gu")
PHONE: Final = js_regex("(?<![\\p{L}\\p{N}_])(?:\\+|\\(\\+?)?\\d[\\d \\t().\u2013-]*\\d(?![\\p{L}\\p{N}_])", "gu")
RANGE: Final = js_regex("^([1-9]\\d*(?:\\.\\d+)?)\\s*[-\u2013]\\s*([1-9]\\d*(?:\\.\\d+)?)$", "u")
RANGE_BEFORE: Final = js_regex(
    "\\b(?:cpt|icd(?:-?1[01])?|hcpcs|codes?|range|ranges|between|ages?|doses?|levels?)\\s*:?\\s*$|[$\u20ac\u00a3]\\s*$",
    "iu",
)
RANGE_AFTER: Final = js_regex(
    "^\\s*(?:%|\\/|[x\u00d7]\\s?10\\^?|(?:per|mg|mcg|\u00b5g|g|kg|ng|ml|l|dl|mmol|\u00b5mol|umol|meq|iu|units?|cells|mm"
    "|cm|m|km|mmhg|bpm|kcal|cal|\u00b0c|\u00b0f|seconds?|minutes?|hours?|days?|weeks?|months?|years?|usd|sar|aed|jod"
    "|eur|gbp|patients|beds|visits|steps)\\b(?!-))",
    "iu",
)

SEP: Final = r"\s*[:#=]\s*|\s+"
CODE: Final = r"(?=[A-Za-z/-]*\d)[A-Za-z0-9][A-Za-z0-9/-]{2,24}"
MONTH: Final = (
    "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?"
    "|nov(?:ember)?|dec(?:ember)?"
)
DATE: Final = (
    "(?:[\\d\u0660-\u0669]{4}[-/.][\\d\u0660-\u0669]{1,2}[-/.][\\d\u0660-\u0669]{1,2}"
    "|[\\d\u0660-\u0669]{1,2}[-/.][\\d\u0660-\u0669]{1,2}[-/.][\\d\u0660-\u0669]{2,4}"
    f"|\\d{{1,2}}\\s+(?:{MONTH})\\.?,?\\s+\\d{{4}}|(?:{MONTH})\\.?\\s+\\d{{1,2}},?\\s+\\d{{4}})"
)


def labels(*phrases: str) -> str:
    """deidentify.ts labels: each phrase's letters either case, an apostrophe either kind, words apart by \\s+."""

    def word(text: str) -> str:
        text = re.sub("[a-z]", lambda match: f"[{match[0]}{match[0].upper()}]", text)
        return text.replace("'", "['\u2019]").replace(".", "\\.")

    return "|".join(r"\s+".join(word(part) for part in phrase.split(" ")) for phrase in phrases)


NAME_WORD: Final = "(?:[\\p{Lu}]\\.|[\\p{Lu}][\\p{L}'\u2019-]*)"
PERSON: Final = (
    f"(?:{NAME_WORD}|\\p{{Script=Arabic}}+)(?:\\s+(?:{NAME_WORD}|\\p{{Script=Arabic}}+"
    "|(?:bin|bint|ibn|al|el|abu|van|de|da)(?=\\s))){0,5}"
)

NOT_A_NAME: Final = frozenset({
    "Safety", "Education", "Care", "Record", "Records", "Portal", "Information", "Rights", "Experience", "Service",
    "Services", "Transport", "Identification", "Name", "Names", "Note", "Notes", "Leaflet", "Leaflets", "Satisfaction",
    "Flow", "Advocacy", "Liaison", "Relations", "Handover", "Consent", "Form", "Forms", "Policy", "Guide", "Guidelines",
    "Pathway", "Feedback", "Journey", "Admission", "Discharge", "Transfer", "Data", "Privacy", "Access", "Safety.",
    "Centre", "Center", "Support", "Group", "Groups", "Day",
})  # fmt: skip
NOT_A_NAME_LOWER: Final = frozenset(js_lower(word) for word in NOT_A_NAME)
NOT_AN_ARABIC_NAME: Final = frozenset({
    "\u064a\u062c\u0628", "\u0627\u0644\u0630\u064a", "\u0627\u0644\u062a\u064a", "\u0641\u064a", "\u0645\u0646",
    "\u0639\u0644\u0649", "\u0644\u062f\u064a\u0647", "\u0644\u062f\u064a\u0647\u0627", "\u0643\u0627\u0646",
    "\u0643\u0627\u0646\u062a", "\u0623\u0646", "\u0644\u0627", "\u0642\u062f", "\u0639\u0646\u062f",
    "\u064a\u0639\u0627\u0646\u064a", "\u062a\u0639\u0627\u0646\u064a", "\u0647\u0648", "\u0647\u064a",
    "\u0645\u0639", "\u0625\u0644\u0649", "\u0628\u0639\u062f", "\u0642\u0628\u0644", "\u064a\u062d\u062a\u0627\u062c",
    "\u062a\u062d\u062a\u0627\u062c", "\u064a\u0645\u0643\u0646", "\u0644\u0645", "\u0644\u0646",
})  # fmt: skip
_WHITESPACE_RUN: Final = re.compile(translate(r"\s+", "u"))


def first_word(value: str) -> str:
    return _WHITESPACE_RUN.split(js_trim(value))[0]


IDENTIFIED_LINE: Final = js_regex(r"\[(?:MRN|DOB|ID|DATE)\]", "u")


def identified_line_at(text: str) -> Callable[[int], bool]:
    """Whether the line of `text` holding an offset has an identifier, each line read once however often it is asked."""
    start, end, identified = 0, -1, False

    def identified_at(at: int) -> bool:
        nonlocal start, end, identified
        if at < start or at >= end:
            start = text.rfind("\n", 0, at + 1) + 1
            end = text.find("\n", at)
            if end < 0:
                end = len(text)
            identified = IDENTIFIED_LINE.search(text[start:end]) is not None
        return identified

    return identified_at


Keep = Callable[[str, Callable[[], bool]], bool]


@dataclass(frozen=True)
class Labelled:
    kind: str
    pattern: re.Pattern[str]
    token: str
    keep: Keep | None = None


_ARABIC_NAME_LABEL: Final = "((?:\u0627\u0644\u0645\u0631\u064a\u0636|\u0627\u0644\u0645\u0631\u064a\u0636\u0629)\\s+)"
LABELLED: Final = (
    Labelled(
        "mrn",
        js_regex(
            r"(\b(?:mrn|medical\s+record(?:\s+(?:number|no\.?|#))?|file\s+(?:number|no\.?|#)|patient\s+(?:id|number|no\.?|#)"
            r"|hospital\s+(?:number|no\.?|#)|chart\s+(?:number|no\.?|#))(?:" + SEP + ")"
            "|(?:\u0631\u0642\u0645\\s+\u0627\u0644\u0645\u0644\u0641|\u0627\u0644\u0631\u0642\u0645\\s+\u0627\u0644\u0637\u0628\u064a"
            "|\u0631\u0642\u0645\\s+\u0627\u0644\u0645\u0631\u064a\u0636)\\s*(?:[:#=]\\s*)?)(" + CODE + ")",
            "giu",
        ),
        "[MRN]",
    ),
    Labelled(
        "mrn",
        js_regex(
            r"(\b(?:[Ff]ile|[Rr]ecord|[Cc]ase)\s*(?:(?:[Nn]o\.?|[Nn]umber|#)\s*)?(?:[:#=]\s*)?)(\d{5,}[A-Za-z0-9-]*)",
            "gu",
        ),
        "[MRN]",
    ),
    Labelled(
        "id",
        js_regex(
            r"(\b(?:national\s+id(?:\s+(?:number|no\.?))?|civil\s+id|iqama(?:\s+(?:number|no\.?))?|emirates\s+id"
            r"|passport(?:\s+(?:number|no\.?|#))?|ssn|social\s+security(?:\s+number)?)(?:" + SEP + ")"
            "|(?:\u0631\u0642\u0645\\s+\u0627\u0644\u0647\u0648\u064a\u0629|\u0627\u0644\u0647\u0648\u064a\u0629\\s+"
            "\u0627\u0644\u0648\u0637\u0646\u064a\u0629|\u0631\u0642\u0645\\s+\u0627\u0644\u0625\u0642\u0627\u0645\u0629)"
            "\\s*(?:[:#=]\\s*)?)(" + CODE + ")",
            "giu",
        ),
        "[ID]",
    ),
    Labelled(
        "dob",
        js_regex(
            r"(\b(?:dob|d\.o\.b\.?|date\s+of\s+birth|birth\s*date|born(?:\s+on)?)(?:" + SEP + r")|\bbirth\s*[:=]\s*"
            "|\u062a\u0627\u0631\u064a\u062e\\s+\u0627\u0644\u0645\u064a\u0644\u0627\u062f\\s*(?:[:=]\\s*)?)("
            + DATE
            + ")",
            "giu",
        ),
        "[DOB]",
    ),
    Labelled("dob", js_regex(r"(\b[Bb]orn\s+in\s+)((?:19|20)\d{2})\b", "gu"), "[DOB]"),
    Labelled(
        "date",
        js_regex(
            r"(\b(?:admitted(?:\s+on)?|admission(?:\s+date)?|discharged(?:\s+on)?|discharge\s+date|visit\s+date"
            r"|date\s+of\s+(?:visit|service|admission|discharge)|seen\s+on|appointment(?:\s+date)?)(?:" + SEP + ")"
            "|\u062a\u0627\u0631\u064a\u062e\\s+(?:\u0627\u0644\u062f\u062e\u0648\u0644|\u0627\u0644\u062e\u0631\u0648\u062c"
            "|\u0627\u0644\u0632\u064a\u0627\u0631\u0629)\\s*(?:[:=]\\s*)?)(" + DATE + ")",
            "giu",
        ),
        "[DATE]",
    ),
    Labelled(
        "address",
        js_regex(
            "(\\b(?:home\\s+address|address|residence)\\s*[:=]\\s*|\u0627\u0644\u0639\u0646\u0648\u0627\u0646\\s*[:=]\\s*)"
            "([^;\\n|[]{3,160})",
            "giu",
        ),
        "[ADDRESS]",
    ),
    Labelled(
        "address",
        js_regex(
            "(\\b)((?:P\\.?\\s?O\\.?\\s?Box|\u0635\\.?\\s?\u0628\\.?)\\s*\\d{2,8}|(?:Building|Bldg\\.?|House|Villa|Flat|Apt\\.?)"
            "\\s+\\d+[A-Za-z]?,?\\s+[\\p{L}\\d' -]{2,60}?\\b(?:Street|St|Road|Rd|Avenue|Ave|District)\\b\\.?)",
            "gu",
        ),
        "[ADDRESS]",
    ),
    Labelled(
        "address",
        js_regex(
            r"(\b(?:lives|living|resides|residing)\s+(?:at|in|on)\s+|\b[Rr]esident\s+of\s+|\bhome\s+is\s+(?:at|in)\s+)"
            r"(\d[^;\n|.[]{2,120})",
            "gu",
        ),
        "[ADDRESS]",
    ),
    Labelled(
        "name",
        js_regex(
            r"(\b(?:"
            + labels(
                "patient's name",
                "patient name",
                "name of the patient",
                "name of patient",
                "full name",
                "next of kin",
                "guardian's name",
                "guardian",
                "mother's name",
                "patient",
                "pt",
            )
            + r")\s*[:=]\s*|(?:"
            "\u0627\u0633\u0645\\s+\u0627\u0644\u0645\u0631\u064a\u0636|\u0627\u0644\u0645\u0631\u064a\u0636"
            "|\u0627\u0633\u0645\\s+\u0627\u0644\u0623\u0645)\\s*[:=]\\s*)(" + PERSON + ")",
            "gu",
        ),
        "[NAME]",
    ),
    Labelled(
        "name",
        js_regex(r"(\b(?:Patient|PATIENT|Pt\.?|PT\.?|Next\s+of\s+kin)\s+)(" + PERSON + ")", "gu"),
        "[NAME]",
        lambda value, _identified_line: js_lower(first_word(value)) in NOT_A_NAME_LOWER,
    ),
    Labelled(
        "name",
        js_regex(_ARABIC_NAME_LABEL + r"(\p{Script=Arabic}+(?:\s+\p{Script=Arabic}+){0,3})", "gu"),
        "[NAME]",
        lambda value, identified_line: first_word(value) in NOT_AN_ARABIC_NAME or not identified_line(),
    ),
    Labelled("name", js_regex(r"(\b(?:Dr|DR|Prof|Nurse|Sister)\.?\s+)(" + PERSON + ")", "gu"), "[NAME]"),
    Labelled("name", js_regex(r"(\b(?:belongs\s+to|named|for\s+patient)\s+)(" + PERSON + ")", "gu"), "[NAME]"),
    Labelled("name", js_regex(r"(\b(?:Mr|Mrs|Ms|Miss|Mx|MR|MRS|MS)\.?\s+)(" + PERSON + ")", "gu"), "[NAME]"),
)
PATIENT_CONTEXT: Final = js_regex(
    r"\[(?:MRN|DOB|ID)\]|\b(?:age|sex|gender|diagnosis|ward|bed)\s*[:=]"
    "|(?:\u0627\u0644\u0639\u0645\u0631|\u0627\u0644\u062c\u0646\u0633|\u0627\u0644\u062a\u0634\u062e\u064a\u0635"
    "|\u0627\u0644\u062c\u0646\u0627\u062d|\u0627\u0644\u0633\u0631\u064a\u0631)\\s*(?:[:=]\\s*)?[\\d\u0660-\u0669\\p{Script=Arabic}]",
    "iu",
)
BARE_NAME: Final = js_regex(
    r"(\b(?:" + labels("first name", "last name", "family name", "surname", "name") + r")\s*[:=]\s*"
    "|(?:\u0627\u0644\u0627\u0633\u0645|\u0627\u0633\u0645\\s+\u0627\u0644\u0639\u0627\u0626\u0644\u0629)\\s*[:=]\\s*)("
    + PERSON + ")",
    "gu",
)  # fmt: skip
IBAN: Final = js_regex(r"\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,4})?\b", "gu")
_FOUR_DIGITS: Final = js_regex(r"\d{4}", "u")
_TWO_TO_FOUR_DIGITS: Final = js_regex(r"^\d{2,4}$", "u")
_SEVEN_DIGITS: Final = js_regex(r"^\d{7}$", "u")
_NOT_A_DIGIT: Final = js_regex(r"\D", "g")
_DECIMAL: Final = js_regex(r"^\d+(?:\.\d+)?$", "")


def is_numeric_range(run: str, before: str, after: str) -> bool:
    """A run like `10-20` after a code or range word, or before a unit, is a range, not a phone number."""
    found = RANGE.search(run)
    if found is None or float(found[1]) >= float(found[2]):
        return False
    if _TWO_TO_FOUR_DIGITS.search(found[1]) and _SEVEN_DIGITS.search(found[2]):
        return False
    return bool(RANGE_BEFORE.search(js_slice(before, -24)) or RANGE_AFTER.search(js_slice(after, 0, 24)))


def deidentify(text: str, held: Held = identity) -> dict[str, object]:
    """deidentify.ts deidentify: `{text, found}`, `found` counting each kind of identifier in the order first met.
    `held` is the server's held-secret scrub, which runs first as redactSecretsInText runs it."""
    found: dict[str, int] = {}

    def count(kind: str) -> None:
        found[kind] = found.get(kind, 0) + 1

    masked = redact_secrets_in_text(text, held)
    if masked != text:
        count("secret")

    masked = mask_emails(masked, lambda: count("email"))
    for labelled in LABELLED:
        identified_line = identified_line_at(masked)

        def replace(
            match: re.Match[str],
            labelled: Labelled = labelled,
            identified_line: Callable[[int], bool] = identified_line,
        ) -> str:
            label, value = match[1], match[2]
            if labelled.keep is not None and labelled.keep(value, partial(identified_line, match.start())):
                return match[0]
            count(labelled.kind)
            return f"{label}{labelled.token}"

        masked = labelled.pattern.sub(replace, masked)

    def bare_name(match: re.Match[str]) -> str:
        count("name")
        return f"{match[1]}[NAME]"

    masked = "\n".join(
        BARE_NAME.sub(bare_name, line) if PATIENT_CONTEXT.search(line) else line for line in masked.split("\n")
    )

    def iban(match: re.Match[str]) -> str:
        if not _FOUR_DIGITS.search(match[0][4:]):
            return match[0]
        count("iban")
        return "[IBAN]"

    masked = IBAN.sub(iban, masked)

    def long_id(_match: re.Match[str]) -> str:
        count("id")
        return "[ID]"

    def mask_numbers(part: str) -> str:
        part = LONG_ID.sub(long_id, part)

        def phone(match: re.Match[str], whole: str = part) -> str:
            run, at, end = match[0], match.start(), match.end()
            # is_numeric_range reads 24 units each side, which 24 characters always hold. Copying the whole rest of the
            # text for each run, as `whole.slice` reads in Node, would be quadratic in Python.
            if (
                len(_NOT_A_DIGIT.sub("", run)) < 7
                or _DECIMAL.search(run)
                or is_numeric_range(run, whole[max(at - 24, 0) : at], whole[end : end + 24])
            ):
                return run
            count("phone")
            return ("(" if run.startswith("(") and ")" not in run else "") + "[PHONE]"

        return PHONE.sub(phone, part)

    result: list[str] = []
    offset = 0
    for match in PROTECTED.finditer(masked):
        result.append(mask_numbers(masked[offset : match.start()]) + match[0])
        offset = match.end()
    result.append(mask_numbers(masked[offset:]))
    return {"text": "".join(result), "found": found}
