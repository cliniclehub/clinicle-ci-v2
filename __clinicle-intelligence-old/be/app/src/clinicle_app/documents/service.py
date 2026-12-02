"""The documents service (A-3.4) over a Unix socket. The render role serves `/v1/health`, `render`, `design` and
`check`; the sandbox role serves `/v1/health` and `run` (A-3.6).

Each render job runs in a child process (worker.py) in its own folder, killed on a timeout or when the client goes
away. The sandbox runs one job at a time and sweeps after each (sandbox.py). The service is stateless and holds no
credential: only `omb` mounts its socket (A-3.1).
"""

import asyncio
import base64
import binascii
import contextlib
import ctypes
import json
import os
import re
import secrets
import shutil
import signal
import stat
import sys
import tempfile
import time
from collections.abc import Callable, Generator, Mapping
from functools import cache
from pathlib import Path
from typing import Any, TypeVar

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from starlette.background import BackgroundTask
from starlette.exceptions import HTTPException

from . import html_deck, sandbox, selfcheck
from .api import (
    ASSET_EXTENSIONS,
    CHECK_EXTENSIONS,
    OFFICE_EXTENSIONS,
    CheckRequest,
    DesignRequest,
    File,
    RenderRequest,
    RunRequest,
)
from .themes import THEMES

Request_ = TypeVar("Request_", RenderRequest, DesignRequest, CheckRequest)
VERSION = "1"
MIMES = {
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "pdf": "application/pdf",
    "png": "image/png",
}
EXIT_REPLACED = 70  # the socket path no longer leads to this server (S-6.1), or a sweep failed; compose restarts
PR_SET_DUMPABLE = 4


def log(event: str, **fields: object) -> None:
    sys.stderr.write(json.dumps({"service": "clinicle-documents", "event": event, **fields}) + "\n")
    sys.stderr.flush()


def worker_argv(job: Path) -> list[str]:
    return [sys.executable, "-I", "-m", "clinicle_app.documents", "job", str(job)]


def worker_env(job: Path) -> dict[str, str]:
    """The service's environment with the job's own temporary folder, so that what the worker and its LibreOffice and
    Chromium write there (previews, page images, profiles) goes with the job folder. `TMPDIR` also marks every process
    of the job (`job_processes`)."""
    return {**os.environ, "TMPDIR": str(job / "tmp")}


def job_processes(job: Path, proc: Path = Path("/proc")) -> list[int]:
    """The processes that carry the job's `TMPDIR`: the worker and all it started, also what left its process group
    (Playwright starts Chromium in a session of its own). A zombie's environment cannot be read, so it is not listed."""
    marker = f"\0TMPDIR={job / 'tmp'}\0".encode()
    found: list[int] = []
    for entry in proc.iterdir():
        if entry.name.isdigit():
            with contextlib.suppress(OSError):
                if marker in b"\0" + (entry / "environ").read_bytes():
                    found.append(int(entry.name))
    return found


def end_job(pid: int, job: Path, seconds: float = 5) -> None:
    """Kill the worker's process group, then every process of the job with its own group, until none is left."""
    deadline = time.monotonic() + seconds
    with contextlib.suppress(ProcessLookupError):
        os.killpg(pid, signal.SIGKILL)
    while left := job_processes(job):
        if time.monotonic() > deadline:
            log("job-processes-survive", pids=left[:20])
            return
        for other in left:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(os.getpgid(other), signal.SIGKILL)
                os.kill(other, signal.SIGKILL)
        time.sleep(0.01)


def end_processes() -> None:
    """Every process the sandbox's code left (S-6.2)."""
    sandbox.end_processes(kill=os.kill, reap=sandbox.reap)


def sweep(work: Path) -> None:
    sandbox.sweep([work, *sandbox.SWEPT], kill=os.kill, reap=sandbox.reap, rmid=sandbox.ipc_rmid)


