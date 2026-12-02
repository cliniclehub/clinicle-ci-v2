"""run_python's sandbox (A-3.6, S-6): one job at a time in `/work`, and a sweep after each that leaves nothing behind.

The model's code runs at the server's uid, so the sweep ends every other process with `kill(-1)`. That is only safe
as pid 1 of the container's own PID namespace, so `end_processes` refuses anywhere else.
"""

import asyncio
import contextlib
import ctypes
import os
import re
import shutil
import signal
import stat
import sys
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

from .api import RunRequest, SandboxLimits
from .messages import Problem, text

SWEPT = (Path("/tmp"), Path("/dev/shm"), Path("/dev/mqueue"))  # noqa: S108 - emptied after every job, with /work
IPC_RMID = 0
MIB = 1024 * 1024


def write(work: Path, code: str, files: list[tuple[str, bytes]]) -> None:
    """`main.py`, the inputs read-only in `in/` (names cut to `[\\w.\\- ]` and kept unique), `out/` and `tmp/`."""
    (work / "main.py").write_text(code, encoding="utf-8")
    inputs = work / "in"
    for folder in (inputs, work / "out", work / "tmp"):
        folder.mkdir()
    for name, data in files:
        name = re.sub(r"[^\w.\- ]", "_", Path(name).name).strip(".") or "file"
        stem, suffix, n = Path(name).stem, Path(name).suffix, 1
        while (inputs / name).exists():
            n += 1
            name = f"{stem} ({n}){suffix}"
        (inputs / name).write_bytes(data)
        (inputs / name).chmod(0o444)
    inputs.chmod(0o555)


def environment(work: Path) -> dict[str, str]:
    return {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": str(work),
        "TMPDIR": str(work / "tmp"),
        "LANG": "C.UTF-8",
        "MPLCONFIGDIR": str(work / "tmp"),
        "OPENBLAS_NUM_THREADS": "1",
        "OMP_NUM_THREADS": "1",
        "MALLOC_ARENA_MAX": "2",
    }


async def tails(process: asyncio.subprocess.Process, chars: int) -> tuple[str, str]:
    """The last `chars` characters of stdout and stderr: the model's code may print without end."""

    async def tail(stream: asyncio.StreamReader | None) -> str:
        assert stream is not None
        kept = b""
        while chunk := await stream.read(64 * 1024):
            kept = (kept + chunk)[-4 * chars :]  # up to 4 bytes a character
        return kept.decode("utf-8", "replace")[-chars:]

    stdout, stderr = await asyncio.gather(tail(process.stdout), tail(process.stderr))
    return stdout, stderr


def in_seconds(ms: int) -> int | float:
    return ms // 1000 if ms % 1000 == 0 else ms / 1000


