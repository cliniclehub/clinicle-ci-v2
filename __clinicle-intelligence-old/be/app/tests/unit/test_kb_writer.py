"""knowledgebase/writer.py's own steps, below the parity suite (tests/crosslang/test_kb_write_parity.py): the atomic
write as atomic.ts makes it (the temp file, its mode, the flush as libuv's, the rename's retries, nothing left behind),
JavaScript's UTF-8, trim, lengths and extname, and nothing committed once the request or the server is gone."""

from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import stat
import sys
import threading
from collections.abc import Callable, Iterator, Sequence
from pathlib import Path
from typing import Literal, cast

import pytest

from clinicle_app.knowledgebase import writer as writer_module
from clinicle_app.knowledgebase.store import Stored
from clinicle_app.knowledgebase.write_routes import KnowledgeWriteEndpoint
from clinicle_app.knowledgebase.writer import (
    F_BARRIERFSYNC,
    KnowledgeWriter,
    NotCommitted,
    StoreUnavailable,
    Upload,
    byte_length,
    full_fsync,
    js_utf8,
    knowledge_name,
    knowledge_text,
    parse_edit,
    parse_enabled,
    parse_upload,
    rename_with_retry,
    text_id,
    write_atomic,
)

HIGH, LOW, GRIN = chr(0xD800), chr(0xDC00), chr(0x1F600)


@pytest.fixture
def umask() -> Iterator[None]:
    old = os.umask(0o022)
    try:
        yield
    finally:
        os.umask(old)


def test_a_write_goes_through_a_temp_file_at_0600_flushed_before_it_is_renamed(tmp_path: Path, umask: None) -> None:
    target = tmp_path / "b1.json"
    target.write_bytes(b"old")
    os.chmod(target, 0o644)
    seen: list[tuple[str, int, bytes, bytes]] = []

    def flush(fd: int) -> None:
        # At the flush the temp file holds every byte, at 0600, and the target is still the old file.
        (temp,) = [path for path in tmp_path.iterdir() if path.name != "b1.json"]
        seen.append((temp.name, stat.S_IMODE(os.fstat(fd).st_mode), temp.read_bytes(), target.read_bytes()))

    write_atomic(target, b'{"version":1,"documents":[]}', fsync=flush)
    ((name, mode, written, before),) = seen
    assert re.fullmatch(
        rf"b1\.json\.{os.getpid()}\.[0-9a-f]{{8}}-[0-9a-f]{{4}}-4[0-9a-f]{{3}}-[89ab][0-9a-f]{{3}}-[0-9a-f]{{12}}\.tmp",
        name,
    )
    assert (mode, written, before) == (0o600, b'{"version":1,"documents":[]}', b"old")
    # The rename keeps the temp file's inode, so its mode: 0600, however the old file was.
    assert stat.S_IMODE(target.stat().st_mode) == 0o600
    assert target.read_bytes() == b'{"version":1,"documents":[]}'
    assert sorted(path.name for path in tmp_path.iterdir()) == ["b1.json"]


def test_the_umask_applies_to_the_temp_file_as_it_does_to_nodes_open(tmp_path: Path) -> None:
    old = os.umask(0o077)
    try:
        write_atomic(tmp_path / "x.json", b"x", fsync=lambda fd: None)
    finally:
        os.umask(old)
    assert stat.S_IMODE((tmp_path / "x.json").stat().st_mode) == 0o600


def test_a_failed_write_leaves_the_old_file_and_no_temp_file(tmp_path: Path) -> None:
    target = tmp_path / "b1.json"
    target.write_bytes(b"old")

    def failing(fd: int) -> None:
        raise OSError(errno.EIO, "flush failed")

    with pytest.raises(OSError, match="flush failed"):
        write_atomic(target, b"new", fsync=failing)
    assert target.read_bytes() == b"old"
    assert [path.name for path in tmp_path.iterdir()] == ["b1.json"]


def test_nothing_is_committed_once_the_request_or_the_server_is_gone(tmp_path: Path) -> None:
    target = tmp_path / "b1.json"
    target.write_bytes(b"old")
    asked: list[str] = []

    def gone() -> bool:
        asked.append("asked")
        return False

    with pytest.raises(NotCommitted):
        write_atomic(target, b"new", fsync=lambda fd: asked.append("flushed"), may_commit=gone)
    # Asked after the flush, just before the rename.
    assert asked == ["flushed", "asked"]
    assert target.read_bytes() == b"old"
    assert [path.name for path in tmp_path.iterdir()] == ["b1.json"]


