"""Alert threshold comparison helpers."""

from app.v1.intelligence_insights.services import InsightsService


def test_threshold_comparisons():
    assert InsightsService._threshold_met(10, "gte", 10) is True
    assert InsightsService._threshold_met(9, "gte", 10) is False
    assert InsightsService._threshold_met(5, "lte", 5) is True
    assert InsightsService._threshold_met(6, "lte", 5) is False
    assert InsightsService._threshold_met(3, "eq", 3) is True
    assert InsightsService._threshold_met(4, "eq", 3) is False
    assert InsightsService._threshold_met(1, "unknown", 1) is False
