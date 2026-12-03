"""Permission catalog and system role grant resolution."""

from app.v1.auth.permissions import (
    ORG_AGENTS_READ,
    ORG_AUTOMATION_READ,
    ORG_CONVERSATIONS_READ,
    ORG_DATA_PROTECTION_READ,
    ORG_INSIGHTS_READ,
    ORG_INTELLIGENCE_READ,
    ORG_KNOWLEDGE_BASE_READ,
    ORG_KNOWLEDGE_BASE_WRITE,
    ORG_PERMISSION_KEYS,
    ORG_WORKFLOWS_READ,
    PLATFORM_PERMISSION_KEYS,
    SYSTEM_ROLE_PERMISSIONS,
    permission_keys_for_roles,
)


def test_system_role_grants():
    assert SYSTEM_ROLE_PERMISSIONS["super_admin"] == PLATFORM_PERMISSION_KEYS
    assert SYSTEM_ROLE_PERMISSIONS["org_admin"] == ORG_PERMISSION_KEYS
    assert SYSTEM_ROLE_PERMISSIONS["user"] == frozenset()
    assert ORG_KNOWLEDGE_BASE_READ in ORG_PERMISSION_KEYS
    assert ORG_KNOWLEDGE_BASE_WRITE in ORG_PERMISSION_KEYS
    for key in (
        ORG_DATA_PROTECTION_READ,
        ORG_AGENTS_READ,
        ORG_AUTOMATION_READ,
        ORG_INSIGHTS_READ,
        ORG_CONVERSATIONS_READ,
        ORG_WORKFLOWS_READ,
        ORG_INTELLIGENCE_READ,
    ):
        assert key in ORG_PERMISSION_KEYS


def test_permission_keys_for_roles_union():
    keys = permission_keys_for_roles(["org_admin", "user"])
    assert "org.users.read" in keys
    assert ORG_KNOWLEDGE_BASE_READ in keys
    assert ORG_KNOWLEDGE_BASE_WRITE in keys
    assert ORG_AGENTS_READ in keys
    assert "platform.users.read" not in keys
