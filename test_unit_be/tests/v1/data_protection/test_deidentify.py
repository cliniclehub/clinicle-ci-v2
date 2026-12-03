"""Unit tests for best-effort de-identification helpers."""

from app.v1.data_protection.deidentify import deidentify_text


def test_deidentify_email_phone_and_long_id():
    result = deidentify_text(
        "Email a.b@clinic.example and call 555-123-4567 about account 9876543210123"
    )
    assert "[EMAIL]" in result.text
    assert "[PHONE]" in result.text
    assert "[ID]" in result.text
    assert result.redaction_count >= 3


def test_deidentify_empty():
    result = deidentify_text("")
    assert result.text == ""
    assert result.redaction_count == 0
