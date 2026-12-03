"""Best-effort English/Arabic identifier redaction (not PHI-certified)."""

from __future__ import annotations

import re
from dataclasses import dataclass

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
PHONE_RE = re.compile(r"(?<!\w)(?:\+?\d[\d\s().-]{7,}\d)(?!\w)")
LONG_ID_RE = re.compile(r"(?<!\w)\d{9,}(?!\w)")
ARABIC_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩", "0123456789")


@dataclass
class DeidentifyResult:
    text: str
    redaction_count: int


def deidentify_text(text: str) -> DeidentifyResult:
    """Replace common identifiers with placeholders. Content-free for audits."""
    if not text:
        return DeidentifyResult(text="", redaction_count=0)

    count = 0
    normalized = text.translate(ARABIC_DIGITS)

    def _email(match: re.Match[str]) -> str:
        nonlocal count
        count += 1
        return "[EMAIL]"

    def _phone(match: re.Match[str]) -> str:
        nonlocal count
        count += 1
        return "[PHONE]"

    def _long_id(match: re.Match[str]) -> str:
        nonlocal count
        count += 1
        return "[ID]"

    out = EMAIL_RE.sub(_email, normalized)
    # Long numeric IDs before phone patterns so 13+ digit account numbers are not
    # swallowed as loosely formatted phone numbers.
    out = LONG_ID_RE.sub(_long_id, out)
    out = PHONE_RE.sub(_phone, out)
    return DeidentifyResult(text=out, redaction_count=count)
