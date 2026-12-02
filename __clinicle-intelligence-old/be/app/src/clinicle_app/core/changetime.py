"""Whether a file's filesystem keeps a change time that no program can put back, which core/filecache.py needs to tell
a rewritten file from the one it parsed.

A program can set a file's modification time (`cp -p`, `rsync -t`, `tar x`), but on these filesystems not its change
time: the kernel sets it on every write. exFAT and FAT keep no change time of their own (macOS answers the
modification time for it), and a network or FUSE filesystem answers whatever its server does, by its server's clock.
So only the filesystems named here count; any other, and any this module cannot ask, does not.
"""

from __future__ import annotations

import ctypes
import functools
import sys
from collections.abc import Callable
from typing import Final, cast

_DARWIN_NAMES: Final = frozenset({b"apfs", b"hfs"})
# statfs's f_type: ext2 to ext4, XFS, Btrfs, tmpfs, overlayfs, ZFS and F2FS.
_LINUX_TYPES: Final = frozenset({0xEF53, 0x58465342, 0x9123683E, 0x01021994, 0x794C7630, 0x2FC12FC1, 0xF2F52010})
# Larger than either system's struct statfs (2168 bytes on macOS, 120 on 64-bit Linux).
_STATFS_BYTES: Final = 4096
# Where struct statfs holds f_fstypename (char[16]) on macOS.
_DARWIN_NAME_AT: Final = slice(72, 88)


@functools.cache
def _fstatfs() -> Callable[[int, ctypes.Array[ctypes.c_char]], int] | None:
    """The C library's fstatfs(2), found once."""
    try:
        libc = ctypes.CDLL(None)
        # x86-64 macOS keeps the old 32-bit-inode struct under the plain name.
        call = getattr(libc, "fstatfs$INODE64", None) if sys.platform == "darwin" else None
        call = call or libc.fstatfs
    except (OSError, AttributeError):
        return None
    call.argtypes = (ctypes.c_int, ctypes.c_void_p)
    call.restype = ctypes.c_int
    return cast("Callable[[int, ctypes.Array[ctypes.c_char]], int]", call)


def _statfs(fd: int) -> bytes | None:
    """The `struct statfs` of the filesystem `fd` is on, as fstatfs(2) fills it; None if it cannot be asked."""
    call = _fstatfs()
    if call is None:
        return None
    answer = ctypes.create_string_buffer(_STATFS_BYTES)
    return answer.raw if call(fd, answer) == 0 else None


def keeps_change_time(fd: int) -> bool:
    """Whether the file open as `fd` is on a filesystem that keeps its own change time."""
    if sys.platform not in ("darwin", "linux"):
        return False
    found = _statfs(fd)
    if found is None:
        return False
    if sys.platform == "darwin":
        return found[_DARWIN_NAME_AT].split(b"\0", 1)[0] in _DARWIN_NAMES
    # f_type is the struct's first member, a machine word.
    word = found[: ctypes.sizeof(ctypes.c_long)]
    return int.from_bytes(word, sys.byteorder) & 0xFFFFFFFF in _LINUX_TYPES
