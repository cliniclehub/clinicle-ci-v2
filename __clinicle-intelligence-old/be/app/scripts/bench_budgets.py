"""The plan's performance budgets (section 9, BLOCKERS.md Q12), measured per route: p95 latency in Python mode at most
1.10 x TS mode's, and the server's memory in Python mode (Node plus the Python child) at most 1.25 x TS mode's.

For each route group the Python app can serve, it builds a synthetic data folder at two sizes (a realistic one and the
largest the store allows, or a year of heavy use where nothing caps it), starts the real Node server twice from copies
of it, one answering itself (TS mode) and one forwarding the group to the Python app (Python mode), and runs both at
once. Requests alternate between them in blocks (A B B A ...), so a machine busy with other work loads both alike:

* concurrency 1: blocks of k sequential requests; concurrency 8: blocks of 8 workers with m requests each, each
  worker on its own keep-alive connection opened before the block's clock starts;
* the load average is recorded at each block; block pairs are added until the 95% confidence interval of the p95
  ratio (a bootstrap over block pairs) is tight, or the cell's time budget runs out;
* cold: the first request to a route after a fresh start of both servers (and, in Python mode, of the app), one
  restart per sample;
* memory and CPU time of Node and of the Python child (proc_pid_rusage on macOS: phys_footprint, its peak and RSS),
  at steady state (after warm-up), after each block pair and after the run; `memory` repeats that over fresh starts.

Nothing leaves this machine: the engines are stubs this script starts in a child process (an Ollama with the embedding
model, an in-memory Milvus, a proxy that answers 502), and the data folders are temporary. Run from be/app:

    OMB_CONTRACT_NODE=$(command -v node) uv run python scripts/bench_budgets.py run --out DIR \\
        [--groups announcements,records,usage,traces,knowledge-read] [--sizes realistic,large] [--cold 5]
    uv run python scripts/bench_budgets.py report DIR          # the tables, from the saved results
    OMB_CONTRACT_NODE=... uv run python scripts/bench_budgets.py profile --out DIR --group G --size S --route R

`profile` starts Python mode only, with the app under cProfile and timing spans (host questions, file reads, JSON
encoding, the handler), and Node under --cpu-prof, then sends sequential requests to one route.

Timings depend on the machine and on what else runs on it; the results keep the load average beside each number.
"""

# ruff: noqa: S311
# (random.Random only seeds synthetic data.)
from __future__ import annotations

import argparse
import contextlib
import hashlib
import http.client
import json
import os
import random
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, cast

APP_DIR = Path(__file__).resolve().parents[1]
REPO = APP_DIR.parents[1]
DAY_MS = 86_400_000
EMBEDDING = "qwen3-embedding:0.6b"
CHAT_MODEL = "qwen2.5:7b"
GROUPS = ("announcements", "records", "usage", "traces", "knowledge-read")
SIZES = ("realistic", "large")
# Templates only; each server's own data folder is the launcher's, under /tmp (its Unix sockets need a short path).
WORK = str(Path(tempfile.gettempdir()) / "omb-bench")
CONCURRENCY = (1, 8)


# ---------------------------------------------------------------------------------------------------------------------
# Small helpers


def iso(ms: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ms / 1000)) + f".{ms % 1000:03d}Z"


def day_of(ms: int) -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(ms / 1000))


def percentile(values: list[float], share: float) -> float:
    """Nearest rank, as bench_announcements.py and the contract tests compute it."""
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, round(share * (len(ordered) - 1)))]


def loadavg() -> tuple[float, float, float]:
    one, five, fifteen = os.getloadavg()
    return round(one, 2), round(five, 2), round(fifteen, 2)


def _rusage() -> Callable[[int], dict[str, float] | None]:
    """proc_pid_rusage (RUSAGE_INFO_V4) on macOS: phys_footprint is the memory the system charges the process,
    compressed and swapped pages included, where RSS shrinks as soon as memory is short (the machine this was written
    on had 14 GB in swap). Also its lifetime peak, CPU time and retired instructions."""
    import ctypes
    import ctypes.util

    if sys.platform != "darwin":
        return lambda pid: None
    libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)

    class Timebase(ctypes.Structure):
        _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]

    timebase = Timebase()
    libc.mach_timebase_info(ctypes.byref(timebase))
    scale = timebase.numer / timebase.denom / 1e9

    def usage(pid: int) -> dict[str, float] | None:
        buffer = (ctypes.c_uint64 * 64)()
        if libc.proc_pid_rusage(pid, 4, ctypes.byref(buffer)) != 0:
            return None
        values = list(buffer)[2:]  # after the 16-byte uuid
        return {
            "cpu_s": (values[0] + values[1]) * scale,
            "rss_mib": values[6] / 2**20,
            "footprint_mib": values[7] / 2**20,
            "peak_footprint_mib": values[28] / 2**20,
            "instructions": float(values[29]),
        }

    return usage


RUSAGE = _rusage()


def ps_snapshot(pids: list[int]) -> dict[int, dict[str, float]]:
    """Memory (MiB: footprint, its peak, RSS) and CPU time (s, user + system) of each pid: proc_pid_rusage, else ps."""
    pids = [pid for pid in pids if pid]
    if not pids:
        return {}
    found_rusage = {pid: usage for pid in pids if (usage := RUSAGE(pid)) is not None}
    if len(found_rusage) == len(pids):
        return found_rusage
    out = subprocess.run(
        ["/bin/ps", "-o", "pid=,rss=,utime=,stime=", "-p", ",".join(map(str, pids))],
        capture_output=True,
        text=True,
        check=False,
    ).stdout
    found: dict[int, dict[str, float]] = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) != 4:
            continue
        found[int(parts[0])] = {"rss_mib": int(parts[1]) / 1024, "cpu_s": _cpu(parts[2]) + _cpu(parts[3])}
    return found


def _cpu(text: str) -> float:
    """ps's [[dd-]hh:]mm:ss.ss."""
    days = 0.0
    if "-" in text:
        head, text = text.split("-", 1)
        days = float(head)
    parts = [float(part) for part in text.split(":")]
    seconds = 0.0
    for part in parts:
        seconds = seconds * 60 + part
    return days * 86400 + seconds


def python_child(node_pid: int) -> int | None:
    out = subprocess.run(
        ["/bin/ps", "-A", "-o", "pid=,ppid=,command="], capture_output=True, text=True, check=False
    ).stdout
    for line in out.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3 and parts[1] == str(node_pid) and "clinicle_app" in parts[2]:
            return int(parts[0])
    return None


def remote_ports(pids: list[int]) -> set[int]:
    """The remote TCP ports these processes hold connections to right now (to prove no shared Milvus or Ollama)."""
    out = subprocess.run(
        ["/usr/sbin/lsof", "-nP", "-a", "-p", ",".join(map(str, pids)), "-iTCP"],
        capture_output=True,
        text=True,
        check=False,
    ).stdout
    ports: set[int] = set()
    for match in re.finditer(r"->[\d.:\[\]a-f]+:(\d+)", out):
        ports.add(int(match.group(1)))
    return ports


# ---------------------------------------------------------------------------------------------------------------------
# The stubs, in their own process so their work never competes with the load generator's threads


def stubs_child() -> int:
    sys.path.insert(0, str(APP_DIR))
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from tests.contract.test_announcements_contract import StandInProxy
    from tests.contract.test_knowledge_contract import Stub

    ollama, milvus = Stub("ollama"), Stub("milvus")
    proxy = StandInProxy().start()

    class Control(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:
            with ollama.lock, milvus.lock:
                body = {
                    "calls": len(ollama.calls) + len(milvus.calls),
                    "active": ollama.active + milvus.active,
                    "embeds": sum(1 for _, path, _ in ollama.calls if path == "/api/embed"),
                    "vectors": len(milvus.vectors),
                    "proxy": len(proxy.lines),
                }
            data = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    control = ThreadingHTTPServer(("127.0.0.1", 0), Control)
    threading.Thread(target=control.serve_forever, daemon=True).start()
    print(
        json.dumps(
            {
                "ollama": ollama.url,
                "milvus": milvus.url,
                "proxy": proxy.port,
                "control": f"http://127.0.0.1:{control.server_port}",
            }
        ),
        flush=True,
    )
    sys.stdin.read()  # until the parent goes
    return 0


@dataclass
class Stubs:
    process: subprocess.Popen[str]
    ollama: str
    milvus: str
    proxy: int
    control: str

    @classmethod
    def start(cls) -> Stubs:
        process = subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "stubs-child"],
            cwd=APP_DIR,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        assert process.stdout is not None
        urls = json.loads(process.stdout.readline())
        return cls(process, urls["ollama"], urls["milvus"], urls["proxy"], urls["control"])

    def counts(self) -> dict[str, int]:
        host, port = self.control.removeprefix("http://").split(":")
        connection = http.client.HTTPConnection(host, int(port), timeout=10)
        try:
            connection.request("GET", "/")
            return json.loads(connection.getresponse().read())
        finally:
            connection.close()

    def settle(self, quiet_s: float = 1.0, limit_s: float = 300) -> None:
        """Until the background vector preparation stops calling: nothing active and no new call for quiet_s."""
        last, since = -1, time.monotonic()
        deadline = time.monotonic() + limit_s
        while time.monotonic() < deadline:
            counts = self.counts()
            if counts["calls"] != last or counts["active"]:
                last, since = counts["calls"], time.monotonic()
            elif time.monotonic() - since >= quiet_s:
                return
            time.sleep(0.25)

    def stop(self) -> None:
        with contextlib.suppress(OSError):
            assert self.process.stdin is not None
            self.process.stdin.close()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()


