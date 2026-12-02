"""What the Knowledge Base write contracts share: the server in each mode, the folder as both runtimes must leave it,
and one write sequence that reaches every refusal and store outcome of the TypeScript routes.

The modes: TypeScript (no app), `knowledge-read` alone, `knowledge-write` alone (refused at start: nothing moves),
and the app as the writer (`knowledge-read,knowledge-write`). Synthetic data only: the texts are invented ward notes.
"""

from __future__ import annotations

import hashlib
import json
import os
import random
import re
import stat
import sys
import time
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast

import httpx

from .launcher import TsServer
from .normalize import Normalizer
from .test_knowledge_contract import CHAT_MODEL, FIXED_MTIME, Stubs, _record, _settle, _write_store
from .test_records_contract import APP_DIR
from .test_shadow_contract import _pdf_of

WRITER = "knowledge-read,knowledge-write"
# One sample of each kind the TypeScript engine reads (be/ai/server/knowledge-base/engines/fixtures).
DOCUMENT_FIXTURES = Path(__file__).resolve().parents[3] / "ai" / "server" / "knowledge-base" / "engines" / "fixtures"
KB_WRITE = re.compile(r"^/api/bots/[^/]{1,128}/knowledge(?:/(?:enabled|damaged|[a-f0-9]{64}))?$")
_COPY = re.compile(r"\.damaged-\d{15}-[0-9a-f]{8}\.json$")
_TMP = re.compile(r"\.\d+\.[0-9a-f-]{36}\.tmp$")


def mode_env(stubs: Stubs, routes: str | None, *, pause: bool = False, vectors: bool = False) -> dict[str, str]:
    """The server's settings for a mode: `routes` None runs no app at all; `vectors` turns on OMB_PYTHON_VECTORS."""
    env = {"OMB_MILVUS_URL": stubs.milvus.url, **({"OMB_PYTHON_VECTORS": "1"} if vectors else {})}
    if routes is not None:
        env |= {
            "OMB_PYTHON_APP": "1",
            "OMB_PYTHON_ROUTES": routes,
            "OMB_PYTHON_BIN": sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }
    if pause:
        env["OMB_TEST_KB_WRITE_PAUSE"] = "1"
    return env


def wait_for_writer(server: TsServer, seconds: float = 30) -> int:
    """The app's pid once it answers, launched as the writer."""
    deadline = time.monotonic() + seconds
    with server.client() as client:
        while time.monotonic() < deadline:
            answer = client.get("/api/python/health")
            if answer.status_code == 200:
                return cast(int, answer.json()["pid"])
            time.sleep(0.1)
    raise AssertionError(f"the Python app did not start:\n{server.log_tail()}")


def tree(data_dir: Path, normalizer: Normalizer, prefix: str = "") -> dict[str, object]:
    """Every entry under knowledge-base/ (links not followed) whose name starts with `prefix`: its type, mode and
    bytes, damaged copies by their order (their names hold the time they were set aside), temp files flagged."""
    root = data_dir / "knowledge-base"
    if not root.exists():
        return {}
    out: dict[str, object] = {}
    counts: dict[str, int] = {}
    for path in sorted(root.rglob("*"), key=lambda found: found.as_posix()):
        if not path.relative_to(root).parts[0].startswith(prefix):
            continue
        info = path.lstat()
        name = normalizer.text(path.relative_to(root).as_posix())
        if _TMP.search(name):
            name = _TMP.sub(".<tmp>", name)
        elif _COPY.search(name):
            owner = _COPY.sub("", name)
            counts[owner] = counts.get(owner, 0) + 1
            name = f"{owner}.damaged-#{counts[owner]}.json"
        entry: dict[str, object] = {"mode": oct(stat.S_IMODE(info.st_mode))}
        if stat.S_ISLNK(info.st_mode):
            entry["type"] = "link"
        elif stat.S_ISDIR(info.st_mode):
            entry["type"] = "dir"
        else:
            data = path.read_bytes()
            entry |= {"type": "file", "size": len(data), "sha256": hashlib.sha256(data).hexdigest()[:16]}
            if path.suffix == ".json" and len(data) < 4096:
                entry["text"] = data.decode("utf-8", "replace")
        out[name] = entry
    return out


def records(data_dir: Path, normalizer: Normalizer) -> dict[str, object]:
    """The audit and usage rows the server keeps (the decision log, admin activity, the outbound audit, the usage
    ledger): a Knowledge Base write adds none in either runtime."""
    out: dict[str, object] = {}
    for path in sorted(data_dir.rglob("*")):
        relative = path.relative_to(data_dir).as_posix()
        if not path.is_file() or not re.search(r"(decision|admin-activity|ai-outbound|usage)", relative):
            continue
        if relative.startswith(("knowledge-base/", "python-app/", "tmp/")):
            continue
        lines = path.read_text("utf-8", "replace").splitlines()
        out[relative] = [normalizer.value(_row(line)) for line in lines]
    return out


