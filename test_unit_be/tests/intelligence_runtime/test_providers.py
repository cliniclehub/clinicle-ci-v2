"""Model provider resolution from Intelligence Settings (vault refs, no raw keys)."""

from __future__ import annotations

from unittest.mock import patch
from uuid import uuid4

from app.intelligence_runtime import providers as prov
from app.v1.knowledge_base.model_provider import ModelMessage, StubModelProvider

SECTIONS = {
    "providers": {"items": [{"id": "oa", "kind": "openai", "enabled": True, "key_ref": "oa_key"}]},
    "engines": {"items": [{"id": "fast", "provider_id": "oa", "model": "gpt-x", "enabled": True}]},
    "bot_defaults": {"default_engine_id": "fast", "fallback_engine_ids": ["fast"]},
    "vault": {"secrets": [{"ref": "oa_key", "source": "env", "locator": "TEST_OA_KEY"}]},
}


def test_engine_resolves_with_env_secret(monkeypatch):
    monkeypatch.setenv("TEST_OA_KEY", "secret-value")
    with patch.object(prov, "_settings_sections", return_value=SECTIONS):
        resolved = prov.resolve_model_choice(None, uuid4(), "fast")
    assert resolved and resolved.model == "gpt-x"
    assert resolved.provider.api_key == "secret-value" and resolved.provider.strict


def test_platform_default_uses_bot_default_engine(monkeypatch):
    monkeypatch.setenv("TEST_OA_KEY", "k")
    with patch.object(prov, "_settings_sections", return_value=SECTIONS):
        resolved = prov.resolve_model_choice(None, uuid4(), "platform-default")
    assert resolved and resolved.model == "gpt-x"


def test_provider_colon_model(monkeypatch):
    monkeypatch.setenv("TEST_OA_KEY", "k")
    with patch.object(prov, "_settings_sections", return_value=SECTIONS):
        resolved = prov.resolve_model_choice(None, uuid4(), "oa:gpt-custom")
    assert resolved and resolved.model == "gpt-custom"


def test_missing_secret_returns_none(monkeypatch):
    monkeypatch.delenv("TEST_OA_KEY", raising=False)
    with patch.object(prov, "_settings_sections", return_value=SECTIONS):
        assert prov.resolve_model_choice(None, uuid4(), "fast") is None


def test_no_settings_falls_through():
    with patch.object(prov, "_settings_sections", return_value={}):
        assert prov.resolve_model_choice(None, uuid4(), "fast") is None


def test_fallback_choices_merge_agent_and_defaults():
    from types import SimpleNamespace

    agent = SimpleNamespace(model_fallback=[{"model": "oa:small"}, "fast"])
    with patch.object(prov, "_settings_sections", return_value=SECTIONS):
        assert prov.fallback_choices(None, uuid4(), agent) == ["oa:small", "fast"]


def test_stub_directive_tool_call_then_summary():
    stub = StubModelProvider()
    tools = [{"name": "echo", "description": "d", "parameters": {}}]
    first = stub.complete([ModelMessage(role="user", content='!tool echo {"text":"hi"}')], tools=tools)
    assert first.tool_calls and first.tool_calls[0].name == "echo"
    assert first.tool_calls[0].arguments == {"text": "hi"}
    second = stub.complete(
        [
            ModelMessage(role="user", content='!tool echo {"text":"hi"}'),
            ModelMessage(role="tool", content='{"ok": true}', name="echo", tool_call_id="x"),
        ],
        tools=tools,
    )
    assert not second.tool_calls and "Tool results received" in second.content
    unknown = stub.complete([ModelMessage(role="user", content="!tool nope {}")], tools=tools)
    assert not unknown.tool_calls


def test_fallback_provider_uses_next_when_primary_degrades():
    from app.intelligence_runtime.providers import FallbackProvider, ResolvedModel
    from app.v1.knowledge_base.model_provider import ModelCompletion, ModelProvider

    class Down(ModelProvider):
        def complete(self, messages, *, model=None, tools=None):
            return ModelCompletion(content="stub", provider="stub", model="x", stubbed=True)

    class Up(ModelProvider):
        def complete(self, messages, *, model=None, tools=None):
            return ModelCompletion(content="live", provider="up", model=model or "m", stubbed=False)

    chain = FallbackProvider(Down(), [ResolvedModel(provider=Up(), model="backup", label="up")])
    out = chain.complete([ModelMessage(role="user", content="hi")])
    assert out.content == "live" and out.model == "backup"
    only_stub = FallbackProvider(StubModelProvider(), [ResolvedModel(provider=Up(), model="b", label="up")])
    assert only_stub.complete([ModelMessage(role="user", content="hi")]).stubbed
