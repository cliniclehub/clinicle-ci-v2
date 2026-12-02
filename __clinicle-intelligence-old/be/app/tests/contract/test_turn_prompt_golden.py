"""Slice 10a: the prompt bytes the TypeScript server hands the engine, recorded before any port (spec section 6, 1).

The real Node server with the fake Claude CLI, synthetic bots. For each configuration the golden under
goldens/turn-prompts/ holds the launched system prompt (the stable half, byte for byte after normalisation), the
first message's volatile note, the message's own words, the MCP servers mounted, and what the preview route answers
(section ids, labels, byte counts and a SHA-256 of each section's normalised text; `plain` keeps its full text).

Normalised (turn_scene.py): the data folder, the checkout, ports, random ids and clock lines. A port compares its own
output after the same normalisation. `--record` rewrites from the TypeScript server: review that diff like an API
change. The built-in browser is off for every turn (its engine is installed on some machines only).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import subprocess
import threading
import time
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Final, cast

import httpx
import pytest

from .conftest import Golden
from .launcher import REPO
from .turn_scene import Normal, Scene, capture, wait_for

pytestmark = pytest.mark.contract

ARABIC_SOUL: Final = (
    "أنت مساعد تمريض في عيادة تجريبية. 🩺 اكتب المواعيد بصيغة ٢٤ ساعة.\n"
    "Keep astral characters as they are: \U0001d538\U0001d553\U0001d554, 👩🏽\u200d⚕️, 𐍈.\n- لا تذكر أسماء المرضى."
)
RULES: Final = 'Answer in the person\'s language. Quote "exactly" \\ keep backslashes. ✅ التزم بالإيجاز.'
SKILL: Final = (
    "---\nname: triage-notes\ndescription: Write a synthetic triage note in the clinic's layout.\n---\n\n"
    "# Triage notes\n\nUse the heading, then the vitals, then the plan.\n"
)


def preview(scene: Scene, bot_id: str, normal: Normal, full: bool) -> dict[str, object]:
    answer = scene.api("GET", f"/api/bots/{bot_id}/system-prompt")
    sections: list[object] = []
    total = 0
    for section in cast(list[dict[str, Any]], answer["sections"]):
        raw = cast(str, section["text"])
        assert section["bytes"] == len(raw.encode()), f"{section['id']}: bytes is not the UTF-8 length"
        text = normal.text(raw)
        size = len(text.encode())
        total += size
        row: list[object] = [section["id"], section["label"], size, hashlib.sha256(text.encode()).hexdigest()]
        sections.append([*row, text] if full else row)
    assert answer["totalBytes"] == sum(cast(int, s["bytes"]) for s in answer["sections"])
    assert answer["approxTokens"] == -(-answer["totalBytes"] // 4)
    # totalBytes here is of the normalised texts, so it does not move with the data folder's name.
    return {"sections": sections, "totalBytes": total, "heavy": answer["heavy"], "note": answer["note"]}


def turn(
    scene: Scene, bot: dict[str, Any], text: str, *, full: bool = False, phone_asked: bool = False, **extra: object
) -> dict[str, object]:
    normal = Normal(scene.server)
    shown = preview(scene, bot["id"], normal, full)
    seen = scene.say(bot, text, **extra)
    return {"turn": capture(scene, seen, Normal(scene.server), phone_asked=phone_asked), "preview": shown}


def launched_only(scene: Scene, seen: dict[str, Any]) -> dict[str, object]:
    return {"turn": capture(scene, seen, Normal(scene.server))}


# --- configurations on the shared server -----------------------------------------------------------------------------


def plain(scene: Scene) -> object:
    return turn(scene, scene.make_bot(), "Hello there.", full=True)


def persona_title(scene: Scene) -> object:
    return turn(scene, scene.make_bot(profile={"title": "Triage nurse"}), "Hello there.")


def persona_description(scene: Scene) -> object:
    return turn(scene, scene.make_bot(profile={"description": "Helps the synthetic ward with rotas."}), "Hello.")


def persona_unicode(scene: Scene) -> object:
    profile = {"name": "نور 🩺", "title": "ممرضة الفرز", "description": 'Says "hello" \\ and \U0001d538.'}
    return turn(scene, scene.make_bot(profile=profile), "مرحبا")


def default_bot(scene: Scene) -> object:
    chief = next(bot for bot in scene.bots() if bot.get("chiefOfStaff"))
    return turn(scene, chief, "What can you do?")


def soul_arabic(scene: Scene) -> object:
    return turn(scene, scene.make_bot(profile={"soul": ARABIC_SOUL}), "ما هي خطتك؟")


def soul_long(scene: Scene) -> object:
    soul = "\n".join(f"Rule {i}: keep synthetic ward note {i} short." for i in range(400))
    return turn(scene, scene.make_bot(profile={"soul": soul}), "Summarise your rules.")


def conversational(scene: Scene) -> object:
    return turn(scene, scene.make_bot(profile={"replyStyle": "conversational"}), "Hi!")


def _rules(scene: Scene, then: Callable[[], object]) -> object:
    scene.api("PATCH", "/api/config", {"everyBotRules": RULES})
    try:
        return then()
    finally:
        scene.api("PATCH", "/api/config", {"everyBotRules": ""})


def every_bot_rules(scene: Scene) -> object:
    return _rules(scene, lambda: turn(scene, scene.make_bot(), "Hello."))


def rules_soul_style(scene: Scene) -> object:
    profile = {"soul": ARABIC_SOUL, "replyStyle": "conversational", "title": "Coordinator"}
    return _rules(scene, lambda: turn(scene, scene.make_bot(profile=profile), "Hello."))


def user_profile(scene: Scene) -> object:
    about = "I run a synthetic clinic.\nTimes in 24h. <not a tag> ✅"
    scene.api("PATCH", "/api/config", {"profile": {"name": "Dr Sample", "aboutMe": about}})
    try:
        return turn(scene, scene.make_bot(), "Hello.")
    finally:
        scene.api("PATCH", "/api/config", {"profile": {"name": "", "aboutMe": ""}})


def setup_mode(scene: Scene) -> object:
    return turn(scene, scene.make_bot(), "/setup")


def bridged_tools(scene: Scene) -> object:
    scene.api("PATCH", "/api/config", {"features": {"agentsToolBridge": True}})
    try:
        result = turn(scene, scene.make_bot(), "Hello.")
        assert "find_tool and use_tool" in cast(dict[str, str], result["turn"])["system"]
        return result
    finally:
        scene.api("PATCH", "/api/config", {"features": {"agentsToolBridge": False}})


def working_folder(scene: Scene) -> object:
    folder = scene.server.data_dir / "synthetic-project"
    folder.mkdir(exist_ok=True)
    return turn(scene, scene.make_bot(patch={"cwd": str(folder)}), "List the files.")


def section_context(scene: Scene) -> object:
    bot = scene.make_bot(patch={"section": "Cardiology"})
    shared = {"text": "Cardiology runs Sunday to Thursday.\nغرفة ٣ للقسطرة."}
    scene.api("PUT", "/api/section-context?section=Cardiology", shared)
    return turn(scene, bot, "When are we open?")


def team_memory(scene: Scene) -> object:
    bot = scene.make_bot(patch={"section": "Radiology"})
    entry = {
        "kind": "decision",
        "name": "Reporting window",
        "detail": "Reports go out by 16:00.",
        "aliases": ["reports"],
    }
    scene.api("POST", "/api/team-memory?section=Radiology", entry)
    return turn(scene, bot, "When do reports go out?")


def teammates(scene: Scene) -> object:
    bot = scene.make_bot("Scout", patch={"section": "Ward"})
    scene.make_bot("Vega", profile={"title": "Pharmacy"}, patch={"section": "Ward"})
    scene.make_bot("Atlas", profile={"title": "Billing"}, patch={"section": "Office"})
    return turn(scene, bot, "Who is on the team?")


def mentions(scene: Scene) -> object:
    bot = scene.make_bot("Scout")
    other = scene.make_bot("Vega", profile={"title": "Pharmacy"})
    return turn(scene, bot, "Ask @Vega about stock.", mentions=[other["id"]])


def chief_of_staff(scene: Scene) -> object:
    scene.make_bot("Vega", profile={"title": "Pharmacy"}, patch={"section": "Ward"})
    bot = scene.make_bot("Chief", patch={"section": "Ward", "chiefOfStaff": True})
    return turn(scene, bot, "Plan the week.")


def memory_saved(scene: Scene) -> object:
    bot = scene.make_bot()
    note = "- Prefers short answers.\n- يفضل المواعيد صباحا.\n"
    scene.api("PUT", f"/api/bots/{bot['id']}/memory", {"text": note})
    return turn(scene, bot, "What do you remember?")


def memory_heavy(scene: Scene) -> object:
    bot = scene.make_bot(profile={"soul": "Keep notes. " * 1300})
    scene.api("PUT", f"/api/bots/{bot['id']}/memory", {"text": "- A synthetic fact worth keeping here.\n" * 260})
    result = turn(scene, bot, "Hello.")
    assert cast(dict[str, object], result["preview"])["heavy"] is True
    return result


def memory_off(scene: Scene) -> object:
    bot = scene.make_bot(patch={"memoryEnabled": False})
    scene.api("PUT", f"/api/bots/{bot['id']}/memory", {"text": "- Not to be read.\n"})
    return turn(scene, bot, "Hello.")


def approval_ask(scene: Scene) -> object:
    return turn(scene, scene.make_bot(patch={"approvalMode": "ask"}), "Hello.")


def approval_auto(scene: Scene) -> object:
    return turn(scene, scene.make_bot(patch={"approvalMode": "auto"}), "Hello.")


def approval_edits(scene: Scene) -> object:
    return turn(scene, scene.make_bot(patch={"approvalMode": "edits"}), "Hello.")


def skills_index(scene: Scene) -> object:
    if not any(skill["name"] == "triage-notes" for skill in scene.api("GET", "/api/skills-library")["skills"]):
        scene.api("POST", "/api/skills-library", {"text": SKILL})
        scene.api("PATCH", "/api/skills-library/triage-notes", {"enabled": True})
    bot = scene.make_bot()
    scene.api("PUT", f"/api/bots/{bot['id']}/skills-library", {"skills": ["triage-notes"]})
    return turn(scene, bot, "Write a triage note.")


def phone_skill(scene: Scene) -> object:
    """A message holding a bundled skill's trigger term: its instructions ride this turn."""
    result = turn(scene, scene.make_bot(), "Open the app on the phone.", phone_asked=True)
    assert 'openmaus-skill id="phone-harness"' in cast(dict[str, str], result["turn"])["volatileNote"]
    return result


