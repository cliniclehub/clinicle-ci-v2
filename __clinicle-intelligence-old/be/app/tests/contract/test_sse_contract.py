"""Slice 9a, T7: the black-box contract of `GET /api/events` as the Node server serves it today, so the same cases can
be run again once another process holds the stream (Slice 9f).

Pinned: the frame bytes and headers, the `hello` cursor, resuming (`Last-Event-ID` over `?since=`, a cursor from
another stream or from the future), the replay buffer's two limits, the 4 MiB cut of a stream that is not read, what a
member's stream and replay never carry, the audience change that closes member streams, per-person frames on a Team
Cloud, the three ways a stream's session ends (revoked, expired, no longer on the sign-in list), and the heartbeat's
period.

`?screens=off`, screen and power frames in a replay, and what backpressure drops are in
be/ai/server/sse-live-only.e2e.test.ts. Unpinned in either: a screen frame dropped on a real backpressured socket, a
power frame sent by a real Cloud home, an admins-only broadcast other than a bot's, and the per-person narrowing of
rooms (`teamOwners.reaches`, `ownGroupFrame`).

Real Node servers over throwaway data folders and the fake Claude CLI. All people and tokens are made up.
"""

from __future__ import annotations

import contextlib
import hashlib
import http.client
import json
import re
import secrets
import socket
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any, cast
from urllib.parse import urlsplit

import httpx
import pytest

from .launcher import TsServer, launch
from .sse import Frame, frames
from .test_knowledge_contract import _pair, _team_env

pytestmark = pytest.mark.contract

HEARTBEAT = b': keepalive\n\ndata: {"kind":"ping"}\n\n'
REPLAY_MAX_FRAMES = 500
REPLAY_MAX_CHARS = 8_000_000
MAX_BUFFERED = 4 * 1024 * 1024
# The longest standing instructions a bot may have: a `bot` frame of about 25 KB.
BIG = "x" * 23_000


class Stream:
    """One open event stream, read on a thread. `receive_buffer` and `read=False` make a client that stops reading."""

    def __init__(
        self,
        server: TsServer,
        headers: dict[str, str] | None = None,
        path: str = "/api/events",
        *,
        read: bool = True,
        receive_buffer: int | None = None,
    ) -> None:
        target = urlsplit(server.url)
        self.sock = socket.socket()
        if receive_buffer is not None:
            self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, receive_buffer)
        self.sock.settimeout(60)
        self.sock.connect((target.hostname, target.port))
        connection = http.client.HTTPConnection(target.netloc)
        connection.sock = self.sock
        connection.request("GET", path, headers=headers or {})
        self.response = connection.getresponse()
        assert self.response.status == 200, (self.response.status, self.response.read())
        self.raw = bytearray()
        self.ended = threading.Event()
        self.thread = threading.Thread(target=self._read, daemon=True)
        if read:
            self.thread.start()

    def _read(self) -> None:
        with contextlib.suppress(OSError, http.client.HTTPException, ValueError):
            while chunk := self.response.read1(65_536):
                self.raw.extend(chunk)
        self.ended.set()

    def start(self) -> None:
        self.thread.start()

    def close(self) -> None:
        with contextlib.suppress(OSError):
            self.sock.shutdown(socket.SHUT_RDWR)
        if self.thread.is_alive():
            self.thread.join(5)
        self.sock.close()

    def __enter__(self) -> Stream:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def text(self) -> str:
        """The complete blocks received so far."""
        got = bytes(self.raw)
        return got[: got.rfind(b"\n\n") + 2].decode("utf-8") if b"\n\n" in got else ""

    def frames(self) -> list[Frame]:
        return list(frames(httpx.Response(200, content=self.text().encode("utf-8"))))

    def events(self) -> list[dict[str, Any]]:
        return [cast(dict[str, Any], frame.json()) for frame in self.frames() if frame.data]

    def numbered(self) -> list[dict[str, Any]]:
        """The frames that hold a sequence number: what `broadcast` sent."""
        return [event for event in self.events() if "seq" in event]

    def wait(self, done: Callable[[], bool], what: str, timeout: float = 15) -> None:
        deadline = time.monotonic() + timeout
        while not done():
            assert time.monotonic() < deadline, f"timed out waiting for {what}: {self.text()[-600:]}"
            assert not (self.ended.is_set() and not done()), f"the stream ended before {what}"
            time.sleep(0.01)

    def hello(self) -> dict[str, Any]:
        self.wait(lambda: len(self.events()) >= 1, "hello")
        return self.events()[0]

    def wait_end(self, timeout: float = 15) -> None:
        assert self.ended.wait(timeout), "the stream stayed open"

    def wait_for(self, match: Callable[[dict[str, Any]], bool], what: str) -> dict[str, Any]:
        self.wait(lambda: any(match(event) for event in self.events()), what)
        return next(event for event in self.events() if match(event))


