"""verify_chain's three verdicts on folders the port's writer made here and that each scenario then damaged, and the
deliberate bugs in BUGS (put alone into a copy of dataprotection/audit.py) and SCRIPT_BUGS (into a copy of
scripts/verify_audit_chain.py): each must change some folder's verdict or the command's exit status. Each bug is a list
of (text, replacement) pairs, and each text must occur exactly once in its file, so a bug that no longer applies fails
loudly instead of passing. Most folders hold 60 rows and the writer's anchors, so that only the damage under test
keeps them from being intact. `_write` leaves a log as servers before this writer did, which stay on disk;
`_write_now` as the writer does today. Nothing here touches a real audit folder or the OS log."""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import time
import tracemalloc
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from clinicle_app.dataprotection import audit
from clinicle_app.dataprotection.audit import (
    BROKEN,
    INTACT,
    LOG_NAME,
    UNVERIFIABLE,
    ChainHead,
    audit_line,
    folder_id,
    hash_of,
    outbound_audit_log,
    verify_chain,
)

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "verify_audit_chain.py"
RECORD: dict[str, object] = {
    "at": "2026-11-25T00:00:00.000Z", "purpose": "conversation", "call": "turn", "instanceId": "ward-7",
    "destination": "hosted", "decision": "sent", "characters": 3,
}  # fmt: skip
OTHER = {**RECORD, "destination": "local"}
ROTATED = LOG_NAME + ".1"
JOURNAL = "Nov 25 10:21:{:02d} host clinicle-data-protection[4567]: clinicle-data-protection: {}\r"
Anchors = list[str] | None


def _older_tail_read(file: str) -> ChainHead | None:
    """An older writer's tail read: the last line only, never an older log."""
    try:
        return audit._tail_read(Path(file).read_bytes().decode("utf-8", "replace"))[0]
    except OSError:
        return None


def _writer(folder: Path, anchors: list[str]) -> Callable[[dict[str, object]], None]:
    """The writer as servers before this one wrote: one older log, anchors that name no folder, a new writer's tail
    read of the last line only, and no newline of its own after an unfinished row."""

    def anchor(message: str) -> None:
        anchors.append(message.split(" folder=")[0])

    write = outbound_audit_log(str(folder / LOG_NAME), anchor, lambda message, code: None, lambda fd: None)

    def call(record: dict[str, object]) -> None:
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(audit, "ROTATED_KEPT", 1)
            patch.setattr(audit, "last_entry", _older_tail_read)
            patch.setattr(audit.os, "pread", lambda fd, size, at: b"\n")
            write(record)

    return call


def _write_now(
    folder: Path, rows: int, anchors: list[str] | None = None, record: dict[str, object] = RECORD, rotate_at: int = 0
) -> list[str]:
    """A new writer of today's, writing `rows` rows."""
    anchors = [] if anchors is None else anchors
    with pytest.MonkeyPatch.context() as patch:
        if rotate_at:
            patch.setattr(audit, "ROTATE_AT", rotate_at)
        write = outbound_audit_log(str(folder / LOG_NAME), anchors.append, lambda message, code: None, lambda fd: None)
        for _ in range(rows):
            write(record)
    return anchors


def _write(
    folder: Path, rows: int, anchors: list[str] | None = None, record: dict[str, object] = RECORD, rotate_at: int = 0
) -> list[str]:
    anchors = [] if anchors is None else anchors
    with pytest.MonkeyPatch.context() as patch:
        if rotate_at:
            patch.setattr(audit, "ROTATE_AT", rotate_at)
        write = _writer(folder, anchors)
        for _ in range(rows):
            write(record)
    return anchors


def _lines(folder: Path, name: str = LOG_NAME) -> list[str]:
    return (folder / name).read_text("utf-8").split("\n")[:-1]


def _put(folder: Path, lines: list[str], name: str = LOG_NAME, end: str = "\n") -> None:
    (folder / name).write_text("\n".join(lines) + end, "utf-8")


def _append(folder: Path, text: str) -> None:
    with open(folder / LOG_NAME, "a", encoding="utf-8") as handle:
        handle.write(text)


def _os_log(anchors: list[str]) -> list[str]:
    return [JOURNAL.format(index % 60, anchor) for index, anchor in enumerate(anchors)]


def _rotate(folder: Path) -> list[str]:
    """15 rows across one rotation: `ai-outbound.jsonl.1` from seq 1, the live log after it."""
    anchors = _write(folder, 15, rotate_at=2_000)
    assert sum(anchor.startswith("audit log rotated at") for anchor in anchors) == 1, anchors
    return anchors


def _rotations(folder: Path) -> list[str]:
    """200 rows across many rotations: the folder holds the last two generations."""
    anchors = _write(folder, 200, rotate_at=4_000)
    assert sum(anchor.startswith("audit log rotated at") for anchor in anchors) >= 3, anchors
    return anchors


def _rechain(lines: list[str], prev: str | None = None) -> list[str]:
    """The lines with every prev recomputed from `prev` on (the hash is unkeyed); without one, from the first line."""
    out: list[str] = []
    for line in lines:
        if prev is not None:
            value: dict[str, Any] = json.loads(line)
            seq = value.pop("seq")
            value.pop("prev")
            line = audit_line(float(seq), prev, value)
        out.append(line)
        prev = hash_of(line)
    return out


def _edit(line: str, after: str = "") -> str:
    return line.replace('"characters":3', '"characters":4' + after)


# Intact: every row and every anchor checked, and anchors name rows here.


def intact(folder: Path) -> Anchors:
    return _write(folder, 120)


def intact_across_a_rotation(folder: Path) -> Anchors:
    return _rotate(folder)


def intact_after_rotations_removed_its_first_rows(folder: Path) -> Anchors:
    return _rotations(folder)


def intact_after_another_writer_continued_it(folder: Path) -> Anchors:
    return _write(folder, 30, _write(folder, 30))


def intact_with_anchors_as_the_os_log_prints_them(folder: Path) -> Anchors:
    return _os_log(_write(folder, 60))


# Broken: a row or an anchor Node's writer cannot have left.


def edited(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    lines[53] = _edit(lines[53])
    _put(folder, lines)
    return anchors


def edited_with_a_junk_byte_at_its_end(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    lines[53] = _edit(lines[53]) + "X"
    _put(folder, lines)
    return anchors


def edited_with_a_junk_byte_inside(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    lines[53] = _edit(lines[53], "X")
    _put(folder, lines)
    return anchors


def edited_with_a_junk_byte_and_the_next_row_on_its_line(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:53], _edit(lines[53]) + "X" + lines[54], *lines[55:]])
    return anchors


def a_run_deleted_for_a_seq_stub(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:51], '{"seq":', *lines[56:]])
    return anchors


def a_row_deleted_for_a_seq_stub(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:51], '{"seq":', *lines[52:]])
    return anchors


def a_run_deleted_for_a_seq_stub_on_the_next_row_s_line(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:51], '{"seq":' + lines[56], *lines[57:]])
    return anchors


def a_cut_row_with_a_prev_no_writer_had(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:51], '{"seq":52,"prev":"' + "f" * 32 + '","at":"2026' + lines[52], *lines[53:]])
    return anchors


def a_cut_row_that_is_not_json(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:51], lines[51][:-1] + ",}" + lines[52], *lines[53:]])
    return anchors


def a_cut_row_with_an_invalid_literal(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:51], lines[51].split('"at":')[0] + '"at":trx' + audit_line(53.0, "f" * 32, RECORD)])
    return anchors


def rows_swapped(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    lines[53], lines[54] = lines[54], lines[53]
    _put(folder, lines)
    return anchors


def the_last_row_with_another_seq(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:-1], lines[-1].replace('{"seq":60,', '{"seq":61,', 1)])
    return anchors


def the_last_row_with_another_prev(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:-1], lines[-1].replace(hash_of(lines[-2]), "0" * 32, 1)])
    return anchors


def a_row_at_seq_1_continuing_the_row_before(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines, audit_line(1.0, hash_of(lines[-1]), RECORD)])
    return anchors


def a_row_after_a_line_ending_in_a_next_line_character(folder: Path) -> Anchors:
    anchors = _write(folder, 56)
    lines = _lines(folder)
    _put(folder, [*lines[:-1], lines[-1] + chr(0x85), audit_line(57.0, hash_of(lines[-1]), RECORD)])
    return anchors


def the_live_log_s_first_row_replayed_at_its_end(folder: Path) -> Anchors:
    anchors = _write(folder, 40, rotate_at=3_000)
    live = _lines(folder)
    _put(folder, [*live, live[0]])
    return anchors


def a_row_edited_past_the_first_mebibyte(folder: Path) -> Anchors:
    lines = [audit_line(1.0, "none", RECORD)]
    for seq in range(2, 7_001):
        lines.append(audit_line(float(seq), hash_of(lines[-1]), RECORD))
    anchors = ["audit chain opened at seq=0 head=none", *_periodic(lines, 1)]
    lines[6_010] = _edit(lines[6_010])
    _put(folder, lines)
    return anchors


def an_edit_rechained_to_the_end(folder: Path) -> Anchors:
    anchors = _write(folder, 120)
    lines = _lines(folder)
    lines[9] = _edit(lines[9])
    _put(folder, [*lines[:9], *_rechain(lines[9:], hash_of(lines[8]))])
    return anchors


def an_edit_in_the_rotated_log_rechained_to_the_end(folder: Path) -> Anchors:
    anchors = _rotations(folder)
    rotated, live = _lines(folder, ROTATED), _lines(folder)
    rotated[3] = _edit(rotated[3])
    rotated = [*rotated[:3], *_rechain(rotated[3:], hash_of(rotated[2]))]
    _put(folder, rotated, ROTATED)
    _put(folder, _rechain([rotated[-1], *live])[1:])
    return anchors