def _row(line: str) -> object:
    try:
        row = json.loads(line)
    except ValueError:
        return line
    if isinstance(row, dict):
        for key in ("at", "ts", "time", "startedAt", "endedAt", "prev", "hash", "seq", "id"):
            cast(dict[str, object], row).pop(key, None)
    return row


@dataclass
class Step:
    name: str
    record: dict[str, object]
    tree: dict[str, object]
    latest_at: list[object] = field(default_factory=list[object])
    ms: float = 0.0


def _latest(record: dict[str, object]) -> list[object]:
    """The damaged copies' times a view shows, which the normalizer would mask."""
    try:
        body = json.loads(str(record.get("body", "")))
    except ValueError:
        return []
    return [body["damaged"].get("latestAt")] if isinstance(body, dict) and isinstance(body.get("damaged"), dict) else []


def _id(name: str, text: str) -> str:
    return hashlib.sha256(
        name.encode("utf-8", "surrogatepass") + b"\0" + text.encode("utf-8", "surrogatepass")
    ).hexdigest()


NOTE_V1 = ("Leave policy v1.txt", "Vacation requests need three days of notice.")
NOTE_V2 = ("Leave policy v2.txt", "Vacation requests need five days of notice.")
FEES = ("Fees 2025.md", "A consultation costs 150 SAR. A follow-up costs 80 SAR.")
TABLE = ("Rota.csv", "day,nurse\nMonday,Hana\nTuesday,Omar\nWednesday,Lina\n")
PDF_PAGES = ["Clinic handbook\nFasting rules apply before surgery.", "Clinic handbook\nVisitors sign in at reception."]
PDF_NEXT = ["Clinic handbook 2026\nFasting rules apply before surgery.", "Visitors sign in at the front desk."]
GUIDE = "Patients fast for eight hours before surgery. Dressings are changed every morning."