@pytest.fixture(scope="module")
def server(node: str) -> Iterator[TsServer]:
    started = launch(node, {"OMB_SSE_HEARTBEAT_MS": "300"})
    try:
        yield started
    finally:
        started.stop()
        started.remove()


@pytest.fixture(scope="module")
def owner(server: TsServer) -> Iterator[httpx.Client]:
    with server.client() as client:
        yield client


@pytest.fixture(scope="module")
def device(server: TsServer, owner: httpx.Client) -> dict[str, str]:
    """A paired client device: on this server, a member's view."""
    origin = {"origin": server.url}
    code = owner.post("/api/auth/pairing", json={"scopes": ["client"]}, headers=origin).json()["code"]
    paired = owner.post("/api/auth/pair", json={"code": code}, headers={**origin, "user-agent": "sse-contract"})
    return {"authorization": f"Bearer {paired.json()['token']}", **origin}


def _bot(client: httpx.Client, name: str, headers: dict[str, str] | None = None, **fields: object) -> dict[str, Any]:
    created = client.post("/api/bots", json={"name": name, **fields}, headers=headers or {})
    assert created.status_code == 201, created.text
    return cast(dict[str, Any], created.json()["bot"])


def _patch(client: httpx.Client, bot_id: str, headers: dict[str, str] | None = None, **fields: object) -> None:
    patched = client.patch(f"/api/bots/{bot_id}", json=fields, headers=headers or {})
    assert patched.status_code == 200, patched.text


def _cursor(server: TsServer, headers: dict[str, str] | None = None) -> tuple[str, int]:
    with Stream(server, headers) as stream:
        name, seq = stream.hello()["cursor"].split(":")
    return name, int(seq)


def _settled(server: TsServer) -> tuple[str, int]:
    """The cursor once no more frames are coming: a bot's creation tells its streams more than once."""
    deadline = time.monotonic() + 20
    last = _cursor(server)
    while True:
        time.sleep(0.4)
        now = _cursor(server)
        if now == last:
            return now
        assert time.monotonic() < deadline, "the server never stopped sending frames"
        last = now


