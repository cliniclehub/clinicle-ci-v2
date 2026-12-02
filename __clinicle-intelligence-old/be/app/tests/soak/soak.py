"""Everything at once: the real Node server with the Python app on, every shadowed library and every served route
group on, under a mixed synthetic load for a fixed time; and the same load with everything off, as the baseline.

    cd be/app
    uv run python -m tests.soak.soak --mode all-on --minutes 10 --out /tmp/soak-on
    uv run python -m tests.soak.soak --mode off --minutes 10 --out /tmp/soak-off
    uv run python -m tests.soak.soak --compare /tmp/soak-off/summary.json /tmp/soak-on/summary.json

What it starts (tests/contract/launcher.py's `launch`: a throwaway home and data folder under /tmp, the fake
Claude CLI):
- stubs on 127.0.0.1 (tests/soak/stubs.py): a local model server (Ollama's tags and embeddings, an OpenAI-compatible
  chat endpoint answered by a scripted model) and an in-memory Milvus. OMB_MILVUS_URL and every agent's model address
  point at them, so a run never reaches the shared Milvus at :19530 or Ollama at :11434; the sampler checks the
  server's sockets for either port all the way through and the summary says if it ever saw one.
- tests/soak/node_probe.mjs inside the server (NODE_OPTIONS=--import): the event loop's delay, memory, descriptors and
  every request made on the Python app's socket (shadow comparisons by library, forwarded routes), with statuses and
  durations. It changes nothing the server does.

The workspace (synthetic data only): the Chief on the local model with seven teammates, five of them with a Knowledge
Base (text, Markdown, CSV, a PDF, a synthetic clinical note), one on the fake hosted engine; routines of every kind
(daily, interval, cron, limit reset, once); the decision log, admin activity, usage ledger and span files the
contract tests seed (Aug-Sep 2026), plus the rows the run's own turns write.

The load, all at once for --minutes: Knowledge Base views and file texts, Ask, questions to the Chief (routed to
teammates, whose turns run on the stub), chat turns that call the `trigger` tool (a routine request card with its
"Next 3 runs" preview), routine schedule edits, creates and deletes, the served read routes (announcements, records,
usage, traces, knowledge-read), an SSE reader, and uploads and deletes between them (Node is still the writer).

Every 5 s the sampler records both processes' RSS, descriptors and threads, the server's loop delay from the probe,
and the time of a trivial route on each runtime (`/api/health` is Node's; `/api/python/health` goes through Node to the
app, so its extra time is the app's loop). At the end: the app's shadow counts, the server's own summaries of
comparisons it did not make, every error-looking log line, p50/p95 per route, and whether anything kept growing.
Written to --out as summary.json (and the raw samples, requests, probe lines and log).
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import random
import re
import shutil
import statistics
import subprocess
import sys
import threading
import time
from collections import Counter, defaultdict
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast

import httpx

from ..contract.launcher import REPO, TsServer, launch, node_24
from ..contract.test_records_contract import _seed as seed_records
from ..contract.test_shadow_contract import NOTE, _pdf_of
from ..contract.test_traces_contract import _seed as seed_traces
from .stubs import CHAT_MODEL, PREVIEW_MARK, MilvusStub, ModelStub

APP_DIR = REPO / "be" / "app"
PROBE = Path(__file__).with_name("node_probe.mjs")
ALL_ROUTES = "announcements,records,usage,traces,knowledge-read,knowledge-ask"
ALL_SHADOW = "deidentify,redact,route,chunk,rank,schedule,due,answer"
SAMPLE_EVERY_S = 5.0
FORBIDDEN_PORTS = (11434, 19530)
# Reads over the seeded months only (the contract tests' records, usage and traces), which no turn of the run writes:
# their bodies must not change during the run, nor between modes.
PARITY = [
    "/api/decisions.csv?from=2026-08-01&to=2026-10-31",
    "/api/admin-activity?from=2026-08-01&to=2026-10-31",
    "/api/admin-activity.csv?from=2026-08-01&to=2026-10-31",
    "/api/usage?from=2026-08-01&to=2026-09-30&groupBy=bot",
    "/api/usage?from=2026-08-01&to=2026-09-30&groupBy=day",
    "/api/usage.csv?from=2026-08-01&to=2026-09-30",
    "/api/usage/traces?from=2026-09-01&to=2026-09-30",
    "/api/usage/traces?from=2026-08-01&to=2026-08-31&limit=100",
]
PS = shutil.which("ps") or "/bin/ps"
LSOF = shutil.which("lsof") or "/usr/sbin/lsof"

TEAM: list[tuple[str, str, str, bool]] = [
    # name, title, description, has a Knowledge Base
    (
        "Rota",
        "Rota planner",
        "Knows the nursing rota, shift patterns, night shifts and who is on duty on each ward",
        True,
    ),
    ("Pharmacy", "Pharmacy lead", "Answers medicine questions: doses, dosing tables, interactions and stock", True),
    (
        "Infection",
        "Infection control",
        "Hand hygiene, isolation rooms, masks, cleaning schedules and outbreak rules",
        True,
    ),
    ("Billing", "Billing officer", "Consultation fees, invoices, insurance claims and payment plans", True),
    ("Facilities", "Facilities manager", "Rooms, equipment faults, porters, parking and building maintenance", True),
    ("People", "HR partner", "Leave policy, vacation requests, notice periods, training and contracts", False),
    ("Scribe", "Clinical scribe", "Writes up ward notes and discharge letters", False),
]
QUESTIONS = [
    "Who leads the night shift on ward 3 this week?",
    "What is the maximum paracetamol dose for a child of 20 kg?",
    "How long should staff wash their hands before entering isolation?",
    "How much does a follow-up consultation cost?",
    "The lift on floor two is broken, who fixes it?",
    "How much notice do vacation requests need and who approves them?",
    "When does the day shift start and when are masks changed?",
    "Which ward has the most nurses on duty on Friday?",
    "Is ibuprofen safe with warfarin?",
    "How often are isolation rooms cleaned?",
    "Can a patient pay a consultation in three instalments?",
    "Where can visitors park after eight in the evening?",
    "What is the dressing change schedule on ward 5?",
    "How many days of notice does a shift swap need?",
    "What does the insurance claim form need?",
    "Who orders new infusion pumps?",
]


def _paragraphs(rng: random.Random, topic: str, count: int) -> str:
    subjects = ["ward 1", "ward 2", "ward 3", "ward 4", "ward 5", "the clinic", "the day unit", "outpatients"]
    verbs = ["checks", "records", "reviews", "updates", "confirms", "reports", "signs", "prepares"]
    things = [
        "the rota",
        "the handover sheet",
        "the drug chart",
        "the cleaning log",
        "the invoice",
        "the fault report",
        "the visitor book",
        "the isolation list",
        "the stock list",
        "the training record",
    ]
    out: list[str] = []
    for n in range(count):
        sentences = [
            f"{topic.capitalize()} rule {n + 1}: on {rng.choice(subjects)} the duty nurse {rng.choice(verbs)} "
            f"{rng.choice(things)} every {rng.choice(['morning', 'evening', 'shift', 'week'])} at "
            f"{rng.randint(6, 21):02d}:{rng.choice(['00', '15', '30', '45'])}."
            for _ in range(rng.randint(4, 9))
        ]
        out.append(" ".join(sentences))
    return f"# {topic.capitalize()} handbook\n\n" + "\n\n".join(out) + "\n"


def _csv(rng: random.Random, rows: int) -> str:
    drugs = [
        "paracetamol",
        "ibuprofen",
        "amoxicillin",
        "omeprazole",
        "salbutamol",
        "metformin",
        "heparin",
        "ceftriaxone",
    ]
    lines = ["drug,adult dose,child dose per kg,route,max per day"]
    for _ in range(rows):
        drug = rng.choice(drugs)
        lines.append(
            f"{drug},{rng.choice([250, 400, 500, 1000])} mg,{rng.randint(5, 20)} mg/kg,"
            f"{rng.choice(['oral', 'iv', 'im'])},{rng.randint(2, 6)} doses"
        )
    return "\n".join(lines) + "\n"


def _files(rng: random.Random, topic: str, *, big: bool) -> list[tuple[str, str]]:
    files = [
        (f"{topic} handbook v{edition}.md", _paragraphs(rng, topic, rng.randint(12, 40 if big else 20)))
        for edition in (1, 2)
    ]
    files += [(f"{topic} notes {n}.txt", _paragraphs(rng, f"{topic} notes", rng.randint(3, 10))) for n in range(1, 5)]
    files.append((f"{topic} table.csv", _csv(rng, rng.randint(40, 160))))
    return files


def _client(server: TsServer, timeout: float | httpx.Timeout) -> httpx.Client:
    return httpx.Client(base_url=server.url, timeout=timeout)


@dataclass
class Recorder:
    started: float = field(default_factory=time.monotonic)
    lock: threading.Lock = field(default_factory=threading.Lock)
    rows: list[tuple[float, str, int, float]] = field(default_factory=list)

    def call(self, client: httpx.Client, label: str, method: str, path: str, **kwargs: Any) -> httpx.Response | None:
        begun = time.monotonic()
        try:
            response = client.request(method, path, **kwargs)
            status = response.status_code
        except httpx.HTTPError as error:
            response = None
            status = -1 if not isinstance(error, httpx.TimeoutException) else -2
        ms = (time.monotonic() - begun) * 1000
        with self.lock:
            self.rows.append((begun - self.started, label, status, ms))
            if status >= 500 or status < 0 or (status >= 400 and status not in (404, 409)):
                body = response.text[:300] if response is not None else "(no response)"
                self.errors[label][f"{status} {VOLATILE.sub('#', body)[:200]}"] += 1
                self.error_examples.setdefault(f"{label} {status}", f"{method} {path} -> {body}")
        return response

    errors: defaultdict[str, Counter[str]] = field(default_factory=lambda: defaultdict(Counter))
    error_examples: dict[str, str] = field(default_factory=dict)


@dataclass
class Workspace:
    chief: str
    team: dict[str, str]
    kb_bots: list[str]
    documents: dict[str, list[str]]
    routines: list[str]
    hosted: str
    trace_ids: list[str] = field(default_factory=list)
    lock: threading.Lock = field(default_factory=threading.Lock)


def _seed(model: ModelStub) -> Callable[[Path], None]:
    def seed(data_dir: Path) -> None:
        config = json.loads((data_dir / "config.json").read_text())
        config["instances"]["local"] = {
            "driver": "openai-compat",
            "displayName": "Ward model",
            "config": {"url": f"{model.url}/v1", "warmOnStart": False, "models": [CHAT_MODEL], "catalog": "ollama"},
        }
        (data_dir / "config.json").write_text(json.dumps(config, indent=2))
        seed_records(data_dir)
        seed_traces(data_dir)

    return seed


def _environment(
    mode: str, milvus: MilvusStub, probe_file: Path, routes: str = ALL_ROUTES, shadow: str = ALL_SHADOW
) -> dict[str, str]:
    env = {
        "OMB_MILVUS_URL": milvus.url,
        "VITEST": "true",
        "NODE_OPTIONS": f"--import={PROBE}",
        "OMB_SOAK_PROBE_FILE": str(probe_file),
        "OMB_SOAK_PROBE_EVERY_MS": str(int(SAMPLE_EVERY_S * 1000)),
    }
    if mode == "all-on":
        env |= {
            "OMB_PYTHON_APP": "1",
            "OMB_PYTHON_ROUTES": routes,
            "OMB_PYTHON_SHADOW": shadow,
            "OMB_PYTHON_BIN": str(APP_DIR / ".venv" / "bin" / "python"),
            "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }
    return env


def _build(server: TsServer, rng: random.Random) -> Workspace:
    with _client(server, 60) as client:
        chief = cast(str, client.get("/api/bots").json()["bots"][0]["id"])
        patched = client.patch(
            f"/api/bots/{chief}", json={"modelSelection": {"instanceId": "local", "model": CHAT_MODEL}}
        )
        assert patched.status_code == 200, patched.text
        team: dict[str, str] = {}
        for name, title, description, _ in TEAM:
            instance, model = ("claude", "claude-sonnet-5") if name == "Scribe" else ("local", CHAT_MODEL)
            created = client.post(
                "/api/bots",
                json={
                    "name": name,
                    "title": title,
                    "description": description,
                    "modelSelection": {"instanceId": instance, "model": model},
                },
            )
            assert created.status_code == 201, created.text
            team[name] = cast(str, created.json()["bot"]["id"])
        kb_bots = [team[name] for name, _, _, kb in TEAM if kb]
        documents: dict[str, list[str]] = {bot: [] for bot in [*kb_bots, team["Scribe"]]}
        for index, (name, _, _, kb) in enumerate(TEAM):
            if not kb and name != "Scribe":
                continue
            bot = team[name]
            assert client.put(f"/api/bots/{bot}/knowledge/enabled", json={"enabled": True}).status_code == 200
            files = [("ward note.txt", NOTE)] if name == "Scribe" else _files(rng, name.lower(), big=index < 2)
            for file_name, text in files:
                answer = client.post(f"/api/bots/{bot}/knowledge", json={"name": file_name, "text": text})
                assert answer.status_code == 200, answer.text
            if name != "Scribe":
                pages = [
                    f"{name} handbook, page {n}\n{_paragraphs(rng, name, 1).splitlines()[2][:300]}\nPage {n} of 4"
                    for n in range(1, 5)
                ]
                pdf = client.post(
                    f"/api/bots/{bot}/knowledge/pdf",
                    params={"name": f"{name} guide.pdf"},
                    content=_pdf_of(pages),
                    headers={"content-type": "application/pdf"},
                )
                assert pdf.status_code == 200, pdf.text
            view = client.get(f"/api/bots/{bot}/knowledge").json()
            documents[bot] = [cast(str, one["id"]) for one in view["documents"]]
        now = int(time.time() * 1000)
        soon = time.gmtime(time.time() + 180)
        rota, pharmacy = team["Rota"], team["Pharmacy"]
        schedules: list[tuple[str, str, dict[str, object]]] = [
            ("Morning huddle", rota, {"type": "daily", "time": "07:30", "weekdays": [1, 2, 3, 4, 5]}),
            (
                "Soon daily",
                pharmacy,
                {"type": "daily", "time": f"{soon.tm_hour:02d}:{soon.tm_min:02d}", "weekdays": [0, 1, 2, 3, 4, 5, 6]},
            ),
            ("Stock check", pharmacy, {"type": "interval", "everyMinutes": 5, "anchorAt": now}),
            (
                "Ward round",
                rota,
                {"type": "interval", "everyMinutes": 30, "anchorAt": now, "window": {"start": "08:00", "end": "18:00"}},
            ),
            (
                "Monthly audit",
                team["Infection"],
                {"type": "cron", "expression": "0 9 1 * *", "timeZone": "Asia/Kolkata"},
            ),
            ("Every five", team["Facilities"], {"type": "cron", "expression": "*/5 * * * *", "timeZone": "UTC"}),
            (
                "Second Monday",
                team["Billing"],
                {"type": "cron", "expression": "30 7 * * MON#2", "timeZone": "America/New_York"},
            ),
            ("Month end", team["Billing"], {"type": "cron", "expression": "0 18 L * *", "timeZone": "Europe/London"}),
            ("Weekday", rota, {"type": "cron", "expression": "0 9 1W * *", "timeZone": "Asia/Riyadh"}),
            ("Limit reset", rota, {"type": "limit_reset", "engine": "claude", "repeat": "once"}),
            ("Once", team["People"], {"type": "once", "at": now + 86_400_000}),
        ]
        routines: list[str] = []
        for name, bot, schedule in schedules:
            created = client.post(
                "/api/routines",
                json={"name": name, "prompt": f"{name}: summarise the ward state.", "botId": bot, "schedule": schedule},
            )
            assert created.status_code == 201, (name, created.text)
            routines.append(cast(str, created.json()["routine"]["id"]))
        return Workspace(chief, team, kb_bots, documents, routines, team["Scribe"])


CRON_EDITS = [
    "0 9 1 * *",
    "15 6 * * 1-5",
    "0 */2 * * *",
    "30 7 * * MON#2",
    "0 18 L * *",
    "5 4 * * SUN",
    "0 0 29 2 *",
    "*/20 9-17 * * 1-5",
    "0 12 15W * *",
    "0 9 31 4,6,9,11 *",
]
ZONES = [
    "UTC",
    "Asia/Riyadh",
    "America/New_York",
    "Europe/London",
    "Asia/Kolkata",
    "Australia/Lord_Howe",
    "America/Havana",
    "Pacific/Apia",
    "Asia/Tokyo",
]


class Load:
    def __init__(self, server: TsServer, space: Workspace, recorder: Recorder, rng_seed: int, mode: str) -> None:
        self.server = server
        self.space = space
        self.rec = recorder
        self.seed = rng_seed
        self.mode = mode
        self.stop = threading.Event()
        self.threads: list[threading.Thread] = []
        self.sse_frames = Counter[str]()
        self.notes = Counter[str]()
        # The writer's own uploads per agent, oldest first: it deletes them again, so a library stays under its cap.
        self._mine: dict[str, list[str]] = {}
        # PARITY's answers by digest: over the seeded months only, so each must have one digest all run, the same in
        # every mode.
        self.parity: defaultdict[str, Counter[str]] = defaultdict(Counter)
        self.parity_lock = threading.Lock()

    def start(self) -> None:
        workers: list[tuple[str, Callable[[httpx.Client, random.Random], None], int]] = [
            ("kb-view", self.kb_view, 3),
            ("kb-ask", self.kb_ask, 2),
            ("chief", self.chief, 1),
            ("chat", self.chat, 1),
            ("routines", self.routines, 1),
            ("served", self.served, 3),
            ("writer", self.writer, 1),
        ]
        for name, work, count in workers:
            for index in range(count):
                thread = threading.Thread(
                    target=self._run, args=(name, index, work), daemon=True, name=f"{name}-{index}"
                )
                self.threads.append(thread)
        self.threads.append(threading.Thread(target=self.sse, daemon=True, name="sse"))
        for thread in self.threads:
            thread.start()

    def join(self) -> None:
        self.stop.set()
        for thread in self.threads:
            thread.join(timeout=90)

    def _run(self, name: str, index: int, work: Callable[[httpx.Client, random.Random], None]) -> None:
        rng = random.Random(f"{self.seed}-{name}-{index}")
        with _client(self.server, 90) as client:
            while not self.stop.is_set():
                try:
                    work(client, rng)
                except Exception as error:  # a worker never dies: the error is counted
                    self.notes[f"{name} raised {type(error).__name__}: {str(error)[:120]}"] += 1
                    time.sleep(0.5)

    def _pause(self, low: float, high: float, rng: random.Random) -> None:
        self.stop.wait(rng.uniform(low, high))

    def _docs(self, bot: str) -> list[str]:
        with self.space.lock:
            return list(self.space.documents.get(bot, []))

    def kb_view(self, client: httpx.Client, rng: random.Random) -> None:
        roll = rng.random()
        bot = rng.choice([*self.space.kb_bots, self.space.hosted])
        if roll < 0.2:
            self.rec.call(client, "GET /api/knowledge-bases", "GET", "/api/knowledge-bases")
        elif roll < 0.6:
            response = self.rec.call(client, "GET /api/bots/:id/knowledge", "GET", f"/api/bots/{bot}/knowledge")
            if response is not None and response.status_code == 200:
                ids = [cast(str, one["id"]) for one in response.json().get("documents", [])]
                with self.space.lock:
                    self.space.documents[bot] = ids
        else:
            docs = self._docs(bot)
            if docs:
                self.rec.call(
                    client, "GET /api/bots/:id/knowledge/:doc", "GET", f"/api/bots/{bot}/knowledge/{rng.choice(docs)}"
                )
        self._pause(0.05, 0.3, rng)

    def kb_ask(self, client: httpx.Client, rng: random.Random) -> None:
        bot = rng.choice(self.space.kb_bots)
        self.rec.call(
            client,
            "POST /api/bots/:id/knowledge/ask",
            "POST",
            f"/api/bots/{bot}/knowledge/ask",
            json={"question": rng.choice(QUESTIONS)},
        )
        self._pause(0.3, 1.2, rng)

    def chief(self, client: httpx.Client, rng: random.Random) -> None:
        question = rng.choice(QUESTIONS)
        if rng.random() < 0.3:
            question = f"{question} And {rng.choice(QUESTIONS).lower()}"
        self.rec.call(
            client, "POST chief message", "POST", f"/api/bots/{self.space.chief}/messages", json={"text": question}
        )
        self._pause(3.0, 5.0, rng)

    def chat(self, client: httpx.Client, rng: random.Random) -> None:
        roll = rng.random()
        if roll < 0.45:
            bot = rng.choice([self.space.team["Rota"], self.space.team["People"], self.space.team["Facilities"]])
            subject = rng.choice(["rota", "stock", "audit"])
            text = f"Please set up a routine for the {subject} {rng.randint(1, 10**6)} {PREVIEW_MARK}"
            self.rec.call(
                client, "POST chat message (preview)", "POST", f"/api/bots/{bot}/messages", json={"text": text}
            )
        elif roll < 0.7:
            self.rec.call(
                client,
                "POST chat message (hosted)",
                "POST",
                f"/api/bots/{self.space.hosted}/messages",
                json={"text": f"Draft a discharge letter for bed {rng.randint(1, 40)}."},
            )
        else:
            bot = rng.choice(list(self.space.team.values()))
            self.rec.call(
                client, "POST chat message", "POST", f"/api/bots/{bot}/messages", json={"text": rng.choice(QUESTIONS)}
            )
        self._pause(3.0, 6.0, rng)

    def routines(self, client: httpx.Client, rng: random.Random) -> None:
        listed = self.rec.call(client, "GET /api/routines", "GET", "/api/routines")
        roll = rng.random()
        routine = rng.choice(self.space.routines)
        if roll < 0.55:
            schedule: dict[str, object]
            pick = rng.random()
            if pick < 0.6:
                schedule = {"type": "cron", "expression": rng.choice(CRON_EDITS), "timeZone": rng.choice(ZONES)}
            elif pick < 0.8:
                schedule = {
                    "type": "daily",
                    "time": f"{rng.randint(0, 23):02d}:{rng.choice(['00', '30'])}",
                    "weekdays": sorted(rng.sample(range(7), rng.randint(1, 7))),
                }
            else:
                schedule = {
                    "type": "interval",
                    "everyMinutes": rng.choice([15, 45, 90, 240]),
                    "anchorAt": int(time.time() * 1000),
                }
            self.rec.call(
                client, "PATCH /api/routines/:id", "PATCH", f"/api/routines/{routine}", json={"schedule": schedule}
            )
        elif roll < 0.7:
            bot = rng.choice(list(self.space.team.values()))
            created = self.rec.call(
                client,
                "POST /api/routines",
                "POST",
                "/api/routines",
                json={
                    "name": f"Temp {rng.randint(1, 10**6)}",
                    "prompt": "Check the cleaning log.",
                    "botId": bot,
                    "schedule": {"type": "cron", "expression": rng.choice(CRON_EDITS), "timeZone": rng.choice(ZONES)},
                },
            )
            if created is not None and created.status_code == 201:
                made = cast(str, created.json()["routine"]["id"])
                self._pause(1.0, 3.0, rng)
                self.rec.call(client, "DELETE /api/routines/:id", "DELETE", f"/api/routines/{made}")
        elif listed is not None and listed.status_code == 200:
            # The previews' routines (created by the trigger tool): kept to the newest ten.
            previews = [
                one for one in listed.json().get("routines", []) if str(one.get("name", "")).startswith("Soak preview")
            ]
            for one in sorted(previews, key=lambda one: cast(int, one.get("createdAt", 0)))[:-10]:
                self.rec.call(client, "DELETE /api/routines/:id", "DELETE", f"/api/routines/{one['id']}")
        self._pause(2.0, 4.0, rng)

    def served(self, client: httpx.Client, rng: random.Random) -> None:
        roll = rng.random()
        sept = "from=2026-09-01&to=2026-09-30"
        if rng.random() < 0.1:
            path = rng.choice(PARITY)
            response = self.rec.call(client, f"GET {path.split('?')[0]}", "GET", path)
            if response is not None:
                digest = hashlib.sha256(response.content).hexdigest()[:12]
                with self.parity_lock:
                    self.parity[path][f"{response.status_code} {digest}"] += 1
        elif roll < 0.08:
            self.rec.call(client, "GET /api/announcements", "GET", "/api/announcements")
        elif roll < 0.2:
            path = rng.choice(
                ["/api/decisions", "/api/decisions?limit=5", "/api/decisions.csv?from=2026-08-01&to=2026-11-30"]
            )
            self.rec.call(client, f"GET {path.split('?')[0]}", "GET", path)
        elif roll < 0.35:
            what = rng.choice(["", "&what=bot", "&what=approvals", "&what=data", "&what=config"])
            path = rng.choice(
                [
                    f"/api/admin-activity?from=2026-08-01&to=2026-11-30{what}",
                    "/api/admin-activity.csv?from=2026-08-01&to=2026-11-30",
                ]
            )
            self.rec.call(client, f"GET {path.split('?')[0]}", "GET", path)
        elif roll < 0.6:
            group = rng.choice(["bot", "model", "day", "user", "engine", "routine", "department"])
            path = rng.choice(
                [
                    f"/api/usage?groupBy={group}",
                    f"/api/usage?from=2026-08-01&to=2026-09-30&groupBy={group}",
                    "/api/usage.csv",
                    "/api/usage.csv?from=2026-08-01&to=2026-11-30",
                ]
            )
            self.rec.call(client, f"GET {path.split('?')[0]}", "GET", path)
        elif roll < 0.85:
            path = rng.choice(
                [
                    "/api/usage/traces",
                    f"/api/usage/traces?{sept}",
                    f"/api/usage/traces?{sept}&offset=1&limit=3",
                    "/api/usage/traces?limit=50",
                ]
            )
            response = self.rec.call(client, "GET /api/usage/traces", "GET", path)
            if response is not None and response.status_code == 200:
                roots = response.json().get("roots", [])
                with self.space.lock:
                    self.space.trace_ids = [
                        f"{one['id']}?at={one['startedAt']}" for one in roots if one.get("startedAt")
                    ][:40]
        else:
            with self.space.lock:
                ids = list(self.space.trace_ids)
            if ids:
                self.rec.call(client, "GET /api/usage/traces/:id", "GET", f"/api/usage/traces/{rng.choice(ids)}")
        self._pause(0.05, 0.25, rng)

    def writer(self, client: httpx.Client, rng: random.Random) -> None:
        bot = rng.choice(self.space.kb_bots)
        mine = self._mine.setdefault(bot, [])
        roll = rng.random()
        if roll < 0.15:
            pages = [
                f"Bulletin {rng.randint(1, 999)}, page {n}\n{_paragraphs(rng, 'bulletin', 1).splitlines()[2][:400]}"
                for n in range(1, rng.randint(2, 6))
            ]
            response = self.rec.call(
                client,
                "POST /api/bots/:id/knowledge/pdf",
                "POST",
                f"/api/bots/{bot}/knowledge/pdf",
                params={"name": f"bulletin {rng.randint(1, 10**6)}.pdf"},
                content=_pdf_of(pages),
                headers={"content-type": "application/pdf"},
            )
        else:
            name, text = (
                (f"memo {rng.randint(1, 10**6)}.csv", _csv(rng, rng.randint(10, 80)))
                if roll < 0.35
                else (f"memo {rng.randint(1, 10**6)}.md", _paragraphs(rng, "memo", rng.randint(2, 12)))
            )
            response = self.rec.call(
                client,
                "POST /api/bots/:id/knowledge",
                "POST",
                f"/api/bots/{bot}/knowledge",
                json={"name": name, "text": text},
            )
        if response is not None and response.status_code == 200:
            known = {cast(str, one["id"]) for one in response.json().get("documents", [])}
            new = sorted(known - set(self._docs(bot)) - set(mine))
            mine.extend(new)
            with self.space.lock:
                self.space.documents[bot] = sorted(known)
        while len(mine) > 6:
            old = mine.pop(0)
            self.rec.call(client, "DELETE /api/bots/:id/knowledge/:doc", "DELETE", f"/api/bots/{bot}/knowledge/{old}")
        self._pause(4.0, 8.0, rng)

    def sse(self) -> None:
        while not self.stop.is_set():
            try:
                with (
                    _client(self.server, httpx.Timeout(30, read=60)) as client,
                    client.stream("GET", "/api/events") as stream,
                ):
                    for line in stream.iter_lines():
                        if self.stop.is_set():
                            return
                        if line.startswith("data:"):
                            with contextlib.suppress(ValueError):
                                self.sse_frames[str(json.loads(line[5:]).get("kind"))] += 1
            except httpx.HTTPError as error:
                self.notes[f"sse {type(error).__name__}"] += 1
                self.stop.wait(1)


def _ps(pid: int) -> dict[str, int] | None:
    out = subprocess.run(
        [PS, "-o", "rss=,vsz=", "-p", str(pid)], capture_output=True, text=True, check=False
    ).stdout.split()
    return {"rss_kb": int(out[0]), "vsz_kb": int(out[1])} if len(out) >= 2 else None


def _threads(pid: int) -> int | None:
    out = subprocess.run([PS, "-M", "-p", str(pid)], capture_output=True, text=True, check=False).stdout.splitlines()
    return max(0, len(out) - 1) if out else None


def _lsof(pid: int) -> tuple[int | None, list[str]]:
    out = subprocess.run(
        [LSOF, "-n", "-P", "-p", str(pid)], capture_output=True, text=True, check=False
    ).stdout.splitlines()
    return (max(0, len(out) - 1) if out else None), [line for line in out if " TCP " in line]


def _python_pid(node_pid: int) -> int | None:
    rows = subprocess.run([PS, "-ax", "-o", "pid=,ppid=,command="], capture_output=True, text=True, check=False).stdout
    for row in rows.splitlines():
        parts = row.split(None, 2)
        if len(parts) == 3 and parts[1] == str(node_pid) and "clinicle_app" in parts[2]:
            return int(parts[0])
    return None


class Sampler:
    """Every 5 s: both processes' RSS, descriptors and threads, and the time of each runtime's trivial route. Every
    0.5 s between: the two trivial routes again, for the loop-delay percentiles of the window."""

    def __init__(self, server: TsServer, mode: str) -> None:
        self.server = server
        self.mode = mode
        self.samples: list[dict[str, object]] = []
        self.forbidden: list[str] = []
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True, name="sampler")
        self.started = time.monotonic()

    def start(self) -> None:
        self.thread.start()

    def join(self) -> None:
        self.stop.set()
        self.thread.join(timeout=30)

    def _run(self) -> None:
        node_pid = self.server.process.pid
        with _client(self.server, 30) as client:
            while not self.stop.is_set():
                window_end = time.monotonic() + SAMPLE_EVERY_S
                node_ms: list[float] = []
                python_ms: list[float] = []
                shadow: object = None
                served: object = None
                while time.monotonic() < window_end and not self.stop.is_set():
                    begun = time.monotonic()
                    with contextlib.suppress(httpx.HTTPError):
                        client.get("/api/health")
                        node_ms.append((time.monotonic() - begun) * 1000)
                    if self.mode == "all-on":
                        begun = time.monotonic()
                        with contextlib.suppress(httpx.HTTPError, ValueError):
                            answer = client.get("/api/python/health")
                            python_ms.append((time.monotonic() - begun) * 1000)
                            if answer.status_code == 200:
                                body = answer.json()
                                shadow, served = body.get("shadow"), body.get("served")
                    self.stop.wait(0.5)
                python_pid = _python_pid(node_pid) if self.mode == "all-on" else None
                node_fds, node_tcp = _lsof(node_pid)
                for line in node_tcp:
                    if any(f":{port}" in line for port in FORBIDDEN_PORTS):
                        self.forbidden.append(line)
                sample: dict[str, object] = {
                    "t": round(time.monotonic() - self.started, 1),
                    "node": {
                        **(_ps(node_pid) or {}),
                        "fds_lsof": node_fds,
                        "tcp": len(node_tcp),
                        "threads": _threads(node_pid),
                    },
                    "node_health_ms": _quantiles(node_ms),
                }
                if python_pid:
                    fds, _ = _lsof(python_pid)
                    sample["python"] = {
                        **(_ps(python_pid) or {}),
                        "pid": python_pid,
                        "fds_lsof": fds,
                        "threads": _threads(python_pid),
                    }
                    sample["python_health_ms"] = _quantiles(python_ms)
                    sample["shadow"] = shadow
                    sample["served_total"] = sum(cast(dict[str, int], served or {}).values())
                self.samples.append(sample)


def _quantiles(values: list[float]) -> dict[str, float] | None:
    if not values:
        return None
    ordered = sorted(values)

    def at(q: float) -> float:
        return round(ordered[min(len(ordered) - 1, round(q * (len(ordered) - 1)))], 2)

    return {"n": len(ordered), "p50": at(0.5), "p95": at(0.95), "p99": at(0.99), "max": round(ordered[-1], 2)}


def _settle(server: TsServer, quiet_s: float = 10, limit_s: float = 120) -> dict[str, Any] | None:
    """The app's counts once they stop changing (comparisons run after the answer, on their own)."""
    last: object = None
    since = time.monotonic()
    deadline = time.monotonic() + limit_s
    with _client(server, 30) as client:
        while time.monotonic() < deadline:
            try:
                body = client.get("/api/python/health").json()
            except (httpx.HTTPError, ValueError):
                return None
            counts = body.get("shadow")
            if counts != last:
                last, since = counts, time.monotonic()
            elif time.monotonic() - since > quiet_s:
                return cast(dict[str, Any], body)
            time.sleep(1)
    return None


