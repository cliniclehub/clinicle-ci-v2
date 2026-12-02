"""The Python writer (knowledgebase/writer.py) against the Node server's own store (kb_write_driver.ts), the oracle,
over kb_write_corpus.py's sequences: more than 3,000, one on each of the 2,128 agents' files of the 4a corpus and the
rest generated.

Each sequence runs in two copies of one folder: Node's createKnowledgeStore (its "here" mode, the only writer) in one,
the Python writer in the other, asking the driver what it asks the server (Node's nameKey, and Node's "app"-mode read
of a file it cannot read itself, which never renames anything). After every step:
- the answer is the same: the store's result, or what it threw (the store's errors with the cause's code; a file
  system error's code), with a route's schema refusing the input alike first;
- the lines logged (Node's console.warn) and the number of files flushed are the same;
- the folders are byte-identical: every entry of `knowledge-base/` (the PDF folders recursed) by name, type, mode and
  bytes, and the modification time of every copy set aside; a copy set aside during the run is named for the time
  and four random bytes, so that part of its name is masked. No temp file is left in either.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import time
import unicodedata
from collections import Counter
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import IO, Any, Literal, cast

import pytest

from clinicle_app.core.jscompat import js_json_dumps, js_json_loads, js_trim, utf8_decode
from clinicle_app.knowledgebase.store import Stored, StoreNewer, document_kind, parse_store_text
from clinicle_app.knowledgebase.write_routes import node_read
from clinicle_app.knowledgebase.writer import (
    Edited,
    FsError,
    InvalidBotId,
    KnowledgeWriter,
    StoreUnavailable,
    full_fsync,
    is_knowledge_id,
    parse_document_name,
    parse_edit,
    parse_enabled,
    parse_pdf_name,
    parse_upload,
    sweep_temps,
)

from ..contract.launcher import node_24
from .kb_store_corpus import FILE_MTIME_NS
from .kb_write_corpus import (
    DAMAGE_MTIME_NS,
    IDEO_SPACE,
    PDF_BYTES,
    copies_in_utf16_order,
    replaced_by_itself,
    sequences,
)
from .kb_write_corpus import Sequence as Steps

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("kb_write_driver.ts")
MISSING_ID = "e" * 64
_NEW_COPY = re.compile(rb"^(.*)\.damaged-(\d{15})-[0-9a-f]{8}\.json$")


@dataclass
class Driver:
    process: subprocess.Popen[bytes]

    def ask(self, question: dict[str, object]) -> Any:
        stdin, stdout = cast(IO[bytes], self.process.stdin), cast(IO[bytes], self.process.stdout)
        stdin.write(json.dumps(question).encode() + b"\n")
        stdin.flush()
        line = stdout.readline()
        if not line:
            raise AssertionError("the driver stopped")
        # As JSON.parse reads it: a lone surrogate stays one, numbers are JavaScript's.
        return js_json_loads(line.decode("utf-8"))


@pytest.fixture(scope="module")
def driver() -> Iterator[Driver]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    with tempfile.TemporaryDirectory(prefix="omb-kbw-", dir="/tmp") as name:
        env = {"HOME": name, "PATH": str(Path(node).parent)}
        with (Path(name) / "driver.err").open("wb") as stderr:
            process = subprocess.Popen(
                [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, env=env, cwd=DRIVER.parent,
            )  # fmt: skip
            try:
                ready = cast(IO[bytes], process.stdout).readline()
                assert json.loads(ready or b"{}").get("ready"), (Path(name) / "driver.err").read_text("utf-8")[-3000:]
                yield Driver(process)
            finally:
                if process.poll() is None:
                    cast(IO[bytes], process.stdin).write(b'{"op":"end"}\n')
                    cast(IO[bytes], process.stdin).close()
                    try:
                        process.wait(timeout=20)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()


@dataclass
class DriverNode:
    """writer.NodeQuestions answered by the driver: Node's nameKey, and Node's "app"-mode read of the Python folder."""

    driver: Driver
    folder: Path
    asked: Counter[str] = field(default_factory=Counter[str])

    def name_keys(self, names: Sequence[str]) -> list[str]:
        self.asked["keys"] += 1
        return cast(list[str], self.driver.ask({"op": "keys", "names": list(names)})["keys"])

    def read(self, bot: str, digest: str) -> Stored | Literal["damaged", "changed"]:
        answer = self.driver.ask({"op": "read", "dir": str(self.folder), "bot": bot, "digest": digest})
        # Node's store in "app" mode never sets a file aside, so it never logs one either.
        assert answer["logs"] == [], answer["logs"]
        read = node_read(cast(dict[str, object], answer["answer"]))
        self.asked["read-" + (read if isinstance(read, str) else "files")] += 1
        return read


# ---- The folders ----


def _kb(folder: Path) -> Path:
    return folder / "knowledge-base"


def listing(folder: Path) -> list[tuple[object, ...]]:
    """`knowledge-base/` itself (its mode, or that it is not there) and every entry in it, recursed: name (a copy set
    aside now masked), type, mode and bytes, and a copy's modification time; and the folder a link may lead out to."""
    rows: list[tuple[object, ...]] = []
    try:
        rows.append((b"<knowledge-base>", "dir", oct(os.lstat(_kb(folder)).st_mode)))
    except FileNotFoundError:
        rows.append((b"<knowledge-base>", "absent"))

    def walk(path: bytes, prefix: bytes) -> None:
        try:
            names = sorted(os.listdir(path))
        except FileNotFoundError:
            return
        for name in names:
            full = os.path.join(path, name)
            info = os.lstat(full)
            shown = prefix + name
            found = _NEW_COPY.match(shown)
            masked = found[1] + b".damaged-<now>.json" if found and int(found[2]) > 1_750_000_000_000 else shown
            if stat.S_ISDIR(info.st_mode):
                rows.append((masked, "dir", oct(info.st_mode)))
                walk(full, shown + b"/")
            elif stat.S_ISLNK(info.st_mode):
                rows.append((masked, "link", oct(info.st_mode), os.readlink(full)))
            else:
                try:
                    with open(full, "rb") as handle:
                        content = handle.read()
                except PermissionError:
                    content = b"<unreadable>"
                when = info.st_mtime_ns if b".damaged-" in name else None
                rows.append((masked, "file", oct(info.st_mode), content, when))

    walk(os.fsencode(_kb(folder)), b"")
    walk(os.fsencode(folder / "elsewhere"), b"<elsewhere>/")
    return sorted(rows, key=repr)


