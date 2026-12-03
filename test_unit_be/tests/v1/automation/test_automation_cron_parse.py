"""Automation cron expression parsing."""

from datetime import timedelta

import pytest

from app.common.business_exceptions import BadRequestError
from app.v1.automation.services import _parse_simple_interval


def test_parse_every_minutes_and_hours():
    assert _parse_simple_interval("every-15-minutes") == timedelta(minutes=15)
    assert _parse_simple_interval("every-2-hours") == timedelta(hours=2)
    assert _parse_simple_interval("*/10 * * * *") == timedelta(minutes=10)
    assert _parse_simple_interval("0 * * * *") == timedelta(hours=1)


def test_parse_invalid():
    with pytest.raises(BadRequestError):
        _parse_simple_interval("not-a-cron")