def skill_authoring_off(scene: Scene) -> object:
    scene.api("PATCH", "/api/config", {"features": {"skillAuthoring": False}})
    try:
        return turn(scene, scene.make_bot(), "Hello.")
    finally:
        scene.api("PATCH", "/api/config", {"features": {"skillAuthoring": True}})


def custom_mcp(scene: Scene) -> object:
    server = {"name": "tracker", "type": "http", "url": "http://127.0.0.1:9/mcp"}
    scene.api("POST", "/api/mcp/servers", server)
    try:
        scene.api("PATCH", "/api/mcp/servers/tracker", {"enabled": True})
        bot = scene.make_bot(patch={"mcpServers": ["tracker"]})
        return turn(scene, bot, "List the issues.")
    finally:
        scene.api("DELETE", "/api/mcp/servers/tracker")


def second_turn_unchanged(scene: Scene) -> object:
    bot = scene.make_bot()
    scene.say(bot, "First message.")
    return launched_only(scene, scene.say(bot, "Second message."))


def second_turn_changed(scene: Scene) -> object:
    bot = scene.make_bot()
    scene.say(bot, "First message.")
    scene.api("PUT", f"/api/bots/{bot['id']}/memory", {"text": "- Now prefers Arabic.\n"})
    return launched_only(scene, scene.say(bot, "Second message."))


