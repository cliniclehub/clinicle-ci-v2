"""dataprotection/audit.py on its own: the spec's probe values (Node's, from s6/probe.mts), the writer in a temporary
folder, the OS-log anchor, the verifier on chains made and then damaged here, and its command. Node's own writer is
compared in tests/crosslang/test_audit_parity.py; nothing here touches a real audit folder or the OS log."""

from __future__ import annotations

import errno
import fcntl
import hashlib
import importlib.util
import json
import os
import stat
import subprocess
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from clinicle_app.core.jscompat import js_trim_end
from clinicle_app.dataprotection import audit
from clinicle_app.dataprotection.audit import (
    WARNING,
    AuditWriter,
    ChainHead,
    audit_line,
    folder_id,
    hash_of,
    last_entry,
    outbound_audit_log,
    verify_chain,
)

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "verify_audit_chain.py"
# The probe's record (s6/probe.mts): its instanceId holds U+2028, U+0001, e-acute and a lone high surrogate.
PROBE = {
    "at": "2026-11-25T00:00:00.000Z", "purpose": "conversation", "call": "turn",
    "instanceId": "i" + chr(0x2028) + chr(1) + chr(0xE9) + chr(0xD800), "destination": "hosted", "decision": "sent",
    "characters": 3,
}  # fmt: skip


@pytest.fixture(autouse=True)
def _umask() -> Iterator[None]:
    old = os.umask(0o022)
    yield
    os.umask(old)


class Sinks:
    def __init__(self) -> None:
        self.anchors: list[str] = []
        self.warnings: list[tuple[str, str]] = []

    def warn(self, message: str, code: str) -> None:
        self.warnings.append((message, code))

    def writer(self, file: Path) -> AuditWriter:
        return outbound_audit_log(str(file), self.anchors.append, self.warn)


def _log(tmp_path: Path) -> Path:
    return tmp_path / "data" / "audit" / "ai-outbound.jsonl"


def test_js_trim_end_trims_javascript_s_whitespace_only() -> None:
    assert js_trim_end("a" + chr(0xA0) + chr(0x2028) + chr(0x2029) + chr(0xFEFF) + chr(0x3000) + "\t\n\r \v\f") == "a"
    for kept in (chr(0x85), chr(0x1C), chr(0x1F), chr(0x180E)):
        assert js_trim_end("a" + kept) == "a" + kept
    assert js_trim_end(" a ") == " a"


def test_lines_and_hashes_are_the_probe_s() -> None:
    line = audit_line(1.0, "none", PROBE)
    assert line.startswith('{"seq":1,"prev":"none","at":"2026-11-25T00:00:00.000Z","purpose":"conversation"')
    assert ('"instanceId":"i' + chr(0x2028) + "\\" + "u0001" + chr(0xE9) + "\\" + 'ud800"') in line
    assert hash_of(line) == "23836b8b72067042a6862397fb48db24"
    assert audit_line(2.0, hash_of(line), PROBE).startswith('{"seq":2,"prev":"23836b8b72067042a6862397fb48db24",')
    assert audit_line(1e21, "none", {}) == '{"seq":1e+21,"prev":"none"}'
    assert audit_line(float("inf"), "none", {}) == '{"seq":null,"prev":"none"}'


def test_a_spread_keeps_the_record_s_own_seq_in_first_place_and_array_indexes_go_first() -> None:
    assert audit_line(5.0, "none", {"seq": 9, "a": 1}) == '{"seq":9,"prev":"none","a":1}'
    assert audit_line(5.0, "none", {"b": True, "1": False}) == '{"1":false,"seq":5,"prev":"none","b":true}'


