"""Files parsed once and kept while they are unchanged on disk.

The report routes read the same month files on every request. A file is known unchanged by its device, inode, size,
and modification and change times, as `fstat` gives them for the descriptor it is read from, before and after the
read: a read the file changed under (an append landing mid-read) is used once and not kept.

A filesystem may keep its times coarsely (HFS+ to the second), so a file rewritten in place within one tick keeps its
whole identity. As Git does for an index entry written in the same tick as its file, a parse read less than RACY_NS
after the later of the file's modification and change times is kept with a digest of the bytes it was parsed from, and
every later read checks the bytes against it until one is made after that window. The change time counts because a
program can put a modification time back (`cp -p`, `rsync -t`, `tar x`), but not a change time.

Nothing is kept of a file whose filesystem keeps no change time of its own, as exFAT's does not (core/changetime.py):
it is parsed at every read.

A change time repeats only if the clock is set back. Each parse notes how far the clock was ahead of a steady one;
found more than SET_BACK_NS behind that, a parse kept without a digest is dropped. A clock set back and then forward
again between two looks at a file is not seen.

A file that is gone, or can no longer be opened, is forgotten at once. Every report's read first calls `sweep_kept`,
which looks at what every cache holds and drops what is gone or may no longer be what was parsed, so one report does
not leave rows another's files no longer hold in memory. What a reader gets back is shared with every later reader and
must never be changed.
"""

from __future__ import annotations

import hashlib
import os
import stat
import threading
import time
import weakref
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Final, Protocol

from .changetime import keeps_change_time

Identity = tuple[int, int, int, int, int]
RACY_NS: Final = 3_000_000_000
# Less than RACY_NS minus the coarsest tick kept (HFS+, a second): a smaller set back cannot give a write made after a
# settled parse a change time the parsed file already had.
SET_BACK_NS: Final = 1_000_000_000
# A clock that setting the time does not move, and that runs on while the machine sleeps: Linux's CLOCK_BOOTTIME,
# macOS's CLOCK_MONOTONIC_RAW.
_STEADY: Final[int | None] = getattr(time, "CLOCK_BOOTTIME", getattr(time, "CLOCK_MONOTONIC_RAW", None))


def steady_ns() -> int:
    return time.monotonic_ns() if _STEADY is None else time.clock_gettime_ns(_STEADY)


def file_identity(found: os.stat_result) -> Identity:
    return (found.st_dev, found.st_ino, found.st_size, found.st_mtime_ns, found.st_ctime_ns)


class Sweepable(Protocol):
    def forget_stale(self) -> None:
        """Drops what it keeps of files since removed or rewritten."""
        ...


_CACHES: Final[weakref.WeakSet[Sweepable]] = weakref.WeakSet()
_CACHES_LOCK: Final = threading.Lock()


def register(cache: Sweepable) -> None:
    """`sweep_kept` sweeps `cache` too, for as long as it lives."""
    with _CACHES_LOCK:
        _CACHES.add(cache)


def sweep_kept() -> None:
    """Sweeps every cache: what each report's read does first, whichever files it reads itself."""
    with _CACHES_LOCK:
        caches = list(_CACHES)
    for cache in caches:
        cache.forget_stale()


def _digest(data: bytes) -> bytes:
    return hashlib.blake2b(data, digest_size=16).digest()


def _settled(started: int, found: os.stat_result) -> bool:
    """Whether a read begun at `started` is long enough after the file's times for a later write to change them."""
    return started - max(found.st_mtime_ns, found.st_ctime_ns) >= RACY_NS


@dataclass(frozen=True, slots=True)
class _Kept[T]:
    identity: Identity
    value: T
    size: int
    # While the file's times may still be the same after another write: the digest of the bytes `value` is of.
    digest: bytes | None
    # How far the clock was ahead of the steady one when the read began.
    lead: int

    def holds(self, identity: Identity, lead: int) -> bool:
        """Whether a file of this identity, looked at now, may still be the one `value` is of: without a digest to
        check the bytes by, only while the clock has not been set back since."""
        return self.identity == identity and (self.digest is not None or self.lead - lead <= SET_BACK_NS)