# ---------------------------------------------------------------------------------------------------------------------
# Synthetic data. Every generator is seeded, so a size always means the same files.

SIZE_SPECS: dict[str, dict[str, dict[str, int]]] = {
    # announcements: cards in the cached feed. large: the most an install reads (20 cards), each text in 12
    # languages, just under the 64 KiB download cap (a cached feed is one that was downloaded).
    "announcements": {
        "realistic": {"cards": 3, "locales": 2, "body": 240},
        "large": {"cards": 20, "locales": 12, "body": 112},
    },
    # records: days of logs, decisions and admin actions a day; the queries cover `query_days`. Nothing caps the logs
    # but the year a report may span (and retention, 180 days by default, 3650 at most).
    "records": {
        "realistic": {"days": 90, "decisions": 150, "admin": 20, "threads": 80, "bots": 12, "query_days": 30},
        "large": {"days": 365, "decisions": 300, "admin": 30, "threads": 300, "bots": 40, "query_days": 365},
    },
    # usage and traces share the ledger: turns a day (one row each, plus delegated child turns), span files for the
    # last 90 days (their retention), and the conversations the trace titles come from.
    "usage": {
        "realistic": {"days": 90, "turns": 300, "threads": 120, "bots": 12, "query_days": 30, "span_days": 30},
        "large": {"days": 365, "turns": 300, "threads": 300, "bots": 40, "query_days": 365, "span_days": 90},
    },
    # knowledge-read: agents, documents each, bytes each. large: the store's caps (32 documents of 128 KiB).
    "knowledge-read": {
        "realistic": {"agents": 3, "documents": 8, "bytes": 24 * 1024},
        "large": {"agents": 4, "documents": 32, "bytes": 128 * 1024 - 64},
    },
}
SIZE_SPECS["traces"] = SIZE_SPECS["usage"]

WORDS = (  # noqa: SIM905 (one string reads better than 50 quoted words)
    "patient ward clinic nurse doctor dose fasting surgery dressing visitor reception shift handover policy consent "
    "record discharge admission triage pharmacy allergy referral appointment schedule night morning staff protocol "
    "infection hygiene sample laboratory report imaging radiology theatre recovery bed transfer escalation review"
).split()
LOCALES = ["en", "fr", "de", "es", "it", "pt", "nl", "sv", "da", "nb", "fi", "pl", "tr", "ar", "ja", "ko", "zh"]


def sentence(rng: random.Random, low: int = 6, high: int = 16) -> str:
    words = [rng.choice(WORDS) for _ in range(rng.randint(low, high))]
    return " ".join(words).capitalize() + "."


def announcements_feed(cards: int, locales: int, body: int) -> dict[str, object]:
    rng = random.Random(1)

    def text(limit: int) -> object:
        # shared/announcements.ts LIMITS: at most `limit` characters, no leading or trailing space.
        return {code: sentence(rng, 20, 40)[: limit - 1].rstrip(" .") + "." for code in LOCALES[:locales]}

    made = []
    for index in range(cards):
        made.append(
            {
                "id": f"card-{index:02d}",
                "kind": ["product", "tip", "sponsor"][index % 3],
                "label": text(16),
                "title": text(60),
                "body": text(body),
                "primary": {"label": text(24), "action": {"open_url": f"https://example.com/news/{index}"}},
                "ends": "2099-01-01T00:00:00Z",
            }
        )
    return {"version": 1, "updatedAt": "2026-11-20T00:00:00Z", "cards": made}


def write_announcements(data_dir: Path, spec: dict[str, int]) -> None:
    text = json.dumps({"fetchedAtMs": int(time.time() * 1000) - 1_000, "feed": announcements_feed(**spec)})
    folder = data_dir / "providers" / "announcements"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "announcements.json").write_text(text)
    (folder / "announcements-py.json").write_text(text)


def before(rng: random.Random, day_start: int, anchor_ms: int, first_hour: int, last_hour: int) -> int:
    """A time on that day between the hours, and a minute before the data was made at the latest: the servers' own
    rows (the audit of a download) are then the only ones after it, and the answer check masks those."""
    limit = min(day_start + last_hour * 3_600_000, anchor_ms - 60_000)
    low = min(day_start + first_hour * 3_600_000, limit - 1)
    return rng.randrange(low, limit)


def _people(rng: random.Random, count: int = 25) -> list[dict[str, str]]:
    first = ["Lee", "Amal", "Sara", "Omar", "Noor", "Ravi", "Mia", "Yusuf", "Hana", "Ivan", "Lina", "Tom", "Rana"]
    return [
        {"label": f"Dr. {rng.choice(first)} {index}", "email": f"staff{index}@clinic.test"} for index in range(count)
    ]


def write_records(data_dir: Path, spec: dict[str, int], anchor_ms: int) -> None:
    rng = random.Random(2)
    people = _people(rng)
    bots = [(f"b-{index:03d}", f"Ward assistant {index}") for index in range(spec["bots"])]
    threads = [f"t-{index:04d}" for index in range(spec["threads"])]
    tools = ["shell", "mcp__drive__read_file", "mcp__gmail__send_email", "web_fetch", "edit_file", "data_query"]
    kinds = [
        ("user-approved", "user"),
        ("user-denied", "user"),
        ("auto-approved", "rule"),
        ("card-shown", "auto-review"),
        ("auto-denied", "level"),
        ("review-would-approve", "auto-review-shadow"),
    ]
    first_day = anchor_ms - (spec["days"] - 1) * DAY_MS
    by_month: dict[str, list[tuple[int, str]]] = {}
    admin_by_month: dict[str, list[tuple[int, str]]] = {}
    serial = 0
    for day in range(spec["days"]):
        start = first_day - first_day % DAY_MS + day * DAY_MS
        for _ in range(spec["decisions"]):
            serial += 1
            at = before(rng, start, anchor_ms, 6, 22)
            bot_id, bot_name = rng.choice(bots)
            decision, source = rng.choice(kinds)
            person = rng.choice(people)
            row: dict[str, object] = {
                "at": iso(at),
                "threadId": rng.choice(threads),
                "requestId": f"q-{serial}",
                "botId": bot_id,
                "botName": bot_name,
                "tool": rng.choice(tools),
                "summary": sentence(rng, 5, 14),
                "decision": decision,
                "source": source,
            }
            if source == "rule":
                row["rule"] = "^ls( -la)? /data/reports$"
            if decision.startswith("user-"):
                row["actor"] = {"kind": "session", "sessionId": f"s-{rng.randrange(40)}", **person}
            elif rng.random() < 0.3:
                row["unattended"] = True
            by_month.setdefault(iso(at)[:7], []).append((at, json.dumps(row, ensure_ascii=False)))
        for _ in range(spec["admin"]):
            at = before(rng, start, anchor_ms, 7, 19)
            bot_id, bot_name = rng.choice(bots)
            person = rng.choice(people)
            action = rng.choice(["bot.update", "config.update", "people.update", "session.revoke", "records.export"])
            category = {
                "bot.update": "bot",
                "config.update": "config",
                "people.update": "people",
                "session.revoke": "session",
                "records.export": "data",
            }[action]
            admin: dict[str, object] = {
                "at": iso(at),
                "category": category,
                "action": action,
                "actor": {"kind": "session", "sessionId": f"s-{rng.randrange(40)}", **person},
            }
            if category == "bot":
                admin |= {
                    "target": {"kind": "bot", "id": bot_id, "name": bot_name},
                    "changed": ["soul", "name"],
                    "before": {"name": bot_name},
                    "after": {"name": bot_name + " (ward)"},
                }
            elif category == "config":
                admin |= {
                    "target": {"kind": "config"},
                    "changed": ["features.retention"],
                    "before": {"features.retention": 180},
                    "after": {"features.retention": 365},
                }
            elif category == "data":
                admin |= {"target": {"kind": "records", "id": "usage"}}
            admin_by_month.setdefault(iso(at)[:7], []).append((at, json.dumps(admin, ensure_ascii=False)))
    for folder, months in (("decisions", by_month), ("admin-activity", admin_by_month)):
        (data_dir / folder).mkdir(parents=True, exist_ok=True)
        for month, rows in months.items():
            rows.sort()
            (data_dir / folder / f"{month}.ndjson").write_text("".join(line + "\n" for _, line in rows), "utf-8")