def webhook_source(scene: Scene) -> object:
    bot = scene.make_bot()
    made = scene.api(
        "POST", "/api/webhooks", {"botId": bot["id"], "name": "Synthetic hook", "prompt": "File the event."}
    )
    try:
        scene.forget_turns()
        scene.api("POST", f"/api/webhooks/{made['webhook']['id']}/test", {"item": 1, "note": "synthetic"})
        return launched_only(scene, scene.launched())
    finally:
        scene.api("DELETE", f"/api/webhooks/{made['webhook']['id']}")


def _bot_api(scene: Scene, bot: dict[str, Any]) -> object:
    on = scene.api("POST", f"/api/bots/{bot['id']}/bot-api", {"enabled": True})
    scene.forget_turns()
    with httpx.Client(timeout=40) as client:
        body = {"message": "What are your hours?"}
        answered = client.post(on["url"], headers={"authorization": f"Bearer {on['key']}"}, json=body)
    assert answered.status_code == 200, answered.text
    return launched_only(scene, scene.launched())


def bot_api_source(scene: Scene) -> object:
    return _bot_api(scene, scene.make_bot())


def bot_api_fenced_rich(scene: Scene) -> object:
    """A Bot API turn keeps only BOT_API_PARTS, whatever else the bot has."""
    bot = scene.make_bot(profile={"soul": ARABIC_SOUL, "replyStyle": "conversational"}, patch={"section": "Intake"})
    scene.api("PUT", f"/api/bots/{bot['id']}/memory", {"text": "- Private note.\n"})
    scene.make_bot("Vega", patch={"section": "Intake"})
    return _bot_api(scene, bot)