def undumpable() -> None:
    """Root-owned /proc entries and no ptrace by the same uid, whatever YAMA says (S-6.2)."""
    if ctypes.CDLL(None, use_errno=True).prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "prctl(PR_SET_DUMPABLE, 0) failed")


def heartbeat(folder: Path) -> None:
    """A line in the socket folder that says the sandbox is alive, in place of a healthcheck `exec` (S-6.2). The
    code can write in that folder too (the sweep empties it), so a failure here is logged and never stops the
    service."""
    fresh = folder / "heartbeat.new"
    try:
        fresh.unlink(missing_ok=True)
        with os.fdopen(os.open(fresh, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644), "w") as file:
            file.write(json.dumps({"at": round(time.time()), "pid": os.getpid()}) + "\n")
        os.replace(fresh, folder / "heartbeat")
    except OSError as e:
        log("heartbeat-failed", error=str(e)[:200])


def inode(path: str) -> int | None:
    """The inode at `path`, None when nothing is there."""
    try:
        return os.stat(path).st_ino
    except FileNotFoundError:
        return None


def error(status: int, code: str, message: str = "", **extra: object) -> JSONResponse:
    return JSONResponse({"error": code, "message": message, **extra}, status_code=status)


class Failure(Exception):
    def __init__(self, response: JSONResponse) -> None:
        self.response = response


def file_of(path: Path, name: str | None = None) -> dict[str, str]:
    return {
        "name": name or path.name,
        "mime": MIMES[path.suffix.lstrip(".")],
        "base64": base64.b64encode(path.read_bytes()).decode("ascii"),
    }


def decode(file: File, max_bytes: int) -> bytes:
    try:
        data = base64.b64decode(file.base64, validate=True)
    except (binascii.Error, ValueError) as e:
        raise Failure(error(400, "bad_request", f"{file.name}: not base64")) from e
    if len(data) > max_bytes:
        raise Failure(error(413, "too_large", f"{file.name} is larger than {max_bytes} bytes"))
    return data


def cgroup(name: str, field: int = 0) -> int | None:
    try:
        return int((Path("/sys/fs/cgroup") / name).read_text().split()[field])
    except (OSError, ValueError, IndexError):  # not cgroup v2, or "max": no ceiling to show
        return None


@cache
def chromium_installed() -> bool:
    from playwright.sync_api import sync_playwright

    with sync_playwright() as pw:
        try:  # the image installs only the headless shell, which `executable_path` does not name: launch it
            pw.chromium.launch().close()
        except Exception:  # any failure means the browser is not usable
            return False
    return True


