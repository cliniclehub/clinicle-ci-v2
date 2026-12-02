"""Whether a file is out of the server user's reach, decided as the Node server's data-protection trust checks decide.

The system is asked what Node 24 asks it:
- groups: getgroups(2), with the effective group added when missing, as `process.getgroups()` adds it. On macOS
  Python's `os.getgroups()` calls `getgroups$DARWIN_EXTSN` (the directory service's membership) where Node calls plain
  `getgroups` (the process's own list); they differ past 16 groups or after the membership changed since login.
- paths: realpath(3), as libuv's `realpathSync.native` resolves them; on macOS `realpath$DARWIN_EXTSN`, which takes
  each component's case from the volume, where `os.path.realpath` keeps the case it was given.
"""

from __future__ import annotations

import ctypes
import errno
import functools
import os
import stat
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from ..core.jscompat import utf8_decode
from ..core.jspath import dirname, is_absolute, system_path

Read = dict[str, object]


@dataclass(frozen=True)
class TrustEnvironment:
    """`TrustEnvironment`: the server's uid (None where `process.getuid` is missing), its groups, its platform."""

    uid: int | None
    groups: tuple[int, ...]
    platform: str


@dataclass(frozen=True)
class _Libc:
    realpath: Any
    free: Any
    getgroups: Any


@functools.cache
def _libc() -> _Libc:
    """The C library's realpath, free and getgroups, looked up on first use, so importing this module asks nothing of
    the system."""
    libc = ctypes.CDLL(None, use_errno=True)
    resolve = getattr(libc, "realpath$DARWIN_EXTSN" if sys.platform == "darwin" else "realpath")
    resolve.restype = ctypes.c_void_p
    resolve.argtypes = [ctypes.c_char_p, ctypes.c_void_p]
    libc.free.restype = None
    libc.free.argtypes = [ctypes.c_void_p]
    libc.getgroups.restype = ctypes.c_int
    libc.getgroups.argtypes = [ctypes.c_int, ctypes.c_void_p]
    return _Libc(resolve, libc.free, libc.getgroups)


def node_platform(name: str = sys.platform) -> str:
    """`process.platform` for a Python `sys.platform`."""
    for prefix in ("freebsd", "openbsd", "sunos", "aix"):
        if name.startswith(prefix):
            return prefix
    return name


def process_groups() -> list[int]:
    """getgroups(2): the process's own supplementary groups."""
    getgroups = _libc().getgroups
    count = getgroups(0, None)
    if count < 0:
        raise OSError(ctypes.get_errno(), "getgroups")
    groups = (ctypes.c_uint * max(count, 1))()
    count = getgroups(count, groups)
    if count < 0:
        raise OSError(ctypes.get_errno(), "getgroups")
    return [int(group) for group in groups[:count]]


def node_groups() -> list[int]:
    """`process.getgroups()`: getgroups(2), then the effective group if it is not among them."""
    listed = process_groups()
    effective = os.getegid()
    if effective not in listed:
        listed.append(effective)
    return listed


def server_identity() -> TrustEnvironment:
    """`serverIdentity()` for this process."""
    getuid = getattr(os, "getuid", None)
    return TrustEnvironment(
        getuid() if getuid is not None else None,
        tuple(node_groups()) if hasattr(os, "getegid") else (),
        node_platform(),
    )


def realpath(path: str) -> str:
    """`realpathSync.native(path)`: OSError as Node's errors, ValueError for a NUL."""
    raw = system_path(path)
    libc = _libc()
    resolved = libc.realpath(raw, None)
    if not resolved:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), path)
    try:
        return utf8_decode(ctypes.string_at(resolved), strip_bom=False)
    finally:
        libc.free(resolved)


def _lstat(path: str) -> os.stat_result:
    return os.lstat(system_path(path))


def writable_by(info: os.stat_result, identity: TrustEnvironment) -> bool:
    """`writableBy`: owned by the server's uid, writable by others, or writable by a group of the server's."""
    return (
        info.st_uid == identity.uid
        or (info.st_mode & 0o002) != 0
        or ((info.st_mode & 0o020) != 0 and info.st_gid in identity.groups)
    )


def ancestors_safe(path: str, identity: TrustEnvironment) -> str | None:
    """`ancestorsSafe`: why a folder above `path`, as named, is not safe, or None. A symlink counts as its owner's."""
    current = dirname(path)
    while True:
        try:
            info = _lstat(current)
        except (OSError, ValueError):
            return "unreadable"
        unsafe = info.st_uid == identity.uid if stat.S_ISLNK(info.st_mode) else writable_by(info, identity)
        if unsafe:
            return "writable-by-server"
        above = dirname(current)
        if current == above:
            return None
        current = above


def _untrusted(reason: str) -> Read:
    return {"trusted": False, "reason": reason}


def _read_to_end(fd: int) -> bytes:
    chunks: list[bytes] = []
    while chunk := os.read(fd, 65_536):
        chunks.append(chunk)
    return b"".join(chunks)


def read_administrator_file(path: str, identity: TrustEnvironment) -> Read:
    """`readAdministratorFile`: `{"trusted": True, "content"}`, or `{"trusted": False, "reason"}`."""
    if identity.platform == "win32" or identity.uid is None:
        return _untrusted("unsupported-platform")
    if identity.uid == 0:
        return _untrusted("runs-as-root")
    if not is_absolute(path):
        return _untrusted("not-absolute")
    try:
        link = _lstat(path)
    except OSError as error:
        return _untrusted("missing" if error.errno == errno.ENOENT else "unreadable")
    except ValueError:
        return _untrusted("unreadable")
    if stat.S_ISLNK(link.st_mode):
        return _untrusted("symlink")
    try:
        real = realpath(path)
    except (OSError, ValueError):
        return _untrusted("unreadable")
    for chain in dict.fromkeys((path, real)):
        unsafe = ancestors_safe(chain, identity)
        if unsafe:
            return _untrusted(unsafe)
    try:
        fd = os.open(system_path(real), os.O_RDONLY | os.O_NOFOLLOW)
    except (OSError, ValueError):
        return _untrusted("unreadable")
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            return _untrusted("not-a-file")
        if writable_by(info, identity):
            return _untrusted("writable-by-server")
        return {"trusted": True, "content": utf8_decode(_read_to_end(fd), strip_bom=False)}
    except OSError:
        return _untrusted("unreadable")
    finally:
        os.close(fd)


def _unprotected(reason: str, path: str) -> Read:
    return {"protected": False, "reason": reason, "path": path}


def enforcing_code_protected(identity: TrustEnvironment, paths: Sequence[str]) -> Read:
    """`enforcingCodeProtected(identity, paths)`: `{"protected": True}`, or why and for which path it is not. No default
    paths: this app enforces nothing, so it has no code of its own to vouch for."""
    if identity.platform == "win32" or identity.uid is None:
        return _unprotected("unsupported-platform", "")
    if identity.uid == 0:
        return _unprotected("runs-as-root", "")
    for path in paths:
        try:
            real = realpath(path)
        except (OSError, ValueError):
            return _unprotected("unreadable", path)
        for candidate in dict.fromkeys((path, real)):
            try:
                info = _lstat(candidate)
            except (OSError, ValueError):
                return _unprotected("unreadable", path)
            if writable_by(info, identity):
                return _unprotected("writable-by-server", path)
            unsafe = ancestors_safe(candidate, identity)
            if unsafe:
                return _unprotected(unsafe, path)
    return {"protected": True}