def an_anchor_with_another_seq(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    return [*anchors, f"audit chain seq=100 head={hash_of(_lines(folder)[49])}"]


def an_os_log_anchor_with_another_seq(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    return _os_log([*anchors, f"audit chain seq=100 head={hash_of(_lines(folder)[49])}"])


def an_anchor_node_never_sends_with_another_seq(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    return [*anchors, f"audit chain seq=51 head={hash_of(_lines(folder)[49])}"]


def an_anchor_that_is_not_utf_8_with_another_seq(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    head = hash_of(_lines(folder)[49])
    return [*anchors, chr(0xDCFF) + f" clinicle-data-protection: audit chain seq=100 head={head}"]


def an_opened_anchor_the_next_row_does_not_continue(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    head = hash_of(_lines(folder)[59])
    _append(folder, '{"seq":61,"prev":"' + "f" * 32 + '","at')
    return [*anchors, f"audit chain opened at seq=60 head={head}"]


def a_rotated_anchor_naming_a_row_of_the_live_log(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    return [*anchors, f"audit log rotated at seq=30 head={hash_of(_lines(folder)[29])}"]


def a_rotated_anchor_naming_a_row_before_the_rotated_log_s_last(folder: Path) -> Anchors:
    anchors = _rotate(folder)
    return [*anchors, f"audit log rotated at seq=3 head={hash_of(_lines(folder, ROTATED)[2])}"]


def a_rotated_anchor_naming_the_rotated_log_s_second_last_row(folder: Path) -> Anchors:
    anchors = _rotate(folder)
    rotated = _lines(folder, ROTATED)
    return [*anchors, f"audit log rotated at seq={len(rotated) - 1} head={hash_of(rotated[-2])}"]


# Unverifiable: consistent with Node's writer under some fault, but something could not be checked.


def a_chain_without_anchors(folder: Path) -> Anchors:
    _write(folder, 120)
    return None


def anchors_that_hold_none(folder: Path) -> Anchors:
    _write(folder, 120)
    return []


ELSEWHERE = ["audit chain seq=50 head=" + "a" * 32]


def no_folder(folder: Path) -> Anchors:
    folder.rmdir()
    return ELSEWHERE


def no_log(folder: Path) -> Anchors:
    return ELSEWHERE


def the_live_log_empty(folder: Path) -> Anchors:
    (folder / LOG_NAME).write_bytes(b"")
    return ELSEWHERE


def the_live_log_missing(folder: Path) -> Anchors:
    anchors = _rotate(folder)
    (folder / LOG_NAME).unlink()
    return anchors


def the_live_log_unreadable(folder: Path) -> Anchors:
    anchors = _rotate(folder)
    (folder / LOG_NAME).chmod(0)
    return anchors


def the_live_log_a_symlink_to_a_chain(folder: Path) -> Anchors:
    anchors = _rotate(folder)
    (folder / LOG_NAME).rename(folder / "elsewhere.jsonl")
    (folder / LOG_NAME).symlink_to("elsewhere.jsonl")
    return anchors


def a_torn_tail(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    os.truncate(folder / LOG_NAME, (folder / LOG_NAME).stat().st_size - 20)
    return anchors


def a_torn_tail_then_a_new_writer(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    os.truncate(folder / LOG_NAME, (folder / LOG_NAME).stat().st_size - 20)
    return _write(folder, 3, anchors)


def a_forged_restart_with_its_opened_anchor(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)[:56]
    prev = "none"
    for seq in range(1, 4):
        lines.append(audit_line(float(seq), prev, OTHER))
        prev = hash_of(lines[-1])
    _put(folder, lines)
    return [*anchors, "audit chain opened at seq=0 head=none"]


def a_restart_at_the_live_log_s_first_row(folder: Path) -> Anchors:
    anchors = _rotate(folder)
    (folder / LOG_NAME).unlink()
    return _write(folder, 3, anchors)


def rows_before_the_first_missing(folder: Path) -> Anchors:
    anchors = _write(folder, 80)
    _put(folder, _lines(folder)[30:])
    return anchors


def the_rotated_log_s_first_rows_deleted(folder: Path) -> Anchors:
    anchors = _rotations(folder)
    _put(folder, _lines(folder, ROTATED)[5:], ROTATED)
    return anchors


def the_rotated_log_s_first_rows_deleted_under_a_forged_rotated_anchor(folder: Path) -> Anchors:
    anchors = _rotations(folder)
    rotated = _lines(folder, ROTATED)[5:]
    _put(folder, rotated, ROTATED)
    first: dict[str, Any] = json.loads(rotated[0])
    return [*anchors, f"audit log rotated at seq={first['seq'] - 1} head={first['prev']}"]


def a_row_cut_short_and_the_next_row_on_its_line(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:55], lines[55][: len(lines[55]) // 2] + lines[56], *lines[57:]])
    return anchors


def two_rows_cut_short_then_a_whole_one(folder: Path) -> Anchors:
    anchors = _write(folder, 55)
    last = _lines(folder)[-1]
    long = {**RECORD, "instanceId": "w" * 3_000}
    six = audit_line(56.0, hash_of(last), long)
    seven = audit_line(57.0, hash_of(six), long)
    _append(folder, six[:1_000] + seven[:1_000] + audit_line(58.0, hash_of(seven), RECORD) + "\n")
    return anchors


def a_row_deleted_for_a_seq_stub_on_the_next_row_s_line(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:55], '{"seq":' + lines[56], *lines[57:]])
    return anchors


def a_row_cut_short_at_the_end_of_the_rotated_log(folder: Path) -> Anchors:
    anchors = _rotate(folder)
    rotated = _lines(folder, ROTATED)
    _put(folder, [*rotated[:-1], rotated[-1][: len(rotated[-1]) // 2]], ROTATED, end="")
    return anchors


def a_rotated_log_ending_in_a_foreign_line(folder: Path) -> Anchors:
    anchors = _rotate(folder)
    _put(folder, [*_lines(folder, ROTATED), '{"seq":99}'], ROTATED)
    _put(folder, [audit_line(100.0, hash_of('{"seq":99}'), RECORD)])
    return anchors


def _one_writer_with(folder: Path, text: str) -> list[str]:
    anchors: list[str] = []
    write = _writer(folder, anchors)
    for _ in range(54):
        write(RECORD)
    _append(folder, text)
    for _ in range(4):
        write(RECORD)
    return anchors


def a_foreign_line(folder: Path) -> Anchors:
    return _one_writer_with(folder, '{"x":1}\n')


def a_blank_line(folder: Path) -> Anchors:
    return _one_writer_with(folder, "\n")


def junk_before_a_row_on_its_line(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    lines[55] = "INJECTED " + lines[55]
    _put(folder, lines)
    return anchors


def a_chain_whose_seq_became_null(folder: Path) -> Anchors:
    (folder / LOG_NAME).write_text('{"seq":1e400}\n', "utf-8")
    return _write(folder, 5)


def a_last_row_with_a_carriage_return(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:-1], lines[-1] + "\r"])
    return anchors


def a_row_with_a_tab_after_it(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    lines[54] += "\t"
    _put(folder, lines)
    return anchors


def two_rows_joined_on_one_line(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:54], lines[54] + lines[55], *lines[56:]])
    return anchors


def a_replacement_character_swapped_for_an_invalid_byte(folder: Path) -> Anchors:
    anchors = _write(folder, 60, record={**RECORD, "instanceId": "ward" + chr(0xFFFD) + "7"})
    data = (folder / LOG_NAME).read_bytes().split(b"\n")
    data[54] = data[54].replace(chr(0xFFFD).encode(), b"\xff", 1)
    (folder / LOG_NAME).write_bytes(b"\n".join(data))
    return anchors


def a_last_row_with_a_repeated_key(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:-1], lines[-1][:-1] + ',"decision":"refused"}'])
    return anchors


def a_row_with_a_space_rechained(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    spaced = lines[54].replace(',"at"', ', "at"')
    _put(folder, [*lines[:54], spaced, *_rechain([spaced, *lines[55:]])[1:]])
    return anchors


def a_tail_cut_under_anchors(folder: Path) -> Anchors:
    anchors = _write(folder, 120)
    _put(folder, _lines(folder)[:60])
    return anchors


def a_tail_cut_under_os_log_anchors(folder: Path) -> Anchors:
    anchors = _write(folder, 120)
    _put(folder, _lines(folder)[:60])
    return _os_log(anchors)


def forged_rows_past_a_multiple_of_50(folder: Path) -> Anchors:
    anchors = _write(folder, 120)
    _put(folder, _lines(folder)[:100])
    _write(folder, 60, record=OTHER)
    return anchors


def a_young_log_replaced_by_120_forged_rows(folder: Path) -> Anchors:
    anchors = _write(folder, 40)
    (folder / LOG_NAME).unlink()
    _write(folder, 120, record=OTHER)
    return anchors


def a_young_log_replaced_by_45_forged_rows(folder: Path) -> Anchors:
    anchors = _write(folder, 40)
    (folder / LOG_NAME).unlink()
    _write(folder, 45, record=OTHER)
    return anchors


def rows_lost_to_a_power_loss_then_written_again(folder: Path) -> Anchors:
    anchors = _write(folder, 52)
    _put(folder, _lines(folder)[:48])
    return _write(folder, 6, anchors, record=OTHER)


def rows_lost_to_a_power_loss_then_written_again_with_an_anchor_lost(folder: Path) -> Anchors:
    anchors = _write(folder, 52)
    _put(folder, _lines(folder)[:48])
    again = _write(folder, 6, record=OTHER)
    return [*anchors, *(anchor for anchor in again if anchor.startswith("audit chain opened"))]


def an_opened_anchor_with_no_row_at_seq_1(folder: Path) -> Anchors:
    return [*_write(folder, 60), "audit chain opened at seq=0 head=none"]


def an_anchor_line_cut_short(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    head = hash_of(_lines(folder)[49])
    return [*anchors, f"clinicle-data-protection: audit chain seq=50 head={head[:16]} [truncated]"]


def an_anchor_line_with_text_after_it(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    return [*anchors, f"clinicle-data-protection: audit chain seq=50 head={hash_of(_lines(folder)[49])} (copied)"]


def an_anchor_line_printed_as_json(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    head = hash_of(_lines(folder)[49])
    return [*anchors, f'"eventMessage" : "clinicle-data-protection: audit chain seq=50 head={head}",']


def an_anchor_whose_head_is_short(folder: Path) -> Anchors:
    return [*_write(folder, 60), "audit chain seq=0 head=" + "a" * 16]


def an_anchor_whose_head_is_not_a_hash(folder: Path) -> Anchors:
    return [*_write(folder, 60), "clinicle-data-protection: audit chain seq=50 head=XYZ"]


def an_anchor_node_never_sends(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    return [*anchors, f"audit chain seq=51 head={hash_of(_lines(folder)[50])}"]


def a_periodic_anchor_at_seq_0_with_no_head(folder: Path) -> Anchors:
    return [*_write(folder, 60), "audit chain seq=0 head=none"]


def anchors_without_one_anchor(folder: Path) -> Anchors:
    _write(folder, 60)
    return ["hello", "Filtering the log data"]


def anchors_with_a_line_that_is_not_utf_8(folder: Path) -> Anchors:
    return [chr(0xDCFF) + chr(0xDCFE) + " noise", *_write(folder, 60)]


def an_anchor_of_another_folder(folder: Path) -> Anchors:
    return [*_write(folder, 60), "audit chain seq=50 head=" + "0" * 32]


# The third review's cases: its attacks (A*, F*), its legitimate edges (L*) and its gaps (G*), each fix's own case,
# and a case for each of its planted bugs that passed.

ELSEWHERE_HEAD = hash_of("another data folder's row")


def _once_rotated(folder: Path) -> list[str]:
    anchors = _write(folder, 160, rotate_at=20_000)
    assert sum(anchor.startswith("audit log rotated at") for anchor in anchors) == 1, anchors
    return anchors


def _big_rotations(folder: Path) -> list[str]:
    """400 rows across three rotations of about 100 rows each: the folder holds the last two."""
    anchors = _write(folder, 400, rotate_at=20_000)
    assert sum(anchor.startswith("audit log rotated at") for anchor in anchors) >= 2, anchors
    return anchors


def the_rotated_log_deleted_after_one_rotation(folder: Path) -> Anchors:
    anchors = _once_rotated(folder)
    (folder / ROTATED).unlink()
    return anchors


def the_rotated_log_deleted_after_two_rotations(folder: Path) -> Anchors:
    anchors = _big_rotations(folder)
    (folder / ROTATED).unlink()
    return anchors


def the_rotated_log_emptied(folder: Path) -> Anchors:
    anchors = _once_rotated(folder)
    (folder / ROTATED).write_bytes(b"")
    return anchors


def every_row_rewritten_renumbered_under_a_forged_rotated_anchor(folder: Path) -> Anchors:
    anchors = _write(folder, 230)
    lines = [_edit(line) if index in (9, 120) else line for index, line in enumerate(_lines(folder))]
    forged = _renumbered(lines, 1_001)
    _put(folder, forged)
    return [*anchors, f"audit log rotated at seq=1000 head={ELSEWHERE_HEAD}", *_periodic(forged, 1_001)]


def every_row_rewritten_into_a_forged_rotated_log(folder: Path) -> Anchors:
    anchors = _write(folder, 230)
    lines = [_edit(line) if index in (9, 120) else line for index, line in enumerate(_lines(folder))]
    forged = _renumbered(lines, 1_001)
    _put(folder, forged[:200], ROTATED)
    _put(folder, forged[200:])
    rotated = f"audit log rotated at seq=1200 head={hash_of(forged[199])}"
    periodic = _periodic(forged, 1_001)
    return [*anchors, f"audit log rotated at seq=1000 head={ELSEWHERE_HEAD}", *periodic[:4], rotated, *periodic[4:]]


def _renumbered(lines: list[str], seq: int) -> list[str]:
    out: list[str] = []
    prev = ELSEWHERE_HEAD
    for line in lines:
        value: dict[str, Any] = json.loads(line)
        value.pop("seq")
        value.pop("prev")
        out.append(audit_line(float(seq + len(out)), prev, value))
        prev = hash_of(out[-1])
    return out


def _periodic(lines: list[str], seq: int) -> list[str]:
    return [f"audit chain seq={seq + index} head={hash_of(line)}" for index, line in enumerate(lines)
            if (seq + index) % 50 == 0]  # fmt: skip


def a_rotated_anchor_whose_periodic_anchors_disagree(folder: Path) -> Anchors:
    anchors = _big_rotations(folder)
    return [anchors[0], "audit chain seq=50 head=" + ELSEWHERE_HEAD, *anchors[1:]]


def a_rotation_lost_to_a_power_loss(folder: Path) -> Anchors:
    anchors = _write(folder, 60, rotate_at=6_000)
    while (folder / LOG_NAME).stat().st_size <= 6_000:
        _write(folder, 1, anchors, rotate_at=6_000)
    live, rotated = (folder / LOG_NAME).read_bytes(), (folder / ROTATED).read_bytes()
    _write(folder, 5, anchors, rotate_at=6_000)
    (folder / LOG_NAME).write_bytes(live)
    (folder / ROTATED).write_bytes(rotated)
    return anchors


def an_edited_row_and_the_next_eaten_as_a_cut_one(folder: Path) -> Anchors:
    anchors = _write(folder, 200)
    lines = _lines(folder)
    lines[120] = _edit(lines[120])
    eaten = _rechain([lines[121]], hash_of(lines[120]))[0]
    _put(folder, [*lines[:121], eaten[:60] + lines[122], *lines[123:]])
    return anchors


def a_disk_that_fills_mid_row_then_frees(folder: Path) -> Anchors:
    """One writer throughout: its 121st write lands in part, as libuv leaves a write the disk cut short without
    throwing, and the writer goes on once space is free again."""
    anchors: list[str] = []
    write = _writer(folder, anchors)
    for _ in range(120):
        write(RECORD)
    write_all = audit._write_all
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(audit, "_write_all", lambda fd, data: write_all(fd, data[:80]))
        write(OTHER)
    for _ in range(40):
        write(RECORD)
    return anchors


def a_new_writer_s_first_row_cut_then_its_next_whole(folder: Path) -> Anchors:
    anchors = _write(folder, 120)
    last = _lines(folder)[-1]
    anchors.append(f"audit chain opened at seq=120 head={hash_of(last)}")
    rows = [audit_line(121.0, hash_of(last), OTHER)]
    for seq in range(122, 161):
        rows.append(audit_line(float(seq), hash_of(rows[-1]), RECORD))
    _append(folder, rows[0][:80] + "\n".join(rows[1:]) + "\n")
    return [*anchors, *_periodic(rows, 121)]


def a_middle_anchor_lost(folder: Path) -> Anchors:
    return [anchor for anchor in _write(folder, 200) if "seq=100 " not in anchor]


def the_live_log_split_into_two_with_no_rotation(folder: Path) -> Anchors:
    anchors = _write(folder, 200)
    lines = _lines(folder)
    _put(folder, lines[:120], ROTATED)
    _put(folder, lines[120:])
    return anchors


def the_live_log_split_into_two_at_a_periodic_row(folder: Path) -> Anchors:
    anchors = _write(folder, 200)
    lines = _lines(folder)
    _put(folder, lines[:100], ROTATED)
    _put(folder, lines[100:])
    return anchors


def the_rotated_log_s_first_periodic_anchor_lost(folder: Path) -> Anchors:
    anchors = _big_rotations(folder)
    first = int(json.loads(_lines(folder, ROTATED)[0])["seq"])
    periodic = -(-first // 50) * 50
    return [anchor for anchor in anchors if not anchor.startswith(f"audit chain seq={periodic} ")]


def a_rotated_anchor_naming_the_right_row_at_another_seq(folder: Path) -> Anchors:
    anchors = _big_rotations(folder)
    first: dict[str, Any] = json.loads(_lines(folder, ROTATED)[0])
    voucher = f"audit log rotated at seq={first['seq'] - 1} head={first['prev']}"
    return [anchor.replace(voucher, f"audit log rotated at seq={first['seq'] - 2} head={first['prev']}")
            for anchor in anchors]  # fmt: skip


def a_rotated_anchor_node_never_sends_before_a_rewritten_row(folder: Path) -> Anchors:
    rows = [audit_line(4.0, "none", RECORD)]
    for seq in range(5, 61):
        rows.append(audit_line(float(seq), hash_of(rows[-1]), RECORD))
    _put(folder, rows, ROTATED)
    return ["audit log rotated at seq=3 head=none", "audit chain seq=50 head=" + ELSEWHERE_HEAD]


def _restarted(folder: Path, first: int, second: int, record: dict[str, object] = OTHER) -> tuple[list[str], list[str]]:
    """A run of `first` rows, its last row torn, then a new writer's run of `second` rows from seq 1."""
    before = _write(folder, first)
    os.truncate(folder / LOG_NAME, (folder / LOG_NAME).stat().st_size - 20)
    return before, _write(folder, second, record=record)


def _rewrite_from(folder: Path, index: int) -> None:
    lines = _lines(folder)
    lines[index] = _edit(lines[index])
    _put(folder, [*lines[:index], *_rechain(lines[index:], hash_of(lines[index - 1]))])


def a_restarted_run_rewritten_beside_an_intact_one(folder: Path) -> Anchors:
    before, after = _restarted(folder, 60, 60)
    _rewrite_from(folder, 68)
    return [*before, *after]


def a_rewritten_row_under_an_opened_anchor_at_its_own_seq(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    _rewrite_from(folder, 49)
    return [*anchors, f"audit chain opened at seq=50 head={hash_of(_lines(folder)[49])}"]


def rows_lost_to_a_power_loss_then_two_writers_with_an_anchor_lost(folder: Path) -> Anchors:
    anchors = _write(folder, 52)
    _put(folder, _lines(folder)[:48])
    again = _write(folder, 6, record=OTHER)
    return [*anchors, *(anchor for anchor in again if "opened" in anchor), *_write(folder, 2, record=OTHER)]


def a_rewrite_with_a_periodic_anchor_repeated_after_it(folder: Path) -> Anchors:
    anchors = _write(folder, 120)
    _rewrite_from(folder, 80)
    return [*anchors, next(anchor for anchor in anchors if anchor.startswith("audit chain seq=50 "))]


def a_rewritten_run_then_a_restart_whose_opening_was_lost(folder: Path) -> Anchors:
    before = _write(folder, 120)
    _rewrite_from(folder, 80)
    os.truncate(folder / LOG_NAME, (folder / LOG_NAME).stat().st_size - 20)
    after = _write(folder, 60, record=OTHER)
    return [*before, *(anchor for anchor in after if "opened" not in anchor)]


def an_opened_anchor_with_no_row_before_the_others(folder: Path) -> Anchors:
    return ["audit chain opened at seq=0 head=none", *_write(folder, 60)]


def a_cut_off_start_then_a_rewritten_restart(folder: Path) -> Anchors:
    _write(folder, 80)
    _put(folder, _lines(folder)[30:])
    os.truncate(folder / LOG_NAME, (folder / LOG_NAME).stat().st_size - 20)
    after = _write(folder, 60, record=OTHER)
    _rewrite_from(folder, 60)
    return after


def anchors_of_a_restart_in_the_order_of_another(folder: Path) -> Anchors:
    _restarted(folder, 60, 120)
    head = hash_of(_lines(folder)[108])
    return ["audit chain opened at seq=0 head=none", f"audit chain seq=50 head={head}",
            "audit chain opened at seq=0 head=none", "audit chain seq=100 head=" + ELSEWHERE_HEAD]  # fmt: skip


def a_restart_cut_short_then_continued(folder: Path) -> Anchors:
    before = _write(folder, 60)
    os.truncate(folder / LOG_NAME, (folder / LOG_NAME).stat().st_size - 20)
    rows = [audit_line(1.0, "none", OTHER)]
    for seq in range(2, 61):
        rows.append(audit_line(float(seq), hash_of(rows[-1]), OTHER))
    _append(folder, rows[0][:40] + "\n".join(rows[1:]) + "\n")
    return [*before, "audit chain opened at seq=0 head=none", f"audit chain seq=50 head={hash_of(rows[49])}"]


def another_folder_s_opening_among_this_one_s_anchors(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    return [anchors[0], f"audit chain opened at seq=30 head={ELSEWHERE_HEAD}", *anchors[1:]]


def intact_after_three_rotations(folder: Path) -> Anchors:
    return _big_rotations(folder)


def three_openings_after_a_cut_off_start(folder: Path) -> Anchors:
    anchors = _write(folder, 80)
    _put(folder, _lines(folder)[30:])
    periodic = next(anchor for anchor in anchors if anchor.startswith("audit chain seq=50 "))
    opened = "audit chain opened at seq=0 head=none"
    return [opened, periodic, opened, opened]


def a_rewrite_under_an_anchor_node_never_sends(folder: Path) -> Anchors:
    _write(folder, 120)
    lines = _lines(folder)
    old = f"audit chain seq=100 head={hash_of(lines[99])}"
    _rewrite_from(folder, 80)
    return [old, f"audit chain seq=51 head={hash_of(lines[50])}"]


def an_opening_with_no_head_at_another_seq(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    return [anchor.replace("opened at seq=0 head=none", "opened at seq=5 head=none") for anchor in anchors]


def a_restart_cut_short_then_its_run_rewritten(folder: Path) -> Anchors:
    before = _write(folder, 60)
    os.truncate(folder / LOG_NAME, (folder / LOG_NAME).stat().st_size - 20)
    rows = [audit_line(1.0, "none", OTHER)]
    for seq in range(2, 61):
        rows.append(audit_line(float(seq), hash_of(rows[-1]), OTHER))
    _append(folder, rows[0][:40] + "\n".join(rows[1:]) + "\n")
    after = ["audit chain opened at seq=0 head=none", f"audit chain seq=50 head={hash_of(rows[49])}"]
    lines = _lines(folder)
    run_starts = next(index for index, line in enumerate(lines) if '{"seq":1,"prev":"none"' in line[1:])
    _rewrite_from(folder, run_starts + 9)
    return [*before, *after]


def a_foreign_tail_continued(folder: Path) -> Anchors:
    (folder / LOG_NAME).write_text('{"seq":4}\n', "utf-8")
    return _write(folder, 3)


def a_log_larger_than_node_leaves(folder: Path) -> Anchors:
    with open(folder / LOG_NAME, "wb") as handle:
        handle.truncate(17 * 1024 * 1024)
    _append(folder, "\n" + audit_line(5.0, "a" * 32, RECORD) + "\n" + audit_line(9.0, "b" * 32, RECORD) + "\n")
    return None


# Today's writer: twenty older logs, anchors that name their folder, and a chain that goes on after unfinished rows.


def intact_from_today_s_writer(folder: Path) -> Anchors:
    return _write_now(folder, 120)


def intact_across_several_rotations_all_kept(folder: Path) -> Anchors:
    anchors = _write_now(folder, 400, rotate_at=20_000)
    assert (folder / (LOG_NAME + ".3")).exists() and not (folder / (LOG_NAME + ".20")).exists()
    return anchors


def intact_after_twenty_older_logs_were_not_enough(folder: Path) -> Anchors:
    anchors = _write_now(folder, 420, rotate_at=3_000)
    assert (folder / (LOG_NAME + ".20")).exists() and not (folder / (LOG_NAME + ".21")).exists()
    assert '"seq":1,"prev":"none"' not in (folder / (LOG_NAME + ".20")).read_text("utf-8")
    return anchors


def intact_when_today_s_writer_rotates_an_older_server_s_logs(folder: Path) -> Anchors:
    return _write_now(folder, 40, _rotations(folder), rotate_at=4_000)


def intact_after_a_row_failed_right_after_a_rotation(folder: Path) -> Anchors:
    anchors = _write_now(folder, 60)
    (folder / LOG_NAME).rename(folder / ROTATED)
    anchors.append(f"audit log rotated at seq=60 head={hash_of(_lines(folder, ROTATED)[-1])}")
    return _write_now(folder, 5, anchors)


def another_folder_s_anchors_among_these(folder: Path) -> Anchors:
    other = folder.parent / (folder.name + "-other")
    other.mkdir()
    return [*_write_now(other, 120, record=OTHER), *_write_now(folder, 120), *_write_now(other, 60, record=OTHER)]


def intact_after_its_folder_moved(folder: Path) -> Anchors:
    before = folder.parent / (folder.name + "-before")
    before.mkdir()
    anchors = _write_now(before, 60)
    os.rename(before / LOG_NAME, folder / LOG_NAME)
    return _write_now(folder, 60, anchors)


def intact_beside_older_servers_anchors_of_this_folder(folder: Path) -> Anchors:
    return _write_now(folder, 60, _write(folder, 60))


def today_s_writer_after_a_torn_tail(folder: Path) -> Anchors:
    anchors = _write_now(folder, 60)
    os.truncate(folder / LOG_NAME, (folder / LOG_NAME).stat().st_size - 20)
    return _write_now(folder, 60, anchors)


def today_s_writer_after_an_older_server_s_restart(folder: Path) -> Anchors:
    _, after = _restarted(folder, 60, 1)
    return _write_now(folder, 60, after)


def today_s_writer_after_a_short_write(folder: Path) -> Anchors:
    anchors: list[str] = []
    write = outbound_audit_log(str(folder / LOG_NAME), anchors.append, lambda message, code: None, lambda fd: None)
    for _ in range(60):
        write(RECORD)
    write_all = audit._write_all

    def full(fd: int, data: bytes) -> None:
        write_all(fd, data[:80])
        raise audit._ShortWrite(80, OSError(28, "No space left on device"))

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(audit, "_write_all", full)
        write(OTHER)
    for _ in range(60):
        write(RECORD)
    return anchors


def an_older_log_between_two_deleted(folder: Path) -> Anchors:
    anchors = _write_now(folder, 400, rotate_at=20_000)
    (folder / (LOG_NAME + ".2")).unlink()
    return anchors


def today_s_rows_rewritten_among_another_folder_s_anchors(folder: Path) -> Anchors:
    anchors = another_folder_s_anchors_among_these(folder)
    _rewrite_from(folder, 80)
    return anchors


def every_row_rewritten_under_anchors_forged_for_another_folder(folder: Path) -> Anchors:
    anchors = _write_now(folder, 60)
    _rewrite_from(folder, 1)
    forged = f"audit chain seq=50 head={hash_of(_lines(folder)[49])} folder={'f' * 16}"
    return [*anchors, forged]


def a_copy_read_elsewhere_with_another_folder_s_anchors(folder: Path) -> Anchors:
    original = folder.parent / (folder.name + "-original")
    original.mkdir()
    anchors = another_folder_s_anchors_among_these(original)
    os.rename(original / LOG_NAME, folder / LOG_NAME)
    return anchors


def today_s_rows_beside_an_older_server_s_anchor_of_another_folder(folder: Path) -> Anchors:
    return [*_write_now(folder, 60), "audit chain seq=50 head=" + "0" * 32]


def intact_with_another_folder_s_anchors_named(folder: Path) -> Anchors:
    anchors = another_folder_s_anchors_among_these(folder)
    NAMED[folder.name] = [folder_id(str(folder.parent / (folder.name + "-other")))]
    return anchors


def today_s_rows_rewritten_with_every_folder_named(folder: Path) -> Anchors:
    """Naming a folder never sets aside the anchors of this path, or those naming rows here."""
    anchors = intact_with_another_folder_s_anchors_named(folder)
    NAMED[folder.name].append(folder_id(str(folder)))
    _rewrite_from(folder, 80)
    return anchors


def _swap_for_a_link(folder: Path) -> None:
    """The folder moved away and a link to an empty one put in its place, as a program of the same user can."""
    os.rename(folder, folder.parent / (folder.name + "-gone"))
    empty = folder.parent / (folder.name + "-empty")
    empty.mkdir()
    folder.symlink_to(empty)


def the_folder_swapped_for_a_link_to_an_empty_one(folder: Path) -> Anchors:
    anchors = _write_now(folder, 170)
    _swap_for_a_link(folder)
    return _write_now(folder, 2, _write_now(folder, 3, anchors))


def the_folder_swapped_for_a_link_to_forged_rows_and_anchors(folder: Path) -> Anchors:
    anchors = _write_now(folder, 170)
    _swap_for_a_link(folder)
    rows = [audit_line(1.0, "none", OTHER)]
    for seq in (2.0, 3.0):
        rows.append(audit_line(seq, hash_of(rows[-1]), OTHER))
    _put(folder, rows)
    own = f" folder={folder_id(str(folder))}"
    return [*anchors, "audit chain opened at seq=0 head=none" + own,
            f"audit chain opened at seq=3 head={hash_of(rows[-1])}" + own]  # fmt: skip


def a_log_written_at_another_path_put_in_this_one_s_place(folder: Path) -> Anchors:
    """The rows this path's anchors name are gone; what is here was written, and anchored, at another path."""
    anchors = _write_now(folder, 170)
    (folder / LOG_NAME).unlink()
    elsewhere = folder.parent / (folder.name + "-elsewhere")
    elsewhere.mkdir()
    anchors = _write_now(elsewhere, 3, anchors)
    os.rename(elsewhere / LOG_NAME, folder / LOG_NAME)
    return anchors


def _older_log(folder: Path, number: int) -> Path:
    return folder / f"{LOG_NAME}.{number}"


def older_logs_deleted_before_twenty_were_kept(folder: Path) -> Anchors:
    anchors = _write_now(folder, 400, rotate_at=20_000)
    number = 2
    while _older_log(folder, number).exists():
        _older_log(folder, number).unlink()
        number += 1
    assert number > 3
    return anchors


def older_logs_deleted_and_the_folder_read_at_another_path(folder: Path) -> Anchors:
    original = folder.parent / (folder.name + "-original")
    original.mkdir()
    anchors = older_logs_deleted_before_twenty_were_kept(original)
    for name in (LOG_NAME, ROTATED):
        os.rename(original / name, folder / name)
    return anchors


def older_logs_replaced_by_empty_ones(folder: Path) -> Anchors:
    anchors = older_logs_deleted_before_twenty_were_kept(folder)
    for number in range(2, 21):
        _older_log(folder, number).write_bytes(b"")
    return anchors


def intact_after_a_rotation_stopped_part_way(folder: Path) -> Anchors:
    """The oldest log replaced and some moved up, then a crash: one number is free, below .20."""
    anchors = intact_after_twenty_older_logs_were_not_enough(folder)
    for number in range(19, 4, -1):
        os.rename(_older_log(folder, number), _older_log(folder, number + 1))
    return anchors


def the_twentieth_log_deleted(folder: Path) -> Anchors:
    anchors = intact_after_twenty_older_logs_were_not_enough(folder)
    _older_log(folder, 20).unlink()
    return anchors


def older_logs_deleted_and_the_oldest_left_split_into_twenty(folder: Path) -> Anchors:
    """So that twenty older logs are there again: the oldest left is cut into one row a file, whose rotations no
    anchor names."""
    anchors = _write_now(folder, 300, rotate_at=20_000)
    while not (-int(json.loads(_lines(folder, ROTATED)[0])["seq"]) % 50 > 19):
        _write_now(folder, 20, anchors, rotate_at=20_000)
    assert _older_log(folder, 2).exists()
    for older in folder.glob(LOG_NAME + ".*"):
        if older.name != ROTATED:
            older.unlink()
    lines = _lines(folder, ROTATED)
    for index in range(19):
        _put(folder, [lines[index]], f"{LOG_NAME}.{20 - index}")
    _put(folder, lines[19:], ROTATED)
    return anchors


def two_of_twenty_logs_deleted_and_the_next_moved_up(folder: Path) -> Anchors:
    anchors = intact_after_twenty_older_logs_were_not_enough(folder)
    _older_log(folder, 20).unlink()
    _older_log(folder, 19).unlink()
    os.rename(_older_log(folder, 18), _older_log(folder, 20))
    return anchors


def the_oldest_log_deleted_where_only_a_rotated_anchor_names_this_folder(folder: Path) -> Anchors:
    anchors = _write_now(folder, 160, rotate_at=20_000)
    while not _older_log(folder, 2).exists() or _older_log(folder, 3).exists():
        anchors = _write_now(folder, 20, anchors, rotate_at=20_000)
    _older_log(folder, 2).unlink()
    return [anchor if " rotated at " in anchor else anchor.split(" folder=")[0] for anchor in anchors]


def an_older_server_s_rows_cut_short_twice_before_today_s_writer(folder: Path) -> Anchors:
    """An older server on a filling disk writes two rows in part, the first too short to name its seq, and moves its
    chain past both; today's writer then goes back to the last whole row."""
    anchors: list[str] = []
    write = _writer(folder, anchors)
    for _ in range(60):
        write(RECORD)
    write_all = audit._write_all
    for kept in (6, 165):
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(audit, "_write_all", lambda fd, data, kept=kept: write_all(fd, data[:kept]))
            write(OTHER)
    return _write_now(folder, 60, anchors)


def _one_writer_cut_to(folder: Path, kept: int) -> list[str]:
    anchors: list[str] = []
    write = _writer(folder, anchors)
    for _ in range(60):
        write(RECORD)
    write_all = audit._write_all
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(audit, "_write_all", lambda fd, data: write_all(fd, data[:kept]))
        write(OTHER)
    for _ in range(40):
        write(RECORD)
    return anchors


def an_older_server_going_on_after_a_row_cut_before_its_seq(folder: Path) -> Anchors:
    return _one_writer_cut_to(folder, 5)


def an_older_server_rotating_after_a_row_cut_before_its_seq(folder: Path) -> Anchors:
    """The cut row ends the log the next write rotates away; the new log's first row continues it."""
    anchors: list[str] = []
    write = _writer(folder, anchors)
    for _ in range(40):
        write(RECORD)
    whole = (folder / LOG_NAME).stat().st_size
    write_all = audit._write_all
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(audit, "_write_all", lambda fd, data: write_all(fd, data[:5]))
        write(OTHER)
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(audit, "ROTATE_AT", whole + 2)
        write(RECORD)
    assert (folder / ROTATED).stat().st_size == whole + 5
    for _ in range(5):
        write(RECORD)
    return anchors


def a_run_deleted_for_a_stub_too_short_to_name_its_seq(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:51], '{"se' + lines[56], *lines[57:]])
    return anchors


def _older_writer_cut_at(folder: Path, *cuts: int) -> tuple[Callable[[dict[str, object]], None], list[str]]:
    """An older writer after 60 rows whose next writes each land in part (-1: all but the newline), its chain moved
    past every one."""
    anchors: list[str] = []
    write = _writer(folder, anchors)
    for _ in range(60):
        write(RECORD)
    write_all = audit._write_all
    for kept in cuts:
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(audit, "_write_all", lambda fd, data, kept=kept: write_all(fd, data[:kept]))
            write(OTHER)
    return write, anchors


def _older_writer_going_on_after_cuts(folder: Path, *cuts: int) -> list[str]:
    write, anchors = _older_writer_cut_at(folder, *cuts)
    for _ in range(40):
        write(RECORD)
    return anchors


def an_older_server_s_two_very_short_cuts_and_a_longer_one_before_today_s_writer(folder: Path) -> Anchors:
    return _write_now(folder, 3, _older_writer_cut_at(folder, 3, 3, 60)[1])


def an_older_server_going_on_after_two_rows_cut_before_their_seq(folder: Path) -> Anchors:
    return _older_writer_going_on_after_cuts(folder, 3, 3)


def an_older_server_going_on_after_a_row_without_its_newline_and_a_very_short_cut(folder: Path) -> Anchors:
    return _older_writer_going_on_after_cuts(folder, -1, 4)


def an_older_server_going_on_after_a_cut_row_and_a_very_short_cut(folder: Path) -> Anchors:
    return _older_writer_going_on_after_cuts(folder, 60, 1)


def an_older_server_going_on_after_a_cut_row_and_a_short_cut_it_cannot_hold(folder: Path) -> Anchors:
    return _older_writer_going_on_after_cuts(folder, 60, 3)


def today_s_writer_after_a_row_without_its_newline_and_a_very_short_cut(folder: Path) -> Anchors:
    return _write_now(folder, 3, _older_writer_cut_at(folder, -1, 4)[1])


def a_run_deleted_for_two_stubs_too_short_to_name_their_seqs(folder: Path) -> Anchors:
    """Two parts of rows allow two rows to be missing, not five."""
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:51], '{"se{"s' + lines[56], *lines[57:]])
    return anchors


def an_older_server_going_on_after_a_row_cut_just_after_a_brace_in_its_text(folder: Path) -> Anchors:
    """The cut row's own last byte reads as the start of another: it is one row all the same."""
    anchors: list[str] = []
    write = _writer(folder, anchors)
    for _ in range(60):
        write(RECORD)
    write_all = audit._write_all
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(audit, "_write_all", lambda fd, data: write_all(fd, data[: data.index(b"{", 1) + 1]))
        write({**RECORD, "instanceId": "ward{7"})
    for _ in range(40):
        write(RECORD)
    return anchors


def a_run_deleted_for_a_cut_row_and_a_short_cut(folder: Path) -> Anchors:
    anchors = _write(folder, 60)
    lines = _lines(folder)
    _put(folder, [*lines[:51], lines[51][:60] + '{"s' + lines[56], *lines[57:]])
    return anchors


def intact_after_rotations_beside_another_folder_s_old_anchor(folder: Path) -> Anchors:
    """Another server's anchor from before this folder's first row, where nothing is set aside."""
    return [f"audit chain opened at seq=7 head={ELSEWHERE_HEAD} folder={'f' * 16}", *_rotations(folder)]


# The folders a scenario's builder says are not its log's (--other-folder), by the scenario's name.
NAMED: dict[str, list[str]] = {}


SCENARIOS: dict[str, tuple[Callable[[Path], Anchors], str]] = {
    build.__name__: (build, verdict)
    for verdict, builds in [
        (INTACT, [intact, intact_across_a_rotation, intact_after_rotations_removed_its_first_rows,
                  intact_after_another_writer_continued_it, intact_with_anchors_as_the_os_log_prints_them]),
        (BROKEN, [edited, edited_with_a_junk_byte_at_its_end, edited_with_a_junk_byte_inside,
                  edited_with_a_junk_byte_and_the_next_row_on_its_line, a_run_deleted_for_a_seq_stub,
                  a_row_deleted_for_a_seq_stub, a_run_deleted_for_a_seq_stub_on_the_next_row_s_line,
                  a_cut_row_with_a_prev_no_writer_had, a_cut_row_that_is_not_json, a_cut_row_with_an_invalid_literal,
                  rows_swapped, the_last_row_with_another_seq, the_last_row_with_another_prev,
                  a_row_at_seq_1_continuing_the_row_before, a_row_after_a_line_ending_in_a_next_line_character,
                  the_live_log_s_first_row_replayed_at_its_end, a_row_edited_past_the_first_mebibyte,
                  an_edit_rechained_to_the_end, an_edit_in_the_rotated_log_rechained_to_the_end,
                  an_anchor_with_another_seq, an_os_log_anchor_with_another_seq,
                  an_anchor_node_never_sends_with_another_seq, an_anchor_that_is_not_utf_8_with_another_seq,
                  an_opened_anchor_the_next_row_does_not_continue, a_rotated_anchor_naming_a_row_of_the_live_log,
                  a_rotated_anchor_naming_a_row_before_the_rotated_log_s_last,
                  a_rotated_anchor_naming_the_rotated_log_s_second_last_row]),
        (UNVERIFIABLE, [a_chain_without_anchors, anchors_that_hold_none, no_folder, no_log, the_live_log_empty,
                        the_live_log_missing, the_live_log_unreadable, the_live_log_a_symlink_to_a_chain, a_torn_tail,
                        a_torn_tail_then_a_new_writer, a_forged_restart_with_its_opened_anchor,
                        a_restart_at_the_live_log_s_first_row, rows_before_the_first_missing,
                        the_rotated_log_s_first_rows_deleted,
                        the_rotated_log_s_first_rows_deleted_under_a_forged_rotated_anchor,
                        a_row_cut_short_and_the_next_row_on_its_line, two_rows_cut_short_then_a_whole_one,
                        a_row_deleted_for_a_seq_stub_on_the_next_row_s_line,
                        a_row_cut_short_at_the_end_of_the_rotated_log, a_rotated_log_ending_in_a_foreign_line,
                        a_foreign_line, a_blank_line, junk_before_a_row_on_its_line, a_chain_whose_seq_became_null,
                        a_last_row_with_a_carriage_return, a_row_with_a_tab_after_it, two_rows_joined_on_one_line,
                        a_replacement_character_swapped_for_an_invalid_byte, a_last_row_with_a_repeated_key,
                        a_row_with_a_space_rechained, a_tail_cut_under_anchors, a_tail_cut_under_os_log_anchors,
                        forged_rows_past_a_multiple_of_50, a_young_log_replaced_by_120_forged_rows,
                        a_young_log_replaced_by_45_forged_rows, rows_lost_to_a_power_loss_then_written_again,
                        rows_lost_to_a_power_loss_then_written_again_with_an_anchor_lost,
                        an_opened_anchor_with_no_row_at_seq_1, an_anchor_line_cut_short,
                        an_anchor_line_with_text_after_it, an_anchor_line_printed_as_json,
                        an_anchor_whose_head_is_short, an_anchor_whose_head_is_not_a_hash, an_anchor_node_never_sends,
                        a_periodic_anchor_at_seq_0_with_no_head, anchors_without_one_anchor,
                        anchors_with_a_line_that_is_not_utf_8, an_anchor_of_another_folder]),
        (INTACT, [intact_after_three_rotations]),
        (UNVERIFIABLE, [an_edited_row_and_the_next_eaten_as_a_cut_one, a_disk_that_fills_mid_row_then_frees]),
        (BROKEN, [a_restarted_run_rewritten_beside_an_intact_one,
                  a_rewritten_row_under_an_opened_anchor_at_its_own_seq,
                  a_rewrite_with_a_periodic_anchor_repeated_after_it,
                  a_rewritten_run_then_a_restart_whose_opening_was_lost, a_restart_cut_short_then_its_run_rewritten]),
        (UNVERIFIABLE, [the_rotated_log_deleted_after_one_rotation, the_rotated_log_deleted_after_two_rotations,
                        the_rotated_log_emptied, every_row_rewritten_renumbered_under_a_forged_rotated_anchor,
                        every_row_rewritten_into_a_forged_rotated_log,
                        a_rotated_anchor_whose_periodic_anchors_disagree, a_rotation_lost_to_a_power_loss,
                        a_new_writer_s_first_row_cut_then_its_next_whole, a_middle_anchor_lost,
                        the_live_log_split_into_two_with_no_rotation, the_live_log_split_into_two_at_a_periodic_row,
                        the_rotated_log_s_first_periodic_anchor_lost,
                        a_rotated_anchor_naming_the_right_row_at_another_seq,
                        a_rotated_anchor_node_never_sends_before_a_rewritten_row,
                        rows_lost_to_a_power_loss_then_two_writers_with_an_anchor_lost,
                        an_opened_anchor_with_no_row_before_the_others, a_cut_off_start_then_a_rewritten_restart,
                        anchors_of_a_restart_in_the_order_of_another, three_openings_after_a_cut_off_start,
                        a_rewrite_under_an_anchor_node_never_sends, an_opening_with_no_head_at_another_seq,
                        a_foreign_tail_continued, a_log_larger_than_node_leaves, a_restart_cut_short_then_continued,
                        another_folder_s_opening_among_this_one_s_anchors]),
        (INTACT, [intact_from_today_s_writer, intact_across_several_rotations_all_kept,
                  intact_after_twenty_older_logs_were_not_enough,
                  intact_when_today_s_writer_rotates_an_older_server_s_logs,
                  intact_after_a_row_failed_right_after_a_rotation, intact_with_another_folder_s_anchors_named,
                  intact_after_its_folder_moved, intact_beside_older_servers_anchors_of_this_folder,
                  intact_after_a_rotation_stopped_part_way,
                  intact_after_rotations_beside_another_folder_s_old_anchor]),
        (UNVERIFIABLE, [today_s_writer_after_a_torn_tail, today_s_writer_after_an_older_server_s_restart,
                        today_s_writer_after_a_short_write, every_row_rewritten_under_anchors_forged_for_another_folder,
                        a_copy_read_elsewhere_with_another_folder_s_anchors,
                        today_s_rows_beside_an_older_server_s_anchor_of_another_folder,
                        another_folder_s_anchors_among_these, the_folder_swapped_for_a_link_to_an_empty_one,
                        the_folder_swapped_for_a_link_to_forged_rows_and_anchors,
                        a_log_written_at_another_path_put_in_this_one_s_place,
                        older_logs_deleted_before_twenty_were_kept, older_logs_replaced_by_empty_ones,
                        older_logs_deleted_and_the_oldest_left_split_into_twenty,
                        older_logs_deleted_and_the_folder_read_at_another_path,
                        the_twentieth_log_deleted, two_of_twenty_logs_deleted_and_the_next_moved_up,
                        the_oldest_log_deleted_where_only_a_rotated_anchor_names_this_folder,
                        an_older_server_s_rows_cut_short_twice_before_today_s_writer,
                        an_older_server_going_on_after_a_row_cut_before_its_seq,
                        an_older_server_rotating_after_a_row_cut_before_its_seq,
                        an_older_server_s_two_very_short_cuts_and_a_longer_one_before_today_s_writer,
                        an_older_server_going_on_after_two_rows_cut_before_their_seq,
                        an_older_server_going_on_after_a_row_without_its_newline_and_a_very_short_cut,
                        an_older_server_going_on_after_a_cut_row_and_a_very_short_cut,
                        an_older_server_going_on_after_a_cut_row_and_a_short_cut_it_cannot_hold,
                        today_s_writer_after_a_row_without_its_newline_and_a_very_short_cut,
                        an_older_server_going_on_after_a_row_cut_just_after_a_brace_in_its_text]),
        (BROKEN, [an_older_log_between_two_deleted, today_s_rows_rewritten_among_another_folder_s_anchors,
                  today_s_rows_rewritten_with_every_folder_named, a_run_deleted_for_a_stub_too_short_to_name_its_seq,
                  a_run_deleted_for_two_stubs_too_short_to_name_their_seqs,
                  a_run_deleted_for_a_cut_row_and_a_short_cut]),
    ]
    for build in builds
}  # fmt: skip
# What a verdict does not show: each kind's count, and the rows after the last one an anchor names.
EXPECTED: dict[str, tuple[dict[str, int], int | None]] = {
    "three_openings_after_a_cut_off_start": ({"anchor-before": 1, "anchor-unmatched": 2}, None),
    "a_foreign_tail_continued": ({"unanchored": 1}, None),
    "a_torn_tail": ({}, 9),
    "a_new_writer_s_first_row_cut_then_its_next_whole": ({"break": 0, "replaced": 0, "unverifiable": 1}, None),
    "an_edited_row_and_the_next_eaten_as_a_cut_one": ({"break": 0, "replaced": 1}, None),
    "a_disk_that_fills_mid_row_then_frees": ({"break": 0, "replaced": 1}, None),
    "a_restart_cut_short_then_continued": ({"replaced": 0, "unverifiable": 1}, None),
    "another_folder_s_anchors_among_these": ({"anchor-other": 1, "anchor-unmatched": 0}, 20),
    "intact_with_another_folder_s_anchors_named": ({"anchor-other": 0, "anchor-ignored": 1}, 20),
    "today_s_rows_beside_an_older_server_s_anchor_of_another_folder": (
        {"anchor-other": 0, "anchor-unmatched": 1},
        None,
    ),
    "the_folder_swapped_for_a_link_to_an_empty_one": ({"anchor-other": 0, "anchor-ignored": 0}, None),
    "the_folder_swapped_for_a_link_to_forged_rows_and_anchors": ({"anchor-other": 0}, None),
    "a_log_written_at_another_path_put_in_this_one_s_place": ({"anchor-other": 0}, None),
    "intact_after_a_rotation_stopped_part_way": ({"anchor-deleted": 0, "anchor-missing": 0}, None),
    "older_logs_deleted_and_the_oldest_left_split_into_twenty": ({"anchor-deleted": 0, "anchor-missing": 19}, None),
    "intact_after_twenty_older_logs_were_not_enough": ({"anchor-deleted": 0}, None),
    "the_oldest_log_deleted_where_only_a_rotated_anchor_names_this_folder": ({"anchor-deleted": 1, "partial": 0}, None),
    "an_older_server_s_rows_cut_short_twice_before_today_s_writer": ({"torn": 2, "break": 0, "anchor": 0}, None),
    "an_older_server_going_on_after_a_row_cut_before_its_seq": ({"replaced": 1, "break": 0}, None),
    "an_older_server_rotating_after_a_row_cut_before_its_seq": ({"torn": 1, "unverifiable": 1, "break": 0}, None),
    "an_older_server_s_two_very_short_cuts_and_a_longer_one_before_today_s_writer": (
        # The first part's event, and one for the two after it on the line.
        {"torn": 2, "unreadable": 0, "break": 0, "anchor": 0},
        None,
    ),
    "an_older_server_going_on_after_two_rows_cut_before_their_seq": ({"replaced": 1, "break": 0}, None),
    "an_older_server_going_on_after_a_row_without_its_newline_and_a_very_short_cut": (
        {"replaced": 1, "unterminated": 1, "break": 0},
        None,
    ),
    "an_older_server_going_on_after_a_cut_row_and_a_very_short_cut": ({"replaced": 1, "break": 0}, None),
    "an_older_server_going_on_after_a_cut_row_and_a_short_cut_it_cannot_hold": (
        {"replaced": 1, "break": 0},
        None,
    ),
    "an_older_server_going_on_after_a_row_cut_just_after_a_brace_in_its_text": (
        {"replaced": 1, "break": 0},
        None,
    ),
    "today_s_writer_after_a_row_without_its_newline_and_a_very_short_cut": (
        {"unterminated": 1, "torn": 1, "break": 0, "anchor": 0, "anchor-missing": 0},
        None,
    ),
    "intact_after_its_folder_moved": ({"anchor-other": 0}, 20),
    "today_s_writer_after_a_torn_tail": ({"torn": 1, "restart": 0, "break": 0, "anchor-missing": 0}, 19),
    "today_s_writer_after_an_older_server_s_restart": ({"restart": 1, "torn": 1, "break": 0, "anchor-missing": 0}, 11),
    "today_s_writer_after_a_short_write": ({"torn": 1, "restart": 0, "replaced": 0, "break": 0}, 20),
    "a_copy_read_elsewhere_with_another_folder_s_anchors": ({"anchor-other": 0}, None),
}


@dataclass(frozen=True)
class Folder:
    path: Path
    anchors: Anchors
    verdict: str

    def wrong(self, report: Any) -> str | None:
        """What `report` (from the verifier or a variant of it) gets wrong for this folder, if anything."""
        if report.verdict != self.verdict:
            return f"{report.verdict}, not {self.verdict}"
        kinds, unanchored = EXPECTED.get(self.path.name, ({}, None))
        counts = {kind: report.count(kind) for kind in kinds}
        if counts != kinds:
            return f"{counts}, not {kinds}"
        if unanchored is not None and report.unanchored != unanchored:
            return f"{report.unanchored} unanchored rows, not {unanchored}"
        return None


@pytest.fixture(scope="module")
def folders(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Folder]:
    old = os.umask(0o022)
    try:
        base = tmp_path_factory.mktemp("verifier")
        made: dict[str, Folder] = {}
        for name, (build, verdict) in SCENARIOS.items():
            path = base / name
            path.mkdir()
            made[name] = Folder(path, build(path), verdict)
    finally:
        os.umask(old)
    return made


@pytest.mark.parametrize("name", list(SCENARIOS))
def test_each_folder_gets_its_verdict(name: str, folders: dict[str, Folder]) -> None:
    folder = folders[name]
    report = verify_chain(folder.path, folder.anchors, other_folders=NAMED.get(name, ()))
    assert folder.wrong(report) is None, (folder.wrong(report), report.events)
    assert report.ok == (folder.verdict != BROKEN)


def test_a_rotation_removing_rows_leaves_their_anchors_noted_not_unchecked(folders: dict[str, Folder]) -> None:
    folder = folders["intact_after_rotations_removed_its_first_rows"]
    report = verify_chain(folder.path, folder.anchors)
    kinds = {event.kind for event in report.events}
    assert {"start", "rotation", "anchor-before"} <= kinds and "partial" not in kinds, kinds
    assert (report.anchored_through, report.unanchored) == ("200", 0)


def test_rows_written_again_after_a_power_loss_are_rewound_not_broken(folders: dict[str, Folder]) -> None:
    folder = folders["rows_lost_to_a_power_loss_then_written_again"]
    assert verify_chain(folder.path, folder.anchors).count("anchor-rewound") == 1


def test_a_restart_after_a_readable_row_says_node_restarts_there_only_if_it_cannot_read(
    folders: dict[str, Folder],
) -> None:
    folder = folders["a_forged_restart_with_its_opened_anchor"]
    restart = next(event for event in verify_chain(folder.path, folder.anchors).events if event.kind == "restart")
    assert restart.detail.endswith("its last line reads as seq 56: Node restarts there only if it cannot read")


def test_missing_anchors_are_named(folders: dict[str, Folder]) -> None:
    folder = folders["forged_rows_past_a_multiple_of_50"]
    missing = [event for event in verify_chain(folder.path, folder.anchors).events if event.kind == "anchor-missing"]
    assert [event.seq for event in missing] == ["150"] and "audit chain seq=150 head=" in missing[0].detail


def test_a_line_of_cut_rows_is_read_in_linear_time(tmp_path: Path) -> None:
    row = audit_line(1.0, "none", RECORD)
    (tmp_path / LOG_NAME).write_bytes((row + "\n").encode() + b'{"seq":1,' * 120_000 + b"\n")
    started = time.perf_counter()
    report = verify_chain(tmp_path, [])
    assert time.perf_counter() - started < 10, "quadratic: this took 21 s before"
    torn = [event.detail for event in report.events if event.kind == "torn"]
    assert len(torn) == 2 and torn[1] == "and 119999 more part(s) of rows after it on this line", torn
    assert report.verdict == UNVERIFIABLE


@pytest.mark.parametrize(
    ("line", "bound"),
    [('{"seq":1,', 6), ("{}\n", 6), ("\n", 6), ("x\n", 6), ('{"seq":1,"prev":"none",', 15), ("{", 6), ('{"s', 6)],
)
def test_a_log_of_many_small_units_is_read_in_memory_a_few_times_its_size(
    tmp_path: Path, line: str, bound: int
) -> None:
    """One event and one entry a unit took 73 bytes a byte. Cut rows that each start the chain again keep an entry
    each (each starts a run); under the 16 MiB a log may have, that stays near 200 MB."""
    data = (line * (200_000 // len(line))).encode()
    (tmp_path / LOG_NAME).write_bytes(data)
    tracemalloc.start()
    try:
        report = verify_chain(tmp_path, [])
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert peak < bound * len(data), f"{peak / len(data):.1f} bytes a byte"
    assert report.verdict == UNVERIFIABLE and len(report.events) < 2_100


def test_a_log_larger_than_node_leaves_is_not_read(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _write(tmp_path, 60)
    monkeypatch.setattr(audit, "_LARGEST", 5_000)
    report = verify_chain(tmp_path, [])
    assert [event.kind for event in report.events] == ["too-large", "anchor-unreadable"] or report.rows == 0
    assert report.verdict == UNVERIFIABLE and report.count("too-large") == 1


def test_many_anchors_are_read_in_linear_time(tmp_path: Path) -> None:
    anchors = _write(tmp_path, 60)
    forged = ["audit chain opened at seq=0 head=none", "audit chain seq=50 head=" + "0" * 32] * 40_000
    started = time.perf_counter()
    report = verify_chain(tmp_path, [*anchors, *forged])
    assert time.perf_counter() - started < 10
    assert report.verdict == UNVERIFIABLE and report.count("anchor-unmatched") == 1_001
    assert report.events[-1].detail == "and 79000 more like it", "past 1,000 of a kind, events are counted"


def test_many_breaks_after_a_long_line_are_read_in_linear_time(tmp_path: Path) -> None:
    row = audit_line(5.0, "0" * 32, RECORD)
    (tmp_path / LOG_NAME).write_bytes(("x" * 2_000_000 + "\n" + (row + "\n") * 30_000).encode())
    started = time.perf_counter()
    report = verify_chain(tmp_path, [])
    assert time.perf_counter() - started < 10
    breaks = [event.detail for event in report.events if event.kind == "break"]
    assert len(breaks) == 1_001 and breaks[-1] == "and 28999 more like it" and report.verdict == BROKEN


# The deliberate verifier bugs.

_UNVERIFIED = (
    '        "missing", "unreadable", "not-a-file", "too-large", "empty", "torn", "foreign", "blank", "padded",\n'
    '        "unterminated", "not-utf8", "not-canonical", "partial", "restart", "unverifiable", "replaced",'
    ' "no-anchors",\n        "unanchored", "anchor-unmatched", "anchor-rewound", "anchor-missing",'
    ' "anchor-unreadable", "anchor-other",\n        "anchor-deleted",\n'
)


def _unverified_without(kind: str) -> list[tuple[str, str]]:
    return [(_UNVERIFIED, _UNVERIFIED.replace(f' "{kind}",', "", 1))]


BUGS: dict[str, list[tuple[str, str]]] = {
    # What was not checked, taken as checked.
    "restart-taken-for-the-first-row": [('self.event("restart", label', 'self.event("start", label')],
    "restart-counts-as-checked": _unverified_without("restart"),
    "partial-start-taken-for-the-first-row": [('self.event("partial", label', 'self.event("start", label')],
    "torn-row-counts-as-checked": _unverified_without("torn"),
    "foreign-line-counts-as-checked": _unverified_without("foreign"),
    "blank-line-counts-as-checked": _unverified_without("blank"),
    "unterminated-row-counts-as-checked": _unverified_without("unterminated"),
    "row-not-utf-8-counts-as-checked": _unverified_without("not-utf8"),
    "row-not-canonical-counts-as-checked": _unverified_without("not-canonical"),
    "padded-row-not-reported": [("        if unit.padded:\n", "        if False:\n")],
    "junk-before-a-row-on-its-line-dropped": [
        ('            yield _Unit(offset, piece, "unreadable")', "            pass"),
    ],
    # A row continuing a fragment, as a partial write leaves one, accepted where no partial write can leave it.
    "fragment-continued-across-a-newline": [
        (
            "if cut and where != _BEFORE_NEWLINE and (follows is None or follows):",
            "if cut and (follows is None or follows):",
        ),
    ],
    "fragment-need-not-be-json": [("        cut = _json_prefix(unit.text) or bool(", "        cut = True or bool(")],
    "short-cuts-after-a-row-not-split": [
        ("        for high in (*(at for at in cuts if at), len(part)):", "        for high in (len(part),):"),
    ],
    "short-cuts-split-off-part-of-a-row": [
        ("        if cuts and cuts[0] and _scan_json(", "        if False and _scan_json("),
    ],
    "short-cuts-after-part-of-a-row-not-counted": [
        ("enumerate([len(unit.text), *reversed(_short_starts(unit.text))])", "enumerate([len(unit.text)])"),
    ],
    "short-cuts-move-no-writer-on": [("            for _ in range(count):", "            for _ in range(0):")],
    "short-cuts-allow-any-seq": [
        (
            "            allowed |= seqs\n",
            "            if count:\n                return None\n            allowed |= seqs\n",
        )
    ],
    "part-of-a-row-with-short-cuts-not-json": [
        (" or bool(cuts and cuts[0] and _json_prefix(unit.text[: cuts[0]]))", ""),
    ],
    "invalid-literal-taken-as-a-json-prefix": [
        ("                return any(word.startswith(rest) for word in _JSON_LITERALS)", "                return True"),
    ],
    "fragment-continued-at-any-seq": [
        (
            "if fragment is not None and (fragment.follows is None or seq in fragment.follows):",
            "if fragment is not None:",
        ),
    ],
    "fragment-prev-unchecked": [
        ("""    head = _ROW_START + seq + ',"prev":"' + prev + '"'""", """    head = _ROW_START + seq + ','"""),
    ],
    "fragment-may-begin-anywhere": [
        ("        if self.last is None:\n            return None\n", "        if True:\n            return None\n"),
    ],
    "partial-write-continuation-a-break": [
        ("self.fragment = _Fragment(follows, self.cut_place, self.cut_head)", "self.fragment = None"),
    ],
    "fragment-at-the-rotated-log-s-end-not-continued": [
        ("if cut and where != _BEFORE_NEWLINE", "if cut and where == _APPENDED"),
    ],
    "a-cut-row-after-a-cut-row-not-continued": [
        (
            "        starts: list[tuple[str, str]] = []\n",
            "        fragment = None\n        starts: list[tuple[str, str]] = []\n",
        ),
    ],
    # Links taken on less than they need.
    "link-ignores-seq": [
        (
            "return last is not None and prev == last.hash and seq == _next_seq(last.seq)",
            "return last is not None and prev == last.hash",
        ),
    ],
    "link-ignores-prev": [
        (
            "return last is not None and prev == last.hash and seq == _next_seq(last.seq)",
            "return last is not None and seq == _next_seq(last.seq)",
        ),
    ],
    "next-seq-printed-with-toString": [
        ("    return js_number(seq + 1.0, for_json=True)", "    return js_number(seq + 1.0)"),
    ],
    "reopen-ignores-seq": [
        (
            "if tail is not None and (seq, prev) == (_next_seq(tail.seq), tail.hash):",
            "if tail is not None and prev == tail.hash:",
        ),
    ],
    "tail-read-with-python-rstrip": [("    return _tail_read(before)\n", "    return _tail_read(before.rstrip())\n")],
    "restart-on-seq-1-alone": [
        (
            '        if (seq, prev) == ("1", "none"):\n            if self.rows == 1:',
            '        if seq == "1":\n            if self.rows == 1:',
        ),
    ],
    "rotation-accepted-anywhere-in-the-live-log": [
        ("if first_live and rotated is not None and (seq, prev)", "if rotated is not None and (seq, prev)"),
    ],
    "rotated-tail-never-kept": [("            walk.rotated_tail = _tail_read(text)[0]\n", "            pass\n")],
    # Inputs that are missing, unreadable or not files.
    "missing-log-not-reported": [("    if name in absent:\n", "    if False:\n")],
    "unreadable-log-counts-as-checked": _unverified_without("unreadable"),
    "symlinked-log-followed": [
        ("            found = os.lstat(path)\n", "            found = os.stat(path)\n"),
        ("fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)", "fd = os.open(path, os.O_RDONLY)"),
    ],
    "reads-only-the-first-mebibyte": [
        ("            return handle.read()\n", "            return handle.read(1 << 20)\n")
    ],
    "empty-log-not-reported": [("    elif files and not walk.rows:\n", "    elif False:\n")],
    "logs-read-live-first": [("    for label in (*rotated, name):\n", "    for label in (name, *rotated):\n")],
    "only-the-newest-older-log-read": [("range(ROTATED_KEPT, 0, -1)", "range(1, 0, -1)")],
    "older-logs-read-newest-first": [("range(ROTATED_KEPT, 0, -1)", "range(1, ROTATED_KEPT + 1)")],
    "other-folders-never-set-aside": [("self.own(self.read_anchors(lines))", "self.read_anchors(lines)")],
    "set-aside-without-this-folder-confirmed": [
        ("        if self.folder not in here:\n            return anchors\n", ""),
    ],
    "set-aside-a-folder-that-names-rows": [(" or anchor.folder in here:", ":")],
    "set-aside-anchors-without-a-folder": [("anchor.folder is None or ", "")],
    "set-aside-counts-as-checked": _unverified_without("anchor-other"),
    "every-folder-taken-as-named": [("            if folder in self.named:\n", "            if True:\n")],
    "no-folder-taken-as-named": [("            if folder in self.named:\n", "            if False:\n")],
    "deleted-rows-count-as-retention": _unverified_without("anchor-deleted"),
    "retention-takes-any-twentieth": [
        ("        if older[-1] and older.count(False) <= 1:\n", "        if older.count(False) <= 1:\n"),
    ],
    "retention-with-any-number-free": [
        ("        if older[-1] and older.count(False) <= 1:\n", "        if older[-1]:\n"),
    ],
    "retention-with-none-free": [("older.count(False) <= 1:\n", "older.count(False) <= 0:\n")],
    "another-folder-s-old-anchors-called-deleted": [
        ("if anchor.folder not in {self.folder, *self.here} - {None}:", "if anchor.folder is None:"),
    ],
    "older-servers-anchors-called-deleted": [("{self.folder, *self.here} - {None}:", "{self.folder, *self.here}:")],
    "retention-checked-for-the-verified-path-only": [("{self.folder, *self.here} - {None}:", "{self.folder}:")],
    "voucher-s-deleted-rows-not-reported": [("            self.deleted(voucher)\n", "            pass\n")],
    "a-whole-line-cut-before-its-seq-unreadable": [
        (" and not _ROW_START.startswith(text):  # or cut before its seq", ":"),
    ],
    "a-row-cut-before-its-seq-on-a-shared-line-unreadable": [
        (" or piece.startswith(_ROW_START) or _ROW_START.startswith(piece):", " or piece.startswith(_ROW_START):"),
    ],
    "verdict-ignores-what-was-not-checked": [
        ("        return UNVERIFIABLE if self.unverified else INTACT\n", "        return INTACT\n"),
    ],
    # Anchors that cannot fail, or that are not required.
    "no-anchors-counts-as-checked": _unverified_without("no-anchors"),
    "unanchored-not-reported": [("            if self.rows and read:\n", "            if False:\n")],
    "missing-anchors-not-required": [
        ("            if need.place > start and (need.kind, need.place) not in present:\n", "            if False:\n"),
    ],
    "unmatched-anchor-counts-as-checked": _unverified_without("anchor-unmatched"),
    "anchors-from-before-the-folder-counted": [
        ('"anchor-unreadable", "anchor-other",\n', '"anchor-unreadable", "anchor-other", "anchor-before",\n'),
    ],
    "conflict-not-a-break": [
        (
            'BREAK_KINDS: Final = frozenset({"break", "anchor", "anchor-conflict"})',
            'BREAK_KINDS: Final = frozenset({"break", "anchor"})',
        ),
    ],
    "parts-never-matched-one-for-one": [("            len(parts) - 1 == len(runs)\n", "            False\n")],
    "rewind-ignored": [("                if rewinds.get(run, math.inf) < value:\n", "                if False:\n")],
    "anchored-rows-ignored-for-conflicts": [
        ("                elif (run, value) in vouched:\n", "                elif False:\n")
    ],
    "rotated-voucher-order-unchecked": [
        (
            '            if place is not None and not (anchor.kind == "chain" and place == self.first_row):\n'
            "                return None\n",
            "",
        ),
    ],
    "rotated-voucher-never-accepted": [
        (
            "                return anchor if _periodic_before(anchors, index) else None\n",
            "                return None\n",
        ),
    ],
    "fresh-anchor-without-its-row-from-before": [
        (
            "                    before = home == 0 or (precedes and starts_partial)\n",
            "                    before = True\n",
        ),
    ],
    "anchor-seq-unchecked": [
        ("        if entry.hash is not None and not _same_seq(cast(str, entry.seq), seq):\n", "        if False:\n"),
    ],
    "anchors-with-a-time-before-them-dropped": [
        (
            """_TAGGED: Final = r"(?:^|" + re.escape(LOG_TAG) + r": )audit\"""",
            """_TAGGED: Final = r"^(?:" + re.escape(LOG_TAG) + r": )?audit\"""",
        ),
    ],
    "anchor-line-may-run-on": [(r'(?: folder=([0-9a-f]{16}))?\s*\Z"', r'(?: folder=([0-9a-f]{16}))?"')],
    "anchor-head-any-hex-length": [
        (
            '_ANCHOR_HEAD: Final = re.compile(r"none|[0-9a-f]{32}")',
            '_ANCHOR_HEAD: Final = re.compile(r"none|[0-9a-f]+")',
        ),
    ],
    "torn-row-not-recorded": [
        ("        self.order.append(_Entry(None, unit.prev, unit.seq, label, line, self.epoch))\n", ""),
    ],
    "rotated-anchor-place-unchecked": [
        ("            elif entry.file == self.live or later:\n", "            elif False:\n")
    ],
    "rotated-anchor-may-name-the-second-last-row": [
        ("later = self.last_row.get(entry.file, -1) > place", "later = self.last_row.get(entry.file, -1) > place + 1"),
    ],
    "opened-anchor-next-row-unchecked": [
        ('            if following is not None and following not in (head, "none"):\n', "            if False:\n"),
    ],
    "anchors-not-utf-8-accepted": [("            if _LONE_SURROGATE.search(message):\n", "            if False:\n")],
    "anchors-holding-no-anchor-accepted": [("        if not found:\n", "        if False:\n")],
    "unreadable-anchor-line-ignored": [
        ("                if _ANCHOR_LIKE.search(message):\n", "                if False:\n")
    ],
    "anchor-shape-unchecked": [("            sent = _sent_by_node(what, seq, head)\n", "            sent = True\n")],
    "periodic-anchor-with-no-head-accepted": [
        (
            '        return head != "none" and math.isfinite(value) and math.fmod(value, ANCHOR_EVERY) == 0',
            "        return math.isfinite(value) and math.fmod(value, ANCHOR_EVERY) == 0",
        ),
    ],
    "anchor-node-never-sends-skipped": [
        (
            "            if place is not None:\n                self.check(anchor, place)",
            "            if place is not None and anchor.sent:\n                self.check(anchor, place)",
        ),
    ],
    # The third review's fixes, each undone.
    "rotated-voucher-in-any-file": [("        if first.file == self.live:\n            return None\n", "")],
    "rotated-voucher-without-the-periodic-anchors": [
        (
            "                return anchor if _periodic_before(anchors, index) else None\n",
            "                return anchor\n",
        ),
    ],
    "rotated-voucher-periodic-anchors-may-disagree": [
        ("        if seq not in periodic or len(heads[seq]) > 1:\n", "        if seq not in periodic:\n"),
    ],
    "conflict-for-any-kind": [
        ('"conflict" if trusted and anchor.kind == "chain" else "unmatched"', '"conflict" if trusted else "unmatched"'),
    ],
    "rotated-anchor-at-the-live-log-s-end-a-break": [
        (
            "            if entry.file == self.live and place == self.last_row.get(entry.file):\n",
            "            if False:\n",
        ),
    ],
    "cut-between-anchors-not-named": [("        if not self.cuts:\n            return\n", "        return\n")],
    "cut-between-anchors-a-break": [
        (
            'self.events[cut.event] = ChainEvent("replaced", entry.file',
            'self.events[cut.event] = ChainEvent("break", entry.file',
        ),
    ],
    "cut-between-anchors-event-dropped": [
        (
            '                self.events[cut.event] = ChainEvent("replaced", entry.file, entry.line, entry.seq,'
            " detail)\n",
            "                pass\n",
        ),
    ],
    "cut-after-an-opening-named": [
        ("if low < 0 or high >= len(named) or cut.fragment.head in opened:", "if low < 0 or high >= len(named):"),
    ],
    "cut-bracketed-across-runs": [
        (
            "            if self.order[named[low]].epoch != run or self.order[named[high]].epoch != run:\n",
            "            if False:\n",
        ),
    ],
    "too-large-log-read": [("        if found.st_size > _LARGEST:\n", "        if False:\n")],
    # The third review's planted bugs that passed.
    "voucher-any-head-or-seq-unsent": [("vouches = anchor.sent and anchor.kind", "vouches = anchor.kind")],
    "voucher-seq-unchecked": [("if vouches and _next_seq(float(anchor.seq)) == first.seq:", "if vouches:")],
    "near-prefers-after-pin": [
        (
            "near = before_pin[index] if before_pin[index] is not None else after_pin",
            "near = after_pin if after_pin is not None else before_pin[index]",
        ),
    ],
    "rewind-takes-max": [
        (
            "rewinds[after_pin] = min(rewinds.get(after_pin, math.inf), seq)",
            "rewinds[after_pin] = max(rewinds.get(after_pin, -math.inf), seq)",
        ),
    ],
    "rewind-at-equal-seq": [
        ("if rewinds.get(run, math.inf) < value:", "if rewinds.get(run, math.inf) <= value:"),
    ],
    "rewind-by-any-kind": [('if anchor.kind == "opened" and place is not None', "if place is not None")],
    "homes-ceiling-inclusive": [
        ("if free < len(runs) and runs[free] < ceilings[k]:", "if free < len(runs) and runs[free] <= ceilings[k]:"),
    ],
    "exact-ignores-partial-first-row": [("            and self.order[self.first_row].epoch != 0\n", "")],
    "exact-ignores-pins": [
        ("            and all(pinned[k] in (None, runs[k - 1]) for k in range(1, len(parts)))\n", ""),
    ],
    "precedes-not-sticky": [("precedes = precedes and homes[k] is None", "precedes = homes[k] is None")],
    "starts-partial-always": [
        (
            "starts_partial = self.first_row is not None and self.order[self.first_row].epoch == 0",
            "starts_partial = True",
        ),
    ],
    "require-skips-voucher-start": [("            starts.append(-1)\n", "            pass\n")],
    "require-from-last-match": [("        start = min(starts)\n", "        start = max(starts)\n")],
    "require-ignores-kind": [
        ("present = {(anchor.kind, matched[anchor.number])", 'present = {("x", matched[anchor.number])'),
        ("(need.kind, need.place) not in present", '("x", need.place) not in present'),
    ],
    "rotation-anchor-not-needed": [
        ('                self.need("rotated", cast(_Head, last))\n', "                pass\n")
    ],
    "unsent-anchors-matched": [
        (
            "                if anchor.sent:\n                    matched",
            "                if True:\n                    matched",
        ),
    ],
    "vouched-ignores-run": [("elif (run, value) in vouched:", "elif any(v == value for _, v in vouched):")],
    "coverage-counts-foreign-lines": [
        (
            "        named = [place for place in matched.values() if self.order[place].hash is not None]",
            "        named = list(matched.values())",
        ),
    ],
    "coverage-counts-torn-as-rows": [
        ("sum(1 for entry in self.order[through + 1 :] if entry.hash is not None)", "len(self.order) - through - 1"),
    ],
    "opened-with-head-none-at-any-seq": [('    return head != "none" or seq == "0"', "    return True")],
    "torn-restart-not-a-run": [
        (
            '        if (unit.seq, unit.prev) == ("1", "none"):\n            self.epoch += 1\n'
            "            self.fresh.append(len(self.order))\n        self.order.append(_Entry(None, unit.prev",
            "        self.order.append(_Entry(None, unit.prev",
        ),
    ],
}


def mutate(source: str, name: str, bugs: dict[str, list[tuple[str, str]]]) -> str:
    for text, replacement in bugs[name]:
        count = source.count(text)
        if count != 1:
            raise AssertionError(f"{name}: {text[:70]!r} occurs {count} times")
        source = source.replace(text, replacement)
    return source


def _load(path: Path, package: str) -> ModuleType:
    name = f"{package}{path.stem}"
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
    finally:
        del sys.modules[name]
    return module


@pytest.mark.parametrize("name", list(BUGS))
def test_each_deliberate_verifier_bug_is_caught(name: str, folders: dict[str, Folder], tmp_path: Path) -> None:
    path = tmp_path / f"audit_{name.replace('-', '_')}.py"
    path.write_text(mutate(Path(audit.__file__).read_text("utf-8"), name, BUGS), "utf-8")
    variant = _load(path, "clinicle_app.dataprotection._verifier_variant_")
    caught: list[str] = []
    for scenario, folder in folders.items():
        try:
            named = NAMED.get(scenario, ())
            wrong = folder.wrong(variant.verify_chain(folder.path, folder.anchors, other_folders=named))
        except Exception as error:
            wrong = type(error).__name__
        if wrong is not None:
            caught.append(f"{scenario} ({wrong})")
    sys.stdout.write(f"\n{name}: caught by {', '.join(caught[:4]) or 'nothing'}\n")
    assert caught, f"{name} changed no verdict over {len(folders)} folders"


# The deliberate command bugs.

SCRIPT_BUGS: dict[str, list[tuple[str, str]]] = {
    "anchors-read-without-utf-8-sig": [
        ('data.decode("utf-8-sig", "surrogateescape")', 'data.decode("utf-8", "surrogateescape")'),
    ],
    "unverifiable-exits-0": [
        ("EXIT = {INTACT: 0, BROKEN: 1, UNVERIFIABLE: 3}", "EXIT = {INTACT: 0, BROKEN: 1, UNVERIFIABLE: 0}"),
    ],
    "a-failing-verifier-exits-1": [("        return FAILED\n", "        return 1\n")],
    "a-failing-verifier-crashes": [("    except Exception as error:\n", "    except OSError as error:\n")],
}


@dataclass(frozen=True)
class Command:
    argv: list[str]
    status: int
    fails: bool = False


@pytest.fixture(scope="module")
def commands(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Command]:
    base = tmp_path_factory.mktemp("commands")
    folder = base / "audit"
    folder.mkdir()
    anchors = _write(folder, 60)
    good = base / "anchors.txt"
    good.write_text("".join(anchor + "\n" for anchor in anchors), "utf-8")
    marked = base / "marked.txt"
    wrong = f"audit chain seq=100 head={hash_of(_lines(folder)[49])}\n"
    marked.write_bytes(b"\xef\xbb\xbf" + (wrong + good.read_text("utf-8")).encode())
    return {
        "intact": Command([str(folder), "--anchors", str(good)], 0),
        "a-bom-before-a-contradicting-anchor": Command([str(folder), "--anchors", str(marked)], 1),
        "no-anchors": Command([str(folder)], 3),
        "the-verifier-fails": Command([str(folder), "--anchors", str(good)], 3, fails=True),
    }


def _status(module: ModuleType, command: Command, monkeypatch: pytest.MonkeyPatch) -> int | str:
    def fail(*_: object) -> None:
        raise MemoryError

    with monkeypatch.context() as patch:
        if command.fails:
            patch.setattr(module, "verify_chain", fail)
        try:
            return module.main(command.argv)
        except BaseException as error:
            return type(error).__name__


def test_each_command_exits_with_its_status(
    commands: dict[str, Command], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    module = _load(SCRIPT, "verify_audit_chain_")
    assert {name: _status(module, command, monkeypatch) for name, command in commands.items()} == {
        name: command.status for name, command in commands.items()
    }
    capsys.readouterr()


@pytest.mark.parametrize("name", list(SCRIPT_BUGS))
def test_each_deliberate_command_bug_is_caught(
    name: str,
    commands: dict[str, Command],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    path = tmp_path / f"verify_{name.replace('-', '_')}.py"
    path.write_text(mutate(SCRIPT.read_text("utf-8"), name, SCRIPT_BUGS), "utf-8")
    variant = _load(path, "verify_audit_chain_variant_")
    caught = [command for command in commands.values() if _status(variant, command, monkeypatch) != command.status]
    capsys.readouterr()
    assert caught, f"{name} changed no exit status"