LOG_INTERESTING = re.compile(
    r"error|exception|traceback|unhandled|uncaught|failed|crash|ECONN|EPIPE|EMFILE|ENOMEM|timed? ?out|warn|"
    r"differed|not compared|exited|restarting|SIGKILL|refused|stalled|leak",
    re.IGNORECASE,
)
VOLATILE = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b\d+(?:\.\d+)?\b|/tmp/omb-contract-\w+"
)


def _log_findings(log: str) -> dict[str, object]:
    lines = log.splitlines()
    kinds: Counter[str] = Counter()
    first: dict[str, str] = {}
    for line in lines:
        if not LOG_INTERESTING.search(line):
            continue
        key = VOLATILE.sub("#", line)[:220]
        kinds[key] += 1
        first.setdefault(key, line[:400])
    shadow_lines: dict[str, dict[str, str]] = defaultdict(dict)
    for line in lines:
        match = re.match(r"python-app: shadow (\w+) (differed|not compared)", line)
        if match:
            shadow_lines[match.group(1)][match.group(2)] = line  # the last one has the totals so far
    return {
        "lines": len(lines),
        "interesting": [{"count": count, "pattern": key, "example": first[key]} for key, count in kinds.most_common()],
        "shadow_last": shadow_lines,
        "tracebacks": [
            line[:400] for line in lines if "Traceback" in line or ("python-app: " in line and "Error" in line)
        ][:50],
    }


