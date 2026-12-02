"""Folder trees for the trust checks: synthetic administrator files under folders of many modes, with symlinks, case
variants, `..`, NFD names, a loop, a folder where a file is expected, a file where a folder is expected, and paths
that name them in every way Node and the system read differently from a plain path."""

from __future__ import annotations

import contextlib
import json
import os
import random
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from .policy_corpus import ASTRAL, UNDEF

OTHER_UID: Final = 4_242_424
FILE_MODES: Final = (0o644, 0o664, 0o666, 0o600, 0o640, 0o444, 0o662, 0o646, 0o000)
DIR_MODES: Final = (0o755, 0o775, 0o777, 0o1777, 0o750, 0o700, 0o757, 0o2775)
ADMIN_TEXT: Final = json.dumps({
    "version": 2, "knowledgeBase": {"allow": "approved"}, "conversations": {"allow": "approved"},
    "instances": [{"id": "openai-main", "origin": "https://api.openai.com", "destination": "hosted"},
                  {"id": "ollama", "origin": "http://127.0.0.1:11434", "destination": "local"}],
})  # fmt: skip


@dataclass
class Tree:
    root: str
    paths: list[str]
    code_paths: list[list[str]]


def _write(path: Path, text: str | bytes, mode: int) -> None:
    path.write_bytes(text if isinstance(text, bytes) else text.encode("utf-8"))
    path.chmod(mode)


def build(base: Path, index: int, rng: random.Random) -> Tree:
    """One tree: the same layout each time, its modes and contents drawn from `rng`."""
    root = base / f"t{index}"
    root.mkdir(mode=0o755)
    names = ["admin", "nested", "linked", "groupw", "Case", "ünicöde", ASTRAL + "x"]
    for name in names:
        (root / name).mkdir()
    (root / "nested" / "a").mkdir()
    (root / "nested" / "a" / "b").mkdir()
    contents: list[str | bytes] = [ADMIN_TEXT, "﻿" + ADMIN_TEXT, b"\xff\xfe{bad", "", "{", ADMIN_TEXT + "\n"]
    for folder in ["admin", "nested/a/b", "groupw", "Case", "ünicöde", ASTRAL + "x"]:
        _write(root / folder / "policy.json", rng.choice(contents), rng.choice(FILE_MODES))
    _write(root / "admin" / "pólicy.json", ADMIN_TEXT, 0o644)
    _write(root / "admin" / "�.json", ADMIN_TEXT, 0o644)
    _write(root / "plain-file", "x", 0o644)
    (root / "dir.json").mkdir()
    os.symlink("admin/policy.json", root / "link-file")
    os.symlink("admin", root / "linked" / "to-admin")
    os.symlink(str(root / "admin"), root / "abs-link")
    os.symlink("missing", root / "dangling")
    os.symlink("loop", root / "loop")
    os.symlink("../nested/a", root / "linked" / "up")
    if hasattr(os, "lchmod"):  # a link's own mode, which lstat reports: macOS lets it be world-writable
        os.lchmod(root / "linked" / "to-admin", 0o777)
        os.lchmod(root / "abs-link", rng.choice([0o755, 0o777]))
    for folder in ["admin", "nested", "nested/a", "nested/a/b", "linked", "groupw", "Case", "ünicöde"]:
        (root / folder).chmod(rng.choice(DIR_MODES))
    (root / "groupw").chmod(0o775)
    r = str(root)
    nfd = unicodedata.normalize("NFD", "ünicöde")
    paths = [
        f"{r}/admin/policy.json", f"{r}//admin/policy.json", f"{r}/./admin/policy.json", f"{r}/admin/./policy.json",
        f"{r}/nested/../admin/policy.json", f"{r}/admin/policy.json/", f"{r}/ADMIN/POLICY.JSON",
        f"{r}/Admin/policy.json",
        f"{r}/case/policy.json", f"{r}/Case/policy.json", f"{r}/link-file", f"{r}/linked/to-admin/policy.json",
        f"{r}/abs-link/policy.json", f"{r}/linked/up/b/policy.json", f"{r}/linked/up/../a/b/policy.json",
        f"{r}/linked/to-admin/../admin/policy.json", f"{r}/dangling", f"{r}/loop", f"{r}/loop/x", f"{r}/dir.json",
        f"{r}/plain-file/x", f"{r}/missing.json", f"{r}/missing/x.json", f"{r}/nested/a/b/policy.json",
        f"{r}/groupw/policy.json", f"{r}/ünicöde/policy.json", f"{r}/{nfd}/policy.json",
        f"{r}/admin/pólicy.json", f"{r}/admin/{unicodedata.normalize('NFD', 'pólicy.json')}",
        f"{r}/{ASTRAL}x/policy.json", f"{r}/admin/policy.json\u0000", f"{r}/admin/\ud800.json", f"{r}/admin",
        "admin/policy.json", "", "relative", "/dev/null", "/etc/shells", "/private/etc/shells", "/etc", "/", "//",
        "/nonexistent-clinicle/x.json",
    ]  # fmt: skip
    code_paths = [
        [f"{r}/admin/policy.json"], ["/bin/ls"], ["/bin/ls", "/usr/bin/logger"], [f"{r}/link-file"],
        [f"{r}/abs-link/policy.json", "/bin/ls"], [f"{r}/dangling"], ["admin/policy.json"], [""],
        [f"{r}/nested/a/b/policy.json"], [f"{r}/groupw/policy.json"], ["/bin/ls", f"{r}/missing.json"],
        [f"{r}/ADMIN/POLICY.JSON"], ["/etc/shells"], [f"{r}/linked/up/b"], [f"{r}/admin\u0000"], [],
        [f"{r}/loop"], [f"{r}/admin/\ud800.json"], [f"{r}/plain-file/x"],
    ]  # fmt: skip
    return Tree(r, paths, code_paths)


def unlock(base: Path) -> None:
    """Gives every folder and file under `base` back to its owner, so the tree can be removed."""
    for folder, dirs, files in os.walk(base, followlinks=False):
        for name in dirs + files:
            path = Path(folder) / name
            if not path.is_symlink():
                with contextlib.suppress(OSError):
                    path.chmod(0o700 if path.is_dir() else 0o600)


def identities() -> list[dict[str, object]]:
    uid, gid = os.getuid(), os.getgid()
    groups = os.getgroups()
    platform = "darwin" if os.uname().sysname == "Darwin" else "linux"
    return [
        {"uid": uid, "groups": groups, "platform": platform},
        {"uid": OTHER_UID, "groups": [], "platform": platform},
        {"uid": OTHER_UID, "groups": [gid], "platform": platform},
        {"uid": OTHER_UID, "groups": [0, 80], "platform": platform},
        {"uid": 0, "groups": [], "platform": platform},
        {"uid": UNDEF, "groups": [], "platform": platform},
        {"uid": OTHER_UID, "groups": [], "platform": "win32"},
        {"uid": uid, "groups": [], "platform": platform},
    ]
