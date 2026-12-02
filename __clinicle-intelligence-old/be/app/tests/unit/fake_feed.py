"""Scripted replies for the announcements store: what a test hands it instead of the network."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Mapping
from dataclasses import dataclass, field

from clinicle_app.announcements.store import DownloadError, Reply


@dataclass
class FakeReply:
    status: int = 200
    headers: Mapping[str, str] = field(default_factory=dict[str, str])
    body: bytes = b""
    cancelled: bool = False

    def header(self, name: str) -> str | None:
        return {key.lower(): value for key, value in self.headers.items()}.get(name.lower())

    async def chunks(self) -> AsyncIterator[bytes]:
        for start in range(0, len(self.body), 16 * 1024):
            yield self.body[start : start + 16 * 1024]

    async def cancel(self) -> None:
        self.cancelled = True


@dataclass
class Answer:
    """One scripted outcome: a reply, a raised error (a network failure), or no answer until cancelled."""

    reply: FakeReply | None = None
    error: str | None = None
    hang: bool = False


@dataclass
class FakeTransport:
    answers: list[Answer] = field(default_factory=list[Answer])
    calls: list[tuple[str, dict[str, str]]] = field(default_factory=list[tuple[str, dict[str, str]]])
    repeat_last: bool = True

    async def __call__(self, url: str, headers: Mapping[str, str]) -> Reply:
        self.calls.append((url, dict(headers)))
        if not self.answers:
            raise AssertionError("the store fetched, and the test scripted no answer")
        answer = self.answers[0] if (self.repeat_last and len(self.answers) == 1) else self.answers.pop(0)
        if answer.hang:
            await asyncio.Event().wait()
        if answer.error is not None:
            raise DownloadError(answer.error)
        assert answer.reply is not None
        return answer.reply


def reply(body: str | bytes, status: int = 200, headers: Mapping[str, str] | None = None) -> Answer:
    data = body.encode("utf-8") if isinstance(body, str) else body
    return Answer(reply=FakeReply(status=status, headers=dict(headers or {}), body=data))