def _route_stats(rows: list[tuple[float, str, int, float]], minutes: float) -> dict[str, object]:
    by_label: dict[str, list[tuple[float, int, float]]] = defaultdict(list)
    for at, label, status, ms in rows:
        by_label[label].append((at, status, ms))
    out: dict[str, object] = {}
    for label, entries in sorted(by_label.items()):
        ok = [ms for _, status, ms in entries if 200 <= status < 300]
        every = [ms for _, _, ms in entries]
        per_minute: list[float | None] = []
        for minute in range(int(minutes) + 2):
            inside = sorted(
                ms for at, status, ms in entries if minute * 60 <= at < (minute + 1) * 60 and 200 <= status < 300
            )
            per_minute.append(
                round(inside[min(len(inside) - 1, round(0.95 * (len(inside) - 1)))], 1) if inside else None
            )
        out[label] = {
            "n": len(entries),
            "status": dict(Counter(str(status) for _, status, _ in entries)),
            "ok": _quantiles(ok),
            "all": _quantiles(every),
            "p95_by_minute": per_minute,
        }
    return out


def _trend(values: list[float]) -> dict[str, float] | None:
    """First, last, max and the least-squares slope per minute over the second half (after warm-up)."""
    if len(values) < 6:
        return None
    half = values[len(values) // 2 :]
    xs = [index * SAMPLE_EVERY_S / 60 for index in range(len(half))]
    mean_x, mean_y = statistics.fmean(xs), statistics.fmean(half)
    denominator = sum((x - mean_x) ** 2 for x in xs) or 1.0
    slope = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, half, strict=True)) / denominator
    return {
        "first": values[0],
        "mid": values[len(values) // 2],
        "last": values[-1],
        "max": max(values),
        "slope_per_min_2nd_half": round(slope, 3),
    }


def _series(samples: list[dict[str, object]], *path: str) -> list[float]:
    out: list[float] = []
    for sample in samples:
        value: object = sample
        for key in path:
            value = cast(dict[str, object], value).get(key) if isinstance(value, dict) else None
        if isinstance(value, int | float):
            out.append(float(value))
    return out


def _probe_lines(path: Path) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if path.exists():
        for line in path.read_text("utf-8", "replace").splitlines():
            with contextlib.suppress(ValueError):
                out.append(json.loads(line))
    return out


def _disk(data_dir: Path) -> dict[str, int]:
    sizes: dict[str, int] = {}
    for child in data_dir.iterdir():
        if child.name in ("tmp", ".cache", ".config", ".local"):
            continue
        if child.is_file():
            sizes[child.name] = child.stat().st_size
        elif child.is_dir():
            sizes[child.name + "/"] = sum(one.stat().st_size for one in child.rglob("*") if one.is_file())
    return dict(sorted(sizes.items(), key=lambda item: -item[1])[:25])


def run(
    mode: str, minutes: float, out: Path, seed: int, routes: str = ALL_ROUTES, shadow: str = ALL_SHADOW
) -> dict[str, object]:
    node, reason = node_24()
    if node is None:
        raise SystemExit(reason)
    out.mkdir(parents=True, exist_ok=True)
    probe_file = out / "probe.jsonl"
    probe_file.unlink(missing_ok=True)
    model, milvus = ModelStub(), MilvusStub()
    environment = _environment(mode, milvus, probe_file, routes, shadow)
    server = launch(node, environment, ready_timeout=90, seed=_seed(model))
    rng = random.Random(seed)
    summary: dict[str, object] = {
        "mode": mode,
        "minutes": minutes,
        "seed": seed,
        "node_pid": server.process.pid,
        "data_dir": str(server.data_dir),
        "routes": environment.get("OMB_PYTHON_ROUTES"),
        "shadow": environment.get("OMB_PYTHON_SHADOW"),
    }
    try:
        if mode == "all-on":
            deadline = time.monotonic() + 60
            with server.client() as client:
                while client.get("/api/python/health").status_code != 200:
                    if time.monotonic() > deadline:
                        raise SystemExit(f"the Python app did not start:\n{server.log_tail()}")
                    time.sleep(0.2)
        built = time.monotonic()
        space = _build(server, rng)
        summary["setup_s"] = round(time.monotonic() - built, 1)
        summary["workspace"] = {
            "chief": space.chief,
            "team": space.team,
            "documents": {k: len(v) for k, v in space.documents.items()},
            "routines": len(space.routines),
        }
        recorder = Recorder()
        sampler = Sampler(server, mode)
        load = Load(server, space, recorder, seed, mode)
        sampler.start()
        load.start()
        began = time.monotonic()
        began_epoch_ms = time.time() * 1000
        while time.monotonic() - began < minutes * 60:
            time.sleep(5)
            if server.process.poll() is not None:
                summary["server_exited"] = server.process.returncode
                break
        load.join()
        summary["load_s"] = round(time.monotonic() - began, 1)
        ended_epoch_ms = time.time() * 1000
        loaded_until = time.monotonic() - sampler.started
        settled = _settle(server) if mode == "all-on" else None
        sampler.join()
        summary["python_health_final"] = settled
        with server.client() as client:
            summary["routines_final"] = len(client.get("/api/routines").json().get("routines", []))
        summary["requests"] = _route_stats(recorder.rows, minutes)
        summary["requests_total"] = len(recorder.rows)
        summary["errors"] = {label: dict(counter.most_common(12)) for label, counter in recorder.errors.items()}
        summary["error_examples"] = recorder.error_examples
        summary["worker_notes"] = dict(load.notes)
        summary["sse_frames"] = dict(load.sse_frames.most_common(30))
        summary["parity"] = {path: dict(digests) for path, digests in sorted(load.parity.items())}
        summary["stubs"] = {"model": model.snapshot(), "milvus": milvus.snapshot()}
        summary["forbidden_connections"] = sampler.forbidden
        # Trends over the load only: the settle at the end is idle and would read as a fall.
        samples = [one for one in sampler.samples if cast(float, one["t"]) <= loaded_until]
        summary["trends"] = {
            "node_rss_kb": _trend(_series(samples, "node", "rss_kb")),
            "node_fds": _trend(_series(samples, "node", "fds_lsof")),
            "node_tcp": _trend(_series(samples, "node", "tcp")),
            "node_threads": _trend(_series(samples, "node", "threads")),
            "python_rss_kb": _trend(_series(samples, "python", "rss_kb")),
            "python_fds": _trend(_series(samples, "python", "fds_lsof")),
            "python_threads": _trend(_series(samples, "python", "threads")),
            "node_health_p95_ms": _trend(_series(samples, "node_health_ms", "p95")),
            "python_health_p95_ms": _trend(_series(samples, "python_health_ms", "p95")),
        }
        every_probe = _probe_lines(probe_file)
        probes = [one for one in every_probe if began_epoch_ms <= one["t"] <= ended_epoch_ms] or every_probe
        summary["probe"] = {
            "samples": len(probes),
            "lag_p99_ms": _trend([float(one["lag"]["p99"]) for one in probes if one.get("lag")]),
            "lag_max_ms": _trend([float(one["lag"]["max"]) for one in probes if one.get("lag")]),
            "lag_max_overall_ms": max((float(one["lag"]["max"]) for one in probes if one.get("lag")), default=None),
            "elu": _trend([float(one["elu"]) for one in probes if "elu" in one]),
            "heap_used": _trend([float(one["heapUsed"]) for one in probes]),
            "fds": _trend([float(one["fds"]) for one in probes if one.get("fds") is not None]),
            "resources_last": probes[-1].get("resources") if probes else None,
            "resources_max": _resource_max(probes),
            "sock_final": every_probe[-1].get("sock") if every_probe else None,
            "sock_in_flight_max": _in_flight_max(probes),
            "sock_durations": _sock_durations(probes),
            # The server's own counts per library (python-app/shadow.ts createShadow), at the end and once a minute.
            "shadow_counts_final": every_probe[-1].get("shadowCounts") if every_probe else None,
            "shadow_counts_by_minute": [one.get("shadowCounts") for one in probes[:: max(1, int(60 / SAMPLE_EVERY_S))]],
            # Where one call in twenty to the shadow hook came from (node_probe_hooks.mjs), by library.
            "shadow_callers": every_probe[-1].get("shadowCallers") if every_probe else None,
        }
        (out / "samples.json").write_text(json.dumps(sampler.samples, indent=1))
        (out / "requests.json").write_text(json.dumps(recorder.rows))
    finally:
        server.stop()
        log = server.log_tail(50_000_000)
        (out / "server.log").write_text(log, "utf-8")
        summary["log"] = _log_findings(log)
        with contextlib.suppress(OSError):
            summary["disk"] = _disk(server.data_dir)
        server.remove()
        model.close()
        milvus.close()
    # The probe writes one more line as the server exits: the counts after every comparison has ended.
    last = [one for one in _probe_lines(probe_file) if one.get("shadowCounts")]
    if last and isinstance(summary.get("probe"), dict):
        cast(dict[str, object], summary["probe"])["shadow_counts_at_exit"] = last[-1]["shadowCounts"]
    (out / "summary.json").write_text(json.dumps(summary, indent=1, default=str))
    return summary


def _resource_max(probes: list[dict[str, Any]]) -> dict[str, int]:
    out: dict[str, int] = {}
    for one in probes:
        for kind, count in cast(dict[str, int], one.get("resources") or {}).items():
            out[kind] = max(out.get(kind, 0), count)
    return out


def _in_flight_max(probes: list[dict[str, Any]]) -> dict[str, int]:
    out: dict[str, int] = {}
    for one in probes:
        for kind, count in cast(dict[str, int], (one.get("sock") or {}).get("inFlight") or {}).items():
            out[kind] = max(out.get(kind, 0), count)
    return out


def _sock_durations(probes: list[dict[str, Any]]) -> dict[str, dict[str, float]]:
    """Per kind, over the whole run: the worst window p95 and max, and the weighted median of window p50s."""
    out: dict[str, dict[str, float]] = {}
    for one in probes:
        for kind, stats in cast(dict[str, dict[str, float]], (one.get("sock") or {}).get("durations") or {}).items():
            entry = out.setdefault(kind, {"n": 0, "worst_p95": 0.0, "max": 0.0})
            entry["n"] += stats["n"]
            entry["worst_p95"] = round(max(entry["worst_p95"], stats["p95"]), 1)
            entry["max"] = round(max(entry["max"], stats["max"]), 1)
    return out


def compare(baseline_path: Path, all_on_path: Path) -> None:
    base = json.loads(baseline_path.read_text())
    on = json.loads(all_on_path.read_text())
    print(
        f"{'route':45} {'n off':>6} {'n on':>6} {'p50 off':>8} {'p50 on':>8} {'p95 off':>8} {'p95 on':>8}"
        "  status off | on"
    )
    labels = sorted(set(base["requests"]) | set(on["requests"]))
    for label in labels:
        left, right = base["requests"].get(label, {}), on["requests"].get(label, {})

        def q(side: dict[str, Any], key: str) -> str:
            stats = side.get("ok") or {}
            return f"{stats.get(key, '-')}"

        print(
            f"{label[:45]:45} {left.get('n', 0):>6} {right.get('n', 0):>6} {q(left, 'p50'):>8} {q(right, 'p50'):>8} "
            f"{q(left, 'p95'):>8} {q(right, 'p95'):>8}  {left.get('status')} | {right.get('status')}"
        )
    print()
    for key in (
        "node_rss_kb",
        "node_fds",
        "node_threads",
        "python_rss_kb",
        "python_fds",
        "python_threads",
        "node_health_p95_ms",
        "python_health_p95_ms",
    ):
        print(f"{key:24} off {base['trends'].get(key)}\n{'':24} on  {on['trends'].get(key)}")
    for key in ("lag_p99_ms", "lag_max_ms", "lag_max_overall_ms", "elu", "heap_used", "fds"):
        print(f"probe {key:18} off {base['probe'].get(key)}\n{'':24} on  {on['probe'].get(key)}")
    print()
    for path in sorted(set(base.get("parity", {})) | set(on.get("parity", {}))):
        left, right = base.get("parity", {}).get(path, {}), on.get("parity", {}).get(path, {})
        same = len(left) == 1 and set(left) == set(right)
        print(f"parity {'same' if same else 'DIFFERS':7} {path}: off {left} | on {right}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--mode", choices=["all-on", "off"], default="all-on")
    parser.add_argument("--minutes", type=float, default=10)
    parser.add_argument("--out", type=Path, default=Path("/tmp/omb-soak"))
    parser.add_argument("--seed", type=int, default=2026_11_25)
    parser.add_argument("--routes", default=ALL_ROUTES, help="all-on only: OMB_PYTHON_ROUTES (default: every group)")
    parser.add_argument("--shadow", default=ALL_SHADOW, help="all-on only: OMB_PYTHON_SHADOW (default: every library)")
    parser.add_argument("--compare", nargs=2, type=Path, metavar=("BASELINE", "ALL_ON"))
    args = parser.parse_args()
    if args.compare:
        compare(*args.compare)
        return
    if shutil.which("lsof") is None:
        print("lsof is needed for the descriptor counts", file=sys.stderr)
    summary = run(args.mode, args.minutes, args.out, args.seed, args.routes, args.shadow)
    brief = {
        key: summary.get(key) for key in ("mode", "load_s", "requests_total", "forbidden_connections", "server_exited")
    }
    print(json.dumps(brief, indent=1))
    health = cast(dict[str, Any] | None, summary.get("python_health_final"))
    if health:
        print(json.dumps(health.get("shadow"), indent=1))


if __name__ == "__main__":
    main()