def write_sequence(server: TsServer, stubs: Stubs) -> tuple[list[Step], dict[str, str]]:
    """Every write route through its refusals and outcomes, in TypeScript's order, the folder after each step."""
    normalizer = Normalizer(str(server.data_dir))
    steps: list[Step] = []
    with httpx.Client(base_url=server.url, timeout=60) as client:

        def call(name: str, method: str, path: str, *, settle: bool = False, **kwargs: Any) -> httpx.Response:
            if "json" in kwargs:
                # Escaped as JSON.stringify sends a lone surrogate (httpx would refuse to encode one).
                kwargs["content"] = json.dumps(kwargs.pop("json")).encode("ascii")
                kwargs["headers"] = {"content-type": "application/json", **kwargs.get("headers", {})}
            started = time.perf_counter()
            response = client.request(method, path, **kwargs)
            ms = (time.perf_counter() - started) * 1000
            if settle:
                _settle(stubs)
            record = _record(response)
            steps.append(
                Step(
                    name,
                    cast(dict[str, object], normalizer.value(record)),
                    tree(server.data_dir, normalizer),
                    _latest(record),
                    ms,
                )
            )
            return response

        def bot(name: str, instance: str, model: str = CHAT_MODEL) -> str:
            created = client.post(
                "/api/bots", json={"name": name, "modelSelection": {"instanceId": instance, "model": model}}
            )
            assert created.status_code == 201, created.text
            made = cast(str, created.json()["bot"]["id"])
            # Numbered in the order they were made, whatever their random ids sort as.
            normalizer.text(made)
            return made

        atlas = bot("Atlas", "ollama-ready")
        lyra = bot("Lyra", "claude", "claude-sonnet-5")
        orion = bot("Orion", "claude", "claude-sonnet-5")
        vega = bot("Vega", "claude", "claude-sonnet-5")
        gone = bot("Gone", "claude", "claude-sonnet-5")
        assert client.delete(f"/api/bots/{gone}").status_code == 200
        origin = {"origin": server.url}
        code = client.post("/api/auth/pairing", json={"scopes": ["client"]}, headers=origin).json()["code"]
        token = client.post("/api/auth/pair", json={"code": code}, headers={**origin, "user-agent": "kb-write"}).json()
        guest = {"authorization": f"Bearer {token['token']}", **origin}

        def kb(bot_id: str, rest: str = "") -> str:
            return f"/api/bots/{bot_id}/knowledge{rest}"

        def upload(name: str, text: str, **more: object) -> dict[str, object]:
            return {"name": name, "text": text, **more}

        # Uploads: added (vectors prepared), unchanged, a second edition, a CSV, then each refusal in the store's order.
        call("atlas upload v1", "POST", kb(atlas), json=upload(*NOTE_V1), settle=True)
        call("atlas upload v1 again", "POST", kb(atlas), json=upload(*NOTE_V1), settle=True)
        call("atlas upload v2", "POST", kb(atlas), json=upload(*NOTE_V2), settle=True)
        call("lyra upload fees", "POST", kb(lyra), json=upload(*FEES))
        call("lyra upload table", "POST", kb(lyra), json=upload(*TABLE))
        call("lyra upload v1", "POST", kb(lyra), json=upload(*NOTE_V1))
        call("lyra same name by case", "POST", kb(lyra), json=upload("LEAVE POLICY V1.TXT", "Another text entirely."))
        call("lyra files.txt", "POST", kb(lyra), json=upload("files.txt", "Plain text about files."))
        call("lyra same name by NFKC", "POST", kb(lyra), json=upload("\ufb01les.txt", "Ligature text."))
        call("lyra same name by a soft hyphen", "POST", kb(lyra), json=upload("fi\u00adles.txt", "Soft hyphen text."))
        call("lyra same name by the Kelvin sign", "POST", kb(lyra), json=upload("\u212aelvin.txt", "Kelvin text."))
        call("lyra kelvin.txt", "POST", kb(lyra), json=upload("kelvin.txt", "Lower case kelvin."))
        call("lyra same content", "POST", kb(lyra), json=upload("Copy of fees.md", FEES[1]))
        call(
            "lyra same content by spaces",
            "POST",
            kb(lyra),
            json=upload("Spaced fees.md", "  " + FEES[1].replace(" ", "  ")),
        )
        call("lyra unsearchable", "POST", kb(lyra), json=upload("Dots.txt", "... !!! ???"))
        call(
            "lyra replace v1",
            "POST",
            kb(lyra),
            json=upload(NOTE_V1[0], "Vacation requests need four days of notice.", replaces=_id(*NOTE_V1)),
        )
        call("lyra replace missing", "POST", kb(lyra), json=upload("Gone.txt", "Gone text.", replaces="e" * 64))
        call("lyra replace itself", "POST", kb(lyra), json=upload(*FEES, replaces=_id(*FEES)))
        call("lyra upload trimmed name", "POST", kb(lyra), json=upload("  Notes.md  ", "Morning notes for the ward."))
        call(
            "lyra upload a lone surrogate",
            "POST",
            kb(lyra),
            json=upload("Lone \ud800.txt", "Text with a lone \udc00 surrogate."),
        )
        call("lyra upload ..txt", "POST", kb(lyra), json=upload("..txt", "A name that is all extension."))
        call("lyra upload .TXT", "POST", kb(lyra), json=upload("UPPER.TXT", "Upper case extension."))
        for name, body in [
            ("no extension", upload("Notes", "x")), ("a slash", upload("a/b.txt", "x")), ("an empty text", upload("e.txt", "")),
            ("an unknown key", upload("k.txt", "x", extra=1)), ("replaces null", upload("n.txt", "x", replaces=None)),
            ("181 code points", upload("a" * 177 + ".txt", "x")), ("a NUL", upload("z.txt", "a\0b")), ("not an object", [1]),
            ("128 KiB and a byte", upload("big.txt", "\u20ac" * 43691)), ("a bidi mark", upload("\u202ebad.txt", "x")),
        ]:  # fmt: skip
            call(f"lyra upload refused: {name}", "POST", kb(lyra), json=body)
        call(
            "lyra upload 180 code points with an astral edge",
            "POST",
            kb(lyra),
            json=upload("\U0001f600" * 176 + ".txt", "Astral name."),
        )
        call("lyra upload exactly 128 KiB", "POST", kb(lyra), json=upload("Exact.txt", "\u20ac" * 43690 + "ab"))
        call(
            "lyra upload invalid JSON",
            "POST",
            kb(lyra),
            content=b"{ torn",
            headers={"content-type": "application/json"},
        )
        call(
            "lyra upload too large",
            "POST",
            kb(lyra),
            content=b'{"x":"' + b"a" * 1_000_001 + b'"}',
            headers={"content-type": "application/json"},
        )
        call("guest upload", "POST", kb(lyra), json=upload("Guest.txt", "x"), headers=guest)
        call(
            "guest upload, invalid JSON",
            "POST",
            kb(lyra),
            content=b"{ torn",
            headers={**guest, "content-type": "application/json"},
        )
        call(
            "guest upload, too large",
            "POST",
            kb(lyra),
            content=b"a" * 1_000_001,
            headers={**guest, "content-type": "application/json"},
        )
        call("missing agent upload", "POST", kb("b-nobody"), json=upload("x.txt", "x"))
        call("deleted agent upload", "POST", kb(gone), json=upload("x.txt", "x"))
        # The agent deleted while a body arrives: refused after the body, as the route checks the right again then.
        for name, method, rest, first, last in (
            ("upload", "POST", "", b'{"name":"Slow.txt",', b'"text":"A body that arrives slowly."}'),
            ("switch", "PUT", "/enabled", b'{"enabled"', b":false}"),
        ):
            slow = bot(f"Slow {name}", "claude", "claude-sonnet-5")

            def body(first: bytes = first, last: bytes = last, slow: str = slow) -> Iterator[bytes]:
                yield first
                with httpx.Client(base_url=server.url, timeout=60) as other:
                    assert other.delete(f"/api/bots/{slow}").status_code == 200
                yield last

            call(
                f"slow {name}, the agent deleted meanwhile",
                method,
                kb(slow, rest),
                content=body(),
                headers={"content-type": "application/json"},
            )
        # Up to 32 files, then full; a replace frees a slot.
        for index in range(31):
            filled = client.post(kb(vega), json=upload(f"Ward {index:02d}.txt", f"Ward {index} has {index + 3} beds."))
            assert filled.status_code == 200, filled.text
        call("vega the 32nd file", "POST", kb(vega), json=upload("Ward 31.txt", "Ward thirty-one has beds."))
        call("vega full", "POST", kb(vega), json=upload("Ward 32.txt", "Ward thirty-two has beds."))
        call("vega full, unchanged", "POST", kb(vega), json=upload("Ward 00.txt", "Ward 0 has 3 beds."))
        call("vega full, same name first", "POST", kb(vega), json=upload("ward 00.txt", "Another."))
        call(
            "vega full, a replace frees a slot",
            "POST",
            kb(vega),
            json=upload("Ward 32.txt", "Ward thirty-two.", replaces=_id("Ward 00.txt", "Ward 0 has 3 beds.")),
        )

        # Edits.
        v1 = _id(NOTE_V1[0], "Vacation requests need four days of notice.")
        call("lyra rename", "PATCH", kb(lyra, f"/{v1}"), json={"name": "Leave policy final.txt"})
        final = _id("Leave policy final.txt", "Vacation requests need four days of notice.")
        call(
            "lyra edit text",
            "PATCH",
            kb(lyra, f"/{final}"),
            json={"text": "Vacation requests need six days of notice."},
        )
        edited = _id("Leave policy final.txt", "Vacation requests need six days of notice.")
        call(
            "lyra rename and edit",
            "PATCH",
            kb(lyra, f"/{edited}"),
            json={"name": "Leave.txt", "text": "Notice is six days."},
        )
        leave = _id("Leave.txt", "Notice is six days.")
        call("lyra unchanged", "PATCH", kb(lyra, f"/{leave}"), json={"name": "Leave.txt"})
        call("lyra same text and name", "PATCH", kb(lyra, f"/{leave}"), json={"text": "Notice is six days."})
        call("lyra edit missing", "PATCH", kb(lyra, "/" + "e" * 64), json={"name": "x.txt"})
        call("lyra edit same name", "PATCH", kb(lyra, f"/{leave}"), json={"name": "FILES.txt"})
        call("lyra edit other type", "PATCH", kb(lyra, f"/{leave}"), json={"name": "Leave.md"})
        call("lyra edit unsearchable", "PATCH", kb(lyra, f"/{leave}"), json={"text": "!!!"})
        call("lyra edit same content", "PATCH", kb(lyra, f"/{leave}"), json={"text": FEES[1]})
        for name, body in [
            ("empty", {}),
            ("a number", {"name": 1}),
            ("an unknown key", {"name": "a.txt", "x": 1}),
            ("text null", {"text": None}),
        ]:
            call(f"lyra edit refused: {name}", "PATCH", kb(lyra, f"/{leave}"), json=body)
        call(
            "lyra edit invalid JSON",
            "PATCH",
            kb(lyra, f"/{leave}"),
            content=b"[",
            headers={"content-type": "application/json"},
        )
        call("guest edit", "PATCH", kb(lyra, f"/{leave}"), json={"name": "g.txt"}, headers=guest)
        call(
            "atlas edit, vectors prepared",
            "PATCH",
            kb(atlas, f"/{_id(*NOTE_V2)}"),
            json={"text": "Vacation requests need seven days of notice."},
            settle=True,
        )
        # A file kept as passages only, written in place: renamed, never edited as text.
        legacy = {
            "id": _id("Visitors.txt", "legacy"),
            "name": "Visitors.txt",
            "passages": ["Visitors sign the book."],
            "note": "kept",
        }
        _write_store(server, orion, json.dumps({"version": 1, "documents": [legacy], "extra": True}).encode())
        call(
            "orion rename a passages-only file",
            "PATCH",
            kb(orion, f"/{legacy['id']}"),
            json={"name": "Visitors 2026.txt"},
        )
        renamed = hashlib.sha256(b"renamed\0Visitors 2026.txt\0" + legacy["id"].encode()).hexdigest()
        call(
            "orion edit a passages-only file",
            "PATCH",
            kb(orion, f"/{renamed}"),
            json={"text": "Visitors sign the new book."},
        )
        call(
            "orion rename a passages-only file to its name",
            "PATCH",
            kb(orion, f"/{renamed}"),
            json={"name": "Visitors 2026.txt"},
        )

        # PDFs, through the writer RPC in the app's mode.
        pdf = _pdf_of(PDF_PAGES)
        pdf_headers = {"content-type": "application/pdf"}
        call(
            "atlas pdf",
            "POST",
            kb(atlas, "/pdf"),
            params={"name": "Handbook.pdf"},
            content=pdf,
            headers=pdf_headers,
            settle=True,
        )
        call(
            "atlas pdf again",
            "POST",
            kb(atlas, "/pdf"),
            params={"name": "Handbook.pdf"},
            content=pdf,
            headers=pdf_headers,
            settle=True,
        )
        call(
            "atlas pdf same name",
            "POST",
            kb(atlas, "/pdf"),
            params={"name": "HANDBOOK.pdf"},
            content=_pdf_of(PDF_NEXT),
            headers=pdf_headers,
        )
        handbook = json.loads((server.data_dir / "knowledge-base" / f"{atlas}.json").read_text())["documents"][-1]
        call(
            "atlas pdf replace",
            "POST",
            kb(atlas, "/pdf"),
            params={"name": "Handbook 2026.pdf", "replaces": handbook["id"]},
            content=_pdf_of(PDF_NEXT),
            headers=pdf_headers,
            settle=True,
        )
        call(
            "atlas pdf same content",
            "POST",
            kb(atlas, "/pdf"),
            params={"name": "Copy.pdf"},
            content=_pdf_of(PDF_NEXT),
            headers=pdf_headers,
        )
        call(
            "atlas pdf replace missing",
            "POST",
            kb(atlas, "/pdf"),
            params={"name": "X.pdf", "replaces": "e" * 64},
            content=pdf,
            headers=pdf_headers,
        )
        call("atlas pdf no name", "POST", kb(atlas, "/pdf"), content=pdf, headers=pdf_headers)
        call(
            "atlas pdf wrong type",
            "POST",
            kb(atlas, "/pdf"),
            params={"name": "H.pdf"},
            content=pdf,
            headers={"content-type": "text/plain"},
        )
        call(
            "atlas pdf not a pdf",
            "POST",
            kb(atlas, "/pdf"),
            params={"name": "H.pdf"},
            content=b"plain text",
            headers=pdf_headers,
        )
        call(
            "guest pdf",
            "POST",
            kb(atlas, "/pdf"),
            params={"name": "H.pdf"},
            content=pdf,
            headers={**guest, **pdf_headers},
        )
        current = json.loads((server.data_dir / "knowledge-base" / f"{atlas}.json").read_text())["documents"][-1]
        call(
            "atlas pdf rename",
            "PATCH",
            kb(atlas, f"/{current['id']}"),
            json={"name": "Handbook final.pdf"},
            settle=True,
        )
        pdf_renamed = hashlib.sha256(b"renamed\0Handbook final.pdf\0" + current["id"].encode()).hexdigest()
        call("atlas pdf edit as text", "PATCH", kb(atlas, f"/{pdf_renamed}"), json={"text": "x"})
        call("atlas pdf other type", "PATCH", kb(atlas, f"/{pdf_renamed}"), json={"name": "Handbook.txt"})

        # Documents of other kinds: their originals in `<bot>.originals/`, the store at version 2 while one is there.
        octet = {"content-type": "application/octet-stream"}
        for label, name in (("word", "word_mixed.docx"), ("sheet", "sheet_mixed.xlsx"), ("page", "page_mixed.html")):
            data = (DOCUMENT_FIXTURES / name).read_bytes()
            call(f"atlas {label}", "POST", kb(atlas, "/document"), params={"name": name}, content=data, headers=octet)
        sheet = (DOCUMENT_FIXTURES / "sheet_mixed.xlsx").read_bytes()
        call("atlas sheet again", "POST", kb(atlas, "/document"), params={"name": "sheet_mixed.xlsx"}, content=sheet,
             headers=octet)  # fmt: skip
        call("atlas sheet not a workbook", "POST", kb(atlas, "/document"), params={"name": "Rota.xlsx"}, content=pdf,
             headers=octet)  # fmt: skip
        documents = json.loads((server.data_dir / "knowledge-base" / f"{atlas}.json").read_text())["documents"]
        word = next((document for document in documents if document.get("kind") == "docx"), None)
        if word is not None:
            call("atlas word edit as text", "PATCH", kb(atlas, f"/{word['id']}"), json={"text": "x"})
            call("atlas word rename", "PATCH", kb(atlas, f"/{word['id']}"), json={"name": "Word final.docx"},
                 settle=True)  # fmt: skip
        for document in documents:
            if document.get("kind") in ("xlsx", "html"):
                call(f"atlas {document['kind']} delete", "DELETE", kb(atlas, f"/{document['id']}"), settle=True)

        # Deletes: the body is never read.
        call("lyra delete", "DELETE", kb(lyra, f"/{_id(*TABLE)}"))
        call("lyra delete again", "DELETE", kb(lyra, f"/{_id(*TABLE)}"))
        call(
            "lyra delete with an invalid body",
            "DELETE",
            kb(lyra, f"/{_id('files.txt', 'Plain text about files.')}"),
            content=b"{ torn",
            headers={"content-type": "application/json"},
        )
        call("atlas delete the pdf", "DELETE", kb(atlas, f"/{pdf_renamed}"))
        call("guest delete", "DELETE", kb(lyra, f"/{leave}"), headers=guest)
        call("missing agent delete", "DELETE", kb("b-nobody", f"/{leave}"))
        call("deleted agent delete damaged", "DELETE", kb(gone, "/damaged"))

        # The switch.
        call("lyra off", "PUT", kb(lyra, "/enabled"), json={"enabled": False})
        call("lyra off again", "PUT", kb(lyra, "/enabled"), json={"enabled": False})
        call("lyra upload while off", "POST", kb(lyra), json=upload("Off.txt", "Written while off."))
        call(
            "lyra upload while off, invalid body",
            "POST",
            kb(lyra),
            content=b"{ torn",
            headers={"content-type": "application/json"},
        )
        call("lyra edit while off", "PATCH", kb(lyra, f"/{leave}"), json={"name": "Leave off.txt"})
        call("lyra delete while off", "DELETE", kb(lyra, f"/{_id(*FEES)}"))
        call("lyra on", "PUT", kb(lyra, "/enabled"), json={"enabled": True})
        call("atlas off", "PUT", kb(atlas, "/enabled"), json={"enabled": False})
        call("atlas on, vectors prepared", "PUT", kb(atlas, "/enabled"), json={"enabled": True}, settle=True)
        for name, body in [
            ("a string", {"enabled": "yes"}),
            ("an unknown key", {"enabled": True, "x": 1}),
            ("nothing", {}),
        ]:
            call(f"lyra switch refused: {name}", "PUT", kb(lyra, "/enabled"), json=body)
        call("guest switch", "PUT", kb(lyra, "/enabled"), json={"enabled": False}, headers=guest)
        call(
            "guest switch, invalid JSON",
            "PUT",
            kb(lyra, "/enabled"),
            content=b"{",
            headers={**guest, "content-type": "application/json"},
        )

        # Damaged files: set aside before a write, three copies kept, cleared; an off file comes back on.
        folder = server.data_dir / "knowledge-base"
        for index, at in enumerate((1_600_000_000_000, 1_650_000_000_000)):
            old = folder / f"{orion}.damaged-{at:015d}-0000000{index}.json"
            old.write_bytes(b"{ torn")
            os.utime(old, (FIXED_MTIME - 1000 * (index + 1), FIXED_MTIME - 1000 * (index + 1)))
        # A read sets a damaged file aside as the TypeScript route's read does (the app's under the agent's lock).
        _write_store(server, orion, b"{ torn by a read", mtime=FIXED_MTIME - 10)
        call("orion view of a damaged file", "GET", kb(orion))
        call("orion view once it was set aside", "GET", kb(orion))
        _write_store(server, orion, b'\xef\xbb\xbf{"version":1,"off":true,"documents":[]}')
        call("orion upload over a damaged file", "POST", kb(orion), json=upload("Ward guide.md", GUIDE))
        _write_store(server, orion, b'{"version":1,"documents":[{"id":"zz"}]}', mtime=FIXED_MTIME + 5)
        call("orion switch over a damaged file", "PUT", kb(orion, "/enabled"), json={"enabled": False})
        _write_store(
            server,
            orion,
            json.dumps(
                {
                    "version": 1,
                    "documents": [{"id": "a" * 64, "name": f"{i}.txt", "passages": ["x"]} for i in range(33)],
                }
            ).encode(),
            mtime=FIXED_MTIME + 9,
        )
        call("orion delete over 33 files", "DELETE", kb(orion, "/" + "a" * 64))
        call("orion clear the damaged copies", "DELETE", kb(orion, "/damaged"))
        call("orion clear none", "DELETE", kb(orion, "/damaged"))
        _write_store(server, orion, b"\xff\xfe not utf-8", mtime=FIXED_MTIME + 11)
        call("orion clear with a damaged index", "DELETE", kb(orion, "/damaged"))
        (folder / f"{orion}.damaged-000000000000001-0000000f.json").mkdir()
        call("orion clear a copy that is a folder", "DELETE", kb(orion, "/damaged"))
        (folder / f"{orion}.damaged-000000000000001-0000000f.json").rmdir()
        deep = b'{"x":' + b"[" * 12_000 + b"]" * 12_000 + b',"version":1,"documents":[]}'
        _write_store(server, orion, deep)
        call(
            "orion upload over a file nested past Python's reader",
            "POST",
            kb(orion),
            json=upload("Deep.txt", "Deeply nested file."),
        )

        # Newer and unreadable stores, refused where the route refuses them.
        _write_store(server, vega, json.dumps({"version": 3, "documents": []}).encode())
        call("vega upload, newer store", "POST", kb(vega), json=upload("n.txt", "x"))
        call("vega edit, newer store", "PATCH", kb(vega, "/" + "e" * 64), json={"name": "n.txt"})
        call("vega delete, newer store", "DELETE", kb(vega, "/" + "e" * 64))
        call("vega switch, newer store", "PUT", kb(vega, "/enabled"), json={"enabled": False})
        call("vega clear, newer store", "DELETE", kb(vega, "/damaged"))
        (folder / f"{vega}.json").unlink()
        _write_store(server, vega, None)
        call("vega upload, a folder", "POST", kb(vega), json=upload("n.txt", "x"))
        call("vega edit, a folder", "PATCH", kb(vega, "/" + "e" * 64), json={"name": "n.txt"})
        call("vega switch, a folder", "PUT", kb(vega, "/enabled"), json={"enabled": True})
        call("vega clear, a folder", "DELETE", kb(vega, "/damaged"))
        (folder / f"{vega}.json").rmdir()

        # A read of every agent's view, then the agents deleted with their files.
        for name, bot_id in (("atlas", atlas), ("lyra", lyra), ("orion", orion), ("vega", vega)):
            call(f"{name} view", "GET", kb(bot_id))
        call("overview", "GET", "/api/knowledge-bases")
        for name, bot_id in (("atlas", atlas), ("orion", orion)):
            assert client.delete(f"/api/bots/{bot_id}").status_code == 200
            steps.append(Step(f"{name} deleted", {}, tree(server.data_dir, normalizer)))
        # One audited download, so the rows compared after the writes hold something: the writes add none.
        assert client.get("/api/decisions.csv").status_code == 200
        _settle(stubs)
    return steps, {"atlas": atlas, "lyra": lyra}