def _routine(scene: Scene, bot: dict[str, Any], **extra: object) -> object:
    body = {
        "botId": bot["id"],
        "name": "Synthetic round",
        "prompt": "Check the synthetic queue.",
        "schedule": {"type": "daily", "time": "03:00", "weekdays": [0, 1, 2, 3, 4, 5, 6]},
        **extra,
    }
    made = scene.api("POST", "/api/routines", body)["routine"]
    try:
        scene.forget_turns()
        scene.api("POST", f"/api/routines/{made['id']}/run")
        return launched_only(scene, scene.launched())
    finally:
        scene.api("DELETE", f"/api/routines/{made['id']}")


def routine_manual(scene: Scene) -> object:
    return _routine(scene, scene.make_bot())


def routine_read_and_draft(scene: Scene) -> object:
    """A confined run keeps only READ_AND_DRAFT_PARTS."""
    bot = scene.make_bot(profile={"soul": ARABIC_SOUL})
    scene.api("PUT", f"/api/bots/{bot['id']}/memory", {"text": "- A note.\n"})
    return _routine(scene, bot, access="read-and-draft")


CONFIGURATIONS: Final = (
    plain,
    persona_title,
    persona_description,
    persona_unicode,
    default_bot,
    soul_arabic,
    soul_long,
    conversational,
    every_bot_rules,
    rules_soul_style,
    user_profile,
    setup_mode,
    bridged_tools,
    working_folder,
    section_context,
    team_memory,
    teammates,
    mentions,
    chief_of_staff,
    memory_saved,
    memory_heavy,
    memory_off,
    approval_ask,
    approval_auto,
    approval_edits,
    skills_index,
    phone_skill,
    skill_authoring_off,
    custom_mcp,
    second_turn_unchanged,
    second_turn_changed,
    webhook_source,
    bot_api_source,
    bot_api_fenced_rich,
    routine_manual,
    routine_read_and_draft,
)


