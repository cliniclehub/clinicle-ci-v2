"""Hosted model provider interface for KB ask (secrets stay server-side)."""

from __future__ import annotations

import os
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class ModelToolCall:
    """A tool invocation requested by the model."""

    id: str
    name: str
    arguments: Dict[str, Any] = field(default_factory=dict)


@dataclass
class ModelMessage:
    role: str
    content: str
    # Tool-loop fields: assistant messages may carry tool_calls; tool messages
    # carry the originating tool_call_id.
    tool_calls: List[ModelToolCall] = field(default_factory=list)
    tool_call_id: Optional[str] = None
    name: Optional[str] = None


@dataclass
class ModelCompletion:
    content: str
    provider: str
    model: str
    stubbed: bool = False
    tool_calls: List[ModelToolCall] = field(default_factory=list)


class ModelProvider(ABC):
    @abstractmethod
    def complete(
        self,
        messages: List[ModelMessage],
        *,
        model: Optional[str] = None,
        tools: Optional[List[Dict[str, Any]]] = None,
    ) -> ModelCompletion:
        raise NotImplementedError


class StubModelProvider(ModelProvider):
    """Deterministic stub used when no API keys are configured."""

    def complete(
        self,
        messages: List[ModelMessage],
        *,
        model: Optional[str] = None,
        tools: Optional[List[Dict[str, Any]]] = None,
    ) -> ModelCompletion:
        user_bits = [m.content for m in messages if m.role == "user"]
        context_bits = [m.content for m in messages if m.role == "system"]
        question = user_bits[-1] if user_bits else ""
        context = context_bits[-1] if context_bits else ""

        # Deterministic tool loop for keyless/dev environments: a user message line
        # `!tool <name> {json args}` requests that tool once; results are summarized next step.
        last_user = max((i for i, m in enumerate(messages) if m.role == "user"), default=-1)
        tool_results = [m for m in messages[last_user + 1 :] if m.role == "tool"]
        if tools and not tool_results:
            calls = self._directive_calls(question, tools)
            if calls:
                return ModelCompletion(
                    content="",
                    provider="stub",
                    model=model or "platform-default",
                    stubbed=True,
                    tool_calls=calls,
                )
        if tool_results:
            summary = "\n".join(f"- {m.name or 'tool'}: {m.content[:400]}" for m in tool_results)
            return ModelCompletion(
                content=f"Tool results received:\n{summary}\n\n(Stub provider — configure a hosted model API key for live completions.)",
                provider="stub",
                model=model or "platform-default",
                stubbed=True,
            )
        answer = (
            "Based on the knowledge base excerpts provided, here is a concise answer.\n\n"
            f"Question: {question.strip()[:500]}\n\n"
            f"Context summary: {context.strip()[:1200] or 'No excerpts matched.'}\n\n"
            "(Stub provider — configure a hosted model API key for live completions.)"
        )
        return ModelCompletion(
            content=answer,
            provider="stub",
            model=model or "platform-default",
            stubbed=True,
        )


    @staticmethod
    def _directive_calls(text: str, tools: List[Dict[str, Any]]) -> List[ModelToolCall]:
        import json

        available = {str(spec.get("name")) for spec in tools}
        calls: List[ModelToolCall] = []
        for index, line in enumerate((text or "").splitlines()):
            line = line.strip()
            if not line.startswith("!tool "):
                continue
            rest = line[len("!tool ") :].strip()
            name, _, raw_args = rest.partition(" ")
            if name not in available:
                continue
            try:
                args = json.loads(raw_args) if raw_args.strip() else {}
            except ValueError:
                args = {}
            calls.append(
                ModelToolCall(id=f"stub_{index}_{name}", name=name, arguments=args if isinstance(args, dict) else {})
            )
            if len(calls) >= 4:
                break
        return calls


class ProviderError(RuntimeError):
    """Raised by strict providers so the engine can walk the model fallback chain."""


class OpenAICompatibleProvider(ModelProvider):
    def __init__(
        self,
        api_key: str,
        base_url: str,
        default_model: str,
        *,
        strict: bool = False,
        label: str = "openai-compatible",
    ):
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.default_model = default_model
        #: strict providers raise ProviderError instead of degrading to the stub.
        self.strict = strict
        self.label = label

    @staticmethod
    def _serialize_message(message: ModelMessage) -> Dict[str, Any]:
        import json

        payload: Dict[str, Any] = {"role": message.role, "content": message.content}
        if message.role == "assistant" and message.tool_calls:
            payload["tool_calls"] = [
                {
                    "id": call.id,
                    "type": "function",
                    "function": {"name": call.name, "arguments": json.dumps(call.arguments)},
                }
                for call in message.tool_calls
            ]
        if message.role == "tool":
            payload["tool_call_id"] = message.tool_call_id or ""
        return payload

    @staticmethod
    def _parse_tool_calls(raw_calls: Any) -> List[ModelToolCall]:
        import json

        parsed: List[ModelToolCall] = []
        for index, raw in enumerate(raw_calls or []):
            fn = (raw or {}).get("function") or {}
            name = str(fn.get("name") or "").strip()
            if not name:
                continue
            try:
                args = json.loads(fn.get("arguments") or "{}")
            except ValueError:
                args = {}
            parsed.append(
                ModelToolCall(
                    id=str((raw or {}).get("id") or f"call_{index}"),
                    name=name,
                    arguments=args if isinstance(args, dict) else {},
                )
            )
        return parsed

    def complete(
        self,
        messages: List[ModelMessage],
        *,
        model: Optional[str] = None,
        tools: Optional[List[Dict[str, Any]]] = None,
    ) -> ModelCompletion:
        import json
        import urllib.error
        import urllib.request

        chosen = model or self.default_model
        payload = {
            "model": chosen,
            "messages": [self._serialize_message(m) for m in messages],
            "temperature": 0.2,
        }
        if tools:
            payload["tools"] = [{"type": "function", "function": spec} for spec in tools]
        req = urllib.request.Request(
            f"{self.base_url}/chat/completions",
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {self.api_key}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                body = json.loads(resp.read().decode("utf-8"))
        except (urllib.error.URLError, ValueError, TimeoutError) as exc:
            if self.strict:
                raise ProviderError(f"{self.label} request failed") from exc
            # Fall back to stub rather than failing the whole ask path hard.
            stub = StubModelProvider().complete(messages, model=chosen)
            stub.content = f"(Provider error: {exc})\n\n" + stub.content
            return stub

        message = body.get("choices", [{}])[0].get("message", {}) or {}
        content = message.get("content", "") or ""
        return ModelCompletion(
            content=content,
            provider=self.label,
            model=chosen,
            stubbed=False,
            tool_calls=self._parse_tool_calls(message.get("tool_calls")),
        )


def get_model_provider() -> ModelProvider:
    api_key = (os.getenv("INTELLIGENCE_MODEL_API_KEY") or os.getenv("OPENAI_API_KEY") or "").strip()
    if not api_key:
        return StubModelProvider()
    base_url = (os.getenv("INTELLIGENCE_MODEL_BASE_URL") or "https://api.openai.com/v1").strip()
    default_model = (os.getenv("INTELLIGENCE_MODEL_NAME") or "gpt-4o-mini").strip()
    return OpenAICompatibleProvider(api_key=api_key, base_url=base_url, default_model=default_model)