def _write(path: Path, content: bytes, mtime_ns: int | None = None) -> None:
    path.write_bytes(content)
    if mtime_ns is not None:
        os.utime(path, ns=(mtime_ns, mtime_ns))


def _neighbour(bot: str) -> str:
    return f"{bot}-1"


def set_up(folder: Path, sequence: Steps) -> None:
    kb = _kb(folder)
    if sequence.fresh:
        # No knowledge-base/ yet: the first write makes it (and a PDF's folder), at 0700 as Node's mkdirSync does.
        folder.mkdir(parents=True)
        return
    kb.mkdir(parents=True)
    case = sequence.case
    if case is not None:
        path = kb / f"{case.bot}.json"
        if case.content is None:
            path.mkdir()
        elif not case.missing:
            _write(path, case.content, FILE_MTIME_NS)
        for name, content, mtime in case.damaged:
            _write(kb / name, content, mtime)
    for name, content, mtime in sequence.damaged:
        _write(kb / name, content, mtime)
    if sequence.neighbour:
        other = _neighbour(sequence.bot)
        revision = hashlib.sha256(PDF_BYTES[0]).hexdigest()
        document = {
            "id": "c" * 64,
            "name": "Theirs.pdf",
            "passages": ["their page"],
            "pages": [1],
            "revision": revision,
        }
        _write(kb / f"{other}.json", json.dumps({"version": 1, "documents": [document]}).encode())
        (kb / f"{other}.pdfs").mkdir(mode=0o700)
        _write(kb / f"{other}.pdfs" / f"{revision}.pdf", PDF_BYTES[0])
        _write(kb / f"{other}.damaged-{1_600_000_000_000:015d}-00000001.json", b"{ theirs", DAMAGE_MTIME_NS)


def unlock(folder: Path) -> None:
    """Owner rights back on everything, so the folder can be read, compared and removed."""
    for root, dirs, files in os.walk(folder):
        os.chmod(root, 0o700)
        for name in dirs:
            path = os.path.join(root, name)
            if not os.path.islink(path):
                os.chmod(path, 0o700)
        for name in files:
            path = os.path.join(root, name)
            if not os.path.islink(path):
                os.chmod(path, 0o600)