class ParsedFiles[T]:
    """`parse(data)` of each file read, the most recently read kept while their sizes on disk add up to `budget`."""

    def __init__(
        self,
        parse: Callable[[bytes], T],
        budget: int,
        clock: Callable[[], int] = time.time_ns,
        steady: Callable[[], int] = steady_ns,
    ) -> None:
        self._parse = parse
        self._budget = budget
        self._clock = clock
        self._steady = steady
        self._held = 0
        self._kept: OrderedDict[str, _Kept[T]] = OrderedDict()
        self._lock = threading.Lock()
        register(self)

    def read(self, path: Path | str) -> T:
        """The file parsed, as `parse(Path(path).read_bytes())`; raises the OSError that read raises."""
        name = os.fspath(path)
        started = self._clock()
        lead = started - self._steady()
        try:
            with open(name, "rb") as file:
                before = os.fstat(file.fileno())
                identity = file_identity(before)
                timed = keeps_change_time(file.fileno())
                with self._lock:
                    kept = self._kept.get(name)
                    if kept is not None and not (timed and kept.holds(identity, lead)):
                        self._drop(name)
                        kept = None
                    if kept is not None and kept.digest is None:
                        self._kept.move_to_end(name)
                        return kept.value
                data = file.read()
                unchanged = file_identity(os.fstat(file.fileno())) == identity
        except OSError:
            self.forget(name)
            raise
        whole = timed and unchanged and stat.S_ISREG(before.st_mode) and len(data) == before.st_size
        settled = _settled(started, before)
        digest = _digest(data) if kept is not None or not settled else None
        if kept is not None and kept.digest == digest:
            self._keep(name, _Kept(identity, kept.value, kept.size, None if whole and settled else digest, lead))
            return kept.value
        value = self._parse(data)
        if whole:
            self._keep(name, _Kept(identity, value, len(data), None if settled else digest, lead))
        else:
            self.forget(name)
        return value

    def forget(self, path: Path | str) -> None:
        with self._lock:
            self._drop(os.fspath(path))

    def forget_stale(self) -> None:
        """Forgets every kept file that is gone or may no longer be the one parsed."""
        with self._lock:
            found = list(self._kept.items())
        started = self._clock()  # one look at the clocks for the whole sweep, before it looks at any file
        lead = started - self._steady()
        for name, kept in found:
            looked = self._look_again(name, kept, started, lead)
            if looked is not kept:
                with self._lock:
                    # A read may have kept the file anew since it was listed.
                    if self._kept.get(name) is kept:
                        if looked is None:
                            self._drop(name)
                        else:
                            self._kept[name] = looked  # the same size, in the same place

    def _look_again(self, name: str, kept: _Kept[T], started: int, lead: int) -> _Kept[T] | None:
        """What to keep of the file now: None if it may no longer be the one parsed; without its digest once the
        bytes are found unchanged after the window, so that later sweeps need not read them."""
        try:
            if kept.digest is None:
                return kept if kept.holds(file_identity(os.stat(name)), lead) else None
            with open(name, "rb") as file:
                found = os.fstat(file.fileno())
                if not kept.holds(file_identity(found), lead) or _digest(file.read()) != kept.digest:
                    return None
        except OSError:
            return None
        return replace(kept, digest=None, lead=lead) if _settled(started, found) else kept

    def held_bytes(self) -> int:
        return self._held

    def _drop(self, name: str) -> None:
        kept = self._kept.pop(name, None)
        if kept is not None:
            self._held -= kept.size

    def _keep(self, name: str, kept: _Kept[T]) -> None:
        with self._lock:
            self._drop(name)
            if kept.size > self._budget:
                return
            self._kept[name] = kept
            self._held += kept.size
            while self._held > self._budget:
                _, oldest = self._kept.popitem(last=False)
                self._held -= oldest.size