@pytest.mark.skipif(sys.platform != "darwin", reason="F_FULLFSYNC is macOS's")
def test_the_flush_is_libuvs_on_macos_full_then_barrier_then_fsync(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import fcntl

    calls: list[str] = []
    failing: set[str] = set()

    def fake_fcntl(fd: int, command: int, *rest: object) -> int:
        name = {fcntl.F_FULLFSYNC: "F_FULLFSYNC", F_BARRIERFSYNC: "F_BARRIERFSYNC"}.get(command, str(command))
        calls.append(name)
        if name in failing:
            raise OSError(errno.ENOTSUP, "not supported")
        return 0

    def fake_fsync(fd: int) -> None:
        calls.append("fsync")
        if "fsync" in failing:
            raise OSError(errno.EIO, "flush failed")

    monkeypatch.setattr(fcntl, "fcntl", fake_fcntl)
    monkeypatch.setattr(os, "fsync", fake_fsync)
    with (tmp_path / "f").open("wb") as handle:
        full_fsync(handle.fileno())
        assert calls == ["F_FULLFSYNC"]
        calls.clear()
        failing.add("F_FULLFSYNC")
        full_fsync(handle.fileno())
        assert calls == ["F_FULLFSYNC", "F_BARRIERFSYNC"]
        calls.clear()
        failing.add("F_BARRIERFSYNC")
        full_fsync(handle.fileno())
        assert calls == ["F_FULLFSYNC", "F_BARRIERFSYNC", "fsync"]
        calls.clear()
        failing.add("fsync")
        with pytest.raises(OSError, match="flush failed"):
            full_fsync(handle.fileno())


def test_every_write_is_flushed_as_libuv_flushes_unless_told_otherwise(tmp_path: Path) -> None:
    assert write_atomic.__kwdefaults__ is not None and write_atomic.__kwdefaults__["fsync"] is full_fsync
    assert KnowledgeWriter.__dataclass_fields__["fsync"].default is full_fsync
    calls: list[int] = []
    write_atomic(tmp_path / "a.json", b"a", fsync=calls.append)
    assert len(calls) == 1


def test_a_rename_is_retried_as_atomic_ts_retries_it(monkeypatch: pytest.MonkeyPatch) -> None:
    slept: list[float] = []
    monkeypatch.setattr(writer_module.time, "sleep", slept.append)
    attempts: list[int] = []

    def busy(codes: Sequence[int]):
        def rename(source: str, target: str) -> None:
            attempts.append(1)
            if len(attempts) <= len(codes):
                raise OSError(codes[len(attempts) - 1], "busy")

        return rename

    rename_with_retry("a", "b", busy([errno.EPERM, errno.EACCES, errno.EBUSY]))
    assert (len(attempts), slept) == (4, [0.005, 0.01, 0.02])
    attempts.clear()
    slept.clear()
    with pytest.raises(OSError):
        rename_with_retry("a", "b", busy([errno.EBUSY] * 6))
    assert (len(attempts), slept) == (6, [0.005, 0.01, 0.02, 0.04, 0.08])
    attempts.clear()
    slept.clear()
    with pytest.raises(OSError):
        rename_with_retry("a", "b", busy([errno.ENOENT]))
    assert (len(attempts), slept) == (1, [])


def test_ids_and_lengths_are_over_javascripts_utf8() -> None:
    assert js_utf8(f"a{HIGH}b") == b"a\xef\xbf\xbdb"
    # A high and a low surrogate side by side are one character in JavaScript.
    assert js_utf8(f"{HIGH}{LOW}") == chr(0x10000).encode("utf-8")
    assert js_utf8(GRIN) == b"\xf0\x9f\x98\x80"
    assert byte_length(f"{HIGH}x") == 4
    # Node: createHash("sha256").update("a\ud800.txt").update("\0").update("x").digest("hex")
    assert text_id(f"a{HIGH}.txt", "x") == text_id(f"a{chr(0xFFFD)}.txt", "x")


def test_names_are_trimmed_as_javascript_trims_counted_in_code_points_and_typed_by_nodes_extname() -> None:
    exts = (".txt", ".md", ".markdown", ".csv")
    assert knowledge_name(f"{chr(0x3000)} a.txt{chr(0xFEFF)}{chr(0x2028)}", exts) == "a.txt"
    # Python's strip would take these; JavaScript's trim does not, and they are control characters.
    assert knowledge_name(f"{chr(0x85)}a.txt", exts) is None
    assert knowledge_name(f"a.txt{chr(0x1C)}", exts) is None
    # U+180E is no longer whitespace in either.
    assert knowledge_name(f"{chr(0x180E)}a.txt", exts) == f"{chr(0x180E)}a.txt"
    assert knowledge_name(GRIN * 176 + ".txt", exts) == GRIN * 176 + ".txt"
    assert knowledge_name(GRIN * 177 + ".txt", exts) is None
    assert knowledge_name("x" * 177 + ".txt", exts) is None
    assert knowledge_name("..txt", exts) == "..txt"
    assert knowledge_name(".txt", exts) is None
    assert knowledge_name("REPORT.TXT", exts) == "REPORT.TXT"
    assert knowledge_name(f"lone {HIGH}.txt", exts) == f"lone {HIGH}.txt"
    for bad in (
        "a/b.txt",
        "a\\b.txt",
        f"a{chr(0x202E)}.txt",
        f"a{chr(0x200B)}.txt",
        f"a{chr(0x9F)}.txt",
        "a.pdf",
        "",
        "   ",
        7,
        None,
    ):
        assert knowledge_name(bad, exts) is None, repr(bad)


def test_texts_and_bodies_follow_the_route_schemas() -> None:
    limit = 128 * 1024
    assert knowledge_text("a" * limit) == "a" * limit
    assert knowledge_text("a" * (limit - 2) + HIGH) is None
    assert knowledge_text("a" * (limit - 3) + HIGH) == "a" * (limit - 3) + HIGH
    for bad in ("", "a\0b", f"a{chr(0xFFFD)}b", 1):
        assert knowledge_text(bad) is None
    assert parse_upload({"name": " a.txt ", "text": "x", "replaces": "c" * 64}) == Upload("a.txt", "x", "c" * 64)
    for bad in (
        {"name": "a.txt"},
        {"name": "a.txt", "text": "x", "other": 1},
        {"name": "a.txt", "text": "x", "replaces": None},
        [],
        "x",
    ):
        assert parse_upload(bad) is None, bad
    assert (
        parse_edit({"name": "b.pdf"}) is not None
        and parse_edit({}) is None
        and parse_edit({"text": "y", "x": 1}) is None
    )
    assert (
        parse_enabled({"enabled": False}) is False
        and parse_enabled({"enabled": 0}) is None
        and parse_enabled({"enabled": True, "x": 1}) is None
    )


class _Node:
    def __init__(self, keys: dict[str, str] | None = None) -> None:
        self.keys = keys or {}
        self.asked: list[object] = []

    def name_keys(self, names: Sequence[str]) -> list[str]:
        self.asked.append(list(names))
        return [self.keys.get(name, name) for name in names]

    def read(self, bot: str, digest: str) -> Stored | Literal["damaged", "changed"]:
        self.asked.append(("read", bot, digest))
        return "damaged"


def test_a_file_is_set_aside_only_once_node_says_it_does_not_parse(tmp_path: Path) -> None:
    folder = tmp_path / "knowledge-base"
    folder.mkdir()
    (folder / "b1.json").write_bytes(b"{ torn")
    logged: list[str] = []
    node = _Node()
    writer = KnowledgeWriter(tmp_path, node, log=logged.append, fsync=lambda fd: None)
    assert writer.add("b1", Upload("a.txt", "Some words.")) == "added"
    # Asked of the very bytes this port read.
    assert node.asked[0] == ("read", "b1", hashlib.sha256(b"{ torn").hexdigest())
    names = sorted(path.name for path in folder.iterdir())
    assert len(names) == 2 and names[1] == "b1.json" and re.fullmatch(r"b1\.damaged-\d{15}-[0-9a-f]{8}\.json", names[0])
    assert logged == [
        "knowledge: the Knowledge Base of agent b1 was unreadable; it was set aside and an empty one started"
    ]


def test_same_names_are_nodes_to_decide(tmp_path: Path) -> None:
    node = _Node({"B.txt": "a.txt"})
    writer = KnowledgeWriter(tmp_path, node, fsync=lambda fd: None)
    assert writer.add("b1", Upload("a.txt", "One.")) == "added"
    assert writer.add("b1", Upload("B.txt", "Two.")) == "same-name"
    # Each name asked once: a name key is a pure function of the name.
    assert node.asked == [["a.txt"], ["B.txt"]]


class _Changing(_Node):
    """Node's answers in turn, and what happens to the file just before each one."""

    def __init__(self, answers: list[str], before: list[Callable[[], object]] | None = None) -> None:
        super().__init__()
        self.answers = answers
        self.before = before or []

    def read(self, bot: str, digest: str) -> Stored | Literal["damaged", "changed"]:
        self.asked.append(("read", bot, digest))
        if self.before:
            self.before.pop(0)()
        return cast(Literal["damaged", "changed"], self.answers.pop(0))


def _torn(tmp_path: Path) -> Path:
    folder = tmp_path / "knowledge-base"
    folder.mkdir(exist_ok=True)
    (folder / "b1.json").write_bytes(b"{ torn")
    return folder


def test_a_file_is_confirmed_by_its_bytes_and_read_again_when_node_finds_others(tmp_path: Path) -> None:
    folder = _torn(tmp_path)
    # Node finds other bytes (the file changed after this port read it): read again, and those confirmed.
    node = _Changing(["changed", "damaged"], [lambda: (folder / "b1.json").write_bytes(b"{ torn again"), lambda: None])
    writer = KnowledgeWriter(tmp_path, node, log=lambda line: None, fsync=lambda fd: None)
    assert writer.read("b1") == Stored([], False)
    digests = [asked[2] for asked in node.asked if isinstance(asked, tuple)]
    assert digests == [hashlib.sha256(b"{ torn").hexdigest(), hashlib.sha256(b"{ torn again").hexdigest()]
    copies = [path.read_bytes() for path in folder.iterdir() if ".damaged-" in path.name]
    assert copies == [b"{ torn again"]


def test_a_file_that_changes_after_node_confirmed_it_is_not_set_aside(tmp_path: Path) -> None:
    folder = _torn(tmp_path)
    replaced = b'{"version":1,"documents":[]}'

    def swap() -> None:
        # Another file put in its place (another inode), after Node read the old bytes.
        (folder / "new.json").write_bytes(replaced)
        os.replace(folder / "new.json", folder / "b1.json")

    node = _Changing(["damaged"], [swap])
    writer = KnowledgeWriter(tmp_path, node, log=lambda line: None, fsync=lambda fd: None)
    with pytest.raises(StoreUnavailable, match="changed before it could be set aside"):
        writer.read("b1")
    assert sorted(path.name for path in folder.iterdir()) == ["b1.json"]
    assert (folder / "b1.json").read_bytes() == replaced


def _in_place(folder: Path) -> None:
    """The same file (its inode), other bytes."""
    with (folder / "b1.json").open("r+b") as file:
        file.write(b"{ TORN")


def _same_bytes(folder: Path) -> None:
    """Another file (another inode), the same bytes."""
    (folder / "new.json").write_bytes(b"{ torn")
    os.replace(folder / "new.json", folder / "b1.json")


@pytest.mark.parametrize("change", [_in_place, _same_bytes])
def test_a_file_is_set_aside_only_while_it_is_the_same_file_with_the_same_bytes(
    tmp_path: Path, change: Callable[[Path], None]
) -> None:
    folder = _torn(tmp_path)
    node = _Changing(["damaged"], [lambda: change(folder)])
    writer = KnowledgeWriter(tmp_path, node, log=lambda line: None, fsync=lambda fd: None)
    with pytest.raises(StoreUnavailable, match="changed before it could be set aside"):
        writer.read("b1")
    assert sorted(path.name for path in folder.iterdir()) == ["b1.json"]


@pytest.mark.parametrize(
    "body",
    [
        b'{"version":1,"off":true,"documents":[{"id":"aaaa","name":"Leave.txt","pass',
        b'{"version":1,"documents":[{"id":"NOT-HEX"}],"off":true}',
    ],
)
def test_a_switched_off_file_set_aside_stays_off_with_its_copy_and_time(tmp_path: Path, body: bytes) -> None:
    folder = tmp_path / "knowledge-base"
    folder.mkdir()
    (folder / "b1.json").write_bytes(body)
    os.chmod(folder / "b1.json", 0o600)  # as a save leaves it; the copy is the same file under another name
    os.utime(folder / "b1.json", (1_700_000_000, 1_700_000_000))
    writer = KnowledgeWriter(tmp_path, _Node(), log=lambda line: None, fsync=lambda fd: None)
    assert writer.read("b1") == Stored([], True)
    assert (folder / "b1.json").read_bytes() == b'{"version":1,"off":true,"documents":[]}'
    [kept] = [path for path in folder.iterdir() if ".damaged-" in path.name]
    assert kept.read_bytes() == body and kept.stat().st_mtime == 1_700_000_000
    assert stat.S_IMODE(kept.stat().st_mode) == 0o600
    assert writer.read("b1").off
    assert writer.add("b1", Upload("a.txt", "Some words.")) == "added"
    assert writer.read("b1").off


@pytest.mark.parametrize("body", [b"{ not json", b'{"version":1,"documents":[{"text":"{\\"off\\":true","off":true'])
def test_a_file_that_says_nothing_of_the_switch_leaves_no_file(tmp_path: Path, body: bytes) -> None:
    folder = tmp_path / "knowledge-base"
    folder.mkdir()
    (folder / "b1.json").write_bytes(body)
    writer = KnowledgeWriter(tmp_path, _Node(), log=lambda line: None, fsync=lambda fd: None)
    assert writer.read("b1") == Stored([], False)
    assert not (folder / "b1.json").exists()


def test_temp_files_a_crash_left_go_with_the_lease_and_with_the_agent(tmp_path: Path) -> None:
    folder = tmp_path / "knowledge-base"
    (folder / "b1.pdfs").mkdir(parents=True)
    uuid_ = "0e6f3a52-1111-4222-8333-444455556666"
    left = [
        f"b1.json.4242.{uuid_}.tmp",
        f"b1.damaged-001600000000000-00000001.json.4242.{uuid_}.tmp",
        f"other.json.4242.{uuid_}.tmp",
        f"b1.pdfs/{'a' * 64}.pdf.4242.{uuid_}.tmp",
    ]

    def leave() -> None:
        (folder / "b1.pdfs").mkdir(exist_ok=True)
        for name in left:
            (folder / name).write_bytes(b"LEFTOVER")

    def temps() -> list[str]:
        return sorted(str(path.relative_to(folder)) for path in folder.rglob("*.tmp"))

    (folder / "b1.json").write_bytes(b'{"version":1,"documents":[]}')
    leave()
    endpoint = KnowledgeWriteEndpoint(tmp_path, None, True)
    assert endpoint.lease is not None and temps() == sorted(left)
    assert endpoint.lease.take()
    try:
        assert temps() == [] and (folder / "b1.json").exists()
        leave()
        assert endpoint.lease.take() and temps() == sorted(left), "only as the lease is taken"
        KnowledgeWriter(tmp_path, _Node(), fsync=lambda fd: None).delete_for_bot("b1")
        assert temps() == [f"other.json.4242.{uuid_}.tmp"]
    finally:
        endpoint.lease.release()


@pytest.mark.parametrize("leased", [True, False])
def test_a_pdf_original_the_write_put_down_is_taken_back_with_the_lease_alone(tmp_path: Path, leased: bool) -> None:
    data = b"%PDF-1.4 a guide"
    gone = threading.Event()
    flushed: list[int] = []

    def flush(fd: int) -> None:
        # The PDF's flush comes first; the server goes away before the index is renamed.
        flushed.append(fd)
        if len(flushed) == 2:
            gone.set()

    writer = KnowledgeWriter(tmp_path, _Node(), fsync=flush, alive=lambda: not gone.is_set(), leased=lambda: leased)
    with pytest.raises(NotCommitted):
        writer.add_pdf("b1", "Guide.pdf", data, ["Wash hands."], [1])
    assert not (tmp_path / "knowledge-base" / "b1.json").exists()
    # Without the lease another process may be the writer now: what is in its folder is its own to keep or prune.
    left = [] if leased else [f"{hashlib.sha256(data).hexdigest()}.pdf"]
    assert sorted(path.name for path in (tmp_path / "knowledge-base" / "b1.pdfs").iterdir()) == left


def test_nothing_is_renamed_or_removed_once_the_server_is_gone(tmp_path: Path) -> None:
    folder = _torn(tmp_path)
    alive = [True]
    writer = KnowledgeWriter(tmp_path, _Node(), log=lambda line: None, fsync=lambda fd: None, alive=lambda: alive[0])
    alive[0] = False
    with pytest.raises(NotCommitted):
        writer.read("b1")
    assert sorted(path.name for path in folder.iterdir()) == ["b1.json"]
    (folder / "b1.json").write_bytes(b'{"version":1,"documents":[]}')
    with pytest.raises(NotCommitted):
        writer.add("b1", Upload("a.txt", "Some words."))
    with pytest.raises(NotCommitted):
        writer.delete_for_bot("b1")
    with pytest.raises(NotCommitted):
        writer.clear_damaged("b1")
    assert sorted(path.name for path in folder.iterdir()) == ["b1.json"]
    assert (folder / "b1.json").read_bytes() == b'{"version":1,"documents":[]}'


def test_a_prune_stops_once_the_server_is_gone_and_the_save_still_stands(tmp_path: Path) -> None:
    folder = tmp_path / "knowledge-base"
    (folder / "b1.pdfs").mkdir(parents=True)
    for name in ("a.pdf", "b.pdf", "c.pdf"):
        (folder / "b1.pdfs" / name).write_bytes(b"orphan")
    calls = [0]

    def alive() -> bool:
        # The save's own rename sees the server; it is gone by the prune's second removal.
        calls[0] += 1
        return calls[0] <= 2

    writer = KnowledgeWriter(tmp_path, _Node(), log=lambda line: None, fsync=lambda fd: None, alive=alive)
    assert writer.add("b1", Upload("a.txt", "Some words.")) == "added"
    assert json.loads((folder / "b1.json").read_bytes())["documents"][0]["name"] == "a.txt"
    assert len(list((folder / "b1.pdfs").iterdir())) == 2


def test_a_linked_pdf_folder_is_unlinked_by_a_deletion_never_followed(tmp_path: Path) -> None:
    folder = tmp_path / "knowledge-base"
    folder.mkdir()
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "theirs.pdf").write_bytes(b"theirs")
    os.symlink("../elsewhere", folder / "b1.pdfs")
    KnowledgeWriter(tmp_path, _Node(), fsync=lambda fd: None).delete_for_bot("b1")
    assert list(folder.iterdir()) == []
    assert (elsewhere / "theirs.pdf").read_bytes() == b"theirs"