def damage(folder: Path, bot: str, change: dict[str, Any]) -> None:
    """The same change to either folder (which are the same before it)."""
    kb = _kb(folder)
    path, pdfs = kb / f"{bot}.json", kb / f"{bot}.pdfs"
    kind = change["kind"]
    if not kb.is_dir():
        kb.mkdir(mode=0o700)
    mode = stat.S_IMODE(kb.stat().st_mode)
    os.chmod(kb, 0o700)
    try:
        if "content" in change:
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path)
            path.unlink(missing_ok=True)
            _write(path, cast(bytes, change["content"]), DAMAGE_MTIME_NS)
        elif kind == "folder":
            if path.is_file():
                path.unlink()
            path.mkdir(exist_ok=True)
        elif kind == "mode-0":
            if not path.exists():
                _write(path, b'{"version":1,"documents":[]}', DAMAGE_MTIME_NS)
            if path.is_file():
                os.chmod(path, 0)
        elif kind == "pdf-junk":
            if pdfs.exists() and not pdfs.is_dir():
                return
            pdfs.mkdir(mode=0o700, exist_ok=True)
            entry = change["entry"]
            if change.get("revision"):
                entry = hashlib.sha256(PDF_BYTES[0]).hexdigest() + ".pdf"
            if entry.endswith("/"):
                (pdfs / entry).mkdir(exist_ok=True)
                _write(pdfs / entry / "inside.pdf", b"inside")
            else:
                _write(pdfs / entry, PDF_BYTES[0] if entry.endswith(".pdf") else b"junk")
        elif kind == "pdfs-file":
            if pdfs.is_symlink():
                pdfs.unlink()
            elif pdfs.is_dir():
                unlock(pdfs)
                shutil.rmtree(pdfs)
            _write(pdfs, b"not a folder")
        elif kind == "pdfs-link":
            # A link where the PDF folder should be, to a folder outside knowledge-base/: removed, never followed.
            elsewhere = folder / "elsewhere"
            elsewhere.mkdir(mode=0o700, exist_ok=True)
            _write(elsewhere / "theirs.pdf", PDF_BYTES[1])
            if pdfs.is_symlink() or pdfs.is_file():
                pdfs.unlink()
            elif pdfs.is_dir():
                unlock(pdfs)
                shutil.rmtree(pdfs)
            os.symlink("../elsewhere", pdfs)
        elif kind == "old-copy":
            _write(kb / cast(str, change["name"]), b"{ torn", DAMAGE_MTIME_NS)
        elif kind == "repair":
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path)
            elif path.is_file():
                os.chmod(path, 0o600)
            if pdfs.is_file() or pdfs.is_symlink():
                pdfs.unlink()
            mode = 0o700
        elif kind == "unlock":
            mode = 0o700
        elif kind == "lock":
            mode = 0o500
    finally:
        os.chmod(kb, mode)


# ---- One step in each runtime ----


def _documents(folder: Path, bot: str) -> list[dict[str, object]]:
    """The agent's files as the folder holds them now (none when it does not parse here), to name a step's target."""
    try:
        data = (_kb(folder) / f"{bot}.json").read_bytes()
        return parse_store_text(utf8_decode(data, strip_bom=False)).documents
    except Exception:
        return []


def _variant(name: str, how: str) -> str:
    if how == "spaced":
        return f"  {name}{IDEO_SPACE}"
    if how == "upper":
        return "".join(char.upper() if "a" <= char <= "z" else char for char in name)
    if how == "full":
        return "".join(chr(ord(char) - 0x41 + 0xFF21) if "A" <= char <= "Z" else char for char in name)
    if how == "ext":
        return name.rsplit(".", 1)[0] + (".md" if not name.endswith(".md") else ".txt")
    return name