@pytest.mark.parametrize(
    ("tail", "seq", "head"),
    [
        ('{"seq":1e400}\n', float("inf"), "9179908467bc0cfa6f103bf0fd5bfec8"),
        ('{"seq":1.5}\n', 1.5, "f9b0d8dd7bc51f28fff1fb86d036e011"),
        ('{"seq":1e21}\n', 1e21, "e25eea14d032db7061466c42114c56a8"),
        ('{"seq":-3}\n', -3.0, "3eba9758c957e59c4dfb24d370a69b89"),
        ('{"seq":4,"prev":"none"}\r\n', 4.0, "d00a89125d0b22b09a760411d9eead4f"),
        ('{"seq":4}  \n\n\n', 4.0, "e79ea8a4811a0e02a6cf26209e9c7d48"),
        ('{"seq":4,"seq":9}\n', 9.0, "0e431681f3526ec2eabbb6957064e044"),
        ('{"seq":7,"prev":"none"}\n{"seq":8,"pr', 7.0, "c58e7a88c597524ec34ce5d7374b8db3"),
        (chr(0xFEFF) + '{"seq":4}\n', None, None),
        ("null\n", None, None),
        ('{"seq":"4"}\n', None, None),
        ('{"seq":true}\n', None, None),
        ('{"seq":NaN}\n', None, None),
        ('{"seq":4}' + chr(0x85) + "\n", None, None),
        ("", None, None),
    ],
)
def test_the_tail_read_gives_what_node_s_gave(tmp_path: Path, tail: str, seq: float | None, head: str | None) -> None:
    file = tmp_path / "log"
    file.write_text(tail, "utf-8", newline="")
    found = last_entry(str(file))
    assert found == (ChainHead(seq, head) if head is not None and seq is not None else None)


@pytest.mark.parametrize(
    ("after", "found"), [('{"se{', True), ("{" * 64, True), ("{" * 65, False), ('{"seq":{', True), ("x{", False)]
)
def test_a_new_writer_goes_back_to_a_row_before_very_short_partial_writes(
    tmp_path: Path, after: str, found: bool
) -> None:
    first = audit_line(1.0, "none", {"at": "t"})
    second = audit_line(2.0, hash_of(first), {"at": "t"})
    file = tmp_path / "log"
    file.write_text(f"{first}\n{second}{after}", "utf-8")
    expected = ChainHead(2.0, hash_of(second)) if found else ChainHead(1.0, hash_of(first))
    assert last_entry(str(file)) == expected


def test_the_tail_read_follows_nesting_deeper_than_python_s_json_reads(tmp_path: Path) -> None:
    file = tmp_path / "log"
    file.write_text('{"seq":4,"x":' + "[" * 50_000 + "]" * 50_000 + "}\n", "utf-8")
    assert last_entry(str(file)) == ChainHead(4.0, hash_of(file.read_text("utf-8").rstrip("\n")))
    file.write_text('{"seq":4,"x":' + "[" * 50_000 + "}\n", "utf-8")
    assert last_entry(str(file)) is None


def test_the_writer_chains_rows_and_anchors_them(tmp_path: Path) -> None:
    sinks = Sinks()
    file = _log(tmp_path)
    write = sinks.writer(file)
    for _ in range(51):
        write(PROBE)
    lines = file.read_text("utf-8").split("\n")
    assert len(lines) == 52 and lines[-1] == ""
    assert lines[1].startswith('{"seq":2,"prev":"' + hash_of(lines[0]) + '",')
    folder = f" folder={folder_id(str(file.parent))}"
    assert sinks.anchors == [
        "audit chain opened at seq=0 head=none" + folder,
        f"audit chain seq=50 head={hash_of(lines[49])}" + folder,
    ]
    assert (file.stat().st_mode & 0o777, file.parent.stat().st_mode & 0o777) == (0o600, 0o700)
    assert file.parent.parent.stat().st_mode & 0o777 == 0o700  # every folder mkdirSync creates
    again = Sinks()
    again.writer(file)(PROBE)
    assert again.anchors == [f"audit chain opened at seq=51 head={hash_of(lines[50])}" + folder]
    assert file.read_text("utf-8").split("\n")[51].startswith('{"seq":52,"prev":"' + hash_of(lines[50]) + '",')


def test_rotation_keeps_the_older_files_and_a_failure_warns_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(audit, "ROTATE_AT", 1_000)
    sinks = Sinks()
    file = _log(tmp_path)
    write = sinks.writer(file)
    for _ in range(12):
        write(PROBE)
    rotated = [anchor for anchor in sinks.anchors if anchor.startswith("audit log rotated at")]
    older = sorted(path.name for path in file.parent.glob("ai-outbound.jsonl.*"))
    assert len(rotated) >= 2 and older == sorted(f"ai-outbound.jsonl.{n}" for n in range(1, len(rotated) + 1))
    assert verify_chain(file.parent, sinks.anchors).verdict == "intact"
    assert Path(str(file) + ".1").stat().st_size > 1_000
    monkeypatch.undo()  # the real limit: a folder (4096 bytes on Linux) over 1_000 would be rotated first, ENOTDIR
    file.unlink()
    file.mkdir()
    write(PROBE)
    write(PROBE)
    assert sinks.warnings == [(WARNING, "EISDIR")]