def create_documents_app(env: Mapping[str, str], socket_path: str = "", role: str = "render") -> FastAPI:
    max_request = int(env.get("DOCUMENTS_MAX_REQUEST_BYTES", "134217728"))
    concurrency = 1 if role == "sandbox" else int(env.get("DOCUMENTS_RENDER_CONCURRENCY", "1"))  # 1: S-6.1, S-8
    jobs = Path(env.get("DOCUMENTS_JOBS_DIR", f"{tempfile.gettempdir()}/jobs"))
    work = Path(env.get("DOCUMENTS_WORK_DIR", "/work"))
    slots = asyncio.Semaphore(concurrency)
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    listening = {"inode": 0}  # of the socket this server listens on, set by `serve`
    swept = {"failed": False}

    def listening_on(inode: int) -> None:
        listening["inode"] = inode

    app.state.listening_on = listening_on

    @app.exception_handler(HTTPException)
    async def not_found(_request: Request, e: HTTPException) -> JSONResponse:
        return error(e.status_code, "not_found" if e.status_code in (404, 405) else "bad_request")

    def finish(response: JSONResponse) -> JSONResponse:
        """The response, then a check that the socket path still leads here (S-6.1)."""
        response.background = BackgroundTask(check_socket)
        return response

    def check_socket() -> None:
        if swept["failed"]:
            os._exit(EXIT_REPLACED)
        if socket_path and listening["inode"] and inode(socket_path) != listening["inode"]:
            log("socket-replaced", socket=socket_path)
            os._exit(EXIT_REPLACED)

    async def read_body(request: Request) -> bytes:
        if int(request.headers.get("content-length", "0")) > max_request:
            raise Failure(error(413, "too_large"))
        body = bytearray()
        async for chunk in request.stream():
            body += chunk
            if len(body) > max_request:
                raise Failure(error(413, "too_large"))
        return bytes(body)

    async def take_slot(queue_ms: int) -> None:
        try:
            if slots.locked():  # a free slot is taken at once, whatever `queueMs` is
                await asyncio.wait_for(slots.acquire(), queue_ms / 1000)
            else:
                await slots.acquire()
        except TimeoutError as e:
            raise Failure(error(503, "busy")) from e

    async def run_worker(job: Path, timeout_ms: int, request: Request) -> None:
        (job / "tmp").mkdir()
        proc = await asyncio.create_subprocess_exec(*worker_argv(job), env=worker_env(job), start_new_session=True)
        deadline = time.monotonic() + timeout_ms / 1000

        try:
            while True:
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(asyncio.shield(proc.wait()), 1)
                    break
                if time.monotonic() >= deadline:
                    raise Failure(error(504, "timeout"))
                if await request.is_disconnected():
                    raise Failure(error(499, "disconnected"))
        finally:
            end_job(proc.pid, job)  # also what the worker left behind (Chromium, LibreOffice)
            await proc.wait()
        if proc.returncode != 0:
            raise Failure(error(500, "engine_failed", f"the worker exited with {proc.returncode}"))

    async def handle(
        request: Request,
        model: type[Request_],
        write: Callable[[Request_, Path], None],
        answer: Callable[[dict[str, Any], Path], dict[str, Any]],
    ) -> JSONResponse:
        try:
            body = await read_body(request)
            try:
                parsed = model.model_validate_json(body)
            except ValidationError as e:
                raise Failure(error(400, "bad_request", str(e)[:2000])) from e
            await take_slot(parsed.limits.queue_ms)
            try:
                jobs.mkdir(mode=0o300, parents=True, exist_ok=True)
                job = jobs / secrets.token_hex(16)
                job.mkdir(mode=0o700)
                try:
                    write(parsed, job)
                    (job / "job.json").write_text(
                        json.dumps(
                            {
                                "command": request.url.path.rsplit("/", 1)[1],
                                **parsed.model_dump(by_alias=True, mode="json"),
                            }
                        ),
                        encoding="utf-8",
                    )
                    await run_worker(job, parsed.limits.timeout_ms, request)
                    report = json.loads((job / "report.json").read_text(encoding="utf-8"))
                    if "errors" in report:
                        raise Failure(error(422, "invalid_spec", "the request is not valid", errors=report["errors"]))
                    return finish(JSONResponse(answer(report, job)))
                except (OSError, ValueError) as e:  # no report, or an unreadable one
                    raise Failure(error(500, "engine_failed", str(e)[:500])) from e
                finally:
                    shutil.rmtree(job, ignore_errors=True)
            finally:
                slots.release()
        except Failure as failure:
            return finish(failure.response)

    if role == "sandbox":

        @app.get("/v1/health")
        def sandbox_health() -> JSONResponse:
            failed = selfcheck.failures(str(Path(socket_path).parent) if socket_path else "", work=str(work))
            space = os.statvfs(work)
            return JSONResponse(
                {
                    "ok": True,
                    "role": "sandbox",
                    "version": VERSION,
                    "checks": {"selfCheck": failed},
                    "ceilings": {
                        "memoryBytes": cgroup("memory.max"),
                        "cpus": cgroup("cpu.max"),
                        "pids": cgroup("pids.max"),
                        "workBytes": space.f_blocks * space.f_frsize,
                        "workInodes": space.f_files,
                        "maxRequestBytes": max_request,
                        "concurrency": concurrency,
                    },
                }
            )

        def clear() -> None:
            """The sweep after a job; when it fails, the slot stays taken and the process ends after the answer."""
            try:
                sweep(work)
                if socket_path:  # the code can write there too: only the listening socket stays (S-6.3)
                    sandbox.empty(Path(socket_path).parent, keep=Path(socket_path).name)
            except OSError as e:
                log("sweep-failed", error=str(e)[:500])
                swept["failed"] = True
                return
            if socket_path:
                heartbeat(Path(socket_path).parent)
            slots.release()

        async def run_code(req: RunRequest, request: Request) -> dict[str, Any]:
            job = asyncio.ensure_future(sandbox.run(req, work, end_processes))
            while not (await asyncio.wait({job}, timeout=1))[0]:
                if await request.is_disconnected():
                    job.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await job
                    raise Failure(error(499, "disconnected"))
            result = job.result()
            outputs = [
                {"name": name, "mime": MIMES[Path(name).suffix[1:]], "base64": base64.b64encode(data).decode("ascii")}
                for name, data in result["outputs"]
            ]
            return {**result, "outputs": outputs}

        @app.post("/v1/run")
        async def run(request: Request) -> JSONResponse:
            try:
                body = await read_body(request)
                try:
                    parsed = RunRequest.model_validate_json(body)
                except ValidationError as e:
                    raise Failure(error(400, "bad_request", str(e)[:2000])) from e
                await take_slot(parsed.limits.queue_ms)
                try:
                    files = [(file.name, decode(file, parsed.limits.max_file_bytes)) for file in parsed.files]
                    sandbox.write(work, parsed.code, files)
                    return finish(JSONResponse(await run_code(parsed, request)))
                except OSError as e:  # the inputs did not fit in /work, or a process outlived the job
                    raise Failure(error(500, "engine_failed", str(e)[:500])) from e
                finally:
                    clear()
            except Failure as failure:
                return finish(failure.response)

        return app

    def write_assets(assets: list[Any], job: Path, max_bytes: int) -> None:
        (job / "assets").mkdir()
        for asset in assets:
            if asset.mime not in ASSET_EXTENSIONS:
                raise Failure(error(415, "unsupported_type", f"asset {asset.id}: {asset.mime}"))
            (job / "assets" / f"{asset.id}{ASSET_EXTENSIONS[asset.mime]}").write_bytes(decode(asset, max_bytes))
            asset.base64 = ""

    def write_render(req: RenderRequest, job: Path) -> None:
        write_assets(req.assets, job, req.limits.max_file_bytes)
        if req.template is not None:
            ext = OFFICE_EXTENSIONS.get(req.kind)
            if ext is None or req.template.mime != MIMES[ext]:
                raise Failure(error(415, "unsupported_type", f"template: {req.template.mime}"))
            (job / f"template.{ext}").write_bytes(decode(req.template, req.limits.max_file_bytes))
            req.template.base64 = ""

    def write_check(req: CheckRequest, job: Path) -> None:
        name = re.sub(r"[^\w.\- ]", "_", Path(req.file.name).name)
        ext = Path(name).suffix.lower()
        if ext.lstrip(".") not in CHECK_EXTENSIONS:
            raise Failure(error(415, "unsupported_type", f"cannot check {req.file.name}"))
        (job / "input").mkdir()
        (job / "input" / (Path(name).stem + ext)).write_bytes(decode(req.file, req.limits.max_file_bytes))
        req.file.base64 = ""

    def listed(report: dict[str, Any], job: Path) -> dict[str, Any]:
        """The fields every answer has. A pdf is its own preview, so the answer has none."""
        preview = report["preview"]
        return {
            "ok": report["ok"],
            "kind": report["kind"],
            "preview": file_of(job / "out" / preview) if preview and preview != report["file"] else None,
            "pages": report["pages"],
            "problems": report["problems"],
        }

    @app.get("/v1/health")
    def health() -> JSONResponse:
        failed = selfcheck.failures(str(Path(socket_path).parent) if socket_path else "")
        return JSONResponse(
            {
                "ok": True,
                "role": "render",
                "version": VERSION,
                "checks": {
                    "chromium": chromium_installed(),
                    "libreoffice": Path("/usr/bin/soffice").exists(),
                    "fonts": html_deck.fonts(),
                    "selfCheck": failed,
                },
                "ceilings": {
                    "memoryBytes": cgroup("memory.max"),
                    "cpus": cgroup("cpu.max"),
                    "pids": cgroup("pids.max"),
                    "workBytes": None,
                    "workInodes": None,
                    "maxRequestBytes": max_request,
                    "concurrency": concurrency,
                },
                "themes": list(THEMES),
                "defaultTheme": "clinic",
                "fonts": html_deck.fonts(),
            }
        )

    @app.post("/v1/render")
    async def render(request: Request) -> JSONResponse:
        def answer(report: dict[str, Any], job: Path) -> dict[str, Any]:
            return {**listed(report, job), "file": file_of(job / "out" / report["file"])}

        return await handle(request, RenderRequest, write_render, answer)

    @app.post("/v1/design")
    async def design(request: Request) -> JSONResponse:
        def write(req: DesignRequest, job: Path) -> None:
            write_assets(req.assets, job, req.limits.max_file_bytes)

        def answer(report: dict[str, Any], job: Path) -> dict[str, Any]:
            return {
                **listed(report, job),
                "file": file_of(job / "out" / report["file"]),
                "missing": report["missing"],
                "review": [file_of(job / "out" / name) for name in report["images"]],
            }

        return await handle(request, DesignRequest, write, answer)

    @app.post("/v1/check")
    async def check(request: Request) -> JSONResponse:
        return await handle(request, CheckRequest, write_check, listed)

    return app