# Names that collide by case, NFKC, a format character and the Kelvin sign; texts that share passages by whitespace.
_NAMES = (
    "Rota.txt",
    "ROTA.txt",
    "\ufb01le.txt",
    "file.txt",
    "fi\u00adle.txt",
    "\u212aey.md",
    "key.md",
    "Notes.md",
    "Table.csv",
)
_TEXTS = (
    "Night shift starts at nine.",
    "Night  shift starts at nine.",
    "Day shift starts at seven.",
    "!!!",
    "day,nurse\nMonday,Hana\nTuesday,Omar\n",
    "Meals are served at noon and at six.",
)


def seeded_ops(seed: int, length: int) -> list[tuple[str, dict[str, object]]]:
    """A sequence of writes from `seed` alone; files are named by their place in the agent's index when it runs."""
    rng = random.Random(seed)
    ops: list[tuple[str, dict[str, object]]] = []
    for _ in range(rng.randint(1, length)):
        kind = rng.choices(
            ["upload", "replace", "edit", "delete", "switch", "clear", "damage", "pdf"], [8, 2, 4, 2, 2, 1, 1, 1]
        )[0]
        ops.append((kind, {
            "name": rng.choice(_NAMES), "text": rng.choice(_TEXTS), "at": rng.randint(0, 6), "on": rng.random() < 0.6,
            "rename": rng.random() < 0.5, "edit": rng.random() < 0.5, "missing": rng.random() < 0.1,
        }))  # fmt: skip
    return ops