def write_ledger(data_dir: Path, spec: dict[str, int], anchor_ms: int) -> dict[str, object]:
    """The usage ledger with trace fields, the span files and the conversations. Returns a trace to open."""
    rng = random.Random(3)
    people = _people(rng)
    bots = [(f"b-{index:03d}", f"Ward assistant {index}") for index in range(spec["bots"])]
    threads = [f"t-{index:04d}" for index in range(spec["threads"])]
    bot_of = {thread: bots[index % len(bots)] for index, thread in enumerate(threads)}
    models = [
        ("claudeAgent", "claude", "claude-sonnet-5"),
        ("claudeAgent", "claude", "claude-haiku-4-5"),
        ("openai-compat", "ollama-ready", CHAT_MODEL),
    ]
    departments = ["Surgery", "Pharmacy", "Front desk", "Radiology"]
    tool_names = ["bash", "Read", "Grep", "mcp__drive__read_file", "WebSearch", "list_bots", "data_query"]
    first_day = anchor_ms - anchor_ms % DAY_MS - (spec["days"] - 1) * DAY_MS
    span_from = anchor_ms - anchor_ms % DAY_MS - (spec["span_days"] - 1) * DAY_MS
    ledger: dict[str, list[tuple[int, str]]] = {}
    spans: dict[str, list[str]] = {}
    messages: dict[str, list[dict[str, object]]] = {thread: [] for thread in threads}
    serial = 0
    pick: dict[str, object] = {}

    def book(thread: str, started: int, parent: dict[str, str] | None) -> str:
        nonlocal serial
        serial += 1
        turn = f"u-{serial}"
        ended = started + rng.randint(2_000, 90_000)
        driver, instance, model = rng.choice(models)
        bot_id, bot_name = bot_of[thread]
        steps, tools = rng.randint(1, 4), rng.randint(0, 6)
        if parent:
            trigger: dict[str, object] = {"kind": "bot", "botId": bot_of[parent["threadId"]][0]}
        elif rng.random() < 0.2:
            routine = rng.randrange(8)
            trigger = {"kind": "routine", "routineId": f"r-{routine}", "label": f"Nightly digest {routine}"}
        elif rng.random() < 0.1:
            trigger = {"kind": "owner"}
        else:
            person = rng.choice(people)
            trigger = {"kind": "user", "email": person["email"], "label": person["label"]}
        inputs = rng.randint(800, 60_000)
        row: dict[str, object] = {
            "at": iso(ended),
            "botId": bot_id,
            "botName": bot_name,
            "threadId": thread,
            "instanceId": instance,
            "driverKind": driver,
            "model": model,
            "input": inputs,
            "output": rng.randint(50, 4_000),
            "cachedInput": rng.randint(0, inputs),
            "promptBytes": {"stable": rng.randint(2_000, 40_000), "volatile": rng.randint(100, 9_000)},
            "costUsd": round(inputs * 3e-6, 6),
            "costSource": "reported",
            "trigger": trigger,
            "section": rng.choice(departments),
            "turnId": turn,
            "startedAt": iso(started),
            "endedAt": iso(ended),
            "outcome": {"status": "ok" if rng.random() < 0.95 else "error"},
            "steps": steps,
            "tools": tools,
            "toolErrors": int(tools and rng.random() < 0.1),
            "cacheWrite": rng.randint(0, 3_000),
            "reasoning": rng.randint(0, 800),
            "contextTokens": rng.randint(4_000, 120_000),
            "contextWindow": 200_000,
            "usageStatus": "complete",
        }
        if parent:
            row["parent"] = parent
        ledger.setdefault(iso(ended)[:7], []).append((ended, json.dumps(row, ensure_ascii=False)))
        if started >= span_from:
            at = started
            day = day_of(started)
            for step in range(steps):
                spans.setdefault(day, []).append(
                    json.dumps(
                        {
                            "kind": "step",
                            "id": f"s-{serial}-{step}",
                            "threadId": thread,
                            "turnId": turn,
                            "startedAt": at,
                            "endedAt": at + 1_500,
                            "tokens": {"input": inputs // steps, "cachedInput": 0, "output": 100},
                            "contextTokens": 3_000,
                            "contextWindow": 200_000,
                        }
                    )
                )
                at += 1_600
            for index in range(tools):
                spans.setdefault(day, []).append(
                    json.dumps(
                        {
                            "kind": "tool",
                            "id": f"k-{serial}-{index}",
                            "threadId": thread,
                            "turnId": turn,
                            "name": rng.choice(tool_names),
                            "startedAt": at,
                            "endedAt": at + 300,
                            "status": "ok",
                            "timedBy": "engine",
                            "detail": "ls -la /data/reports",
                        }
                    )
                )
                at += 400
        if not parent:
            asked = sentence(rng, 6, 18)
            messages[thread].append(
                {"id": f"m-{serial}", "role": "user", "kind": "text", "text": asked, "at": started - 1_000}
            )
            messages[thread].append(
                {
                    "id": f"r-{serial}",
                    "role": "bot",
                    "kind": "text",
                    "text": "Done.",
                    "turnId": turn,
                    "requestMessageId": f"m-{serial}",
                    "at": ended,
                }
            )
        return turn

    for day in range(spec["days"]):
        start = first_day + day * DAY_MS
        for started in sorted(before(rng, start, anchor_ms - 200_000, 6, 22) for _ in range(spec["turns"])):
            thread = rng.choice(threads)
            turn = book(thread, started, None)
            if rng.random() < 0.1:
                child = rng.choice([other for other in threads if other != thread][:50])
                book(child, started + 500, {"threadId": thread, "turnId": turn})
            if day == spec["days"] - 2 and not pick:
                pick = {"thread": thread, "turn": turn, "at": started}
    usage = data_dir / "usage"
    (usage / "spans").mkdir(parents=True, exist_ok=True)
    for month, rows in ledger.items():
        rows.sort()
        (usage / f"{month}.jsonl").write_text("".join(line + "\n" for _, line in rows), "utf-8")
    for day, lines in spans.items():
        (usage / "spans" / f"{day}.jsonl").write_text("".join(line + "\n" for line in lines), "utf-8")
    for thread, items in messages.items():
        if items:
            (data_dir / f"messages-{thread}.json").write_text(json.dumps(items), "utf-8")
    return pick


def document_text(rng: random.Random, target: int, title: str) -> str:
    parts = [f"# {title}", ""]
    size = len(parts[0]) + 1
    while True:
        paragraph = " ".join(sentence(rng) for _ in range(rng.randint(3, 7)))
        if rng.random() < 0.15:
            paragraph = f"## {sentence(rng, 2, 5).rstrip('.')}\n\n{paragraph}"
        if size + len(paragraph) + 2 > target:
            break
        parts.append(paragraph)
        parts.append("")
        size += len(paragraph) + 2
    return "\n".join(parts).strip() + "\n"


def doc_id(name: str, text: str) -> str:
    """store.ts idOf."""
    return hashlib.sha256(name.encode() + b"\0" + text.encode()).hexdigest()


# ---------------------------------------------------------------------------------------------------------------------
# Data folders: one template per group and size, copied into each server's own folder


@dataclass
class Dataset:
    group: str
    size: str
    template: Path
    routes: dict[str, str]
    anchor_ms: int
    notes: dict[str, object] = field(default_factory=dict[str, object])


def _ollama_instance(url: str) -> dict[str, object]:
    return {
        "driver": "openai-compat",
        "displayName": "Ward Ollama",
        "config": {"url": f"{url}/v1", "warmOnStart": False, "models": [CHAT_MODEL], "catalog": "ollama"},
    }


def _du(path: Path) -> int:
    return sum(item.stat().st_size for item in path.rglob("*") if item.is_file())


def build_dataset(node: str, group: str, size: str, root: Path, stubs: Stubs) -> Dataset:
    from tests.contract.launcher import launch

    spec = SIZE_SPECS[group][size]
    template = root / f"template-{group}-{size}"
    shutil.rmtree(template, ignore_errors=True)
    template.mkdir(parents=True)
    anchor = int(time.time() * 1000)
    routes: dict[str, str] = {}
    notes: dict[str, object] = {"spec": spec}
    if group == "announcements":
        feed = announcements_feed(**spec)
        notes["feed_bytes"] = len(json.dumps(feed))
        routes = {"GET /api/announcements": "/api/announcements"}
    elif group == "records":
        write_records(template, spec, anchor)
        to = day_of(anchor)
        start = day_of(anchor - (spec["query_days"] - 1) * DAY_MS)
        span = f"from={start}&to={to}"
        routes = {
            "GET /api/decisions": "/api/decisions",
            "GET /api/decisions.csv": f"/api/decisions.csv?{span}",
            "GET /api/admin-activity": f"/api/admin-activity?{span}",
            "GET /api/admin-activity.csv": f"/api/admin-activity.csv?{span}",
        }
    elif group in ("usage", "traces"):
        pick = write_ledger(template, spec, anchor)
        to = day_of(anchor)
        start = day_of(anchor - (spec["query_days"] - 1) * DAY_MS)
        span = f"from={start}&to={to}"
        if group == "usage":
            routes = {
                "GET /api/usage": f"/api/usage?{span}",
                "GET /api/usage?groupBy=day": f"/api/usage?{span}&groupBy=day",
                "GET /api/usage.csv": f"/api/usage.csv?{span}",
            }
        else:
            routes = {
                "GET /api/usage/traces": f"/api/usage/traces?{span}",
                "GET /api/usage/traces/:id": f"/api/usage/traces/{pick['thread']}~{pick['turn']}?at={pick['at']}",
            }
    elif group == "knowledge-read":
        # The store is built through the TypeScript routes, so its passages are the server's own chunking.
        def seed(data_dir: Path) -> None:
            config = json.loads((data_dir / "config.json").read_text())
            config["instances"]["ollama-ready"] = _ollama_instance(stubs.ollama)
            (data_dir / "config.json").write_text(json.dumps(config, indent=2))

        import httpx

        server = launch(node, {"OMB_MILVUS_URL": stubs.milvus}, seed=seed, ready_timeout=90)
        rng = random.Random(4)
        try:
            with httpx.Client(base_url=server.url, timeout=120) as client:
                agents: list[str] = []
                first_doc = ""
                for agent in range(spec["agents"]):
                    created = client.post(
                        "/api/bots",
                        json={
                            "name": f"Ward {agent}",
                            "modelSelection": {"instanceId": "ollama-ready", "model": CHAT_MODEL},
                        },
                    )
                    assert created.status_code == 201, created.text
                    bot = cast(str, created.json()["bot"]["id"])
                    agents.append(bot)
                    for index in range(spec["documents"]):
                        name = f"Ward {agent} policy {index:02d}.md"
                        text = document_text(rng, spec["bytes"], name)
                        sent = client.post(f"/api/bots/{bot}/knowledge", json={"name": name, "text": text})
                        assert sent.status_code in (200, 201), sent.text[:300]
                        if agent == 0 and index == 0:
                            first_doc = doc_id(name, text)
                        stubs.settle(quiet_s=0.5)
                stubs.settle(quiet_s=2.0)
                view = client.get(f"/api/bots/{agents[0]}/knowledge")
                assert view.status_code == 200, view.text[:300]
                stubs.settle(quiet_s=2.0)
                notes["passages"] = sum(
                    len(d.get("passages", []))
                    for d in json.loads((server.data_dir / "knowledge-base" / f"{agents[0]}.json").read_text())[
                        "documents"
                    ]
                )
        finally:
            server.stop()
        for item in server.data_dir.iterdir():
            if item.name in ("server.log", "tmp") or item.name.startswith("python"):
                continue
            if item.is_dir():
                shutil.copytree(item, template / item.name, symlinks=True)
            else:
                shutil.copy2(item, template / item.name)
        server.remove()
        notes["store_bytes"] = _du(template / "knowledge-base")
        routes = {
            "GET /api/knowledge-bases": "/api/knowledge-bases",
            "GET /api/bots/:id/knowledge": f"/api/bots/{agents[0]}/knowledge",
            "GET /api/bots/:id/knowledge/:file": f"/api/bots/{agents[0]}/knowledge/{first_doc}",
        }
    notes["template_bytes"] = _du(template)
    return Dataset(group, size, template, routes, anchor, notes)


def seeder(dataset: Dataset) -> Callable[[Path], None]:
    def seed(data_dir: Path) -> None:
        for item in dataset.template.iterdir():
            if item.is_dir():
                shutil.copytree(item, data_dir / item.name, symlinks=True, dirs_exist_ok=True)
            else:
                shutil.copy2(item, data_dir / item.name)
        if dataset.group == "announcements":
            write_announcements(data_dir, SIZE_SPECS["announcements"][dataset.size])

    return seed


# ---------------------------------------------------------------------------------------------------------------------
# The two servers


@dataclass
class Target:
    mode: str  # "ts" or "py"
    server: Any  # tests.contract.launcher.TsServer
    host: str
    port: int
    node_pid: int
    child_pid: int | None = None
    started: dict[str, float] = field(default_factory=dict[str, float])

    def pids(self) -> list[int]:
        return [pid for pid in (self.node_pid, self.child_pid) if pid]


def environment(group: str, stubs: Stubs, *, python: bool, python_bin: str | None = None) -> dict[str, str]:
    # VITEST=true: the engines' model catalogs otherwise probe the local model hosts (drivers/local-inject.ts
    # mergeLocalInject: 127.0.0.1:11434, :8080, :1234, :52415, :8888) at start, which would reach the shared Ollama.
    # With OMB_TEST_SEALED_PATH=1 (the launcher's) already set, that probe is all it changes. Both modes alike.
    env = {"OMB_MILVUS_URL": stubs.milvus, "VITEST": "true"}
    if group == "announcements":
        env |= {
            "OMB_ENABLE_ANNOUNCEMENTS_FETCH": "1",
            "OMB_DISABLE_ANNOUNCEMENTS": "0",
            "NODE_USE_ENV_PROXY": "1",
            "HTTPS_PROXY": f"http://127.0.0.1:{stubs.proxy}",
            "NO_PROXY": "127.0.0.1,localhost",
        }
    if python:
        env |= {
            "OMB_PYTHON_APP": "1",
            "OMB_PYTHON_ROUTES": group,
            "OMB_PYTHON_BIN": python_bin or sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }
    return env


def start(node: str, dataset: Dataset, stubs: Stubs, mode: str, python_bin: str | None = None) -> Target:
    from tests.contract.launcher import launch

    began = time.perf_counter()
    seed_s: list[float] = []
    seed = seeder(dataset)

    def timed_seed(data_dir: Path) -> None:
        at = time.perf_counter()
        seed(data_dir)
        seed_s.append(time.perf_counter() - at)

    from tests.contract.launcher import LaunchError

    server = None
    for attempt in range(4):
        try:
            server = launch(
                node,
                environment(dataset.group, stubs, python=mode == "py", python_bin=python_bin),
                seed=timed_seed,
                ready_timeout=120,
            )
            break
        except LaunchError as error:
            # The launcher's free-port probe races other launches on this machine (EADDRINUSE): try another pair.
            if "EADDRINUSE" not in str(error) or attempt == 3:
                raise
            began, seed_s[:] = time.perf_counter(), []
    assert server is not None
    node_ready = time.perf_counter() - began - seed_s[0]
    host, port = server.url.removeprefix("http://").split(":")
    target = Target(mode, server, host, int(port), server.process.pid)
    target.started = {"seed_s": round(seed_s[0], 3), "node_ready_s": round(node_ready, 3)}
    if mode == "py":
        ready_at = time.perf_counter()
        deadline = time.monotonic() + 60
        while True:
            status, _, _ = request(target, "/api/python/health")
            if status == 200:
                break
            if time.monotonic() > deadline:
                raise RuntimeError(f"the Python app did not start:\n{server.log_tail()}")
            time.sleep(0.02)
        target.started["python_ready_after_node_s"] = round(time.perf_counter() - ready_at, 3)
        target.child_pid = python_child(target.node_pid)
    # The engines' start-up checks run now: look for a connection to the shared Milvus or Ollama.
    for _ in range(3):
        SEEN_PORTS.update(remote_ports(target.pids()) & {11434, 19530})
        time.sleep(0.2)
    return target


SEEN_PORTS: set[int] = set()


def stop(target: Target) -> None:
    target.server.stop()
    target.server.remove()


def request(
    target: Target, path: str, connection: http.client.HTTPConnection | None = None
) -> tuple[int, bytes, float]:
    own = connection is None
    conn = connection or http.client.HTTPConnection(target.host, target.port, timeout=900)
    began = time.perf_counter()
    try:
        conn.request("GET", path)
        response = conn.getresponse()
        body = response.read()
        return response.status, body, time.perf_counter() - began
    except (http.client.HTTPException, ConnectionError):
        conn.close()
        return CUT_OFF, b"", time.perf_counter() - began
    finally:
        if own:
            conn.close()


CUT_OFF = 0


def served(target: Target) -> dict[str, int]:
    status, body, _ = request(target, "/api/python/health")
    return cast(dict[str, int], json.loads(body)["served"]) if status == 200 else {}


# ---------------------------------------------------------------------------------------------------------------------
# Interleaved blocks


@dataclass
class Block:
    pair: int
    mode: str
    concurrency: int
    load: tuple[float, float, float]
    ms: list[float]
    statuses: list[int]
    seconds: float


def run_block(pool: ThreadPoolExecutor, target: Target, path: str, concurrency: int, per_worker: int) -> Block:
    load = loadavg()
    barrier = threading.Barrier(concurrency)

    def work(worker: int) -> list[tuple[float, int]]:
        del worker
        conn = http.client.HTTPConnection(target.host, target.port, timeout=900)
        conn.connect()
        out: list[tuple[float, int]] = []
        try:
            barrier.wait()
            for _round in range(per_worker):
                status, _body, seconds = request(target, path, conn)
                out.append((seconds * 1000, status))
        finally:
            conn.close()
        return out

    began = time.perf_counter()
    results = [work(0)] if concurrency == 1 else list(pool.map(work, range(concurrency)))
    seconds = time.perf_counter() - began
    flat = [item for result in results for item in result]
    return Block(0, target.mode, concurrency, load, [ms for ms, _ in flat], [status for _, status in flat], seconds)


def bootstrap(
    pairs: list[tuple[list[float], list[float]]], share: float = 0.95, rounds: int = 1000, seed: int = 7
) -> dict[str, list[float]]:
    """95% intervals for each mode's p95 and their ratio, resampling whole block pairs (they share their load)."""
    rng = random.Random(seed)
    ts_values, py_values, ratios = [], [], []
    for _ in range(rounds):
        chosen = [pairs[rng.randrange(len(pairs))] for _ in pairs]
        ts = [value for pair in chosen for value in pair[0]]
        py = [value for pair in chosen for value in pair[1]]
        ts_p, py_p = percentile(ts, share), percentile(py, share)
        ts_values.append(ts_p)
        py_values.append(py_p)
        ratios.append(py_p / ts_p if ts_p else float("inf"))

    def interval(values: list[float]) -> list[float]:
        return [round(percentile(values, 0.025), 4), round(percentile(values, 0.975), 4)]

    return {"ts": interval(ts_values), "py": interval(py_values), "ratio": interval(ratios)}


def measure_cell(
    pool: ThreadPoolExecutor,
    ts: Target,
    py: Target,
    path: str,
    concurrency: int,
    estimate_ms: float,
    *,
    budget_s: float,
    min_pairs: int,
    max_pairs: int,
    log: Callable[[str], None],
) -> dict[str, Any]:
    """Block pairs (A B, then B A, ...) until the p95 ratio's interval is tight or the budget is spent."""
    estimate_ms = max(estimate_ms, 0.2)
    if concurrency == 1:
        per_worker = max(3, min(25, round(400 / estimate_ms)))
    else:
        per_worker = max(1, min(12, round(600 / (estimate_ms * concurrency))))
    pairs: list[tuple[Block, Block]] = []
    began = time.monotonic()
    reason = "max pairs"
    while len(pairs) < max_pairs:
        order = (ts, py) if len(pairs) % 2 == 0 else (py, ts)
        blocks = {target.mode: run_block(pool, target, path, concurrency, per_worker) for target in order}
        for block in blocks.values():
            block.pair = len(pairs)
        pairs.append((blocks["ts"], blocks["py"]))
        MEMORY.append(memory(ts, py))
        if len(pairs) >= min_pairs:
            ci = bootstrap([(a.ms, b.ms) for a, b in pairs])
            low, high = ci["ratio"]
            middle = (low + high) / 2
            # Tight: the interval within +-5% of its middle; or decisive (wholly one side of 1.10) within +-10%.
            if (high - low) / 2 <= 0.05 * middle:
                reason = "tight"
                break
            if (low > 1.10 or high < 1.10) and (high - low) / 2 <= 0.10 * middle:
                reason = "decisive"
                break
        if time.monotonic() - began > budget_s:
            reason = "time budget"
            break
    ts_ms = [value for a, _ in pairs for value in a.ms]
    py_ms = [value for _, b in pairs for value in b.ms]
    ci = bootstrap([(a.ms, b.ms) for a, b in pairs])
    statuses = sorted({status for a, b in pairs for status in a.statuses + b.statuses})
    loads = [block.load[0] for pair in pairs for block in pair]
    cell = {
        "concurrency": concurrency,
        "per_worker": per_worker,
        "pairs": len(pairs),
        "stopped": reason,
        "n": {"ts": len(ts_ms), "py": len(py_ms)},
        "statuses": statuses,
        "ts": summary(ts_ms),
        "py": summary(py_ms),
        "ci95": ci,
        "ratio_p95": round(percentile(py_ms, 0.95) / percentile(ts_ms, 0.95), 4),
        "ratio_p50": round(statistics.median(py_ms) / statistics.median(ts_ms), 4),
        "load1": {"min": min(loads), "median": statistics.median(loads), "max": max(loads)},
        "seconds": round(time.monotonic() - began, 1),
        "blocks": [asdict(block) for pair in pairs for block in pair],
    }
    log(
        f"    c={concurrency}: ts p50 {cell['ts']['p50']:.2f} p95 {cell['ts']['p95']:.2f}"
        f" | py p50 {cell['py']['p50']:.2f} p95 {cell['py']['p95']:.2f} ms"
        f" | ratio {cell['ratio_p95']:.3f} CI {ci['ratio']} ({reason}, {len(pairs)} pairs,"
        f" n={len(ts_ms)}, load {cell['load1']['median']})"
    )
    return cell


def summary(values: list[float]) -> dict[str, float]:
    return {
        "p50": round(statistics.median(values), 3),
        "p95": round(percentile(values, 0.95), 3),
        "max": round(max(values), 3),
        "mean": round(statistics.fmean(values), 3),
    }


ISO_TIME = re.compile(rb"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z")


def normalized(body: bytes, target: Target, anchor_ms: int) -> bytes:
    """The data folder's path, and times after the data was made (the servers' own audit rows), masked."""
    after = iso(anchor_ms).encode()
    body = body.replace(str(target.server.data_dir).encode(), b"<data>")
    return ISO_TIME.sub(lambda match: b"<later>" if match.group(0) > after else match.group(0), body)


# ---------------------------------------------------------------------------------------------------------------------
# One group at one size


def run_size(
    node: str, dataset: Dataset, stubs: Stubs, out: Path, *, cold: int, budget_s: float, log: Callable[[str], None]
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "group": dataset.group,
        "size": dataset.size,
        "notes": dataset.notes,
        "routes": {},
        "cold": {},
        "startup": [],
        "memory": {},
        "cpu": {},
    }
    log(f"== {dataset.group} / {dataset.size}: {json.dumps(dataset.notes)}")
    ts = start(node, dataset, stubs, "ts")
    py = start(node, dataset, stubs, "py")
    result["startup"].append({"ts": ts.started, "py": py.started})
    pool = ThreadPoolExecutor(max_workers=8)
    try:
        # Identical answers, and the app answered: else the timings compare different work.
        before = served(py)
        checks: dict[str, Any] = {}
        for name, path in dataset.routes.items():
            a_status, a_body, a_s = request(ts, path)
            b_status, b_body, b_s = request(py, path)
            same = a_status == b_status and normalized(a_body, ts, dataset.anchor_ms) == normalized(
                b_body, py, dataset.anchor_ms
            )
            checks[name] = {
                "status": [a_status, b_status],
                "bytes": [len(a_body), len(b_body)],
                "identical": same,
                "first_ms": [round(a_s * 1000, 2), round(b_s * 1000, 2)],
            }
            if not same:
                log(f"  ! {name}: answers differ ({a_status} {len(a_body)} B vs {b_status} {len(b_body)} B)")
        after = served(py)
        forwarded = sum(after.get(path, 0) - before.get(path, 0) for path in after if path != "/api/python/health")
        result["checks"] = checks
        result["forwarded_in_check"] = forwarded
        log(
            f"  checks: {json.dumps({k: (v['status'][0], v['bytes'][0], v['identical']) for k, v in checks.items()})};"
            f" app answered {forwarded} of {len(dataset.routes)}"
        )
        # Warm-up: estimates per route, from both modes, alternating.
        estimates: dict[str, float] = {}
        for name, path in dataset.routes.items():
            times: list[float] = []
            deadline = time.monotonic() + 30
            for index in range(20):
                for target in (ts, py) if index % 2 == 0 else (py, ts):
                    times.append(request(target, path)[2] * 1000)
                if time.monotonic() > deadline:
                    break
            estimates[name] = statistics.median(times)
        result["memory"]["steady"] = memory(ts, py)
        MEMORY.clear()
        cpu_before = ps_snapshot(ts.pids() + py.pids())
        counts = {"ts": 0, "py": 0}
        result["ports_seen"] = sorted(remote_ports(ts.pids() + py.pids()))
        for name, path in dataset.routes.items():
            log(f"  {name}  (warm estimate {estimates[name]:.2f} ms, path {path[:90]})")
            cells = {}
            for concurrency in CONCURRENCY:
                cell = measure_cell(
                    pool,
                    ts,
                    py,
                    path,
                    concurrency,
                    estimates[name],
                    budget_s=budget_s,
                    min_pairs=8,
                    max_pairs=80,
                    log=log,
                )
                counts["ts"] += cell["n"]["ts"]
                counts["py"] += cell["n"]["py"]
                cells[str(concurrency)] = cell
            result["routes"][name] = {"path": path, "cells": cells, "estimate_ms": estimates[name]}
            result["ports_seen"] = sorted(set(result["ports_seen"]) | remote_ports(ts.pids() + py.pids()))
        cpu_after = ps_snapshot(ts.pids() + py.pids())
        result["memory"]["after"] = memory(ts, py)
        result["memory"]["during"] = list(MEMORY)
        result["cpu"] = {
            "requests": counts,
            "ts_node_s": round(cpu_after[ts.node_pid]["cpu_s"] - cpu_before[ts.node_pid]["cpu_s"], 2),
            "py_node_s": round(cpu_after[py.node_pid]["cpu_s"] - cpu_before[py.node_pid]["cpu_s"], 2),
            "py_child_s": round(cpu_after[py.child_pid]["cpu_s"] - cpu_before[py.child_pid]["cpu_s"], 2)
            if py.child_pid in cpu_after and py.child_pid in cpu_before
            else None,
        }
        if all("instructions" in cpu_after.get(pid, {}) for pid in ts.pids() + py.pids()):
            for label, pid in (("ts_node", ts.node_pid), ("py_node", py.node_pid), ("py_child", py.child_pid)):
                assert pid is not None
                result["cpu"][f"{label}_instructions"] = (
                    cpu_after[pid]["instructions"] - cpu_before[pid]["instructions"]
                )
        result["served_after"] = served(py)
    finally:
        pool.shutdown()
        stop(ts)
        stop(py)
    shared = ({11434, 19530} & set(result["ports_seen"])) | SEEN_PORTS
    result["shared_ports_seen"] = sorted(shared)
    if shared:
        log(f"  !! connections to {shared} seen")
    # Cold: one restart of both servers per sample, the route asked first.
    if cold:
        for name, path in dataset.routes.items():
            samples: dict[str, list[float]] = {"ts": [], "py": []}
            statuses: set[int] = set()
            for repeat in range(cold):
                ts = start(node, dataset, stubs, "ts")
                py = start(node, dataset, stubs, "py")
                result["startup"].append({"ts": ts.started, "py": py.started})
                try:
                    for target in (ts, py) if repeat % 2 == 0 else (py, ts):
                        status, _, seconds = request(target, path)
                        statuses.add(status)
                        samples[target.mode].append(round(seconds * 1000, 2))
                finally:
                    stop(ts)
                    stop(py)
            result["cold"][name] = {**samples, "statuses": sorted(statuses)}
            log(f"  cold {name}: ts {samples['ts']} | py {samples['py']} ms (statuses {sorted(statuses)})")
    (out / f"{dataset.group}-{dataset.size}.json").write_text(json.dumps(result, indent=1))
    return result


MEMORY: list[dict[str, float | None]] = []  # one sample after each block pair of a run


def memory(ts: Target, py: Target, key: str = "footprint_mib") -> dict[str, float | None]:
    """The budget's memory: phys_footprint where the system gives it (else RSS), with RSS and the peaks beside it."""
    snap = ps_snapshot(ts.pids() + py.pids())
    if not all(key in value for value in snap.values()):
        key = "rss_mib"

    def of(pid: int | None, what: str = key) -> float | None:
        return snap.get(pid or -1, {}).get(what)

    ts_node, py_node, child = of(ts.node_pid), of(py.node_pid), of(py.child_pid)
    total = (py_node or 0) + (child or 0) if py_node is not None else None
    out: dict[str, float | None] = {
        "measure": 1.0 if key == "footprint_mib" else 0.0,
        "ts_node_mib": ts_node,
        "py_node_mib": py_node,
        "py_child_mib": child,
        "py_total_mib": total,
        "ratio": round(total / ts_node, 4) if total and ts_node else None,
        "child_share_of_budget": round(child / (0.25 * ts_node), 4) if child and ts_node else None,
        "load1": loadavg()[0],
    }
    for what in ("rss_mib", "peak_footprint_mib"):
        out[f"ts_node_{what}"], out[f"py_node_{what}"], out[f"py_child_{what}"] = (
            of(ts.node_pid, what),
            of(py.node_pid, what),
            of(py.child_pid, what),
        )
    return out


def memory_run(node: str, dataset: Dataset, stubs: Stubs, repeats: int, log: Callable[[str], None]) -> dict[str, Any]:
    """Memory alone, repeated over fresh starts: start both servers, ask every route (concurrency 1, then one block of
    8 at once, alternating the servers), let them settle, then read each process's footprint and its peak."""
    samples: list[dict[str, Any]] = []
    pool = ThreadPoolExecutor(max_workers=8)
    try:
        for repeat in range(repeats):
            ts = start(node, dataset, stubs, "ts")
            py = start(node, dataset, stubs, "py")
            try:
                idle = memory(ts, py)
                for path in dataset.routes.values():
                    for round_ in range(3):
                        for target in (ts, py) if (repeat + round_) % 2 == 0 else (py, ts):
                            request(target, path)
                    for target in (ts, py) if repeat % 2 == 0 else (py, ts):
                        run_block(pool, target, path, 8, 1)
                settled = []
                for _ in range(3):
                    time.sleep(1.5)
                    settled.append(memory(ts, py))
                sample = {"idle": idle, "settled": settled[-1], "settled_all": settled}
                samples.append(sample)
                last = settled[-1]
                log(
                    f"  memory {repeat + 1}/{repeats}: idle ratio {idle['ratio']}, after the routes: TS node "
                    f"{last['ts_node_mib']:.0f}, Py node {last['py_node_mib']:.0f} + child {last['py_child_mib']:.0f} "
                    f"MiB (ratio {last['ratio']}); peaks TS {last['ts_node_peak_footprint_mib']:.0f}, Py "
                    f"{last['py_node_peak_footprint_mib']:.0f} + {last['py_child_peak_footprint_mib']:.0f}"
                )
            finally:
                stop(ts)
                stop(py)
    finally:
        pool.shutdown()
    return {"group": dataset.group, "size": dataset.size, "samples": samples}


# ---------------------------------------------------------------------------------------------------------------------
# Profiling: the app under cProfile with timing spans, Node under --cpu-prof


PROBE_SPANS_ENV = "BENCH_SPANS"
PROBE_PROFILE_ENV = "BENCH_PROFILE"


def probe_child() -> int:
    """Runs as the Python app (OMB_PYTHON_BIN is a wrapper that execs this): times its parts, then runs the sidecar.

    Benchmark tooling only: the app's own code is unchanged; this wraps functions at run time."""
    import cProfile
    import functools
    import inspect

    spans_path = os.environ.pop(PROBE_SPANS_ENV)
    profile_path = os.environ.pop(PROBE_PROFILE_ENV)
    lock = threading.Lock()
    spans: list[str] = []

    def note(name: str, began: float, ended: float, **extra: object) -> None:
        line = json.dumps({"name": name, "t": began, "ms": round((ended - began) * 1000, 4), **extra})
        with lock:
            spans.append(line)

    def wrap(owner: Any, attribute: str, name: str, sizer: Callable[..., dict[str, object]] | None = None) -> None:
        original = getattr(owner, attribute)
        if inspect.iscoroutinefunction(original):

            @functools.wraps(original)
            async def timed_async(*args: Any, **kwargs: Any) -> Any:
                began = time.perf_counter()
                value = await original(*args, **kwargs)
                note(name, began, time.perf_counter(), **(sizer(args, kwargs, value) if sizer else {}))
                return value

            setattr(owner, attribute, timed_async)
        else:

            @functools.wraps(original)
            def timed(*args: Any, **kwargs: Any) -> Any:
                began = time.perf_counter()
                value = original(*args, **kwargs)
                note(name, began, time.perf_counter(), **(sizer(args, kwargs, value) if sizer else {}))
                return value

            setattr(owner, attribute, timed)

    from clinicle_app import app as app_module
    from clinicle_app import sidecar
    from clinicle_app.core import host as host_module
    from clinicle_app.core import js_response
    from clinicle_app.knowledgebase import routes as kb_routes
    from clinicle_app.records import routes as records_routes
    from clinicle_app.traces import service as trace_service
    from clinicle_app.usage import routes as usage_routes

    original_ask = host_module.HostClient.ask

    async def ask(self: Any, rid: str, path: str, question: dict[str, object]) -> dict[str, object]:
        began = time.perf_counter()
        sent = len(json.dumps(question))
        try:
            answer = await original_ask(self, rid, path, question)
        except Exception as error:
            cause = error.__cause__ or error
            note("host-error" + path, began, time.perf_counter(), error=f"{type(cause).__name__}: {cause}"[:300])
            raise
        note("host" + path, began, time.perf_counter(), sent=sent, got=len(json.dumps(answer)))
        return answer

    host_module.HostClient.ask = ask  # type: ignore[method-assign]
    wrap(js_response.JsJSONResponse, "render", "json-encode", lambda a, k, v: {"bytes": len(v)})
    for module, names in (
        (
            records_routes,
            [
                "read_decisions",
                "read_decision_range",
                "read_admin_activity_range",
                "decisions_csv",
                "activity_csv",
                "activity_entries",
            ],
        ),
        (usage_routes, ["read_usage", "summarize_usage", "usage_csv"]),
        (trace_service, ["link_turns", "read_spans", "trace_turn"]),
        (kb_routes, ["document_rows"]),
    ):
        for attribute in names:
            if hasattr(module, attribute):
                wrap(module, attribute, f"{module.__name__.rsplit('.', 2)[-2]}.{attribute}")
    wrap(trace_service.TraceLedger, "rows", "traces.ledger.rows")
    wrap(kb_routes.KnowledgeEndpoint, "_read_here", "knowledge.store-read")
    for endpoint in (
        "RecordsEndpoint",
        "UsageEndpoint",
        "TracesEndpoint",
        "KnowledgeEndpoint",
        "AnnouncementsEndpoint",
    ):
        owner = getattr(app_module, endpoint, None)
        if owner is not None and hasattr(owner, "respond"):
            wrap(owner, "respond", f"handler.{endpoint}")
    original_create = sidecar.create_app

    def create_app(*args: Any, **kwargs: Any) -> Any:
        inner = original_create(*args, **kwargs)

        async def timed_app(scope: Any, receive: Any, send: Any) -> None:
            if scope.get("type") != "http":
                await inner(scope, receive, send)
                return
            began = time.perf_counter()
            await inner(scope, receive, send)
            note("app.request", began, time.perf_counter(), path=scope.get("path"))

        return timed_app

    sidecar.create_app = create_app  # type: ignore[assignment]
    profiler = cProfile.Profile() if profile_path else None
    if profiler:
        profiler.enable()
    try:
        code = sidecar.main()
    finally:
        if profiler:
            profiler.disable()
            profiler.dump_stats(profile_path)
        Path(spans_path).write_text("\n".join(spans) + "\n")
    return code


def profile_route(node: str, args: argparse.Namespace, log: Callable[[str], None]) -> None:
    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    stubs = Stubs.start()
    try:
        dataset = build_dataset(node, args.group, args.size, Path(args.work), stubs)
        name = next(route for route in dataset.routes if route == args.route or route.endswith(args.route))
        path = dataset.routes[name]
        tag = re.sub(r"[^\w]+", "_", f"{args.group}_{args.size}_{name}").strip("_")
        spans_file, profile_file = out / f"{tag}.spans.jsonl", out / f"{tag}.pstats"
        # Two Python-mode runs: timing spans alone (their cost is small, so their times stand), then under cProfile
        # (which slows the app about threefold; for where the time goes, not how much).
        wrappers: dict[str, Path] = {}
        for run, profiled in (("py", ""), ("py-cprofile", str(profile_file))):
            wrapper = out / f"{tag}.{run}.python.sh"
            spans_of_run = spans_file if run == "py" else out / f"{tag}.cprofile-spans.jsonl"
            wrapper.write_text(
                "#!/bin/sh\n"
                f"export {PROBE_SPANS_ENV}='{spans_of_run}' {PROBE_PROFILE_ENV}='{profiled}'\n"
                f"exec '{sys.executable}' '{Path(__file__).resolve()}' probe-child \"$@\"\n"
            )
            wrapper.chmod(0o755)
            wrappers[run] = wrapper
        # Node under --cpu-prof, through a `node` of its own (the launcher puts its folder first on PATH).
        node_dir = out / f"{tag}.node"
        node_dir.mkdir(exist_ok=True)
        (node_dir / "node").write_text(
            f"#!/bin/sh\nexec '{node}' --cpu-prof --cpu-prof-dir='{out / (tag + '.cpuprofile')}' \"$@\"\n"
        )
        (node_dir / "node").chmod(0o755)
        results: dict[str, Any] = {"route": name, "path": path}
        for run in ("ts", "py", "py-cprofile"):
            mode = "ts" if run == "ts" else "py"
            target = start(str(node_dir / "node"), dataset, stubs, mode, python_bin=str(wrappers.get(run, "")))
            try:
                for _ in range(5):
                    request(target, path)
                began = time.perf_counter()
                times: list[float] = []
                status, body = 0, b""
                for _ in range(args.requests):
                    status, body, seconds = request(target, path)
                    times.append(round(seconds * 1000, 3))
                ended = time.perf_counter()
                results[run] = {
                    "client_ms": times,
                    "wall_s": round(ended - began, 3),
                    "window": [began, ended],
                    "bytes": len(body),
                    "status": status,
                    "load": loadavg(),
                    "node_pid": target.node_pid,
                    "child_pid": target.child_pid,
                }
            finally:
                stop(target)
            log(f"{run}: median {statistics.median(times):.2f} ms over {len(times)} sequential")
        (out / f"{tag}.client.json").write_text(json.dumps(results, indent=1))
        log(f"wrote {spans_file}, {profile_file}, {out / (tag + '.cpuprofile')}")
        print(analyze(out, tag))
    finally:
        stubs.stop()


def analyze(out: Path, tag: str) -> str:
    """What one profiled route's time went to: the client's view, the app's spans, cProfile, and Node's CPU profile."""
    import pstats
    from io import StringIO

    client = json.loads((out / f"{tag}.client.json").read_text())
    lines = [f"## {client['route']}  ({client['path'][:100]})", ""]
    ts_ms, py_ms = client["ts"]["client_ms"], client["py"]["client_ms"]
    lines.append(
        f"client, sequential: TS median {statistics.median(ts_ms):.2f} ms (p95 {percentile(ts_ms, 0.95):.2f}), "
        f"Python mode median {statistics.median(py_ms):.2f} ms (p95 {percentile(py_ms, 0.95):.2f}); "
        f"reply {client['py']['bytes']} B; load {client['py']['load']}"
    )
    low, high = client["py"]["window"]
    spans = [json.loads(line) for line in (out / f"{tag}.spans.jsonl").read_text().splitlines() if line.strip()]
    spans = [span for span in spans if low <= span["t"] <= high]
    requests = [span for span in spans if span["name"] == "app.request" and span.get("path") != "/api/python/health"]
    count = max(1, len(requests))
    lines.append(f"app spans over {len(requests)} requests (per request: median of the request's total; calls):")
    by_request: dict[str, list[float]] = {}
    calls: dict[str, int] = {}
    sizes: dict[str, list[int]] = {}
    for request_span in requests:
        start_t, end_t = request_span["t"], request_span["t"] + request_span["ms"] / 1000
        inside = [span for span in spans if start_t <= span["t"] <= end_t and span is not request_span]
        totals: dict[str, float] = {}
        for span in inside:
            totals[span["name"]] = totals.get(span["name"], 0.0) + span["ms"]
            calls[span["name"]] = calls.get(span["name"], 0) + 1
            if "sent" in span:
                sizes.setdefault(span["name"], []).extend([span["sent"], span["got"]])
        totals["app.request"] = request_span["ms"]
        for name, value in totals.items():
            by_request.setdefault(name, []).append(value)
    for name, values in sorted(by_request.items(), key=lambda item: -statistics.median(item[1])):
        extra = ""
        if name in sizes:
            sent, got = sizes[name][0::2], sizes[name][1::2]
            extra = f"; sends {statistics.median(sent):,.0f} B, gets {statistics.median(got):,.0f} B"
        lines.append(
            f"  {name:<34} {statistics.median(values):9.2f} ms   x{calls.get(name, len(values)) / count:.1f}{extra}"
        )
    if requests:
        app = statistics.median(span["ms"] for span in requests)
        lines.append(
            f"  outside the app (Node gate, forward, socket, reply re-parse and re-encode): "
            f"{statistics.median(py_ms) - app:.2f} ms at the median"
        )
    profiled = client.get("py-cprofile")
    if profiled and (out / f"{tag}.pstats").exists():
        per = len(profiled["client_ms"]) + 5
        for order, title, keep in (
            ("tottime", "own time", lambda line: True),
            ("cumulative", "cumulative, the app's own functions", lambda line: "clinicle_app" in line),
        ):
            stats_out = StringIO()
            stats = pstats.Stats(str(out / f"{tag}.pstats"), stream=stats_out)
            stats.sort_stats(order).print_stats(400 if order == "cumulative" else 16)
            rows = [line for line in stats_out.getvalue().splitlines() if re.match(r"\s+\d", line) and keep(line)]
            lines.append("")
            lines.append(
                f"cProfile, a separate run of {per} requests (median {statistics.median(profiled['client_ms']):.1f}"
                f" ms under the profiler); top by {title}:"
            )
            lines.extend("  " + re.sub(r"/\S*/(src/clinicle_app|lib/python3\.\d+)/", "", line) for line in rows[:16])
    for run in ("ts", "py"):
        profiles = sorted((out / f"{tag}.cpuprofile").glob(f"*.{client[run]['node_pid']}.*.cpuprofile"))
        if not profiles:
            lines.append(f"Node CPU profile ({run}): none written")
            continue
        lines.append("")
        lines.append(f"Node CPU profile, {run} mode, the timed requests only (per request, top by own time):")
        lines.extend(
            "  " + line
            for line in node_profile_top(profiles[-1], 14, client[run]["window"], len(client[run]["client_ms"]))
        )
    return "\n".join(lines)


def node_profile_top(path: Path, top: int, window: list[float], requests: int) -> list[str]:
    """Own time per function from a V8 .cpuprofile, over the samples in `window` (perf_counter seconds; V8's clock and
    Python's are both the host's monotonic clock on macOS), divided by the requests made in it."""
    profile = json.loads(path.read_text())
    nodes = {node["id"]: node for node in profile["nodes"]}
    own: dict[int, float] = {}
    at = profile["startTime"]
    low, high = window[0] * 1e6, window[1] * 1e6
    inside = 0
    for sample, delta in zip(profile["samples"], profile["timeDeltas"], strict=True):
        at += delta
        if low <= at <= high:
            inside += 1
            own[sample] = own.get(sample, 0.0) + delta / 1000
    note = ""
    if not inside:  # the clocks did not line up: the whole run instead
        note = " (window not found: whole run)"
        requests = 1
        for sample, delta in zip(profile["samples"], profile["timeDeltas"], strict=True):
            own[sample] = own.get(sample, 0.0) + delta / 1000
    grouped: dict[str, float] = {}
    for node_id, ms in own.items():
        frame = nodes[node_id]["callFrame"]
        where = Path(frame.get("url") or "").name
        key = (
            f"{frame.get('functionName') or '(anonymous)'} {where}:{frame.get('lineNumber', 0) + 1}"
            if where
            else (frame.get("functionName") or "(anonymous)")
        )
        grouped[key] = grouped.get(key, 0.0) + ms
    busy = {key: ms for key, ms in grouped.items() if key not in ("(idle)", "(program)")}
    total = sum(busy.values())
    rows = sorted(busy.items(), key=lambda item: -item[1])[:top]
    return [f"{ms / requests:9.2f} ms {ms / total * 100:5.1f}%  {key}" for key, ms in rows] + [
        f"{total / requests:9.2f} ms busy per request{note}"
    ]


# ---------------------------------------------------------------------------------------------------------------------
# Report


def memory_line(moment: str, row: dict[str, Any]) -> str:
    measure = "footprint" if row.get("measure") else "RSS"
    ts_node, total, child = row["ts_node_mib"], row["py_total_mib"], row["py_child_mib"]
    ratio = total / ts_node
    return (
        f"{measure} {moment}: TS node {ts_node:.0f} MiB; Py node {row['py_node_mib']:.0f} + child {child:.0f}"
        f" = {total:.0f} MiB; ratio {ratio:.2f} ({'PASS' if ratio <= 1.25 else 'FAIL'});"
        f" child alone {child / (0.25 * ts_node) * 100:.0f}% of the 25% budget"
    )


def verdict(cell: dict[str, Any]) -> str:
    low, high = cell["ci95"]["ratio"]
    if high <= 1.10:
        return "PASS"
    if low > 1.10:
        return "FAIL"
    return "pass?" if cell["ratio_p95"] <= 1.10 else "fail?"


def report(directory: Path) -> str:
    lines: list[str] = []
    for group in GROUPS:
        for size in SIZES:
            path = directory / f"{group}-{size}.json"
            if not path.exists():
                continue
            result = json.loads(path.read_text())
            lines.append(f"### {group}, {size}")
            lines.append("")
            lines.append(
                "| route | c | TS p50 | TS p95 | TS max | Py p50 | Py p95 | Py max | p95 ratio (95% CI) | n each |"
                " non-200 TS / Py | load1 med (min-max) | latency |"
            )
            lines.append("|---|---|---|---|---|---|---|---|---|---|---|---|---|")
            for name, route in result["routes"].items():
                for concurrency, cell in route["cells"].items():
                    ci = cell["ci95"]["ratio"]
                    load = cell["load1"]
                    errors = {mode: {} for mode in ("ts", "py")}
                    for block in cell["blocks"]:
                        for status in block["statuses"]:
                            if status != 200:
                                errors[block["mode"]][status] = errors[block["mode"]].get(status, 0) + 1

                    def shown(counts: dict[int, int]) -> str:
                        return ", ".join(f"{count}x{status}" for status, count in sorted(counts.items())) or "0"

                    # A p95 at the 30 s forward timeout is censored there: the app's own time is longer.
                    lines.append(
                        f"| `{name}` | {concurrency} | {cell['ts']['p50']:.2f} | {cell['ts']['p95']:.2f} | "
                        f"{cell['ts']['max']:.1f} | {cell['py']['p50']:.2f} | {cell['py']['p95']:.2f} | "
                        f"{cell['py']['max']:.1f} | {cell['ratio_p95']:.2f} ({ci[0]:.2f}-{ci[1]:.2f}) | "
                        f"{cell['n']['ts']} | {shown(errors['ts'])} / {shown(errors['py'])} | "
                        f"{load['median']:.1f} ({load['min']:.1f}-{load['max']:.1f}) | {verdict(cell)} |"
                    )
            lines.append("")
            if result["cold"]:
                lines.append(
                    "| route (cold, first request after a start) | TS median ms (all) | Py median ms (all) | ratio |"
                )
                lines.append("|---|---|---|---|")
                for name, samples in result["cold"].items():
                    ts_median, py_median = statistics.median(samples["ts"]), statistics.median(samples["py"])
                    lines.append(
                        f"| `{name}` | {ts_median:.1f} ({', '.join(map(str, samples['ts']))}) |"
                        f" {py_median:.1f} ({', '.join(map(str, samples['py']))}) | {py_median / ts_median:.2f} |"
                    )
                lines.append("")
            for moment in ("steady", "after"):
                row = result["memory"].get(moment)
                if row:
                    lines.append(memory_line(moment, row))
            during: list[dict[str, Any]] = result["memory"].get("during") or []
            for label, how in (("median", statistics.median), ("max", max)):
                if during:
                    row = {
                        key: how([cast(float, sample[key]) for sample in during if sample.get(key) is not None])
                        for key in ("ts_node_mib", "py_node_mib", "py_child_mib", "py_total_mib")
                    }
                    row["measure"] = during[0].get("measure", 0.0)
                    lines.append(memory_line(f"during the run, {label} of {len(during)} samples", row))
            cpu = result["cpu"]
            if cpu:
                ts_count, py_count = cpu["requests"]["ts"], cpu["requests"]["py"]
                py_total = cpu["py_node_s"] + (cpu["py_child_s"] or 0)
                lines.append(
                    f"CPU over the warm run: TS node {cpu['ts_node_s']} s"
                    f" ({cpu['ts_node_s'] * 1000 / ts_count:.2f} ms/req); Py node {cpu['py_node_s']} s"
                    f" + child {cpu['py_child_s']} s ({py_total * 1000 / py_count:.2f} ms/req);"
                    f" {ts_count} requests each"
                )
            starts = result["startup"]
            if starts:
                node_ts = [s["ts"]["node_ready_s"] for s in starts]
                node_py = [s["py"]["node_ready_s"] for s in starts]
                child = [s["py"].get("python_ready_after_node_s", 0) for s in starts]
                lines.append(
                    f"Start ({len(starts)} launches each): node ready TS median {statistics.median(node_ts):.2f} s, "
                    f"Py mode {statistics.median(node_py):.2f} s; the app ready {statistics.median(child):.2f} s "
                    f"after Node (max {max(child):.2f} s)"
                )
            lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------------------------------------------------------------


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("run")
    run.add_argument("--out", required=True)
    run.add_argument("--work", default=WORK)
    run.add_argument("--groups", default=",".join(GROUPS))
    run.add_argument("--sizes", default=",".join(SIZES))
    run.add_argument("--cold", type=int, default=5)
    run.add_argument("--budget", type=float, default=150, help="seconds per route and concurrency at most")
    profile = commands.add_parser("profile")
    profile.add_argument("--out", required=True)
    profile.add_argument("--work", default=WORK)
    profile.add_argument("--group", required=True)
    profile.add_argument("--size", required=True)
    profile.add_argument("--route", required=True)
    profile.add_argument("--requests", type=int, default=40)
    mem = commands.add_parser("memory")
    mem.add_argument("--out", required=True)
    mem.add_argument("--work", default=WORK)
    mem.add_argument("--groups", default=",".join(GROUPS))
    mem.add_argument("--sizes", default=",".join(SIZES))
    mem.add_argument("--repeats", type=int, default=5)
    show = commands.add_parser("report")
    show.add_argument("directory")
    analysis = commands.add_parser("analyze")
    analysis.add_argument("directory")
    analysis.add_argument("tag")
    commands.add_parser("stubs-child")
    commands.add_parser("probe-child")
    args, _ = parser.parse_known_args()
    if args.command == "stubs-child":
        return stubs_child()
    if args.command == "probe-child":
        return probe_child()
    if args.command == "report":
        print(report(Path(args.directory)))
        return 0
    if args.command == "analyze":
        print(analyze(Path(args.directory), args.tag))
        return 0
    sys.path.insert(0, str(APP_DIR))
    from tests.contract.launcher import node_24

    node, reason = node_24()
    if node is None:
        print(reason, file=sys.stderr)
        return 1

    def log(line: str) -> None:
        print(time.strftime("%H:%M:%S ") + line, flush=True)

    if args.command == "profile":
        profile_route(node, args, log)
        return 0
    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    work = Path(args.work)
    work.mkdir(parents=True, exist_ok=True)
    stubs = Stubs.start()
    try:
        log(
            f"node {subprocess.run([node, '--version'], capture_output=True, text=True).stdout.strip()}, python "
            f"{sys.version.split()[0]}, {os.cpu_count()} cores, load {loadavg()}"
        )
        for group in args.groups.split(","):
            for size in args.sizes.split(","):
                dataset = build_dataset(node, group, size, work, stubs)
                try:
                    if args.command == "memory":
                        log(f"== memory {group} / {size}")
                        found = memory_run(node, dataset, stubs, args.repeats, log)
                        (out / f"memory-{group}-{size}.json").write_text(json.dumps(found, indent=1))
                    else:
                        run_size(node, dataset, stubs, out, cold=args.cold, budget_s=args.budget, log=log)
                finally:
                    shutil.rmtree(dataset.template, ignore_errors=True)
    finally:
        stubs.stop()
    print(memory_report(out) if args.command == "memory" else report(out))
    return 0


def memory_report(directory: Path) -> str:
    """Per group and size: medians (and ranges) over the fresh starts, of footprint after every route was asked."""
    lines = [
        "| group | size | starts | TS node | Py node | Py child | Py total | ratio med (min-max) | budget |"
        " child / 25% budget | peak TS node | peak Py node + child | peak ratio |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for group in GROUPS:
        for size in SIZES:
            path = directory / f"memory-{group}-{size}.json"
            if not path.exists():
                continue
            samples = [sample["settled"] for sample in json.loads(path.read_text())["samples"]]

            def med(key: str, samples: list[dict[str, Any]] = samples) -> float:
                return statistics.median(cast(float, sample[key]) for sample in samples)

            ratios = [cast(float, sample["ratio"]) for sample in samples]
            peaks = [
                (cast(float, s["py_node_peak_footprint_mib"]) + cast(float, s["py_child_peak_footprint_mib"]))
                / cast(float, s["ts_node_peak_footprint_mib"])
                for s in samples
            ]
            ratio = statistics.median(ratios)
            lines.append(
                f"| {group} | {size} | {len(samples)} | {med('ts_node_mib'):.0f} | {med('py_node_mib'):.0f} | "
                f"{med('py_child_mib'):.0f} | {med('py_total_mib'):.0f} | "
                f"{ratio:.2f} ({min(ratios):.2f}-{max(ratios):.2f})"
                f" | {'PASS' if max(ratios) <= 1.25 else 'FAIL' if min(ratios) > 1.25 else 'mixed'} | "
                f"{med('py_child_mib') / (0.25 * med('ts_node_mib')) * 100:.0f}% | "
                f"{med('ts_node_peak_footprint_mib'):.0f} | {med('py_node_peak_footprint_mib'):.0f} + "
                f"{med('py_child_peak_footprint_mib'):.0f} | {statistics.median(peaks):.2f} |"
            )
    return "\n".join(lines)


if __name__ == "__main__":
    with contextlib.suppress(KeyboardInterrupt):
        sys.exit(main())
