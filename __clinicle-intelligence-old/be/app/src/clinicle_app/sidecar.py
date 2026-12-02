"""Running as the Node server's child: the stdin handshake, the Unix socket, the ready line, and exit with the parent.

Protocol (be/ai/server/python-app/sidecar.ts is the other end):

0. The parent adds `--omb-data-dir=<digest of its data folder>` to the command line, so a later server can tell this
   folder's app by `ps`. This process ignores its arguments.
1. The parent writes one JSON line on stdin: `{"v": 1, "key": "<64+ hex chars>", "socket": "<absolute path>"}`, with
   optionally `"host"` (its host socket), `"mathLog"` (`[[x, Math.log(x)], ...]`: core/jsmath.py rounds as it does),
   and `"tz"` and `"icu"` (its `process.versions.tz` and `.icu`: local-time schedules are compared in shadow only while
   they are the versions this app's tables are of: jstime.TZ_VERSION and ICU_VERSION), `"groups"` (the route groups it
   forwards, logged at start; any with a TypeScript twin is refused under another ICU than the tables') and
   `"knowledgeWriter"` (`"app"` when this app is the Knowledge Base's writer: the Node server's one value for it;
   this app never works it out from the groups), `"platformWriter"`, `"waitsOwner"`, `"webhooksOwner"` and
   `"appEventsOwner"` (the same for the agent platform's store, waits.json, webhooks.json and app-triggers.json), and
   `"collation"` (`{"locale", "probes": [[a, b, sign], ...]}`: its default collation, which core/jscollate.py uses only
   from the same ICU version and only if it signs alike), and `"vectors"` (`{"milvus": "<origin>"}`, only under
   OMB_PYTHON_VECTORS: this app reaches that vector database and the Knowledge Base's embeddings itself, no token).
2. This process serves HTTP on that Unix socket only (never TCP), with the socket file at mode 0600.
3. Once it accepts connections it writes one JSON line on stdout: `{"ready": true, "pid": …, "version": …}`.
4. It exits when stdin reaches end of file, so it cannot outlive a parent that died without stopping it: it stops
   serving at once and, PARENT_GONE_GRACE_S later, ends itself with os._exit whatever is still running (uvicorn would
   otherwise wait for open connections and their work with no limit). Work in flight is abandoned: the Knowledge
   Base's writer renames and removes nothing once stdin has closed (`AppServices.parent_gone`), and each of its saves is
   a temp file renamed into place. SIGTERM and SIGINT stop it too.

Logs go to stderr, one JSON object per line.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import stat
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import IO, Final, Literal, cast

import uvicorn

from . import __version__
from .agentplatform.read_routes import PlatformReadEndpoint
from .agentplatform.write_routes import PlatformWriteEndpoint
from .announcements.store import AnnouncementStore, load_bundled
from .announcements.transport import HttpxTransport
from .app import AppServices, create_app
from .automation.app_events_owner import AppEventsOwnerEndpoint
from .automation.routes import AutomationEndpoint
from .automation.waits_owner import WaitsOwnerEndpoint
from .automation.webhooks_owner import WebhooksOwnerEndpoint
from .core import jscollate, jsmath, jstime, nodetables
from .core.host import HostClient
from .core.jsvalues import JsTypeError
from .core.principal import PrincipalVerifier
from .core.reports import ReportSlots
from .features import FEATURES
from .knowledgebase.ask import AskEndpoint
from .knowledgebase.routes import KnowledgeEndpoint
from .knowledgebase.served_vectors import ServedVectors, VectorJobEndpoint
from .knowledgebase.vectors import parse_url
from .knowledgebase.write_api import KnowledgeWrites
from .knowledgebase.write_routes import KnowledgeWriteEndpoint
from .knowledgebase.writer import no_pause, pause_points
from .records.routes import RecordsEndpoint
from .settings import AppSettings, SettingsError
from .traces.routes import TracesEndpoint
from .usage.routes import UsageEndpoint

HANDSHAKE_VERSION: Final = 1
_MAX_HANDSHAKE_BYTES: Final = 4_096
# After the parent is gone (stdin at its end), how long a clean stop may take before the process ends itself. A clean
# stop takes milliseconds; what it would wait for is a reply nobody reads (the server has stopped or died) or work
# behind one. Within the server's own stop (it closes stdin, waits STOP_GRACE_MS, then signals), and short enough that
# an orphan of a server killed outright does not finish such work.
PARENT_GONE_GRACE_S: Final = 1.0
# How long an idle connection from the Node server is kept open: far past APP_SOCKET_IDLE_MS, after which the server
# closes one itself, so it never writes a request on one this app is closing.
KEEP_ALIVE_S: Final = 30
_GROUPS_MAX: Final = 64
PAUSE_SWITCH: Final = "OMB_TEST_KB_WRITE_PAUSE"
_GROUP_NAME: Final = re.compile(r"[a-z0-9-]{1,64}")


class HandshakeError(ValueError):
    pass


@dataclass(frozen=True, slots=True)
class Handshake:
    key: bytes
    socket_path: str
    # The Node server's host socket (be/ai/server/python-app/host.ts), where the app asks what a reader may see.
    host_socket: str | None = None
    # (x, Math.log(x)) as the Node server computes them, so core/jsmath.py uses the same rounding (Slice 3b).
    math_log: tuple[tuple[float, float], ...] = ()
    # The Node server's process.versions.tz and .icu, which its time zones follow (Slice 3d); None when not sent.
    tz: str | None = None
    icu: str | None = None
    # The route groups the Node server forwards (groups.ts activeGroups); empty when not sent.
    groups: tuple[str, ...] = ()
    # Who writes the Knowledge Base, as the Node server decided it; "here" (the Node server) when not sent.
    knowledge_writer: Literal["app", "here"] = "here"
    # Who writes the agent platform's store, as the Node server decided it; "here" when not sent.
    platform_writer: Literal["app", "here"] = "here"
    # The Node server's default collation (Slice 5c): its locale and its signs of the probes; None when not sent, and
    # with why when what it sent cannot be read (the grants shadow then orders nothing: it is not a reason to stop).
    collation: tuple[str, tuple[tuple[str, str, int], ...]] | None = None
    collation_refused: str | None = None
    # Who owns waits.json, as the Node server decided it; "here" (the Node server) when not sent.
    waits_owner: Literal["app", "here"] = "here"
    # Who owns webhooks.json, likewise.
    webhooks_owner: Literal["app", "here"] = "here"
    # Who owns app-triggers.json, likewise.
    app_events_owner: Literal["app", "here"] = "here"
    # The vector database's origin, only when the Node server turned the app's vectors on (Slice 4d2); never a token.
    milvus: str | None = None


_MATH_LOG_MAX: Final = 64
_VERSION_MAX: Final = 32


def _version(value: object, what: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not 0 < len(value) <= _VERSION_MAX:
        raise HandshakeError(f"the handshake {what} must be a short version string")
    return value


def _math_log_pairs(value: object) -> tuple[tuple[float, float], ...]:
    if value is None:
        return ()
    if not isinstance(value, list) or len(value) > _MATH_LOG_MAX:  # pyright: ignore[reportUnknownArgumentType]
        raise HandshakeError("the handshake mathLog must be a short list of [x, log x] pairs")
    pairs: list[tuple[float, float]] = []
    for pair in cast(list[object], value):
        numbers = cast(list[object], pair) if isinstance(pair, list) else []
        if len(numbers) != 2 or not all(isinstance(n, int | float) and not isinstance(n, bool) for n in numbers):
            raise HandshakeError("the handshake mathLog must be a short list of [x, log x] pairs")
        pairs.append((float(cast(float, numbers[0])), float(cast(float, numbers[1]))))
    return tuple(pairs)


_PROBES_MAX: Final = 64
_PROBE_TEXT_MAX: Final = 32
_LOCALE: Final = re.compile(r"[A-Za-z0-9-]{1,64}")


class _Unreadable(ValueError):
    pass


def _collation(value: object) -> tuple[str, tuple[tuple[str, str, int], ...]] | None:
    if value is None:
        return None
    fields = cast(dict[str, object], value) if isinstance(value, dict) else {}
    locale, probes = fields.get("locale"), fields.get("probes")
    if not isinstance(locale, str) or not _LOCALE.fullmatch(locale):
        raise _Unreadable("the handshake collation locale must be a short language tag")
    if not isinstance(probes, list) or len(cast(list[object], probes)) > _PROBES_MAX:
        raise _Unreadable("the handshake collation probes must be a short list of [a, b, sign]")
    out: list[tuple[str, str, int]] = []
    for probe in cast(list[object], probes):
        parts = cast(list[object], probe) if isinstance(probe, list) else []
        if (
            len(parts) != 3
            or not all(isinstance(text, str) and len(text) <= _PROBE_TEXT_MAX for text in parts[:2])
            or type(parts[2]) is not int
            or parts[2] not in (-1, 0, 1)
        ):
            raise _Unreadable("the handshake collation probes must be a short list of [a, b, sign]")
        out.append((cast(str, parts[0]), cast(str, parts[1]), cast(int, parts[2])))
    return locale, tuple(out)


def _groups(value: object) -> tuple[str, ...]:
    if value is None:
        return ()
    names = cast(list[object], value) if isinstance(value, list) else None
    if names is None or len(names) > _GROUPS_MAX:
        raise HandshakeError("the handshake groups must be a short list of route group names")
    if not all(isinstance(name, str) and _GROUP_NAME.fullmatch(name) for name in names):
        raise HandshakeError("the handshake groups must be a short list of route group names")
    return tuple(cast(list[str], names))


def _milvus(value: object) -> str | None:
    """`{"milvus": <origin>}`: an http(s) origin alone, with nothing that could carry a credential."""
    if value is None:
        return None
    fields = cast(dict[str, object], value) if isinstance(value, dict) else {}
    address = fields.get("milvus")
    refused = HandshakeError("the handshake vectors must be {milvus: an http(s) origin}")
    if set(fields) != {"milvus"} or not isinstance(address, str):
        raise refused
    try:
        parsed = parse_url(address)
    except JsTypeError as error:
        raise refused from error
    if parsed.protocol not in ("http:", "https:") or parsed.href != f"{address}/" or parsed.origin != address:
        raise refused
    return address


def parse_handshake(line: str) -> Handshake:
    if not line or len(line) > _MAX_HANDSHAKE_BYTES:
        raise HandshakeError("expected one handshake line on stdin")
    try:
        value = json.loads(line)
    except json.JSONDecodeError as error:
        raise HandshakeError("the handshake is not JSON") from error
    if not isinstance(value, dict) or value.get("v") != HANDSHAKE_VERSION:  # pyright: ignore[reportUnknownMemberType]
        raise HandshakeError("unsupported handshake version")
    key_hex: object = value.get("key")  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
    socket_path: object = value.get("socket")  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
    if not isinstance(key_hex, str) or len(key_hex) < 64 or len(key_hex) % 2:
        raise HandshakeError("the handshake key must be at least 32 bytes of hex")
    try:
        key = bytes.fromhex(key_hex)
    except ValueError as error:
        raise HandshakeError("the handshake key must be hex") from error
    if not isinstance(socket_path, str) or not os.path.isabs(socket_path):
        raise HandshakeError("the handshake socket must be an absolute path")
    host_socket: object = value.get("host")  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
    if host_socket is not None and (not isinstance(host_socket, str) or not os.path.isabs(host_socket)):
        raise HandshakeError("the handshake host socket must be an absolute path")
    fields = cast(dict[str, object], value)
    math_log = _math_log_pairs(fields.get("mathLog"))
    tz, icu = _version(fields.get("tz"), "tz"), _version(fields.get("icu"), "icu")
    groups = _groups(fields.get("groups"))
    writer = fields.get("knowledgeWriter", "here")
    if writer not in ("app", "here"):
        raise HandshakeError('the handshake knowledgeWriter must be "app" or "here"')
    platform_writer = fields.get("platformWriter", "here")
    if platform_writer not in ("app", "here"):
        raise HandshakeError('the handshake platformWriter must be "app" or "here"')
    collation_refused: str | None = None
    try:
        collation = _collation(fields.get("collation"))
    except _Unreadable as error:
        collation, collation_refused = None, str(error)
    waits_owner = fields.get("waitsOwner", "here")
    if waits_owner not in ("app", "here"):
        raise HandshakeError('the handshake waitsOwner must be "app" or "here"')
    webhooks_owner = fields.get("webhooksOwner", "here")
    if webhooks_owner not in ("app", "here"):
        raise HandshakeError('the handshake webhooksOwner must be "app" or "here"')
    app_events_owner = fields.get("appEventsOwner", "here")
    if app_events_owner not in ("app", "here"):
        raise HandshakeError('the handshake appEventsOwner must be "app" or "here"')
    return Handshake(
        key=key,
        socket_path=socket_path,
        host_socket=host_socket,
        math_log=math_log,
        tz=tz,
        icu=icu,
        groups=groups,
        knowledge_writer=writer,
        platform_writer=platform_writer,
        collation=collation,
        collation_refused=collation_refused,
        waits_owner=waits_owner,
        webhooks_owner=webhooks_owner,
        app_events_owner=app_events_owner,
        milvus=_milvus(fields.get("vectors")),
    )


def log(event: str, **fields: object) -> None:
    sys.stderr.write(json.dumps({"service": "clinicle-app", "event": event, **fields}) + "\n")
    sys.stderr.flush()


def _remove_stale_socket(path: str) -> None:
    try:
        mode = os.lstat(path).st_mode
    except FileNotFoundError:
        return
    if not stat.S_ISSOCK(mode):
        raise HandshakeError(f"{path} exists and is not a socket; refusing to replace it")
    os.unlink(path)


def _watch_stdin(stdin: IO[str], on_eof: Callable[[], None]) -> threading.Thread:
    def run() -> None:
        try:
            while stdin.readline():
                pass
        except (OSError, ValueError):
            pass
        on_eof()

    thread = threading.Thread(target=run, name="parent-stdin", daemon=True)
    thread.start()
    return thread


def _refuse_other_tables(handshake: Handshake) -> None:
    """A route group with a TypeScript twin answers as the server would only by tables of the server's own ICU. The
    server names them to this process and forwards no such group beside a Node it has none for (sidecar.ts,
    python-app/index.ts); this refuses a launcher that dropped the name, such as an OMB_PYTHON_BIN wrapper."""
    twins = [name for name in handshake.groups if name != "python-health" and not name.startswith("feature-")]
    if twins and handshake.icu is not None and handshake.icu != nodetables.ICU:
        raise HandshakeError(
            f"the server runs ICU {handshake.icu} and this app's tables are ICU {nodetables.ICU} "
            f"(CLINICLE_NODE_UNICODE): it would not answer {', '.join(sorted(set(twins)))} as the server does"
        )


def build_services(settings: AppSettings, handshake: Handshake | None = None) -> AppServices:
    if handshake is not None:
        _refuse_other_tables(handshake)
    transport = HttpxTransport(settings.env)
    store = AnnouncementStore(
        data_dir=settings.data_dir,
        bundled=load_bundled(settings.announcements_bundle),
        transport=transport,
        env=settings.env,
        log=lambda line: log("announcements", message=line),
    )
    services = AppServices(announcements=store, on_shutdown=[transport.aclose])
    if handshake is not None and handshake.host_socket is not None:
        # Slices 2a to 2c: the records, usage and trace routes ask the Node server what a reader may see (and its
        # prices, budget, live turns and titles); without its host socket they are off.
        host = HostClient(handshake.host_socket, handshake.key)
        slots = ReportSlots()
        services.records = RecordsEndpoint(data_dir=settings.data_dir, host=host, slots=slots)
        services.usage = UsageEndpoint(data_dir=settings.data_dir, host=host, slots=slots)
        services.traces = TracesEndpoint(data_dir=settings.data_dir, host=host, slots=slots)
        services.automation = AutomationEndpoint(host=host, slots=slots)
        # Slice 5d: reached only while the server forwards `platform-read`, `access-map-read` or `sqlserver-read`.
        services.platform_reads = PlatformReadEndpoint(data_dir=settings.data_dir, host=host)
        # Slice 4d2: this app's own embeddings and vector database, only when the launch line turns them on.
        vectors = ServedVectors.at(settings.env, handshake.milvus) if handshake.milvus is not None else None
        if vectors is not None:
            services.kb_vectors = VectorJobEndpoint(host=host, vectors=vectors)
            services.on_shutdown.append(vectors.aclose)
            log("kb-vectors", on=True)
        # Slice 4b2: Ask's pipeline, every model call and ranking and the answer asked of the server's session.
        services.ask = AskEndpoint(host=host, vectors=vectors)
        writer = handshake.knowledge_writer == "app"
        # Sealed tests only: the server hands this switch to a sealed run's app alone (sidecar.ts childEnvironment).
        pause = pause_points(settings.data_dir / "python-app") if settings.env.get(PAUSE_SWITCH) == "1" else no_pause
        services.knowledge_write = KnowledgeWriteEndpoint(
            data_dir=settings.data_dir, host=host, writer=writer, parent_gone=services.parent_gone, pause=pause
        )
        if writer:
            services.knowledge_write.sweep_at_start()
        # Slice 4a: the Knowledge Base read routes read the store and ask the rest (rights, readiness, the vectors);
        # while this app is the writer, they read under its lock and the write routes are served too.
        writes = KnowledgeWrites(host=host, endpoint=services.knowledge_write) if writer else None
        services.knowledge = KnowledgeEndpoint(
            data_dir=settings.data_dir, host=host, writer_reads=writes, writes=writes
        )
        log("knowledge-writer", writer=writer, groups=list(handshake.groups))
        platform_writer = handshake.platform_writer == "app"
        services.platform_write = PlatformWriteEndpoint(writer=platform_writer)
        log("platform-writer", writer=platform_writer)
        owner = handshake.waits_owner == "app"
        services.waits_owner = WaitsOwnerEndpoint(
            data_dir=settings.data_dir, host=host, owner=owner, parent_gone=services.parent_gone
        )
        log("waits-owner", owner=owner)
        hooks = handshake.webhooks_owner == "app"
        services.webhooks_owner = WebhooksOwnerEndpoint(
            data_dir=settings.data_dir, host=host, owner=hooks, parent_gone=services.parent_gone
        )
        log("webhooks-owner", owner=hooks)
        events = handshake.app_events_owner == "app"
        services.app_events_owner = AppEventsOwnerEndpoint(
            data_dir=settings.data_dir, host=host, owner=events, parent_gone=services.parent_gone
        )
        log("app-events-owner", owner=events)
        services.on_shutdown.append(host.aclose)
    if handshake is not None:
        # Python features: only those whose group the server forwards, so no other feature's database is ever made.
        for group, routes in FEATURES.items():
            if group in handshake.groups:
                services.features += routes(settings.data_dir)
        # Slice 3d: local time follows the zone rules of the server's ICU; this app holds the ones Node wrote it. Said
        # once: versions only.
        services.zone_rules = (handshake.tz, handshake.icu)
        app = {"tz": jstime.TZ_VERSION, "icu": jstime.ICU_VERSION}
        node = {"tz": handshake.tz, "icu": handshake.icu}
        log("zone-rules", node=node, app=app, match=node == app)
    if handshake is not None and handshake.math_log:
        # Slice 3b: the router compares logarithms; use the rounding of the Node server's own Math.log.
        log("math-log", variant=jsmath.calibrate(handshake.math_log) or f"none matched; {jsmath.log_variant()} kept")
    if handshake is not None and handshake.collation is not None:
        # Slice 5c: the grants shadow orders strings by the Node server's collation, through its ICU version only.
        locale, probes = handshake.collation
        matched, said = jscollate.calibrate(handshake.icu, locale, probes)
        log("collation", match=matched, detail=said)
    if handshake is not None and handshake.collation_refused is not None:
        jscollate.use(None)
        log("collation", match=False, detail=handshake.collation_refused)
    return services


def _end_after(grace_s: float) -> None:
    """Ends this process `grace_s` from now, whatever it is still doing, unless it has exited by then."""

    def run() -> None:
        time.sleep(grace_s)
        with contextlib.suppress(OSError, ValueError):  # the parent's end of stderr may be gone too
            log("parent-gone-exit", graceSeconds=grace_s)
        os._exit(0)

    threading.Thread(target=run, name="parent-gone-exit", daemon=True).start()


async def serve(
    handshake: Handshake,
    stdin: IO[str],
    stdout: IO[str],
    services: AppServices,
    *,
    exit_grace_s: float = PARENT_GONE_GRACE_S,
) -> None:
    _remove_stale_socket(handshake.socket_path)
    config = uvicorn.Config(
        create_app(PrincipalVerifier(handshake.key), services),
        uds=handshake.socket_path,
        log_level="warning",
        access_log=False,
        lifespan="on",
        server_header=False,
        date_header=False,
        timeout_keep_alive=KEEP_ALIVE_S,
        # The app serves no websocket. uvicorn would otherwise take them up whenever the `websockets` package happens
        # to be installed (the `semantic` extra brings it), and answer an upgrade request otherwise.
        ws="none",
    )
    server = uvicorn.Server(config)
    loop = asyncio.get_running_loop()

    def parent_gone() -> None:
        services.parent_gone.set()
        loop.call_soon_threadsafe(setattr, server, "should_exit", True)
        # uvicorn waits for open connections and the work behind them with no limit: past the grace, this ends anyway,
        # so a parent killed outright (SIGKILL, out of memory) never leaves this process answering or working.
        _end_after(exit_grace_s)

    _watch_stdin(stdin, parent_gone)

    async def announce() -> None:
        while not server.started:
            if server.should_exit:
                return
            await asyncio.sleep(0.01)
        os.chmod(handshake.socket_path, 0o600)
        stdout.write(json.dumps({"ready": True, "pid": os.getpid(), "version": __version__}) + "\n")
        stdout.flush()
        log("ready", socket=handshake.socket_path)

    announcer = asyncio.create_task(announce())
    try:
        await server.serve()
    finally:
        announcer.cancel()
        with contextlib.suppress(FileNotFoundError):
            os.unlink(handshake.socket_path)
        log("stopped")


def main() -> int:
    try:
        handshake = parse_handshake(sys.stdin.readline())
    except HandshakeError as error:
        log("handshake-refused", reason=str(error))
        return 2
    try:
        services = build_services(AppSettings.from_environ(os.environ), handshake)
    except (SettingsError, OSError, ValueError) as error:
        log("start-refused", reason=str(error))
        return 2
    try:
        asyncio.run(serve(handshake, sys.stdin, sys.stdout, services))
    except HandshakeError as error:
        log("start-refused", reason=str(error))
        return 2
    return 0