@pytest.fixture(scope="module", autouse=True)
def duckdb(node: str) -> None:
    """Every golden here mounts the Data tools, which the server offers only where DuckDB's native binding loads."""
    load = "require('node:module').createRequire(process.argv[1])('@duckdb/node-api')"
    anchor = str(REPO / "be" / "ai" / "server" / "data" / "engine.ts")
    done = subprocess.run([node, "-e", load, anchor], capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, (
        "DuckDB's native binding does not load, so the Data tools would drop out of every prompt and the goldens "
        f"would not match. Run pnpm install --frozen-lockfile for this platform.\n{done.stderr[-800:]}"
    )


@pytest.fixture(scope="module")
def scene(node: str) -> Iterator[Scene]:
    made = Scene(node, config={"features": {"skillsLibrary": True}})
    try:
        yield made
    finally:
        made.close()


def _check(golden: Golden, name: str, value: object) -> None:
    golden(f"turn-prompts/{name.replace('_', '-')}", value)


@pytest.mark.parametrize("configure", CONFIGURATIONS, ids=lambda one: one.__name__)
def test_turn_prompt(scene: Scene, golden: Golden, configure: Callable[[Scene], object]) -> None:
    seeded = {bot["id"] for bot in scene.bots() if bot.get("chiefOfStaff") and bot["name"] != "Chief"}
    try:
        _check(golden, configure.__name__, configure(scene))
    finally:
        scene.delete_bots(seeded)


# --- scheduled and startup runs: they need a restart with a routine already due --------------------------------------


@pytest.mark.parametrize(
    ("name", "access", "startup"),
    [
        ("routine_schedule", None, False),
        ("routine_startup", None, True),
        ("routine_schedule_read_and_draft", "read-and-draft", False),
    ],
)
def test_due_routine_prompt(node: str, golden: Golden, name: str, access: str | None, startup: bool) -> None:
    made = Scene(node)
    try:
        bot = made.make_bot()
        body = {
            "botId": bot["id"],
            "name": "Synthetic round",
            "prompt": "Check the synthetic queue.",
            "schedule": {"type": "interval", "everyMinutes": 1440, "anchorAt": 1_700_000_000_000},
            "runOnStartup": startup,
            **({"access": access} if access else {}),
        }
        made.api("POST", "/api/routines", body)

        def due(data_dir: Path) -> None:
            if startup:
                return
            path = data_dir / "routines.json"
            saved = json.loads(path.read_text("utf-8"))
            saved["routines"][-1]["nextRunAt"] = int(time.time() * 1000) - 60_000
            path.write_text(json.dumps(saved), "utf-8")

        made.forget_turns()
        made.restart(due)
        _check(golden, name, launched_only(made, made.launched(60)))
    finally:
        made.close()


# --- a Team Cloud ---------------------------------------------------------------------------------------------------

CLOUD_HOST: Final = "team.example.test"
CLOUD_SECRET: Final = "synthetic-bootstrap-secret-for-tests-only-0123456789abcdef"  # noqa: S105
TEAM: Final = {"id": "synthetic-team-1", "name": "Synthetic Team"}
CLOUD_ENV: Final = {
    "OMB_CLOUD_ROLE": "team",
    "OMB_CLOUD_TEAM_ID": TEAM["id"],
    "OMB_CLOUD_TEAM_NAME": TEAM["name"],
    "OMB_CLOUD_MACHINE_ID": "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93",
    "OMB_CLOUD_ADMIN_URL": "https://cloud.example.test",
    "OMB_CLOUD_BOOTSTRAP_SECRET": CLOUD_SECRET,
    "OMB_PUBLIC_URL": f"https://{CLOUD_HOST}",
}


def _member_session(scene: Scene) -> dict[str, str]:
    """An admin member paired the way the Cloud's Admin pairs one: a signed grant, then its code."""
    body = json.dumps(
        {
            "label": "Synthetic member",
            "ttlSeconds": 300,
            "team": TEAM,
            "member": {"email": "admin@example.test", "role": "admin"},
        }
    )
    stamp = str(int(time.time()))
    nonce = base64.urlsafe_b64encode(secrets.token_bytes(16)).decode().rstrip("=")
    digest = base64.urlsafe_b64encode(hashlib.sha256(body.encode()).digest()).decode().rstrip("=")
    remote = {"host": CLOUD_HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https"}
    signed = f"v1\n{stamp}\n{nonce}\nPOST\n/api/cloud/pairing\n{digest}"
    mac = hmac.new(CLOUD_SECRET.encode(), signed.encode(), hashlib.sha256).digest()
    signature = base64.urlsafe_b64encode(mac).decode().rstrip("=")
    with scene.server.client() as client:
        granted = client.post(
            "/api/cloud/pairing",
            content=body.encode(),
            headers={
                **remote,
                "content-type": "application/json",
                "x-omb-cloud-timestamp": stamp,
                "x-omb-cloud-nonce": nonce,
                "x-omb-cloud-signature": f"v1={signature}",
            },
        )
        assert granted.status_code < 300, granted.text
        paired = client.post("/api/auth/pair", json={"code": granted.json()["code"]}, headers=remote)
        assert paired.status_code < 300, paired.text
    return {**remote, "authorization": f"Bearer {paired.json()['token']}"}


def test_team_cloud_prompt(node: str, golden: Golden) -> None:
    made = Scene(node, CLOUD_ENV)
    try:
        member = _member_session(made)

        def call(method: str, path: str, body: object = None) -> Any:
            with made.server.client() as client:
                response = client.request(method, path, json=body, headers=member)
            assert response.status_code < 300, f"{method} {path}: {response.status_code} {response.text[:300]}"
            return response.json()

        bot = call("POST", "/api/bots", {"name": "Scout"})["bot"]
        call("PATCH", f"/api/bots/{bot['id']}", {"browser": False})
        thread = bot.get("mainThreadId") or bot["threadId"]
        made.forget_turns()
        call("POST", f"/api/bots/{bot['id']}/messages", {"text": "Hello team.", "threadId": thread})
        seen = wait_for(
            lambda: json.loads(made.dump.read_text("utf-8")) if made.dump.exists() else None, "the Team Cloud turn"
        )
        _check(golden, "team_cloud", {"turn": capture(made, cast(dict[str, Any], seen), Normal(made.server))})
    finally:
        made.close()


# --- Knowledge Base and Data Room: the data-protection policy lets only an engine on this computer read them ---------


# What a finished Drive sync leaves behind; the sync itself reaches nothing (turn_scene.py answers it offline).
DATA_ROOM: Final = {
    "version": 1,
    "folderId": "none",
    "folders": [],
    "files": {
        "synthetic-file": {
            "name": "synthetic-rota.txt",
            "mimeType": "text/plain",
            "modifiedTime": "2026-08-01T00:00:00.000Z",
            "parents": [],
            "link": "https://drive.example.test/synthetic",
            "content": "synthetic-content",
        }
    },
    "contents": {"synthetic-content": ["The synthetic rota changes on Sunday."]},
}


class _Model(BaseHTTPRequestHandler):
    """A loopback chat-completions endpoint that records each request and answers one fixed reply."""

    seen: list[dict[str, Any]]

    def log_message(self, format: str, *args: object) -> None:
        pass

    def _send(self, body: bytes, kind: str) -> None:
        self.send_response(200)
        self.send_header("content-type", kind)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        self._send(json.dumps({"data": [{"id": "synthetic-model"}]}).encode(), "application/json")

    def do_POST(self) -> None:
        request = json.loads(self.rfile.read(int(self.headers["content-length"])))
        type(self).seen.append(request)
        message = {"role": "assistant", "content": "Synthetic reply."}
        if request.get("stream"):
            chunk = {"choices": [{"index": 0, "delta": message, "finish_reason": None}]}
            end = {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
            body = f"data: {json.dumps(chunk)}\n\ndata: {json.dumps(end)}\n\ndata: [DONE]\n\n"
            self._send(body.encode(), "text/event-stream")
        else:
            self._send(json.dumps({"choices": [{"message": message}]}).encode(), "application/json")


def test_knowledge_base_and_data_room_prompt(node: str, golden: Golden) -> None:
    class Model(_Model):
        seen: list[dict[str, Any]] = []  # noqa: RUF012  (the handler's log)

    http = ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{http.server_address[1]}/v1"
    instance = {"driver": "openai-compat", "displayName": "Local fixture", "config": {"url": url, "key": "synthetic"}}
    saved = {"instances": {"local": instance}}
    made: Scene | None = None
    try:
        drive = {"GOOGLE_SERVICE_ACCOUNT_FILE": "/nonexistent.json", "GOOGLE_DRIVE_FOLDER_ID": "none"}
        made = Scene(node, drive, saved, {"data-room/index.json": DATA_ROOM})
        bot = made.api(
            "POST",
            "/api/bots",
            {"name": "Scout", "modelSelection": {"instanceId": "local", "model": "synthetic-model"}},
        )["bot"]
        made.api("PATCH", f"/api/bots/{bot['id']}", {"browser": False, "knowledgeSources": ["drive"]})
        files = {"name": "visiting-hours.txt", "text": "Visiting hours are 14:00 to 16:00."}
        made.api("POST", f"/api/bots/{bot['id']}/knowledge", files)
        made.api("POST", f"/api/bots/{bot['id']}/messages", {"text": "Hello.", "threadId": bot["threadId"]})
        wait_for(lambda: any(m["role"] == "system" for r in Model.seen for m in r.get("messages", [])), "the request")
        wait_for(made.idle, "the turn to end")
        request = next(r for r in Model.seen if any("Knowledge Base:" in str(m) for m in r.get("messages", [])))
        normal = Normal(made.server)
        system = "\n".join(str(m["content"]) for m in request["messages"] if m["role"] == "system")
        assert "Knowledge Base: 1 file was uploaded" in system
        assert "Data Room: you can read" in system
        _check(golden, "knowledge_base_and_data_room", {"system": normal.text(system)})
    finally:
        if made is not None:
            made.close()
        http.shutdown()
        http.server_close()
