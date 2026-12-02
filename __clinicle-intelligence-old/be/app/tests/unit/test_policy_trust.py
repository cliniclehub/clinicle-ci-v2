"""The trust port's own process facts: the groups `process.getgroups()` gives, and that importing the app asks the C
library nothing until a trust check runs."""

from __future__ import annotations

import os
import subprocess
import sys

import pytest

from clinicle_app.dataprotection import trust


def test_the_effective_group_is_added_once_when_getgroups_leaves_it_out(monkeypatch: pytest.MonkeyPatch) -> None:
    effective = os.getegid()
    others = [group for group in (4_242_421, 4_242_422) if group != effective]
    monkeypatch.setattr(trust, "process_groups", lambda: list(others))
    assert trust.node_groups() == [*others, effective]
    monkeypatch.setattr(trust, "process_groups", lambda: [effective, *others])
    assert trust.node_groups() == [effective, *others]
    assert trust.server_identity().groups == (effective, *others)


def test_every_folder_up_to_the_root_is_checked_the_root_too(monkeypatch: pytest.MonkeyPatch) -> None:
    """ancestorsSafe walks until a folder is its own dirname, checking that one too. "/" is never writable by a
    server that may read the file (root is refused first), so only a stand-in for its stat shows it is read."""
    real = os.lstat
    asked: list[bytes] = []

    def lstat(path: bytes) -> os.stat_result:
        asked.append(path)
        info = real(path)
        return os.stat_result((info.st_mode | 0o002, *tuple(info)[1:])) if path == b"/" else info

    monkeypatch.setattr(trust.os, "lstat", lstat)
    other = trust.TrustEnvironment(4_242_424, (), trust.node_platform())
    assert trust.ancestors_safe("/usr/bin/true", other) == "writable-by-server"
    assert asked == [b"/usr/bin", b"/usr", b"/"]
    asked.clear()
    assert trust.ancestors_safe("//usr", other) == "writable-by-server"
    assert asked == [b"//", b"/"]


def test_the_process_groups_are_getgroups_own() -> None:
    assert sorted(set(trust.process_groups()) | {os.getegid()}) == sorted(set(os.getgroups()) | {os.getegid()})


def test_importing_the_app_looks_nothing_up_in_the_c_library() -> None:
    # `loads` counts each library the app's own code opens through ctypes (CDLL and its kin all raise this audit event).
    probe = (
        "import ctypes, sys\n"
        "loads = []\n"
        "def opened(event, args):\n"
        "    if event != 'ctypes.dlopen':\n"
        "        return\n"
        "    caller = sys._getframe(1)\n"
        "    while caller.f_code.co_filename == ctypes.__file__:\n"
        "        caller = caller.f_back\n"
        "    if 'clinicle_app' in caller.f_code.co_filename:\n"
        "        loads.append(args[0])\n"
        "sys.addaudithook(opened)\n"
        "import clinicle_app.app, clinicle_app.shadow\n"
        "from clinicle_app.dataprotection import trust\n"
        "print(trust._libc.cache_info().currsize, len(loads))\n"
        "trust.realpath('/')\n"
        "print(trust._libc.cache_info().currsize, len(loads))\n"
    )
    result = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True, timeout=60, check=True)
    assert result.stdout.split() == ["0", "0", "1", "1"]