def seeded_sequences(server: TsServer, stubs: Stubs, seeds: range, length: int) -> list[dict[str, object]]:
    """Each seed's writes on an agent of its own: every answer and the agent's files after it."""
    normalizer = Normalizer(str(server.data_dir))
    out: list[dict[str, object]] = []
    folder = server.data_dir / "knowledge-base"
    with httpx.Client(base_url=server.url, timeout=60) as client:
        for seed in seeds:
            created = client.post(
                "/api/bots",
                json={"name": f"Seed {seed}", "modelSelection": {"instanceId": "claude", "model": "claude-sonnet-5"}},
            )
            bot = cast(str, created.json()["bot"]["id"])
            normalizer.text(bot)
            path = f"/api/bots/{bot}/knowledge"

            def documents(bot: str = bot) -> list[dict[str, Any]]:
                try:
                    return cast(list[dict[str, Any]], json.loads((folder / f"{bot}.json").read_bytes())["documents"])
                except (OSError, ValueError, KeyError, TypeError):
                    return []

            def target(at: int, missing: bool) -> str:
                present = documents()
                return "e" * 64 if missing or not present else cast(str, present[at % len(present)]["id"])

            for index, (kind, op) in enumerate(seeded_ops(seed, length)):
                name, text = cast(str, op["name"]), cast(str, op["text"])
                if kind == "upload":
                    request = ("POST", path, {"name": name, "text": text})
                elif kind == "replace":
                    request = (
                        "POST",
                        path,
                        {
                            "name": name,
                            "text": text,
                            "replaces": target(cast(int, op["at"]), cast(bool, op["missing"])),
                        },
                    )
                elif kind == "edit":
                    change = {
                        **({"name": name} if op["rename"] else {}),
                        **({"text": text} if op["edit"] or not op["rename"] else {}),
                    }
                    request = ("PATCH", f"{path}/{target(cast(int, op['at']), cast(bool, op['missing']))}", change)
                elif kind == "delete":
                    request = ("DELETE", f"{path}/{target(cast(int, op['at']), cast(bool, op['missing']))}", None)
                elif kind == "switch":
                    request = ("PUT", f"{path}/enabled", {"enabled": op["on"]})
                elif kind == "clear":
                    request = ("DELETE", f"{path}/damaged", None)
                elif kind == "damage":
                    _write_store(
                        server,
                        bot,
                        b"{ torn" if op["on"] else b'{"version":1,"documents":[{"id":"x"}]}',
                        mtime=FIXED_MTIME + index,
                    )
                    out.append(
                        {"seed": seed, "step": index, "damaged": True, "tree": _bot_tree(server, bot, normalizer)}
                    )
                    continue
                else:
                    pdf = _pdf_of([f"Handbook page about {text[:20]}"])
                    response = client.post(
                        f"{path}/pdf",
                        params={"name": name.rsplit(".", 1)[0] + ".pdf"},
                        content=pdf,
                        headers={"content-type": "application/pdf"},
                    )
                    out.append(
                        {
                            "seed": seed,
                            "step": index,
                            **cast(dict[str, object], normalizer.value(_record(response))),
                            "tree": _bot_tree(server, bot, normalizer),
                        }
                    )
                    continue
                method, url, body = request
                content = None if body is None else json.dumps(body).encode("ascii")
                headers = {} if body is None else {"content-type": "application/json"}
                response = client.request(method, url, content=content, headers=headers)
                out.append(
                    {
                        "seed": seed,
                        "step": index,
                        **cast(dict[str, object], normalizer.value(_record(response))),
                        "tree": _bot_tree(server, bot, normalizer),
                    }
                )
            # The agent deleted with its files (a server holds 100 agents at most).
            assert client.delete(f"/api/bots/{bot}").status_code == 200
            out.append({"seed": seed, "step": "deleted", "tree": _bot_tree(server, bot, normalizer)})
    return out


def _bot_tree(server: TsServer, bot: str, normalizer: Normalizer) -> dict[str, object]:
    return tree(server.data_dir, normalizer, bot)