def ending(returncode: int, timed_out: bool, stderr: str, limits: SandboxLimits) -> Problem | None:
    """Why the code stopped, when a limit stopped it."""
    last = stderr.rstrip().rsplit("\n", 1)[-1]
    if timed_out:
        return Problem("sandbox.timeout", {"seconds": in_seconds(limits.timeout_ms)})
    if returncode == -signal.SIGXCPU:
        return Problem("sandbox.cpu", {"seconds": limits.cpu_seconds})
    if returncode == -signal.SIGKILL or last == "MemoryError" or last.startswith("MemoryError:"):
        return Problem("sandbox.memory", {"mb": limits.memory_mb})
    if last.startswith("OSError: [Errno 27]"):  # EFBIG: Python ignores SIGXFSZ, so the write fails instead
        return Problem("sandbox.file_size", {"mb": limits.max_file_bytes // MIB})
    return None


async def exited(process: asyncio.subprocess.Process, seconds: float = float("inf")) -> bool:
    """True once the program itself has ended, False after `seconds`. Not `Process.wait()`: on Python 3.12 that also
    waits for the pipes to close, and a child the program left running holds them open."""
    deadline = time.monotonic() + seconds
    while process.returncode is None:
        if time.monotonic() >= deadline:
            return False
        await asyncio.sleep(0.02)
    return True


def read(folder: int, name: str, max_bytes: int) -> bytes | None:
    """At most `max_bytes + 1` bytes of `name` in `folder`, or None when it is no longer a regular file."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    except OSError:
        return None
    with os.fdopen(fd, "rb") as file:
        return file.read(max_bytes + 1) if stat.S_ISREG(os.fstat(fd).st_mode) else None


def outputs(
    out: Path, types: Sequence[str], max_bytes: int, max_count: int
) -> tuple[list[tuple[str, bytes]], list[tuple[str, int, Problem]]]:
    """The files the code saved in `out`, and why the others were skipped. Only regular files directly in `out` count,
    of an allowed type and size, `max_count` at most, by name. No open follows a symlink, so a file swapped for one
    meanwhile is skipped."""
    try:
        folder = os.open(out, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:  # missing, or replaced by a symlink
        return [], []
    listed = " or ".join([", ".join(types[:-1]), types[-1]] if len(types) > 1 else types)
    kept: list[tuple[str, bytes]] = []
    skipped: list[tuple[str, int, Problem]] = []
    try:
        for name in sorted(os.listdir(folder)):
            info = os.stat(name, dir_fd=folder, follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode):
                problem = Problem("output.not_regular")
            elif Path(name).suffix.removeprefix(".") not in types:
                problem = Problem("output.type", {"types": listed})
            elif info.st_size > max_bytes:
                problem = Problem("output.too_large", {"mb": max_bytes // MIB})
            elif len(kept) == max_count:
                problem = Problem("output.too_many", {"count": max_count})
            else:
                data = read(folder, name, max_bytes)
                if data is not None and len(data) <= max_bytes:
                    kept.append((name, data))
                    continue
                problem = Problem(
                    "output.not_regular" if data is None else "output.too_large",
                    {} if data is None else {"mb": max_bytes // MIB},
                )
            skipped.append((name, info.st_size, problem))
    finally:
        os.close(folder)
    return kept, skipped


def worded(problem: Problem, messages: dict[str, str]) -> dict[str, str]:
    """The API shape. Nothing in a sandbox problem comes from a file, so no parameter is cut."""
    longest = max((len(v) for v in problem.params.values() if isinstance(v, str)), default=0)
    return {"code": problem.code, "text": text(problem, messages, longest)}


async def run(req: RunRequest, work: Path, end: Callable[[], None]) -> dict[str, Any]:
    """Run `work/main.py` (see `write`) under the limits. `end` ends every process the code left once its own process
    has gone, so the tails close and nothing writes to `out` while it is read. `outputs` are `(name, bytes)` pairs."""
    limits = req.limits
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-I",
        "-m",
        "clinicle_app.documents.sandbox_exec",
        limits.model_dump_json(by_alias=True),
        cwd=work,
        env=environment(work),
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        start_new_session=True,
    )
    reading = asyncio.ensure_future(tails(process, limits.output_chars))
    timed_out = False
    try:
        timed_out = not await exited(process, limits.timeout_ms / 1000)
    finally:  # also when the client went away and the job was cancelled
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
        await asyncio.shield(exited(process))
        end()
    stdout, stderr = await reading
    returncode = process.returncode
    assert returncode is not None
    kept, skipped = outputs(work / "out", limits.output_types, limits.max_file_bytes, limits.max_outputs)
    stopped = ending(returncode, timed_out, stderr, limits)
    if stopped is not None:  # the model reads it next to the skipped files, as the reason its program ended
        skipped.insert(0, ("main.py", len(req.code.encode()), stopped))
    if len(skipped) > limits.max_problems:  # the code chooses how many files and their names (S-3)
        rest = skipped[limits.max_problems - 1 :]
        more = ("", sum(size for _, size, _ in rest), Problem("problems.more", {"count": len(rest)}))
        skipped = [*skipped[: limits.max_problems - 1], more]
    return {
        "exitCode": returncode,
        "timedOut": timed_out,
        "stdout": stdout,
        "stderr": stderr,
        "outputs": kept,
        "skipped": [
            {"name": name[: limits.param_chars], "size": size, "problem": worded(problem, req.overrides.messages)}
            for name, size, problem in skipped
        ],
    }


def reap() -> None:
    """Every child that has ended: as pid 1, the server inherits the processes the code orphaned."""
    with contextlib.suppress(ChildProcessError):
        while os.waitpid(-1, os.WNOHANG)[0]:
            pass


def others(proc: Path) -> list[str]:
    return sorted(entry.name for entry in proc.iterdir() if entry.name.isdigit() and entry.name != "1")


def end_processes(
    *, kill: Callable[[int, int], None], reap: Callable[[], None], proc: Path = Path("/proc"), seconds: float = 5
) -> None:
    """`kill(-1, SIGKILL)` until `proc` lists only pid 1, reaping as it goes. The kernel delivers `kill(-1)` under the
    tasklist lock, so a process forked meanwhile cannot slip past a round. Raises OSError when a process survives."""
    if os.getpid() != 1:
        raise OSError("the sweep runs only as pid 1 of the sandbox's own PID namespace")
    deadline = time.monotonic() + seconds
    while True:
        reap()
        left = others(proc)
        if not left:
            return
        if time.monotonic() > deadline:
            raise OSError(f"processes survive the sweep: {' '.join(left[:20])}")
        kill(-1, signal.SIGKILL)
        time.sleep(0.01)


def empty(folder: Path, keep: str | None = None) -> None:
    """Remove everything in `folder` but the entry named `keep`, also what the code made unwritable or unreadable;
    never follow a symlink."""
    for root, folders, _files in os.walk(folder):
        for name in folders:
            path = os.path.join(root, name)
            if not os.path.islink(path):
                os.chmod(path, 0o700)
    for entry in folder.iterdir():
        if entry.name == keep:
            continue
        if entry.is_dir() and not entry.is_symlink():
            shutil.rmtree(entry)
        else:
            entry.unlink()
    if any(entry.name != keep for entry in folder.iterdir()):
        raise OSError(f"{folder} is not empty after the sweep")


def ipc_rmid(table: str, ident: int) -> None:
    libc = ctypes.CDLL(None, use_errno=True)
    if table == "shm":
        result: int = libc.shmctl(ident, IPC_RMID, None)
    elif table == "msg":
        result = libc.msgctl(ident, IPC_RMID, None)
    else:
        result = libc.semctl(ident, 0, IPC_RMID)
    if result != 0:
        error = ctypes.get_errno()
        raise OSError(error, f"removing {table} {ident}: {os.strerror(error)}")


def remove_ipc(proc: Path, rmid: Callable[[str, int], None]) -> None:
    """Every SysV shared memory segment, message queue and semaphore set (`/proc/sysvipc`), then a check."""
    for table in ("shm", "msg", "sem"):
        for line in (proc / "sysvipc" / table).read_text().splitlines()[1:]:
            rmid(table, int(line.split()[1]))
        if len((proc / "sysvipc" / table).read_text().splitlines()) > 1:
            raise OSError(f"sysvipc {table} is not empty after the sweep")


def sweep(
    folders: Sequence[Path],
    *,
    kill: Callable[[int, int], None],
    reap: Callable[[], None],
    rmid: Callable[[str, int], None],
    proc: Path = Path("/proc"),
) -> None:
    """After every job (S-6.2/3): no process but pid 1, the folders empty, no SysV IPC object. Raises OSError."""
    end_processes(kill=kill, reap=reap, proc=proc)
    for folder in folders:
        empty(folder)
    remove_ipc(proc, rmid)
