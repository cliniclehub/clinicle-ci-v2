"""Check an outbound audit folder's hash chain without changing it (Slice 6a; Node has no verifier of its own).

Reads the rotated logs (`ai-outbound.jsonl.20` down to `.1`) and then `ai-outbound.jsonl` in the folder given (a data
folder's `audit/`), never through a symlink, and reports every place the chain does not simply continue: what Node's own
writer explains (the first row, a rotation, a torn row, an older server's restart at seq 1 after a torn or unreadable
tail) apart from what it cannot (a break).
`--anchors` takes the writer's OS-log lines, oldest first, as `log show` or `journalctl -t clinicle-data-protection`
prints them or as bare messages (`clinicle-data-protection: audit chain ...`), and checks them against the rows: the
hash is unkeyed, so without anchors a chain rebuilt whole or cut at its end cannot be told from the writer's. Run
from be/app:

    uv run python scripts/verify_audit_chain.py <audit folder> --anchors FILE [--other-folder ID]... [--json]

Exit status: 0 when the chain is intact (every row and every anchor checked, and anchors name rows here), 1 when a
row or an anchor breaks it, 3 when it cannot be fully verified (no anchors, a missing or unreadable folder, log or
anchors file, anything it cannot check, or the verifier failing), 2 for a usage error.
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import re
import sys

from clinicle_app.dataprotection.audit import (
    BROKEN,
    FORGED_ANCHORS,
    INTACT,
    UNVERIFIABLE,
    ChainEvent,
    ChainReport,
    verify_chain,
)

EXIT = {INTACT: 0, BROKEN: 1, UNVERIFIABLE: 3}
FAILED = 3


def folder_argument(text: str) -> str:
    if re.fullmatch("[0-9a-f]{16}", text) is None:
        raise argparse.ArgumentTypeError("a folder is the 16 hex digits after folder= in an anchor")
    return text


def read_anchors(path: str) -> list[str]:
    """The anchors file's lines. A byte that is not UTF-8 stays in its line as a lone surrogate, which the verifier
    reports."""
    with open(path, "rb") as handle:
        data = handle.read()
    lines = data.decode("utf-8-sig", "surrogateescape").split("\n")
    if lines[-1] == "":
        lines.pop()
    return lines


def _where(event: ChainEvent) -> str:
    if event.file:
        return f"{event.file}:{event.line}" if event.line else event.file
    return f"anchors:{event.line}" if event.line else "anchors"


def _coverage(report: ChainReport) -> str:
    if report.anchored_through is None:
        return f"no anchor names a row; {report.unanchored} row(s) covered by no anchor"
    return f"through seq {report.anchored_through}; {report.unanchored} later row(s) covered by no anchor"


def _verify(options: argparse.Namespace) -> int:
    anchors: list[str] | None = None
    unread: ChainEvent | None = None
    if options.anchors is not None:
        try:
            anchors = read_anchors(options.anchors)
        except OSError as error:
            unread = ChainEvent("missing", "", 0, None, f"{options.anchors}: {error.strerror}")
    report = verify_chain(options.folder, anchors, other_folders=options.other_folder)
    if unread is not None:
        report = dataclasses.replace(report, events=(*report.events, unread))
    if options.json:
        print(json.dumps({
            "verdict": report.verdict, "ok": report.ok, "files": list(report.files), "rows": report.rows,
            "links": report.links, "anchored_through": report.anchored_through,
            "unanchored_rows": report.unanchored, "events": [dataclasses.asdict(event) for event in report.events],
        }, indent=2))  # fmt: skip
    else:
        print(f"{', '.join(report.files) or 'no log files'}: {report.rows} rows, {report.links} links")
        for event in report.events:
            seq = f" seq {event.seq}" if event.seq is not None else ""
            print(f"  {event.kind:<17} {_where(event)}{seq}: {event.detail}")
        if anchors is not None:
            print(f"anchors: {FORGED_ANCHORS}")
        if report.verdict == BROKEN:
            print(f"chain broken: {len(report.breaks)} break(s)")
        elif report.verdict == UNVERIFIABLE:
            print(f"chain cannot be fully verified: {len(report.unverified)} place(s) not checked; {_coverage(report)}")
        else:
            print(f"chain intact {_coverage(report)}")
    return EXIT[report.verdict]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Check an outbound audit folder's hash chain against the writer's OS-log anchors (reads only).",
        epilog=f"Anchors: {FORGED_ANCHORS}. Each names its data folder by a hash of the audit folder's path as the "
        "server names it (links not followed), so give that path. Once one of this path's anchors names a row here, "
        "another folder's that name none are set aside unchecked, and the chain cannot be called intact until you name "
        "that folder with --other-folder: do so only for a folder you know is another server's, since a log replaced "
        "by one written at another path looks the same. Anchors older servers sent name no folder, so those of every "
        "other data folder on this machine (a second install, a test server) are mixed in with this one's, as are all "
        "of them when a copy is read at another path: those can only lower the verdict to 'cannot be fully verified'. "
        "Export the server's own where the OS log records it "
        "(journalctl _UID=...), and compare the times the OS log gives them with the rows' own.",
    )
    parser.add_argument("folder", help="the audit folder: <data folder>/audit")
    parser.add_argument("--anchors", help="a file of the writer's OS-log lines, oldest first")
    parser.add_argument(
        "--other-folder", action="append", default=[], type=folder_argument, metavar="ID",
        help="a folder= of anchors you know are not this log's (may be repeated)",
    )  # fmt: skip
    parser.add_argument("--json", action="store_true", help="print the report as JSON")
    options = parser.parse_args(argv)
    try:
        return _verify(options)
    except Exception as error:
        print(f"verify_audit_chain: {type(error).__name__}: {error}", file=sys.stderr)
        print("chain cannot be fully verified: the verifier failed")
        return FAILED


if __name__ == "__main__":
    raise SystemExit(main())