def _replay(
    server: TsServer,
    since: str,
    headers: dict[str, str] | None = None,
    *,
    header_cursor: str | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """A reconnect from `since`: its hello, and the replayed blocks up to the first heartbeat."""
    extra = {} if header_cursor is None else {"last-event-id": header_cursor}
    with Stream(server, {**(headers or {}), **extra}, f"/api/events?since={since}") as stream:
        stream.wait(lambda: HEARTBEAT.decode() in stream.text(), "a heartbeat")
        before = stream.text().split(HEARTBEAT.decode())[0]
        hello = stream.events()[0]
    return hello, [f"{block}\n\n" for block in before.split("\n\n")[1:] if block]


def test_frame_bytes_headers_and_heartbeat(server: TsServer, owner: httpx.Client) -> None:
    name, seq = _settled(server)
    with Stream(server) as stream, Stream(server) as other:
        assert stream.response.getheader("content-type") == "text/event-stream"
        assert stream.response.getheader("cache-control") == "no-cache"
        assert stream.response.getheader("connection") == "keep-alive"
        assert stream.response.getheader("x-accel-buffering") == "no"
        stream.hello()
        other.hello()
        assert stream.text().startswith(f'data: {{"kind":"hello","cursor":"{name}:{seq}","resumed":false}}\n\n')
        _bot(owner, "Frames")
        for each in (stream, other):
            each.wait(lambda each=each: len(each.numbered()) >= 3 and HEARTBEAT.decode() in each.text(), "frames")
        sent = [block for block in stream.text().split("\n\n") if block.startswith("id: ")]
        numbers: list[int] = []
        for block in sent:
            matched = re.fullmatch(rf'id: {name}:(\d+)\ndata: (\{{"kind":".*"seq":(\d+)\}})', block)
            assert matched, block
            assert matched[1] == matched[3]
            # Node's own JSON.stringify spelling: no spaces, the characters as they are, `seq` last.
            assert matched[2] == json.dumps(json.loads(matched[2]), separators=(",", ":"), ensure_ascii=False)
            numbers.append(int(matched[1]))
        assert numbers == list(range(seq + 1, seq + 1 + len(numbers))), "one sequence, no gaps for an admin"
        assert [b for b in other.text().split("\n\n") if b.startswith("id: ")][: len(sent)] == sent
        # A heartbeat is a comment and a ping frame, with no id, and takes no sequence number.
        assert HEARTBEAT in bytes(stream.raw)
        pings = [frame for frame in stream.frames() if frame.data == ['{"kind":"ping"}']]
        assert pings and all(frame.id is None for frame in pings)


def test_the_heartbeat_comes_every_15_seconds_or_as_set(node: str, server: TsServer) -> None:
    def beats(stream: Stream, count: int) -> float:
        stream.wait(lambda: stream.text().count(HEARTBEAT.decode()) >= count, f"heartbeat {count}", 40)
        return time.monotonic()

    with Stream(server) as quick:  # OMB_SSE_HEARTBEAT_MS=300
        first = beats(quick, 1)
        assert 1.4 <= beats(quick, 6) - first < 8
    started = launch(node)
    try:
        opened = time.monotonic()
        with Stream(started) as default:
            assert 14 <= beats(default, 1) - opened < 25
    finally:
        started.stop()
        started.remove()


def test_resuming_replays_the_missed_frames_byte_for_byte(server: TsServer, owner: httpx.Client) -> None:
    name, seq = _settled(server)
    with Stream(server) as live:
        live.hello()
        bot = _bot(owner, "Resume")
        _patch(owner, bot["id"], unread=True)
        _, last = _settled(server)
        live.wait(lambda: bool(live.numbered()) and live.numbered()[-1]["seq"] == last, "every frame")
        sent = [f"{block}\n\n" for block in live.text().split("\n\n") if block.startswith("id: ")]

    hello, replayed = _replay(server, f"{name}:{seq}")
    assert hello == {"kind": "hello", "cursor": f"{name}:{last}", "resumed": True}
    assert replayed == sent

    # Last-Event-ID wins over ?since=, in both directions.
    hello, replayed = _replay(server, f"{name}:{seq}", header_cursor=f"{name}:{last - 1}")
    assert hello["resumed"] is True and replayed == sent[-1:]
    hello, replayed = _replay(server, f"{name}:{last}", header_cursor=f"{name}:{seq}")
    assert hello["resumed"] is True and replayed == sent
    # A header that is no cursor of this stream is passed over for the query's.
    hello, replayed = _replay(server, f"{name}:{last - 1}", header_cursor=f"zzzzzzzz:{seq}")
    assert hello["resumed"] is True and replayed == sent[-1:]

    # Current: resumed with nothing to send. Another stream's, one from the future or a non-number: a snapshot.
    hello, replayed = _replay(server, f"{name}:{last}")
    assert hello["resumed"] is True and replayed == []
    for cursor in ("zzzzzzzz:1", f"{name}:{last + 1}", f"{name}:-1", f"{name}:x", str(seq)):
        hello, replayed = _replay(server, cursor)
        assert (hello["resumed"], replayed) == (False, []), cursor


def test_the_replay_buffer_keeps_500_frames(server: TsServer, owner: httpx.Client) -> None:
    bot = _bot(owner, "Many")
    name, since = _settled(server)

    def push_to(distance: int) -> None:
        _, now = _cursor(server)
        flip = now % 2 == 0
        while now < since + distance:
            for _ in range(since + distance - now):
                flip = not flip
                _patch(owner, bot["id"], unread=flip)
            _, now = _settled(server)
        assert now == since + distance, "more frames than asked for were sent"

    push_to(REPLAY_MAX_FRAMES)
    hello, replayed = _replay(server, f"{name}:{since}")
    assert hello["resumed"] is True
    assert len(replayed) == REPLAY_MAX_FRAMES
    push_to(REPLAY_MAX_FRAMES + 1)
    hello, replayed = _replay(server, f"{name}:{since}")
    assert (hello["resumed"], replayed) == (False, [])
    hello, replayed = _replay(server, f"{name}:{since + 1}")
    assert hello["resumed"] is True and len(replayed) == REPLAY_MAX_FRAMES


def test_the_replay_buffer_keeps_8_million_characters(server: TsServer, owner: httpx.Client) -> None:
    bot = _bot(owner, "Heavy")
    name, since = _settled(server)
    with Stream(server) as live:
        live.hello()
        for index in range(220):
            _patch(owner, bot["id"], soul=f"{index}{BIG}")
        _, last = _settled(server)
        live.wait(lambda: bool(live.numbered()) and live.numbered()[-1]["seq"] == last, "every frame", 30)
        sizes = [len(block) + 2 for block in live.text().split("\n\n") if block.startswith("id: ")]
    assert len(sizes) < REPLAY_MAX_FRAMES and sum(sizes) * 2 > REPLAY_MAX_CHARS, "the sequence no longer fills it"
    assert _replay(server, f"{name}:{since}")[0]["resumed"] is False
    # The newest frames are still there. A frame is counted about twice (its text and its payload), so about 4 million
    # characters of text are kept: well over 100 of these, well under 220.
    hello, replayed = _replay(server, f"{name}:{last - 100}")
    assert hello["resumed"] is True and len(replayed) == 100
    kept, too_far = 100, len(sizes)  # the furthest back that still resumes, and one that does not
    while too_far - kept > 1:
        middle = (kept + too_far) // 2
        if _replay(server, f"{name}:{last - middle}")[0]["resumed"]:
            kept = middle
        else:
            too_far = middle
    newest = sum(sizes[-kept:])
    assert REPLAY_MAX_CHARS / 3.2 < newest <= REPLAY_MAX_CHARS / 2 * 1.01, (kept, newest)


def test_a_stream_that_is_not_read_is_cut_past_4_mib(server: TsServer, owner: httpx.Client) -> None:
    bot = _bot(owner, "Slow")
    _settled(server)
    with Stream(server, read=False, receive_buffer=8_192) as slow, Stream(server) as fast:
        fast.hello()
        sent = 0
        index = 0
        # Far past the limit and what the kernel can hold for a socket (Linux grows a send buffer to 4 MiB).
        while sent < 3 * MAX_BUFFERED + MAX_BUFFERED // 4:
            index += 1
            _patch(owner, bot["id"], soul=f"cut{index}{BIG}")
            marker = f'"soul":"cut{index}x'.encode()
            fast.wait(lambda marker=marker: marker in fast.raw[-100_000:] and fast.raw.endswith(b"\n\n"), "its frame")
            sent = len(fast.raw)
        slow.start()
        slow.wait_end()
        # The server's 4 MiB, plus at most what the kernel held.
        assert MAX_BUFFERED < len(slow.raw) < MAX_BUFFERED + 6 * 1024 * 1024 < sent, (len(slow.raw), sent)
        # What it was sent before the cut are whole frames, in order, so its next connection resumes after them.
        assert bytes(slow.raw).endswith(b"\n\n")
        numbers = [event["seq"] for event in slow.numbered()]
        assert numbers == list(range(numbers[0], numbers[0] + len(numbers)))
        assert not fast.ended.is_set()


def test_a_member_never_gets_what_admins_only_see(
    server: TsServer, owner: httpx.Client, device: dict[str, str]
) -> None:
    name, since = _settled(server)
    with Stream(server) as admin, Stream(server, device) as member:
        admin.hello()
        member.hello()
        hidden = _bot(owner, "Admins only", visibility="admins")
        shown = _bot(owner, "For everyone")
        changed = owner.patch("/api/config", json={"profile": {"name": "Olive"}}, headers={"origin": server.url})
        assert changed.status_code == 200, changed.text
        last_marker = _bot(owner, "Marker")
        member.wait_for(lambda e: e.get("bot", {}).get("id") == last_marker["id"], "the marker")
        admin.wait_for(lambda e: e.get("bot", {}).get("id") == last_marker["id"], "the marker")
        _settled(server)
        time.sleep(0.2)
        live = member.numbered()
        admin_live = admin.numbered()

    def configs(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [event for event in events if event["kind"] == "config"]

    for events in (live, admin_live):
        assert any(event.get("bot", {}).get("id") == shown["id"] for event in events)
    assert hidden["id"] in json.dumps(admin_live) and hidden["threadId"] in json.dumps(admin_live)
    assert hidden["id"] not in json.dumps(live) and hidden["threadId"] not in json.dumps(live)
    assert all("visibility" not in event["bot"] for event in live if event["kind"] == "bot")
    # A member's config frame is the narrowed one, under the same sequence number.
    mine, theirs = configs(live)[0], configs(admin_live)[0]
    assert mine["seq"] == theirs["seq"] and len(json.dumps(mine)) < len(json.dumps(theirs))
    assert set(mine) <= set(theirs) and mine != theirs

    hello, replayed = _replay(server, f"{name}:{since}", device)
    assert hello["resumed"] is True
    replay = [json.loads(block.split("\ndata: ", 1)[1]) for block in replayed]
    assert hidden["id"] not in json.dumps(replay) and hidden["threadId"] not in json.dumps(replay)
    assert [event["seq"] for event in replay] == [event["seq"] for event in live]
    assert configs(replay) == configs(live)


def test_an_audience_change_closes_member_streams_and_their_old_cursors(
    server: TsServer, owner: httpx.Client, device: dict[str, str]
) -> None:
    bot = _bot(owner, "Was for everyone")
    name, since = _settled(server)
    with Stream(server) as admin, Stream(server, device) as member:
        admin.hello()
        member.hello()
        _patch(owner, bot["id"], visibility="admins")
        member.wait_end()
        _patch(owner, bot["id"], unread=True)
        admin.wait_for(lambda e: e.get("bot", {}).get("unread") is True, "the admin's later frame")
        assert not admin.ended.is_set()
    # The member's cursor from before the change gets a snapshot; the admin's still replays.
    assert _replay(server, f"{name}:{since}", device)[0]["resumed"] is False
    assert _replay(server, f"{name}:{since}")[0]["resumed"] is True
    _, after = _settled(server)
    assert _replay(server, f"{name}:{after}", device)[0]["resumed"] is True


def test_a_revoked_session_ends_its_stream_alone(node: str) -> None:
    # No heartbeat comes within the test: the revocation itself has to end the stream.
    started = launch(node, {"OMB_SSE_HEARTBEAT_MS": "600000"})
    try:
        origin = {"origin": started.url}
        with started.client() as owner:

            def paired(label: str) -> dict[str, str]:
                code = owner.post("/api/auth/pairing", json={"scopes": ["client"]}, headers=origin).json()["code"]
                token = owner.post(
                    "/api/auth/pair", json={"code": code}, headers={**origin, "user-agent": label}
                ).json()
                return {"authorization": f"Bearer {token['token']}", **origin}

            revoked, other = paired("revoked"), paired("kept")
            with Stream(started, revoked) as gone, Stream(started, other) as kept, Stream(started) as local:
                for stream in (gone, kept, local):
                    stream.hello()
                assert owner.post("/api/auth/logout", headers=revoked).status_code == 200
                gone.wait_end()
                marker = _bot(owner, "After revocation")
                for stream in (kept, local):
                    stream.wait_for(lambda e: e.get("bot", {}).get("id") == marker["id"], "the later frame")
                assert marker["id"] not in gone.text()
                assert not kept.ended.is_set() and not local.ended.is_set()
    finally:
        started.stop()
        started.remove()


def _session(bearer: str, **fields: object) -> dict[str, object]:
    now = int(time.time() * 1000)
    return {
        "id": f"session-{bearer}",
        "tokenHash": hashlib.sha256(bearer.encode()).hexdigest(),
        "label": "sse-contract",
        "scopes": ["client"],
        "createdAt": now,
        "lastSeenAt": now,
        **fields,
    }


def _write_sessions(data_dir: Path, *sessions: dict[str, object]) -> None:
    (data_dir / "sessions.json").write_text(json.dumps({"version": 1, "sessions": list(sessions)}), "utf-8")


def test_an_expired_session_ends_its_stream_with_no_revocation(node: str) -> None:
    # The expiry has to be written before the server boots. A boot that outlasts it is tried again with a later one.
    for lifetime in (8, 25, 75):
        if _expiry_ends_the_stream(node, lifetime):
            return
    pytest.fail("the server never started before its session expired")


def _expiry_ends_the_stream(node: str, lifetime: int) -> bool:
    """False when the session had expired before its stream could be opened and looked at."""
    token = f"omb_sess_{secrets.token_hex(12)}"
    expires = 0

    def seed(data_dir: Path) -> None:
        nonlocal expires
        expires = int(time.time() * 1000) + lifetime * 1000
        # An access token never renews, so its expiry is the whole of its end.
        _write_sessions(data_dir, _session(token, expiresAt=expires, token=True))

    started = launch(node, {"OMB_SSE_HEARTBEAT_MS": "200"}, seed=seed)
    try:
        if time.time() * 1000 > expires - 2_000:
            return False
        headers = {"authorization": f"Bearer {token}", "origin": started.url}
        with Stream(started, headers) as stream, Stream(started) as local:
            stream.hello()
            local.hello()
            stream.wait_end(lifetime + 30)
            assert time.time() * 1000 >= expires - 250, "it ended before the session expired"
            assert HEARTBEAT.decode() in stream.text()
            assert not local.ended.is_set()
        return True
    finally:
        started.stop()
        started.remove()


def test_a_session_off_the_sign_in_list_gets_no_further_frame(node: str) -> None:
    token = f"omb_sess_{secrets.token_hex(12)}"
    # A shared server: only a signed-in session may create a bot, so the frames come from an admin's.
    admin_token = f"omb_sess_{secrets.token_hex(12)}"

    def seed(data_dir: Path) -> None:
        config = json.loads((data_dir / "config.json").read_text("utf-8"))
        config["signIn"] = {"admins": ["olive@example.test"], "members": ["mia@example.test"]}
        (data_dir / "config.json").write_text(json.dumps(config), "utf-8")
        later = int(time.time() * 1000) + 86_400_000
        _write_sessions(
            data_dir,
            _session(token, expiresAt=later, token=True, email="mia@example.test"),
            _session(admin_token, expiresAt=later, token=True, email="olive@example.test", scopes=["admin", "client"]),
        )

    # No heartbeat comes within the test, so nothing but a frame (or a request) can end the stream.
    started = launch(node, {"OMB_SSE_HEARTBEAT_MS": "600000"}, seed=seed)
    try:
        headers = {"authorization": f"Bearer {token}", "origin": started.url}
        admin = {"authorization": f"Bearer {admin_token}", "origin": started.url}
        with started.client() as client, Stream(started, headers) as stream:
            stream.hello()
            bot = _bot(client, "Before", admin, visibility="everyone")
            stream.wait_for(lambda e: e.get("bot", {}).get("id") == bot["id"], "a frame while listed")
            hook = client.post(
                "/api/webhooks", json={"botId": bot["id"], "name": "In", "prompt": "Handle it"}, headers=admin
            )
            assert hook.status_code == 201, hook.text
            credential = hook.json()["credential"]
            time.sleep(1.5)
            path = started.data_dir / "config.json"
            config = json.loads(path.read_text("utf-8"))
            config["signIn"]["members"] = []
            path.write_text(json.dumps(config), "utf-8")
            time.sleep(1.3)  # the server rechecks at most once a second
            assert not stream.ended.is_set()
            # A delivery to the webhook port carries no session, so nothing but the frame it causes looks at the list.
            delivered = httpx.post(
                credential["endpointUrl"],
                json={"task": "after-the-removal"},
                headers={"authorization": f"Bearer {credential['secret']}"},
                timeout=20,
            )
            assert delivered.status_code == 202, delivered.text
            stream.wait_end()
            assert "after-the-removal" not in stream.text()
    finally:
        started.stop()
        started.remove()


def test_team_cloud_frames_are_each_persons_own(node: str) -> None:
    secret = secrets.token_urlsafe(32)
    started = launch(node, {**_team_env(secret), "OMB_SSE_HEARTBEAT_MS": "300"})
    try:
        with started.client() as client:
            admin = _pair(client, secret, "olive@ward.test", "owner")
            ada = _pair(client, secret, "ada@ward.test", "member")
            ben = _pair(client, secret, "ben@ward.test", "member")
            _bot(client, "One", admin)
            _bot(client, "Two", admin)
            ids = [bot["id"] for bot in client.get("/api/bots?messages=0", headers=ada).json()["bots"]]
            assert len(ids) >= 2
            name, since = _settled_as(started, admin)
            with Stream(started, admin) as owners, Stream(started, ada) as adas, Stream(started, ben) as bens:
                streams = {"olive": owners, "ada": adas, "ben": bens}
                for stream in streams.values():
                    stream.hello()
                ordered = client.put("/api/bots/order", json={"botIds": ids[::-1]}, headers=ada)
                assert ordered.status_code == 200, ordered.text
                changed = client.patch("/api/config", json={"profile": {"name": "Olive"}}, headers=admin)
                assert changed.status_code == 200, changed.text
                for stream in streams.values():
                    stream.wait_for(lambda e: e["kind"] == "config", "config")
                live = {who: stream.numbered() for who, stream in streams.items()}

            def own(events: list[dict[str, Any]], kind: str) -> list[dict[str, Any]]:
                return [event for event in events if event["kind"] == kind]

            # A person's own order reaches their streams alone, live and on replay.
            assert [len(own(live[who], "bots.order")) for who in ("olive", "ada", "ben")] == [0, 1, 0]
            for who, headers in (("olive", admin), ("ada", ada), ("ben", ben)):
                config = own(live[who], "config")[-1]
                assert config["profile"]["email"] == f"{who}@ward.test", who
                hello, replayed = _replay(started, f"{name}:{since}", headers)
                assert hello["resumed"] is True
                replay = [json.loads(block.split("\ndata: ", 1)[1]) for block in replayed]
                assert own(replay, "config")[-1] == config, who
                assert len(own(replay, "bots.order")) == (1 if who == "ada" else 0), who
    finally:
        started.stop()
        started.remove()


def _settled_as(server: TsServer, headers: dict[str, str]) -> tuple[str, int]:
    last = _cursor(server, headers)
    for _ in range(40):
        time.sleep(0.5)
        now = _cursor(server, headers)
        if now == last:
            break
        last = now
    return last
