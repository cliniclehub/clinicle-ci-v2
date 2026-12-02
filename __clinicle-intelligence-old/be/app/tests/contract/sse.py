"""A small Server-Sent Events reader that keeps what the contract cares about: ids, data and comment lines, in order."""

from __future__ import annotations

import json
import time
from collections.abc import Iterator
from dataclasses import dataclass, field

import httpx


@dataclass
class Frame:
    id: str | None = None
    data: list[str] = field(default_factory=list[str])
    comments: list[str] = field(default_factory=list[str])

    def json(self) -> object:
        return json.loads("\n".join(self.data)) if self.data else None


def frames(response: httpx.Response) -> Iterator[Frame]:
    current = Frame()
    for line in response.iter_lines():
        if line == "":
            if current.id is not None or current.data or current.comments:
                yield current
            current = Frame()
        elif line.startswith(":"):
            current.comments.append(line[1:].strip())
        else:
            name, _, value = line.partition(":")
            value = value.removeprefix(" ")
            if name == "id":
                current.id = value
            elif name == "data":
                current.data.append(value)


def read_frames(
    client: httpx.Client, path: str, *, count: int, seconds: float, headers: dict[str, str] | None = None
) -> tuple[httpx.Response, list[Frame]]:
    """Up to `count` frames, or what arrived within `seconds`."""
    got: list[Frame] = []
    deadline = time.monotonic() + seconds
    with client.stream("GET", path, headers=headers, timeout=httpx.Timeout(seconds, read=seconds)) as response:
        if response.status_code != 200:
            response.read()
            return response, got
        try:
            for frame in frames(response):
                got.append(frame)
                if len(got) >= count or time.monotonic() > deadline:
                    break
        except httpx.ReadTimeout:
            pass
    return response, got
