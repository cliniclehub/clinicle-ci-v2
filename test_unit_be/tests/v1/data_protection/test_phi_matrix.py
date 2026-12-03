"""PHI matrix / admin overlay schema validation."""

import pytest
from pydantic import ValidationError

from app.v1.data_protection.schema import DataProtectionPolicyUpdate


def test_phi_matrix_accepts_known_areas():
    payload = DataProtectionPolicyUpdate(
        phi_matrix={"demographics": "masked", "billing": "role"}
    )
    assert payload.phi_matrix["billing"] == "role"


def test_phi_matrix_rejects_unknown_area():
    with pytest.raises(ValidationError):
        DataProtectionPolicyUpdate(phi_matrix={"dna": "full"})


def test_admin_overlay_keeps_known_keys_only():
    payload = DataProtectionPolicyUpdate(
        admin_overlay={
            "bannerMessage": "Blocked",
            "showOnChat": True,
            "extra": "drop-me",
        }
    )
    assert payload.admin_overlay == {"bannerMessage": "Blocked", "showOnChat": True}
