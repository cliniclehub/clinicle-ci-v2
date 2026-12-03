"""Computer session control with an injected fake browser driver (no Playwright needed)."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

import pytest

from app.common.business_exceptions import BadRequestError, ConflictError
from app.intelligence_runtime.browser import driver as drv
from app.intelligence_runtime.browser.driver import BrowserDriver, DriverStatus, registry
from app.intelligence_runtime.browser.policy import BrowserPolicy
from app.v1.computer.schema import SessionActionRequest, SessionStartRequest
from app.v1.computer.services import ComputerSessionService


class FakeDriver(BrowserDriver):
    engine = "fake"

    def __init__(self, policy):
        self.policy = policy
        self.url = None
        self.closed = False
        self.typed = []

    def navigate(self, url):
        self.url = url
        return DriverStatus(url=url, title="Fake", engine="fake")

    def click(self, selector):
        return DriverStatus(url=self.url, title="Fake", engine="fake")

    def type_text(self, selector, text, *, submit=False):
        self.typed.append(text)
        return DriverStatus(url=self.url, title="Fake", engine="fake")

    def screenshot(self):
        return b"\x89PNG-fake"

    def extract_text(self, selector=None):
        return "page text"

    def status(self):
        return DriverStatus(url=self.url, title="Fake", engine="fake")

    def close(self):
        self.closed = True


def _row(**overrides):
    base = dict(
        id=uuid4(),
        organization_id=uuid4(),
        session_type="browser",
        status="idle",
        step_count=0,
        engine="none",
        current_url=None,
        current_title=None,
        last_action_at=None,
        last_error=None,
        started_at=None,
        stopped_at=None,
        profile_id=None,
        agent_id=None,
    )
    base.update(overrides)
    return SimpleNamespace(**base)


@pytest.fixture(autouse=True)
def _fake_driver():
    drv.set_driver_factory(lambda policy: FakeDriver(policy))
    yield
    registry.stop_all()
    drv.set_driver_factory(None)


def _db():
    db = MagicMock()
    db.add = MagicMock()
    return db


def _start(row, policy=None):
    db = _db()
    with patch.object(ComputerSessionService, "_get", return_value=row), patch.object(
        ComputerSessionService, "resolve_policy", return_value=policy or BrowserPolicy(allow_private_network=True)
    ), patch.object(ComputerSessionService, "_to", return_value="resp"):
        ComputerSessionService.start(db, row.organization_id, row.id, SessionStartRequest())
    return db


def test_start_marks_running_and_registers_live_session():
    row = _row()
    _start(row)
    assert row.status == "running"
    assert row.engine == "fake"
    assert registry.get(row.id) is not None


def test_double_start_conflicts():
    row = _row()
    _start(row)
    with patch.object(ComputerSessionService, "_get", return_value=row):
        with pytest.raises(ConflictError):
            ComputerSessionService.start(_db(), row.organization_id, row.id, SessionStartRequest())


def test_actions_update_status_and_store_evidence():
    row = _row()
    _start(row)
    db = _db()
    with patch.object(ComputerSessionService, "_get", return_value=row):
        nav = ComputerSessionService.execute_action(
            db, row.organization_id, row.id,
            SessionActionRequest(action="navigate", args={"url": "https://example.com"}),
        )
        shot = ComputerSessionService.execute_action(
            db, row.organization_id, row.id, SessionActionRequest(action="screenshot")
        )
        text = ComputerSessionService.execute_action(
            db, row.organization_id, row.id, SessionActionRequest(action="extract_text")
        )
    assert nav["url"] == "https://example.com"
    assert "artifactId" not in nav
    assert shot["sizeBytes"] == len(b"\x89PNG-fake")
    assert text["text"] == "page text"
    assert row.step_count == 3
    assert row.current_url == "https://example.com"
    # screenshot + text artifacts were persisted
    assert db.add.call_count == 2


def test_record_steps_never_persists_typed_text():
    row = _row()
    _start(row, BrowserPolicy(allow_private_network=True, record_steps=True))
    db = _db()
    with patch.object(ComputerSessionService, "_get", return_value=row):
        ComputerSessionService.execute_action(
            db, row.organization_id, row.id,
            SessionActionRequest(action="type", args={"selector": "#pw", "text": "hunter2"}),
        )
    artifact = db.add.call_args.args[0]
    assert artifact.kind == "step"
    assert "hunter2" not in str(artifact.detail)
    assert artifact.detail["args"]["textLength"] == 7


def test_action_budget_enforced():
    row = _row()
    _start(row, BrowserPolicy(allow_private_network=True, max_actions=1))
    with patch.object(ComputerSessionService, "_get", return_value=row):
        ComputerSessionService.execute_action(
            _db(), row.organization_id, row.id, SessionActionRequest(action="click", args={"selector": "a"})
        )
        with pytest.raises(BadRequestError):
            ComputerSessionService.execute_action(
                _db(), row.organization_id, row.id, SessionActionRequest(action="click", args={"selector": "a"})
            )


def test_selector_required_and_not_counted_against_budget():
    row = _row()
    _start(row)
    with patch.object(ComputerSessionService, "_get", return_value=row):
        with pytest.raises(BadRequestError):
            ComputerSessionService.execute_action(
                _db(), row.organization_id, row.id, SessionActionRequest(action="click", args={})
            )
    assert registry.get(row.id).actions == 0


def test_actions_require_running_session():
    row = _row()
    with patch.object(ComputerSessionService, "_get", return_value=row):
        with pytest.raises(BadRequestError):
            ComputerSessionService.execute_action(
                _db(), row.organization_id, row.id, SessionActionRequest(action="screenshot")
            )


def test_computer_type_sessions_reject_browser_actions():
    row = _row(session_type="computer", status="running")
    with patch.object(ComputerSessionService, "_get", return_value=row):
        with pytest.raises(BadRequestError):
            ComputerSessionService.execute_action(
                _db(), row.organization_id, row.id, SessionActionRequest(action="screenshot")
            )


def test_stop_closes_driver_and_marks_stopped():
    row = _row()
    _start(row)
    live = registry.get(row.id)
    db = _db()
    with patch.object(ComputerSessionService, "_get", return_value=row), patch.object(
        ComputerSessionService, "_to", return_value="resp"
    ):
        ComputerSessionService.stop(db, row.organization_id, row.id)
    assert row.status == "stopped"
    assert live.driver.closed is True
    assert registry.get(row.id) is None


def test_status_flags_lost_live_session():
    row = _row(status="running")
    db = _db()
    with patch.object(ComputerSessionService, "_get", return_value=row):
        status = ComputerSessionService.status(db, row.organization_id, row.id)
    assert status.live is False
    assert status.status == "error"


def test_resolve_policy_requires_flag(monkeypatch):
    monkeypatch.delenv("INTELLIGENCE_BROWSER_ENABLED", raising=False)
    with pytest.raises(BadRequestError):
        ComputerSessionService.resolve_policy(MagicMock(), uuid4(), None)


def test_resolve_policy_uses_desktop_profile(monkeypatch):
    monkeypatch.setenv("INTELLIGENCE_BROWSER_ENABLED", "true")
    settings = SimpleNamespace(
        desktops={
            "enabled": True,
            "defaultProfileId": "main",
            "profiles": [
                {"id": "main", "kind": "browser", "allowedDomains": ["clinic.org"], "recordSteps": True},
            ],
        }
    )
    db = MagicMock()
    db.query.return_value.filter.return_value.first.return_value = settings
    policy = ComputerSessionService.resolve_policy(db, uuid4(), None)
    assert policy.allowed_domains == ["clinic.org"]
    assert policy.record_steps is True


def test_resolve_policy_disabled_desktops(monkeypatch):
    monkeypatch.setenv("INTELLIGENCE_BROWSER_ENABLED", "true")
    db = MagicMock()
    db.query.return_value.filter.return_value.first.return_value = SimpleNamespace(desktops={"enabled": False})
    with pytest.raises(BadRequestError):
        ComputerSessionService.resolve_policy(db, uuid4(), None)