def resolve(value: object, documents: list[dict[str, object]]) -> object:
    """A step's request with its positional parts (a file, its passages, its name) named from the folder now."""
    if isinstance(value, dict):
        fields = cast(dict[str, object], value)
        if set(fields) == {"pick"}:
            return documents[cast(int, fields["pick"]) % len(documents)]["id"] if documents else MISSING_ID
        if set(fields) == {"likePassages"}:
            picked = documents[cast(int, fields["likePassages"]) % len(documents)] if documents else None
            return list(cast(list[str], picked["passages"])) if picked else ["a passage of its own"]
        if set(fields) == {"likeText"}:
            picked = documents[cast(int, fields["likeText"]) % len(documents)] if documents else None
            return (
                cast(str, picked["text"]) if picked and isinstance(picked.get("text"), str) else "Some text of its own."
            )
        if set(fields) == {"likeName", "variant"}:
            picked = documents[cast(int, fields["likeName"]) % len(documents)] if documents else None
            return _variant(cast(str, picked["name"]) if picked else "file.txt", cast(str, fields["variant"]))
        return {key: resolve(item, documents) for key, item in fields.items()}
    if isinstance(value, list):
        return [resolve(item, documents) for item in cast(list[object], value)]
    return value


def request_for(action: dict[str, Any], documents: list[dict[str, object]]) -> dict[str, Any]:
    resolved = cast(dict[str, Any], resolve(action, documents))
    if resolved["kind"] in ("addPdf", "addDocument"):
        resolved["bytes"] = base64.b64encode(PDF_BYTES[cast(int, action["bytes"])]).decode("ascii")
        if resolved.get("pages") is None:
            resolved["pages"] = list(range(1, len(resolved["passages"]) + 1))
    # What JSON carries to Node is what the Python writer is given too.
    return cast(dict[str, Any], json.loads(json.dumps(resolved)))


def python_apply(writer: KnowledgeWriter, bot: str, action: dict[str, Any]) -> object:
    """kb_write_driver.ts `act`, with the Python writer and the Python port of each schema."""
    kind = action["kind"]
    try:
        if kind == "add":
            upload = parse_upload(action["body"])
            if upload is None:
                return {"invalid": True}
            result = writer.add(bot, upload)
            return (
                {"result": result, "documentId": writer.same_name(bot, upload.name)}
                if result == "same-name"
                else {"result": result}
            )
        if kind == "addPdf":
            name = parse_pdf_name(action["name"])
            if name is None or ("replaces" in action and not is_knowledge_id(action["replaces"])):
                return {"invalid": True}
            data = base64.b64decode(action["bytes"])
            result = writer.add_pdf(bot, name, data, action["passages"], action["pages"], action.get("replaces"))
            return (
                {"result": result, "documentId": writer.same_name(bot, name)}
                if result == "same-name"
                else {"result": result}
            )
        if kind == "addDocument":
            name = parse_document_name(action["name"])
            if (
                name is None
                or document_kind(name) != action["docKind"]
                or ("replaces" in action and not is_knowledge_id(action["replaces"]))
            ):
                return {"invalid": True}
            data = base64.b64decode(action["bytes"])
            result = writer.add_document(
                bot, name, action["docKind"], data, action["passages"], action["pages"], action.get("labels"),
                action.get("replaces"),
            )  # fmt: skip
            return (
                {"result": result, "documentId": writer.same_name(bot, name)}
                if result == "same-name"
                else {"result": result}
            )
        if kind == "edit":
            change = parse_edit(action["body"])
            if change is None:
                return {"invalid": True}
            edited = writer.edit(bot, action["id"], change)
            return {"result": "edited", "id": edited.id} if isinstance(edited, Edited) else {"result": edited}
        if kind == "remove":
            return {"result": writer.remove(bot, action["id"])}
        if kind == "enabled":
            on = parse_enabled(action["body"])
            if on is None:
                return {"invalid": True}
            writer.set_enabled(bot, on)
            return {"result": None}
        if kind == "clearDamaged":
            return {"result": writer.clear_damaged(bot)}
        if kind == "deleteForBot":
            writer.delete_for_bot(bot)
            return {"result": None}
        if kind == "sameName":
            return {"result": writer.same_name(bot, action["name"])}
        if kind == "list":
            return {"result": writer.read(bot).documents}
    except StoreNewer:
        return {"error": "newer"}
    except StoreUnavailable as error:
        return {"error": "unavailable", "message": error.message, "code": error.code}
    except FsError as error:
        return {"error": "thrown", "code": error.code}
    except InvalidBotId:
        return {"error": "thrown", "code": None}
    raise AssertionError(f"no action {kind}")


def own_key(name: str) -> str:
    """nameKey on Python's own Unicode tables: what the writer must never decide by."""
    folded = unicodedata.normalize("NFKC", name)
    return "".join(char for char in folded if unicodedata.category(char) != "Cf").lower()


@dataclass
class Tally:
    sequences: int = 0
    steps: int = 0
    outcomes: Counter[str] = field(default_factory=Counter[str])


