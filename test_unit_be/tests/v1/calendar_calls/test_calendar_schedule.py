"""Calendar call schedule cleaning."""

import pytest

from app.common.business_exceptions import BadRequestError
from app.v1.calendar_calls.services import CalendarCallService


def test_clean_schedule_once():
    cleaned = CalendarCallService._clean_schedule({"type": "once", "at": 1_700_000_000_000})
    assert cleaned == {"type": "once", "at": 1_700_000_000_000}


def test_clean_schedule_daily():
    cleaned = CalendarCallService._clean_schedule(
        {"type": "daily", "time": "09:30", "weekdays": [1, 3, 1]}
    )
    assert cleaned == {"type": "daily", "time": "09:30", "weekdays": [1, 3]}


def test_clean_schedule_rejects_bad_time():
    with pytest.raises(BadRequestError):
        CalendarCallService._clean_schedule({"type": "daily", "time": "25:00", "weekdays": [1]})
