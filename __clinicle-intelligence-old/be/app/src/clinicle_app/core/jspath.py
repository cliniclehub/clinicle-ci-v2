"""Node's `path.posix` functions the ported code calls, on JavaScript strings, and a path as Node's fs hands it on.

Only `/` and `.` are read, both in the BMP, so walking code points gives what Node's walk of UTF-16 units gives.
"""

from __future__ import annotations

import os
from collections.abc import Callable

from .jscompat import js_utf8


def is_absolute(path: str) -> bool:
    """`path.posix.isAbsolute`."""
    return path.startswith("/")


def dirname(path: str) -> str:
    """`path.posix.dirname`."""
    if not path:
        return "."
    has_root = path[0] == "/"
    end = -1
    matched_slash = True
    for index in range(len(path) - 1, 0, -1):
        if path[index] == "/":
            if not matched_slash:
                end = index
                break
        else:
            matched_slash = False
    if end == -1:
        return "/" if has_root else "."
    if has_root and end == 1:
        return "//"
    return path[:end]


def _normalize_string(path: str, allow_above_root: bool) -> str:
    res = ""
    last_segment_length = 0
    last_slash = -1
    dots = 0
    code = ""
    for index in range(len(path) + 1):
        if index < len(path):
            code = path[index]
        elif code == "/":
            break
        else:
            code = "/"
        if code == "/":
            if last_slash == index - 1 or dots == 1:
                pass
            elif dots == 2:
                if len(res) < 2 or last_segment_length != 2 or not res.endswith(".."):
                    if len(res) > 2:
                        last_slash_index = res.rfind("/")
                        if last_slash_index == -1:
                            res = ""
                            last_segment_length = 0
                        else:
                            res = res[:last_slash_index]
                            last_segment_length = len(res) - 1 - res.rfind("/")
                        last_slash = index
                        dots = 0
                        continue
                    if res:
                        res = ""
                        last_segment_length = 0
                        last_slash = index
                        dots = 0
                        continue
                if allow_above_root:
                    res += "/.." if res else ".."
                    last_segment_length = 2
            else:
                segment = path[last_slash + 1 : index]
                res = f"{res}/{segment}" if res else segment
                last_segment_length = index - last_slash - 1
            last_slash = index
            dots = 0
        elif code == "." and dots != -1:
            dots += 1
        else:
            dots = -1
    return res


def normalize(path: str) -> str:
    """`path.posix.normalize`."""
    if not path:
        return "."
    absolute = path[0] == "/"
    trailing = path[-1] == "/"
    normalized = _normalize_string(path, not absolute)
    if not normalized:
        if absolute:
            return "/"
        return "./" if trailing else "."
    if trailing:
        normalized += "/"
    return f"/{normalized}" if absolute else normalized


def resolve(path: str, cwd: Callable[[], str] = os.getcwd) -> str:
    """`path.posix.resolve(path)`: absolute and normalised, no trailing slash, and no link followed. `cwd` is asked for
    only when the path is relative."""
    full = path if is_absolute(path) else f"{cwd()}/{path}"
    return "/" + _normalize_string(full, False)


def join(*parts: str) -> str:
    """`path.posix.join`."""
    kept = [part for part in parts if part]
    return normalize("/".join(kept)) if kept else "."


def system_path(path: str) -> bytes:
    """The bytes Node's fs passes to the system for `path`; a NUL in it is refused (ERR_INVALID_ARG_VALUE) before any
    call, as ValueError here."""
    if "\0" in path:
        raise ValueError("ERR_INVALID_ARG_VALUE")
    return js_utf8(path)