def run(
    driver: Driver, root: Path, sequence: Steps, tally: Tally, *, fsync: Callable[[int], None] = full_fsync
) -> list[str]:
    node_dir, python_dir = root / "node" / sequence.label, root / "python" / sequence.label
    for folder in (node_dir, python_dir):
        set_up(folder, sequence)
    flushed: list[int] = []

    def counted(fd: int) -> None:
        flushed.append(fd)
        fsync(fd)

    logged: list[str] = []
    asked = DriverNode(driver, python_dir)
    writer = KnowledgeWriter(python_dir, asked, log=logged.append, fsync=counted)
    wrong: list[str] = []
    try:
        for index, step in enumerate(sequence.steps):
            where = f"{sequence.label} step {index}"
            if step.damage is not None:
                for folder in (node_dir, python_dir):
                    damage(folder, sequence.bot, step.damage)
                tally.outcomes[f"damage:{step.damage['kind']}"] += 1
                # Copies set aside later are named for distinct milliseconds in each runtime.
                time.sleep(0.002)
                continue
            action = request_for(cast(dict[str, Any], step.action), _documents(node_dir, sequence.bot))
            node = driver.ask({"op": "apply", "dir": str(node_dir), "bot": sequence.bot, "action": action})
            # The driver starts a store for each action, which removes the temp files a crash left: the app does that
            # as it takes the writer's lease.
            sweep_temps(python_dir / "knowledge-base", lambda _: None)
            flushed.clear()
            logged.clear()
            python = python_apply(writer, sequence.bot, action)
            node_answer, python_answer = js_json_dumps(node["answer"]) or "", js_json_dumps(python) or ""
            tally.steps += 1
            answer = cast(dict[str, object], node["answer"])
            outcome = (
                answer.get("result")
                if isinstance(answer.get("result"), str)
                else answer.get("error", "invalid" if "invalid" in answer else "ok")
            )
            if action["kind"] == "sameName" and "error" not in answer:
                outcome = "found" if answer.get("result") else "none"
            tally.outcomes[f"{action['kind']}:{outcome}"] += 1
            try:
                written = (node_dir / "knowledge-base" / f"{sequence.bot}.json").read_bytes()
            except OSError:
                written = b""
            if written.startswith(b'{"version":2,'):
                tally.outcomes["version 2 written"] += 1
            if step.note is not None:
                tally.outcomes[f"{step.note}:{action['kind']}:{outcome}"] += 1
            tally.outcomes["logged"] += len(node["logs"])
            tally.outcomes["flushed"] += node["fsyncs"]
            tally.outcomes["set aside"] += sum("was unreadable" in line for line in node["logs"])
            if sequence.fresh and index == 0 and outcome == "added":
                tally.outcomes[f"knowledge-base/ made by {action['kind']}"] += 1
            tally.outcomes["PDF folder warned"] += sum("original" in line for line in node["logs"])
            if action["kind"] == "add" and outcome == "same-name":
                # Node's nameKey found the same name where Python's own tables (NFKC, Cf, lower) find none.
                name = js_trim(cast(str, cast(dict[str, object], action["body"])["name"]))
                if own_key(name) not in {
                    own_key(cast(str, document["name"])) for document in _documents(node_dir, sequence.bot)
                }:
                    tally.outcomes["same name only on Node's tables"] += 1
            if node_answer != python_answer:
                wrong.append(f"{where} {action['kind']}: node {node_answer[:300]} python {python_answer[:300]}")
            if node["logs"] != logged:
                wrong.append(f"{where} {action['kind']}: logs node {node['logs']} python {logged}")
            if node["fsyncs"] != len(flushed):
                wrong.append(f"{where} {action['kind']}: flushed node {node['fsyncs']} python {len(flushed)}")
            left, right = listing(node_dir), listing(python_dir)
            if left != right:
                only_node = [row[:3] for row in left if row not in right][:4]
                only_python = [row[:3] for row in right if row not in left][:4]
                wrong.append(f"{where} {action['kind']}: folders differ: node {only_node} python {only_python}")
            if wrong:
                break
        tally.outcomes.update({f"asked:{key}": value for key, value in asked.asked.items()})
        tally.sequences += 1
    finally:
        for folder in (node_dir, python_dir):
            unlock(folder)
            shutil.rmtree(folder, ignore_errors=True)
    return wrong


