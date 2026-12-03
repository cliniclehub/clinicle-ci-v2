"""Browser sandbox policy: SSRF guard, allow-list, and profile mapping."""

from __future__ import annotations

import pytest

from app.common.business_exceptions import BadRequestError
from app.intelligence_runtime.browser.policy import (
    BrowserPolicy,
    browser_feature_enabled,
    host_matches,
    validate_url,
)


def _resolver(mapping):
    return lambda host: mapping.get(host, [])


def test_allows_public_host():
    policy = BrowserPolicy()
    url = validate_url("https://example.com/path", policy, _resolver({"example.com": ["93.184.216.34"]}))
    assert url == "https://example.com/path"


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "ftp://example.com/x",
        "javascript:alert(1)",
        "http://localhost:8000/admin",
        "http://127.0.0.1/",
        "http://10.0.0.5/",
        "http://169.254.169.254/latest/meta-data",
        "http://[::1]/",
        "https://user:pass@example.com/",
        "http://service.internal/",
    ],
)
def test_blocks_dangerous_urls(url):
    with pytest.raises(BadRequestError):
        validate_url(url, BrowserPolicy(), _resolver({}))


def test_blocks_hostname_resolving_to_private_ip():
    with pytest.raises(BadRequestError):
        validate_url("https://evil.example/", BrowserPolicy(), _resolver({"evil.example": ["10.1.2.3"]}))


def test_blocks_unresolvable_host():
    with pytest.raises(BadRequestError):
        validate_url("https://nope.example/", BrowserPolicy(), _resolver({}))


def test_allow_list_enforced_with_subdomains():
    policy = BrowserPolicy(allowed_domains=["clinic.org"])
    resolver = _resolver({"app.clinic.org": ["8.8.8.8"], "other.com": ["8.8.4.4"]})
    assert validate_url("https://app.clinic.org/", policy, resolver)
    with pytest.raises(BadRequestError):
        validate_url("https://other.com/", policy, resolver)
    assert host_matches("clinic.org", ["clinic.org"])
    assert not host_matches("notclinic.org", ["clinic.org"])


def test_private_network_override_for_local_dev():
    policy = BrowserPolicy(allow_private_network=True)
    assert validate_url("http://localhost:3000/", policy, _resolver({}))


def test_profile_mapping_accepts_camel_and_snake():
    camel = BrowserPolicy.from_profile(
        {"allowedDomains": ["A.com"], "viewportWidth": 800, "viewportHeight": 600, "recordSteps": True}
    )
    assert camel.allowed_domains == ["a.com"]
    assert camel.viewport_width == 800 and camel.record_steps is True
    snake = BrowserPolicy.from_profile({"allowed_domains": ["b.com"], "max_actions": 5000})
    assert snake.allowed_domains == ["b.com"]
    assert snake.max_actions == 500  # hard cap


def test_feature_flag_default_off(monkeypatch):
    monkeypatch.delenv("INTELLIGENCE_BROWSER_ENABLED", raising=False)
    assert browser_feature_enabled() is False
    monkeypatch.setenv("INTELLIGENCE_BROWSER_ENABLED", "true")
    assert browser_feature_enabled() is True
