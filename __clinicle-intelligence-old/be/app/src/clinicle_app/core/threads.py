"""Work in a worker thread that its caller, cancelled meanwhile, still waits for."""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import Callable

from starlette.concurrency import run_in_threadpool


async def in_thread[**P, T](func: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T:
    """`func(*args, **kwargs)` in a worker thread, as run_in_threadpool runs it. anyio 4 does not shield the thread from
    asyncio's own task.cancel(), which would let its caller go on (and give a report slot back) while it still runs: a
    caller cancelled meanwhile waits for the thread to end, then is cancelled."""
    work = asyncio.ensure_future(run_in_threadpool(func, *args, **kwargs))
    try:
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        while not work.done():
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait({work})
        if not work.cancelled():
            work.exception()  # read, as asyncio logs a task's exception that no one read
        raise
