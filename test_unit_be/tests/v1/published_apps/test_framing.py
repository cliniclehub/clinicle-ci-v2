"""Published apps framing helpers."""

from app.v1.published_apps.services import _is_public_host


def test_public_host_netlify_and_page():
    assert _is_public_host("https://bakery.netlify.app/menu")
    assert _is_public_host("https://abc123.mausbot.page/")
    assert not _is_public_host("https://evil.example.com/")
