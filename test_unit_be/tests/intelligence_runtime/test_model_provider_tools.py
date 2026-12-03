"""OpenAI-compatible provider tool-call serialization/parsing."""

from __future__ import annotations

import json
from unittest.mock import MagicMock, patch

from app.v1.knowledge_base.model_provider import (
    ModelMessage,
    ModelToolCall,
    OpenAICompatibleProvider,
)


def test_serialize_assistant_tool_calls_and_tool_messages():
    assistant = ModelMessage(
        role="assistant",
        content="",
        tool_calls=[ModelToolCall(id="c1", name="echo", arguments={"text": "hi"})],
    )
    payload = OpenAICompatibleProvider._serialize_message(assistant)
    assert payload["tool_calls"][0]["function"]["name"] == "echo"
    assert json.loads(payload["tool_calls"][0]["function"]["arguments"]) == {"text": "hi"}

    tool = ModelMessage(role="tool", content="{}", tool_call_id="c1", name="echo")
    assert OpenAICompatibleProvider._serialize_message(tool)["tool_call_id"] == "c1"


def test_parse_tool_calls_tolerates_bad_arguments():
    parsed = OpenAICompatibleProvider._parse_tool_calls(
        [
            {"id": "a", "function": {"name": "echo", "arguments": "{\"text\": \"x\"}"}},
            {"id": "b", "function": {"name": "echo", "arguments": "not-json"}},
            {"id": "c", "function": {"name": "", "arguments": "{}"}},
        ]
    )
    assert [c.id for c in parsed] == ["a", "b"]
    assert parsed[0].arguments == {"text": "x"}
    assert parsed[1].arguments == {}


def test_complete_sends_tools_and_returns_tool_calls():
    body = {
        "choices": [
            {
                "message": {
                    "content": None,
                    "tool_calls": [
                        {"id": "t1", "function": {"name": "echo", "arguments": "{}"}}
                    ],
                }
            }
        ]
    }
    resp = MagicMock()
    resp.read.return_value = json.dumps(body).encode()
    resp.__enter__.return_value = resp
    captured = {}

    def fake_urlopen(req, timeout=0):
        captured["payload"] = json.loads(req.data.decode())
        return resp

    provider = OpenAICompatibleProvider("k", "https://api.example/v1", "m")
    with patch("urllib.request.urlopen", fake_urlopen):
        completion = provider.complete(
            [ModelMessage(role="user", content="hi")],
            tools=[{"name": "echo", "description": "d", "parameters": {"type": "object"}}],
        )
    assert captured["payload"]["tools"][0]["function"]["name"] == "echo"
    assert completion.tool_calls[0].name == "echo"
    assert completion.content == ""