def test_folders_are_made_at_0700_each_however_the_umask_is(tmp_path: Path, umask: None) -> None:
    data = tmp_path / "data"
    writer = KnowledgeWriter(data, _Node(), fsync=lambda fd: None)
    assert writer.add_pdf("b1", "Guide.pdf", b"%PDF-1.4", ["A page."], [1]) == "added"
    for path in (data, data / "knowledge-base", data / "knowledge-base" / "b1.pdfs"):
        assert stat.S_IMODE(path.stat().st_mode) == 0o700, path


def test_every_removal_asks_again_whether_the_server_is_still_there(tmp_path: Path) -> None:
    folder = tmp_path / "knowledge-base"
    (folder / "b1.pdfs").mkdir(parents=True)
    (folder / "b1.pdfs" / "a.pdf").write_bytes(b"original")
    (folder / "b1.json").write_bytes(b'{"version":1,"documents":[]}')
    (folder / "b1.damaged-001600000000000-00000001.json").write_bytes(b"{ older")
    calls = [0]

    def alive() -> bool:
        # There for the deletion's start and its first removal; gone before the second.
        calls[0] += 1
        return calls[0] <= 2

    with pytest.raises(NotCommitted):
        KnowledgeWriter(tmp_path, _Node(), fsync=lambda fd: None, alive=alive).delete_for_bot("b1")
    assert sorted(path.name for path in folder.iterdir()) == ["b1.damaged-001600000000000-00000001.json", "b1.pdfs"]
    assert (folder / "b1.pdfs" / "a.pdf").exists()
