"""The call to the OpenAI-style vLLM server: each chunk to `{url}/audio/transcriptions` as a 16-bit WAV, all at once.

The `httpx.AsyncClient` is the service's, made with `timeout=None`: the one `asyncio.timeout` around the request is
the bound, and a default client timeout would cut a slow chunk first. The body goes up as multipart held in memory.
Nothing here logs, and an upstream body is never echoed.

A chunk that fails is sent again, up to `retries` times. The server's answer does not say that the output hit its token
cap (the transcription reply is `{"text", "usage": {"seconds"}}`, with no finish reason), so a runaway is told from its
text: one that `collapse_repeats` cuts to under `runaway_ratio` of it. It is sent again once, as two halves cut at the
quietest point; when a half still fails, the first text is kept, as it was before the retry."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence

import httpx
import numpy as np
from numpy.typing import NDArray

from .audio import RATE, to_wav
from .options import SpeechOptions, SttTarget
from .pipeline import max_tokens
from .text import collapse_repeats

WINDOW = RATE // 50  # the split point is found in windows of 20 ms, in the middle half of the chunk


class SttUnavailable(Exception):
    """The server can't be reached, or the call timed out."""


class SttFailed(Exception):
    """The server answered with an error status, or with something that is not a transcription."""

    def __init__(self, status: int) -> None:
        super().__init__(f"the STT server replied {status}")
        self.status = status


def runaway(text: str, options: SpeechOptions) -> bool:
    return len(collapse_repeats(text, options.repeats)) < options.runaway_ratio * len(text)


def quietest(samples: NDArray[np.float32], shortest: float) -> int | None:
    """The sample where the quietest 20 ms window in the middle half of the chunk starts, or None for a chunk shorter
    than `shortest` seconds."""
    if len(samples) < max(shortest * RATE, 4 * WINDOW):  # the middle half holds at least one window
        return None
    low, high = len(samples) // 4, len(samples) * 3 // 4 - WINDOW
    starts = np.arange(low, high, WINDOW)
    energy = [float(np.mean(samples[s : s + WINDOW] ** 2)) for s in starts]
    return int(starts[int(np.argmin(energy))]) + WINDOW // 2


class SttClient:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    async def _one(
        self, samples: NDArray[np.float32], language: str, target: SttTarget, key: str | None, options: SpeechOptions
    ) -> str:
        form = {
            "model": target.model,
            "language": language,
            "temperature": "0",
            "max_completion_tokens": str(
                max_tokens(len(samples) / RATE, options.tokens_per_second, options.tokens_extra)
            ),
        }
        try:
            response = await self.http.post(
                f"{target.url.rstrip('/')}/audio/transcriptions",
                data=form,
                files={"file": ("chunk.wav", to_wav(samples), "audio/wav")},
                headers={"authorization": f"Bearer {key}"} if key else None,
            )
        except httpx.TransportError as e:  # a connect error or a timeout
            raise SttUnavailable from e
        if not response.is_success:
            raise SttFailed(response.status_code)
        try:
            body: object = response.json()
        except ValueError as e:
            raise SttFailed(response.status_code) from e
        text = body.get("text") if isinstance(body, dict) else None  # pyright: ignore[reportUnknownVariableType, reportUnknownMemberType]
        if not isinstance(text, str):
            raise SttFailed(response.status_code)
        return text

    async def _retried(
        self, samples: NDArray[np.float32], language: str, target: SttTarget, key: str | None, options: SpeechOptions
    ) -> str:
        for left in range(options.retries, -1, -1):
            try:
                return await self._one(samples, language, target, key, options)
            except (SttFailed, SttUnavailable):
                if not left:
                    raise
        raise AssertionError  # unreachable: the last attempt returns or raises

    async def _chunk(
        self, samples: NDArray[np.float32], language: str, target: SttTarget, key: str | None, options: SpeechOptions
    ) -> str:
        text = await self._retried(samples, language, target, key, options)
        cut = quietest(samples, options.split_min_seconds) if options.retries and runaway(text, options) else None
        if cut is None:
            return text
        halves = [samples[:cut], samples[cut:]]
        try:
            texts = [await self._retried(half, language, target, key, options) for half in halves]
        except (SttFailed, SttUnavailable):
            return text
        return " ".join(t.strip() for t in texts if t.strip())

    async def transcribe(
        self,
        parts: Sequence[tuple[NDArray[np.float32], str]],
        target: SttTarget,
        key: str | None,
        options: SpeechOptions,
    ) -> list[str]:
        """Each (samples, language) part's text, in order. The first failure cancels the others."""
        try:
            async with asyncio.TaskGroup() as group:
                tasks = [group.create_task(self._chunk(samples, lang, target, key, options)) for samples, lang in parts]
        except ExceptionGroup as e:
            raise e.exceptions[0] from None
        return [task.result() for task in tasks]