@pytest.fixture(scope="module")
def outcome(driver: Driver) -> tuple[Tally, list[str]]:
    tally = Tally()
    wrong: list[str] = []
    with tempfile.TemporaryDirectory(prefix="omb-kbw-", dir="/tmp") as name:
        for sequence in sequences():
            wrong += run(driver, Path(name), sequence, tally)
            if len(wrong) > 20:
                break
    return tally, wrong


def test_the_python_writer_leaves_the_folder_node_leaves_after_every_step(outcome: tuple[Tally, list[str]]) -> None:
    tally, wrong = outcome
    assert not wrong, f"{len(wrong)} steps differ:\n" + "\n".join(wrong[:12])
    assert tally.sequences >= 3_000, tally.sequences


def test_a_file_replaced_by_itself_leaves_the_folder_node_leaves(driver: Driver) -> None:
    tally = Tally()
    wrong: list[str] = []
    with tempfile.TemporaryDirectory(prefix="omb-kbw-", dir="/tmp") as name:
        for sequence in replaced_by_itself():
            wrong += run(driver, Path(name), sequence, tally)
    assert not wrong, f"{len(wrong)} steps differ:\n" + "\n".join(wrong[:12])
    reached = {
        "add": ["unchanged", "added"],
        "addPdf": ["unchanged", "added", "unavailable"],
    }
    missing = [f"{kind}:{result}" for kind, results in reached.items() for result in results
               if not tally.outcomes[f"itself:{kind}:{result}"]]  # fmt: skip
    assert not missing, (missing, sorted(tally.outcomes.items()))
    assert tally.outcomes["add:full"] and tally.outcomes["addPdf:full"], tally.outcomes


def test_copies_set_aside_are_kept_and_removed_in_javascripts_order(driver: Driver) -> None:
    tally = Tally()
    wrong: list[str] = []
    with tempfile.TemporaryDirectory(prefix="omb-kbw-", dir="/tmp") as name:
        for sequence in copies_in_utf16_order():
            wrong += run(driver, Path(name), sequence, tally)
    assert not wrong, f"{len(wrong)} steps differ:\n" + "\n".join(wrong[:12])
    assert tally.outcomes["set aside"] == 3 and tally.outcomes["clearDamaged:ok"] == 1, tally.outcomes


def test_the_sequences_reach_every_outcome(outcome: tuple[Tally, list[str]]) -> None:
    tally, _ = outcome
    seen = tally.outcomes
    stored = [
        "added",
        "unchanged",
        "replace-missing",
        "same-name",
        "same-content",
        "unsearchable",
        "full",
        "invalid",
        "newer",
        "unavailable",
    ]
    expected = {
        "add": stored,
        "addPdf": stored,
        "addDocument": stored,
        "edit": ["edited", "missing", "unchanged", "same-name", "same-content", "unsearchable", "other-type", "not-text", "invalid", "newer", "unavailable"],
        "remove": ["ok", "newer", "unavailable"],
        "enabled": ["ok", "invalid", "newer", "unavailable"],
        "list": ["ok", "newer", "unavailable"],
        "sameName": ["found", "none", "newer", "unavailable"],
        "deleteForBot": ["ok", "thrown"],
        "clearDamaged": ["ok", "thrown"],
    }  # fmt: skip
    missing = [
        f"{kind}:{result}" for kind, results in expected.items() for result in results if not seen[f"{kind}:{result}"]
    ]
    assert not missing, (missing, sorted(seen.items()))
    assert seen["set aside"] >= 500, seen["set aside"]
    assert seen["PDF folder warned"] >= 50, seen["PDF folder warned"]
    # Files nested past Python's JSON reader, which Node's read gave the files of; files Node said do not parse.
    assert seen["asked:read-files"] >= 50 and seen["asked:read-damaged"] >= 500, seen
    assert seen["same name only on Node's tables"] >= 5, seen
    # The first write made knowledge-base/ (and a PDF its own folder), at Node's modes; a link for the PDF folder.
    assert seen["version 2 written"] >= 50, seen
    assert seen["knowledge-base/ made by addPdf"] >= 20 and seen["knowledge-base/ made by add"] >= 10, seen
    assert seen["damage:pdfs-link"] >= 50, seen
    assert seen["flushed"] >= 3_000, seen
    assert tally.steps >= 10_000, tally.steps