def test_concurrent_calls_append_one_chain(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    write_all = audit._write_all

    def slow(fd: int, data: bytes) -> None:
        time.sleep(0.001)
        write_all(fd, data)

    monkeypatch.setattr(audit, "_write_all", slow)
    sinks = Sinks()
    write = sinks.writer(_log(tmp_path))
    gate = threading.Barrier(8)

    def run() -> None:
        gate.wait()
        for _ in range(25):
            write(PROBE)

    threads = [threading.Thread(target=run) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    report = verify_chain(_log(tmp_path).parent, sinks.anchors)
    assert (report.verdict, report.rows, report.links) == ("intact", 200, 199), report.events[:5]
    assert [anchor.split(" seq=")[0] for anchor in sinks.anchors] == ["audit chain opened at"] + ["audit chain"] * 4
    assert not sinks.warnings


def test_integers_past_the_double_range_are_written_as_node_writes_them(tmp_path: Path) -> None:
    sinks = Sinks()
    file = _log(tmp_path)
    sinks.writer(file)({**PROBE, "characters": 10**400, "n": [-(10**400), 2**1024 - 2**970 - 1]})
    assert not sinks.warnings
    assert file.read_text("utf-8").endswith('"characters":null,"n":[null,1.7976931348623157e+308]}\n')


def test_a_symlinked_log_is_neither_read_nor_written(tmp_path: Path) -> None:
    file = _log(tmp_path)
    file.parent.mkdir(parents=True)
    target = file.parent / "elsewhere.jsonl"
    target.write_text('{"seq":4,"prev":"none"}\n', "utf-8")
    file.symlink_to("elsewhere.jsonl")
    sinks = Sinks()
    write = sinks.writer(file)
    write(PROBE)
    with pytest.raises(OSError):
        last_entry(str(file))
    assert sinks.anchors == [] and sinks.warnings == [(WARNING, "ELOOP")]
    assert target.read_text("utf-8") == '{"seq":4,"prev":"none"}\n'
    file.unlink()
    write(PROBE)
    assert sinks.anchors == [f"audit chain opened at seq=0 head=none folder={folder_id(str(file.parent))}"]
    assert file.read_text("utf-8").startswith('{"seq":1,"prev":"none",')
    file.rename(f"{file}.2")
    os.symlink(target, f"{file}.1")
    assert last_entry(str(file)) is None, "the older log is not followed either"


@pytest.mark.parametrize("live", [None, "", '{"seq":3,"pre'])
def test_a_log_with_no_row_sends_the_tail_read_to_the_older_one(tmp_path: Path, live: str | None) -> None:
    file = tmp_path / "log"
    row = '{"seq":9,"prev":"none"}'
    Path(f"{file}.1").write_text(row + "\n", "utf-8")
    if live is not None:
        file.write_text(live, "utf-8")
    assert last_entry(str(file)) == ChainHead(9.0, hash_of(row))


def test_a_row_is_synced_before_the_writer_goes_on_and_the_folder_when_the_log_is_new(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    synced: list[tuple[bool, int]] = []
    sync = audit._sync

    def spy(fd: int) -> None:
        found = os.fstat(fd)
        synced.append((stat.S_ISDIR(found.st_mode), found.st_size))
        sync(fd)

    monkeypatch.setattr(audit, "_sync", spy)
    sinks = Sinks()
    file = _log(tmp_path)
    write = outbound_audit_log(str(file), sinks.anchors.append, sinks.warn, spy)
    write(PROBE)
    first = file.stat().st_size
    write(PROBE)
    assert [entry if not entry[0] else (True, 0) for entry in synced] == [
        (False, first),
        (True, 0),
        (False, file.stat().st_size),
    ]
    assert not sinks.warnings


def test_a_new_log_s_folder_is_synced_with_the_next_row_when_its_first_sync_failed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    folders: list[bool] = []
    monkeypatch.setattr(audit, "_sync_folder", lambda folder: folders.append(True))
    failing = [True]
    sinks = Sinks()

    def sync(fd: int) -> None:
        if failing:
            raise OSError(errno.EIO, "no flush")

    write = outbound_audit_log(str(_log(tmp_path)), sinks.anchors.append, sinks.warn, sync)
    write(PROBE)
    assert not folders
    failing.clear()
    write(PROBE)
    write(PROBE)
    assert folders == [True]
    # The failed sync's warning does not use up the one for a lost row.
    _log(tmp_path).unlink()
    _log(tmp_path).mkdir()
    write(PROBE)
    write(PROBE)
    assert sinks.warnings == [(WARNING, "EIO"), (WARNING, "EISDIR")]


def test_an_anchor_names_the_folder_s_path_whatever_a_link_there_points_to(tmp_path: Path) -> None:
    folder = _log(tmp_path).parent
    plain = folder_id(str(folder))
    assert plain == hashlib.sha256(str(folder).encode()).hexdigest()[:16]
    (tmp_path / "empty").mkdir()
    folder.parent.mkdir()
    folder.symlink_to(tmp_path / "empty")
    assert folder_id(f"{tmp_path}//data/./audit/") == plain != folder_id(str(tmp_path / "empty"))


def test_the_command_sets_another_folder_s_anchors_aside_only_when_it_is_named(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    main = _script().main
    folder, sinks = _chain(tmp_path, 60)
    other = f"audit chain seq=50 head={'0' * 32} folder={'f' * 16}"
    anchors = tmp_path / "anchors.txt"
    anchors.write_text("".join(anchor + "\n" for anchor in [*sinks.anchors, other]), "utf-8")
    command = [str(folder), "--anchors", str(anchors)]
    assert main(command) == 3
    assert f"pass --other-folder {'f' * 16}" in capsys.readouterr().out
    assert main([*command, "--other-folder", "e" * 16]) == 3
    assert main([*command, "--other-folder", "e" * 16, "--other-folder", "f" * 16]) == 0
    assert "as you named that folder" in capsys.readouterr().out
    for wrong in ("f" * 15, "F" * 16, str(folder)):
        with pytest.raises(SystemExit) as usage:
            main([*command, "--other-folder", wrong])
        assert usage.value.code == 2, wrong


def test_the_default_sync_flushes_the_drive_on_macos_and_falls_back_to_fsync(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[str] = []
    monkeypatch.setattr(audit.os, "fsync", lambda fd: calls.append("fsync"))
    monkeypatch.setattr(audit.sys, "platform", "linux")
    audit._sync(0)
    assert calls == ["fsync"]
    if hasattr(fcntl, "F_FULLFSYNC"):
        monkeypatch.setattr(audit.sys, "platform", "darwin")
        monkeypatch.setattr(fcntl, "fcntl", lambda fd, command: calls.append(f"fcntl {command}"))
        audit._sync(0)

        def refuse(fd: int, command: int) -> None:
            raise OSError(45, "Operation not supported")

        monkeypatch.setattr(fcntl, "fcntl", refuse)
        audit._sync(0)
        assert calls == ["fsync", f"fcntl {fcntl.F_FULLFSYNC}", "fsync"]


def test_a_failed_sync_keeps_the_row_the_chain_and_its_anchors(tmp_path: Path) -> None:
    def fail(fd: int) -> None:
        raise OSError(5, "Input/output error")

    sinks = Sinks()
    file = _log(tmp_path)
    write = outbound_audit_log(str(file), sinks.anchors.append, sinks.warn, fail)
    for _ in range(50):
        write(PROBE)
    assert sinks.warnings == [(WARNING, "EIO")] and sinks.anchors[-1].startswith("audit chain seq=50 head=")
    report = verify_chain(file.parent, sinks.anchors)
    assert (report.verdict, report.rows, report.links) == ("intact", 50, 49)


class _Child:
    def __init__(self, hangs: bool) -> None:
        self.hangs = hangs
        self.terminated = False

    def wait(self, timeout: float | None = None) -> int:
        if self.hangs and timeout is not None:
            raise subprocess.TimeoutExpired("logger", timeout)
        return 0

    def terminate(self) -> None:
        self.terminated = True


def test_the_anchor_goes_to_usr_bin_logger_tagged_and_is_never_waited_for(monkeypatch: pytest.MonkeyPatch) -> None:
    started: list[list[str]] = []
    children: list[_Child] = []

    def popen(argv: list[str], **_: Any) -> _Child:
        started.append(argv)
        children.append(_Child(hangs=True))
        return children[-1]

    reaped: list[Callable[[], None]] = []

    class Thread:
        def __init__(self, target: Callable[[_Child], None], args: tuple[_Child], **_: Any) -> None:
            reaped.append(lambda: target(*args))

        def start(self) -> None:
            pass

    monkeypatch.setattr(audit.subprocess, "Popen", popen)
    monkeypatch.setattr(audit.threading, "Thread", Thread)
    monkeypatch.setattr(audit.sys, "platform", "darwin")
    audit.system_log("audit chain seq=50 head=abc")
    assert started == [["/usr/bin/logger", "-t", "clinicle-data-protection",
                        "clinicle-data-protection: audit chain seq=50 head=abc"]]  # fmt: skip
    reaped[0]()
    assert children[0].terminated
    monkeypatch.setattr(audit.sys, "platform", "win32")
    audit.system_log("x")
    assert len(started) == 1

    def refuse(argv: list[str], **_: Any) -> _Child:
        raise FileNotFoundError(argv[0])

    monkeypatch.setattr(audit.sys, "platform", "linux")
    monkeypatch.setattr(audit.subprocess, "Popen", refuse)
    audit.system_log("x")  # ignored, as Node's execFile callback ignores it


# The verifier.


def _chain(tmp_path: Path, rows: int, sinks: Sinks | None = None) -> tuple[Path, Sinks]:
    sinks = sinks or Sinks()
    write = sinks.writer(_log(tmp_path))
    for _ in range(rows):
        write(PROBE)
    return _log(tmp_path).parent, sinks


def _kinds(folder: Path, anchors: list[str] | None = None) -> list[str]:
    return [event.kind for event in verify_chain(folder, anchors).events]


def test_an_intact_chain_verifies_with_its_anchors_and_says_which_rows_none_covers(tmp_path: Path) -> None:
    folder, sinks = _chain(tmp_path, 120)
    report = verify_chain(folder, sinks.anchors)
    assert report.ok and report.rows == 120 and report.links == 119
    assert [event.kind for event in report.events] == ["start"]
    assert (report.verdict, report.anchored_through, report.unanchored) == ("intact", "100", 20)
    alone = verify_chain(folder)
    assert (alone.verdict, alone.anchored_through, alone.unanchored) == ("unverifiable", None, 120), "no anchors"
    assert [event.kind for event in alone.events] == ["start", "no-anchors"]
    assert verify_chain(folder, []).verdict == "unverifiable", "anchors that hold none"


def test_the_chain_goes_on_across_rotations_and_a_torn_tail(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(audit, "ROTATE_AT", 2_000)
    folder, sinks = _chain(tmp_path, 12)
    log = folder / "ai-outbound.jsonl"
    os.truncate(log, log.stat().st_size - 11)
    _chain(tmp_path, 3, sinks)
    report = verify_chain(folder, sinks.anchors)
    assert report.ok, report.breaks
    kinds = [event.kind for event in report.events]
    assert "rotation" in kinds and "torn" in kinds and "restart" not in kinds, kinds
    assert (report.rows, report.links) == (14, 13), "every whole row follows the one before it"
    assert report.verdict == "unverifiable", "rows may have been cut with the tail"


def test_an_older_server_s_restart_after_a_torn_tail_is_still_read(tmp_path: Path) -> None:
    folder = _log(tmp_path).parent
    folder.mkdir(parents=True)
    old = [audit_line(1.0, "none", PROBE)]
    old.append(audit_line(2.0, hash_of(old[0]), PROBE))
    glued = audit_line(1.0, "none", PROBE)
    (folder / "ai-outbound.jsonl").write_text(old[0] + "\n" + old[1][:-9] + glued + "\n", "utf-8")
    report = verify_chain(folder, ["audit chain opened at seq=0 head=none"] * 2)
    kinds = [event.kind for event in report.events]
    assert report.ok and "restart" in kinds and "torn" in kinds, report.events
    restart = next(event for event in report.events if event.kind == "restart")
    assert "not JSON" in restart.detail
    assert last_entry(str(folder / "ai-outbound.jsonl")) == ChainHead(1.0, hash_of(glued))


@pytest.mark.parametrize("damage", ["edit", "delete", "swap", "insert"])
def test_tampering_is_a_break(tmp_path: Path, damage: str) -> None:
    folder, _ = _chain(tmp_path, 6)
    log = folder / "ai-outbound.jsonl"
    lines = log.read_text("utf-8").split("\n")[:-1]
    if damage == "edit":
        lines[2] = lines[2].replace('"characters":3', '"characters":4')
    elif damage == "delete":
        del lines[2]
    elif damage == "swap":
        lines[2], lines[3] = lines[3], lines[2]
    else:
        lines.insert(3, audit_line(4.0, "f" * 32, PROBE))
    log.write_text("\n".join(lines) + "\n", "utf-8")
    report = verify_chain(folder)
    assert not report.ok and report.breaks[0].kind == "break", report.events


def test_anchors_must_agree_with_the_rows_they_name(tmp_path: Path) -> None:
    folder, sinks = _chain(tmp_path, 60)
    lines = (folder / "ai-outbound.jsonl").read_text("utf-8").split("\n")
    wrong = f"audit chain seq=51 head={hash_of(lines[49])}"
    assert "anchor" in _kinds(folder, [*sinks.anchors, wrong])
    assert verify_chain(folder, [*sinks.anchors, wrong]).verdict == "broken"
    opened = f"audit chain opened at seq=10 head={hash_of(lines[9])}"
    assert verify_chain(folder, [*sinks.anchors, opened]).verdict == "intact"
    opened_early = f"audit chain opened at seq=9 head={hash_of(lines[8])}"
    assert verify_chain(folder, [*sinks.anchors, opened_early]).verdict == "intact", "row 10 continues row 9"
    from_os_log = ["clinicle-data-protection: " + anchor for anchor in sinks.anchors]
    assert verify_chain(folder, from_os_log).verdict == "intact"
    other = verify_chain(folder, [*sinks.anchors, "audit chain seq=50 head=" + "0" * 32])
    assert other.verdict == "unverifiable" and other.events[-1].kind == "anchor-unmatched", "this row's own is given"


def test_other_writers_tails_are_named_for_what_they_are(tmp_path: Path) -> None:
    log = _log(tmp_path)
    log.parent.mkdir(parents=True)
    log.write_text('{"seq":4,"prev":"none"}\r\n', "utf-8", newline="")
    _, sinks = _chain(tmp_path, 2)
    report = verify_chain(log.parent, sinks.anchors)
    assert [event.kind for event in report.events] == ["partial", "padded"] and report.links == 2
    assert report.verdict == "unverifiable"
    log.write_text('{"seq":1e21}\n', "utf-8")
    _, sinks = _chain(tmp_path, 3)
    assert _kinds(log.parent, sinks.anchors) == ["foreign", "reopen", "stalled"]
    log.unlink()
    log.symlink_to("elsewhere")
    assert _kinds(log.parent) == ["not-a-file", "no-anchors"]


def _script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("verify_audit_chain", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_the_command_reports_and_exits_by_the_verdict(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    main = _script().main
    folder, sinks = _chain(tmp_path, 60)
    anchors = tmp_path / "anchors.txt"
    anchors.write_text("".join(f"clinicle-data-protection: {anchor}\n" for anchor in sinks.anchors), "utf-8")
    assert main([str(folder), "--anchors", str(anchors)]) == 0
    out = capsys.readouterr().out
    assert "60 rows, 59 links" in out and "chain intact through seq 50; 10 later row(s) covered by no anchor" in out
    assert "can add anchors" in out, "the output says anchors can be forged"
    assert main([str(folder), "--anchors", str(anchors), "--json"]) == 0
    printed = json.loads(capsys.readouterr().out)
    assert printed["verdict"] == "intact" and printed["rows"] == 60 and printed["events"][0]["kind"] == "start"
    assert (printed["anchored_through"], printed["unanchored_rows"]) == ("50", 10)
    assert main([str(folder), "--json"]) == 3, "without anchors a rebuilt chain looks the same"
    assert json.loads(capsys.readouterr().out)["ok"]
    assert main([str(folder), "--anchors", str(tmp_path / "missing.txt")]) == 3
    assert "missing.txt: No such file or directory" in capsys.readouterr().out
    anchors.chmod(0o000)
    assert main([str(folder), "--anchors", str(anchors)]) == 3
    anchors.chmod(0o600)
    assert main([str(tmp_path / "missing")]) == 3
    assert "the folder does not exist" in capsys.readouterr().out
    log = folder / "ai-outbound.jsonl"
    log.write_text(log.read_text("utf-8").replace('"characters":3', '"characters":5', 1), "utf-8")
    assert main([str(folder)]) == 1
    assert "chain broken: 1 break(s)" in capsys.readouterr().out
    assert main([str(folder), "--anchors", str(tmp_path / "missing.txt")]) == 1, "a break outranks what was not read"
    capsys.readouterr()
    log.unlink()
    assert main([str(folder), "--anchors", str(anchors), "--json"]) == 3
    assert json.loads(capsys.readouterr().out)["verdict"] == "unverifiable"


def test_the_command_s_help_says_what_anchors_cannot_show(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit) as shown:
        _script().main(["--help"])
    assert shown.value.code == 0
    text = " ".join(capsys.readouterr().out.split())
    assert "can add anchors" in text and "every other data folder on this machine" in text
    assert "can only lower the verdict to 'cannot be fully verified'" in text


def test_the_command_exits_3_when_the_verifier_fails(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    script = _script()
    folder, sinks = _chain(tmp_path, 60)
    anchors = tmp_path / "anchors.txt"
    anchors.write_text("".join(anchor + "\n" for anchor in sinks.anchors), "utf-8")

    def fail(*_: object) -> None:
        raise MemoryError

    monkeypatch.setattr(script, "verify_chain", fail)
    assert script.main([str(folder), "--anchors", str(anchors)]) == 3
    assert "the verifier failed" in capsys.readouterr().out
    with pytest.raises(SystemExit) as usage:
        script.main([])
    assert usage.value.code == 2


def _os_log_lines(anchors: list[str]) -> list[str]:
    """The anchors as the two documented commands print them, alternately: `log show` on macOS and `journalctl` on
    Linux."""
    shown = "2026-11-25 10:21:37.{0:06d}+0300 0x5a3   Default   0x0   4567   0    logger: clinicle-data-protection: {1}"
    journal = "Nov 25 10:21:{0:02d} host clinicle-data-protection[4567]: clinicle-data-protection: {1}"
    lines = [(shown if index % 2 else journal).format(index, anchor) for index, anchor in enumerate(anchors)]
    return ["Filtering the log data using \"process == 'logger'\"", *lines]


def test_anchors_are_read_as_the_os_log_prints_them(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    main = _script().main
    folder, sinks = _chain(tmp_path, 60)
    file = tmp_path / "anchors.txt"
    file.write_bytes("\r\n".join(_os_log_lines(sinks.anchors)).encode() + b"\r\n")
    assert main([str(folder), "--anchors", str(file)]) == 0, capsys.readouterr().out
    lines = (folder / "ai-outbound.jsonl").read_text("utf-8").split("\n")
    wrong = f"clinicle-data-protection: audit chain seq=100 head={hash_of(lines[49])}"
    file.write_text("\n".join([*_os_log_lines(sinks.anchors), "2026-11-25 10:22:00 logger: " + wrong]), "utf-8")
    assert main([str(folder), "--anchors", str(file)]) == 1
    assert "names a row whose seq is 50" in capsys.readouterr().out


def test_an_anchors_file_that_is_not_utf_8_cannot_verify_the_chain_unless_it_contradicts_it(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    main = _script().main
    folder, sinks = _chain(tmp_path, 60)
    file = tmp_path / "anchors.txt"
    good = "\n".join(f"clinicle-data-protection: {anchor}" for anchor in sinks.anchors).encode()
    file.write_bytes(b"\xff\xfe noise from another program\n" + good + b"\n")
    assert main([str(folder), "--anchors", str(file)]) == 3
    assert "not UTF-8" in capsys.readouterr().out
    file.write_bytes(b"x\xc3(\n" + good + b"\n\xe2\x82 clinicle-data-protection: audit chain seq=50 head=" + b"0" * 32)
    assert main([str(folder), "--anchors", str(file)]) == 3
    lines = (folder / "ai-outbound.jsonl").read_text("utf-8").split("\n")
    wrong = b"\xc0\x80 clinicle-data-protection: audit chain seq=100 head=" + hash_of(lines[49]).encode()
    file.write_bytes(good + b"\n" + wrong)
    assert main([str(folder), "--anchors", str(file)]) == 1
    file.write_bytes(b"\xef\xbb\xbf" + good + b"\n")
    assert main([str(folder), "--anchors", str(file)]) == 0, "a byte order mark is not a broken anchor"