class QuietServer(uvicorn.Server):
    """A server that installs no signal handler. As pid 1, the sandbox then gets no signal the code sends it but
    SIGKILL, which the kernel keeps from pid 1 inside its namespace (S-6.2); `docker stop` ends it with SIGKILL after
    the grace period."""

    @contextlib.contextmanager
    def capture_signals(self) -> Generator[None]:
        yield


def remove_stale_socket(path: str) -> None:
    try:
        mode = os.lstat(path).st_mode
    except FileNotFoundError:
        return
    if not stat.S_ISSOCK(mode):
        raise SystemExit(f"{path} exists and is not a socket; refusing to replace it")
    os.unlink(path)


async def serve(socket_path: str, env: Mapping[str, str], role: str = "render") -> None:
    if role == "sandbox":
        refused = selfcheck.refusals(str(Path(socket_path).parent), Path(env.get("DOCUMENTS_WORK_DIR", "/work")))
    else:
        refused = selfcheck.unsupported()
    if refused:
        log("start-refused", failures=refused)
        raise SystemExit(2)
    if role == "sandbox":
        undumpable()
        signal.signal(signal.SIGINT, signal.SIG_DFL)  # Python's own handler, which asyncio.run replaced with its own
    remove_stale_socket(socket_path)
    app = create_documents_app(env, socket_path, role)
    server = (QuietServer if role == "sandbox" else uvicorn.Server)(
        uvicorn.Config(
            app,
            uds=socket_path,
            log_level="warning",
            access_log=False,
            server_header=False,
            date_header=False,
            ws="none",  # no websocket is served, whatever packages are installed
        )
    )

    async def announce() -> None:
        while not server.started:
            if server.should_exit:
                return
            await asyncio.sleep(0.01)
        os.chmod(socket_path, 0o660)  # `omb` shares the group (group_add)
        app.state.listening_on(os.stat(socket_path).st_ino)
        if role == "sandbox":
            heartbeat(Path(socket_path).parent)
        log("ready", socket=socket_path, pid=os.getpid(), role=role)

    announcer = asyncio.create_task(announce())
    await server.serve()
    await announcer
