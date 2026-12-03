"""Bot capability contract: defaults, policy enforcement, validation (pure logic)."""

from __future__ import annotations

from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.v1.bot_builder.capabilities import (
    BotCapabilityConfig,
    ValidationSources,
    apply_policy_defaults,
    config_hash,
    config_to_dict,
    default_capability_config,
    has_errors,
    policy_issues,
    validate_capability_config,
)


def _sources(agent_id: str, **overrides) -> ValidationSources:
    base = dict(agent_ids={agent_id}, agent_names={agent_id: "Bot"})
    base.update(overrides)
    return ValidationSources(**base)


def _paths(issues, level="error"):
    return {i["path"] for i in issues if i["level"] == level}


def test_default_config_per_bot_type():
    assert default_capability_config("document").capabilities.rag.enabled
    analytics = default_capability_config("analytics").capabilities
    assert analytics.sql_knowledge.enabled and analytics.sql_execution.enabled
    orchestrator = default_capability_config("orchestrator").capabilities
    assert orchestrator.delegation.enabled and orchestrator.delegation.scope == "accessible"
    custom = default_capability_config("custom").capabilities
    assert custom.conversation_memory.enabled and not custom.rag.enabled


def test_config_round_trips_camel_case_and_hash_is_stable():
    config = default_capability_config("hybrid")
    data = config_to_dict(config)
    assert data["botType"] == "hybrid"
    assert "recentMessageLimit" in data["capabilities"]["conversationMemory"]
    again = BotCapabilityConfig.model_validate(data)
    assert config_hash(again) == config_hash(config)
    again.access.everyone = True
    assert config_hash(again) != config_hash(config)


def test_config_rejects_unknown_fields_and_types():
    with pytest.raises(ValidationError):
        BotCapabilityConfig.model_validate({"botType": "nope"})
    with pytest.raises(ValidationError):
        BotCapabilityConfig.model_validate({"capabilities": {"bogus": {}}})
    with pytest.raises(ValidationError):
        BotCapabilityConfig.model_validate({"capabilities": {"sqlExecution": {"access": "read_write"}}})


def test_audience_normalises_people_and_teams():
    config = BotCapabilityConfig.model_validate(
        {"access": {"everyone": False, "teams": ["a", "a"], "people": [" A@x.com ", "a@x.com"]}}
    )
    assert config.access.teams == ["a"]
    assert config.access.people == ["a@x.com"]


def test_policy_defaults_disable_non_publishable_capabilities_for_non_admin():
    config = default_capability_config("analytics")
    apply_policy_defaults(config, {"sqlExecution": "review", "sqlKnowledge": "hidden"}, can_manage=False)
    assert not config.capabilities.sql_execution.enabled
    assert not config.capabilities.sql_knowledge.enabled
    config = default_capability_config("analytics")
    apply_policy_defaults(config, {"sqlExecution": "review"}, can_manage=True)
    assert config.capabilities.sql_execution.enabled


def test_policy_issues_block_enabled_capability_for_non_admin_only():
    config = default_capability_config("document")
    modes = {"rag": "review"}
    assert _paths(policy_issues(config, modes, can_manage=False)) == {"capabilities.rag"}
    assert policy_issues(config, modes, can_manage=True) == []


def test_validate_missing_agent_and_nobody_can_use():
    agent = str(uuid4())
    issues = validate_capability_config(ValidationSources(), agent, default_capability_config("custom"))
    assert "agentId" in _paths(issues)
    issues = validate_capability_config(_sources(agent), agent, default_capability_config("custom"))
    assert "access" in _paths(issues, "warning")
    assert not has_errors(issues)


def test_validate_rag_needs_existing_knowledge_base():
    agent = str(uuid4())
    config = default_capability_config("document")
    issues = validate_capability_config(_sources(agent), agent, config)
    assert "capabilities.rag.knowledgeSpaceIds" in _paths(issues)

    kb = str(uuid4())
    config.capabilities.rag.knowledge_space_ids = [kb]
    config.capabilities.long_term_memory.enabled = False
    issues = validate_capability_config(_sources(agent, knowledge_bases={kb: "KB"}), agent, config)
    assert not has_errors(issues)


