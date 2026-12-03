"""CompanionService pairing, device auth, throttle with mocked DB."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest

from app.common.business_exceptions import AuthenticationError, NotFoundError, RateLimitError, ValidationError
from app.v1.companion import services as svc
from app.v1.companion.schema import PairingCreate, PairRequest
from app.v1.companion.services import CompanionService


def _q(row=None, *, count=0):
    q = MagicMock()
    q.filter.return_value = q
    q.order_by.return_value = q
    q.limit.return_value = q
    q.first.return_value = row
    q.count.return_value = count
    q.all.return_value = [row] if row else []
    return q


def _device(**overrides):
    now = datetime.now(timezone.utc)
    data = {
        "id": uuid4(),
        "organization_id": uuid4(),
        "user_id": uuid4(),
        "label": "Phone",
        "platform": "ios",
        "status": "pending",
        "pairing_code_hash": None,
        "pairing_expires_at": now + timedelta(minutes=5),
        "device_token_hash": None,
        "device_info": {},
        "paired_at": None,
        "last_seen_at": None,
        "revoked_at": None,
        "created_at": now,
    }
    data.update(overrides)
    return SimpleNamespace(**data)


def test_code_helpers():
    code = svc.generate_code()
    assert len(code) == svc.CODE_LENGTH
    assert set(code) <= set(svc.CODE_ALPHABET)
    assert svc.normalize_code("abcd-efgh ") == "ABCDEFGH"
    assert svc.format_code("ABCDEFGH") == "ABCD-EFGH"
    assert svc.generate_device_token().startswith("ccd_")


def test_create_pairing_returns_code_once_and_stores_only_hash():
    db = MagicMock()
    db.query.return_value = _q(count=0)
    captured = {}
    db.add.side_effect = lambda row: captured.setdefault("row", row)

    def _refresh(row):
        row.id = row.id or uuid4()
        row.created_at = datetime.now(timezone.utc)

    db.refresh.side_effect = _refresh
    org, user = uuid4(), uuid4()
    result = CompanionService.create_pairing(db, org, user, PairingCreate(label="My phone", platform="ios"))
    row = captured["row"]
    plain = svc.normalize_code(result.pairing_code)
    assert row.pairing_code_hash == svc.hash_secret(plain)
    assert plain not in (row.pairing_code_hash or "")
    assert result.device.status == "pending"
    assert result.device.organization_id == org
    db.commit.assert_called_once()


def test_create_pairing_caps_pending():
    db = MagicMock()
    db.query.return_value = _q(count=svc.MAX_PENDING_PER_ORG)
    with pytest.raises(RateLimitError):
        CompanionService.create_pairing(db, uuid4(), uuid4(), PairingCreate(label="x"))


def test_pair_success_issues_token_and_clears_code():
    plain = "ABCDEFGH"
    row = _device(pairing_code_hash=svc.hash_secret(plain))
    db = MagicMock()
    db.query.return_value = _q(row)
    result = CompanionService.pair(db, PairRequest(code="abcd-efgh", device_name="Ammar iPhone", platform="ios"))
    assert result.device_token.startswith("ccd_")
    assert row.status == "paired"
    assert row.pairing_code_hash is None
    assert row.device_token_hash == svc.hash_secret(result.device_token)
    assert row.label == "Ammar iPhone"


def test_pair_rejects_unknown_expired_and_malformed_codes():
    db = MagicMock()
    db.query.return_value = _q(None)
    with pytest.raises(ValidationError):
        CompanionService.pair(db, PairRequest(code="ABCDEFGH"))
    with pytest.raises(ValidationError):
        CompanionService.pair(db, PairRequest(code="ABCD"))
    expired = _device(pairing_expires_at=datetime.now(timezone.utc) - timedelta(seconds=1))
    db.query.return_value = _q(expired)
    with pytest.raises(ValidationError):
        CompanionService.pair(db, PairRequest(code="ABCDEFGH"))
    db.commit.assert_not_called()


def test_expired_pending_reports_expired_status():
    row = _device(pairing_expires_at=datetime.now(timezone.utc) - timedelta(minutes=1))
    assert CompanionService._to_response(row).status == "expired"


def test_authenticate_device_requires_valid_bearer():
    db = MagicMock()
    db.query.return_value = _q(None)
    for header in (None, "", "Bearer nope", "Basic abc", "Bearer ccd_unknown"):
        with pytest.raises(AuthenticationError):
            CompanionService.authenticate_device(db, header)
    row = _device(status="paired")
    db.query.return_value = _q(row)
    assert CompanionService.authenticate_device(db, "Bearer ccd_validtoken") is row


def test_revoke_clears_credentials():
    row = _device(status="paired", device_token_hash="h", pairing_code_hash="c")
    db = MagicMock()
    db.query.return_value = _q(row)
    result = CompanionService.revoke(db, row.organization_id, row.id)
    assert row.device_token_hash is None and row.pairing_code_hash is None
    assert result.status == "revoked"


def test_regenerate_invalidates_token():
    row = _device(status="paired", device_token_hash="h")
    db = MagicMock()
    db.query.return_value = _q(row)
    result = CompanionService.regenerate_pairing(db, row.organization_id, row.id)
    assert row.device_token_hash is None
    assert row.status == "pending"
    assert row.pairing_code_hash == svc.hash_secret(svc.normalize_code(result.pairing_code))


def test_device_not_found_in_other_org():
    db = MagicMock()
    db.query.return_value = _q(None)
    with pytest.raises(NotFoundError):
        CompanionService.revoke(db, uuid4(), uuid4())


def test_pair_rate_limit_window():
    svc.reset_pair_rate_limit()
    for i in range(svc.PAIR_ATTEMPT_LIMIT):
        svc.check_pair_rate_limit("1.2.3.4", now=100.0 + i * 0.1)
    with pytest.raises(RateLimitError):
        svc.check_pair_rate_limit("1.2.3.4", now=101.5)
    svc.check_pair_rate_limit("5.6.7.8", now=101.5)
    svc.check_pair_rate_limit("1.2.3.4", now=100.0 + svc.PAIR_ATTEMPT_WINDOW_SECONDS + 5)
    svc.reset_pair_rate_limit()