def test_validate_sql_execution_against_approved_mappings_and_connector_limits():
    agent, connector, set_key = str(uuid4()), str(uuid4()), str(uuid4())
    config = default_capability_config("custom")
    config.access.everyone = True
    sql = config.capabilities.sql_execution
    sql.enabled = True
    sql.connector_id = connector
    sql.mapping_set_ids = [set_key]
    sql.allowed_objects = ["dbo.Visits", "dbo.Secret"]
    sql.max_rows = 900
    sources = _sources(
        agent,
        connectors={connector: {"name": "DB", "disabled": False, "has_credential": True, "max_rows": 500, "timeout_ms": 15000, "tier": "general"}},
        approved_mapping_sets={set_key: {"name": "Visits set", "connector_id": connector, "objects": ["dbo.Visits"]}},
    )
    issues = validate_capability_config(sources, agent, config)
    errors = _paths(issues)
    assert "capabilities.sqlExecution.maxRows" in errors
    assert "capabilities.sqlExecution.allowedObjects" in errors  # dbo.Secret not approved
    sql.max_rows = 100
    sql.allowed_objects = ["Visits"]  # bare name resolves to dbo.visits
    assert not has_errors(validate_capability_config(sources, agent, config))


def test_validate_sql_requires_credential_and_enabled_connector():
    agent, connector, set_key = str(uuid4()), str(uuid4()), str(uuid4())
    config = default_capability_config("custom")
    config.access.everyone = True
    sql = config.capabilities.sql_execution
    sql.enabled, sql.connector_id, sql.mapping_set_ids, sql.allowed_objects = True, connector, [set_key], ["dbo.T"]
    sources = _sources(
        agent,
        connectors={connector: {"name": "DB", "disabled": True, "has_credential": False, "max_rows": 500, "timeout_ms": 15000, "tier": "general"}},
        approved_mapping_sets={set_key: {"name": "S", "connector_id": connector, "objects": ["dbo.T"]}},
    )
    messages = [i["message"] for i in validate_capability_config(sources, agent, config) if i["level"] == "error"]
    assert any("turned off" in m for m in messages)
    assert any("no stored credential" in m for m in messages)


def test_locked_tier_connector_must_be_the_only_one():
    agent, c1, c2, s1, s2 = (str(uuid4()) for _ in range(5))
    config = default_capability_config("custom")
    config.access.everyone = True
    config.capabilities.sql_knowledge.enabled = True
    config.capabilities.sql_knowledge.mapping_set_ids = [s1, s2]
    meta = {"disabled": False, "has_credential": True, "max_rows": 500, "timeout_ms": 15000}
    sources = _sources(
        agent,
        connectors={c1: {"name": "Finance", "tier": "finance", **meta}, c2: {"name": "General", "tier": "general", **meta}},
        approved_mapping_sets={
            s1: {"name": "A", "connector_id": c1, "objects": []},
            s2: {"name": "B", "connector_id": c2, "objects": []},
        },
    )
    issues = validate_capability_config(sources, agent, config)
    assert any("that connection only" in i["message"] for i in issues)


def test_task_execution_and_delegation_rules():
    agent, other, tool = str(uuid4()), str(uuid4()), str(uuid4())
    config = default_capability_config("workflow")
    config.access.everyone = True
    config.capabilities.task_execution.tool_ids = [tool]
    sources = _sources(agent, tools={tool: {"name": "Hook", "disabled": True}})
    assert "capabilities.taskExecution.toolIds" in _paths(validate_capability_config(sources, agent, config))

    config = default_capability_config("custom")
    config.access.everyone = True
    config.capabilities.delegation.enabled = True
    config.capabilities.delegation.agent_ids = [other]
    sources = _sources(agent, agent_ids={agent, other})
    paths = _paths(validate_capability_config(sources, agent, config))
    assert "capabilities.delegation" in paths  # custom bots cannot delegate
    assert "capabilities.delegation.agentIds" in paths  # other has no published config


def test_orchestrator_must_be_published_orchestrator():
    agent, orch = str(uuid4()), str(uuid4())
    config = default_capability_config("custom")
    config.access.everyone = True
    config.orchestrator_id = orch
    sources = _sources(agent, agent_ids={agent, orch})
    assert "orchestratorId" in _paths(validate_capability_config(sources, agent, config))

    published = default_capability_config("orchestrator")
    published.capabilities.delegation.scope = "accessible"
    sources = _sources(agent, agent_ids={agent, orch}, published=lambda aid: published if aid == orch else None)
    assert not has_errors(validate_capability_config(sources, agent, config))
    config.orchestrator_id = agent
    assert "orchestratorId" in _paths(validate_capability_config(sources, agent, config))


def test_limits_are_enforced():
    agent = str(uuid4())
    config = default_capability_config("custom")
    config.access.everyone = True
    config.capabilities.conversation_memory.recent_message_limit = 0
    config.capabilities.long_term_memory.retention_days = 99999
    paths = _paths(validate_capability_config(_sources(agent), agent, config))
    assert "capabilities.conversationMemory.recentMessageLimit" in paths
    assert "capabilities.longTermMemory.retentionDays" in paths
