"""The container checks of A-3.6. The render role reports its failures in `/v1/health` and starts anyway; the sandbox
role refuses to start unless all eight hold. Neither starts on a system without `/proc`. Each check names its failure,
and a healthy container returns nothing."""

import os
from pathlib import Path

NEEDS_LINUX = "no /proc: the documents service needs Linux (run its container image)"


def unsupported(proc: Path = Path("/proc")) -> list[str]:
    """Why neither role can run here. The render role ends a job's processes through `/proc`, and the sandbox's checks,
    sweep and memory limit need Linux. macOS, for one, has no `/proc`."""
    return [] if (proc / "self/status").is_file() else [NEEDS_LINUX]


def failures(socket_folder: str, proc: Path = Path("/proc"), work: str | None = None) -> list[str]:
    """Items 1 to 4 and 7: not root; no capabilities and `no_new_privs`; only `lo` on the network; a read-only root;
    writable mounts only `/tmp`, `/dev/shm`, `/dev/mqueue`, the socket folder and, for the sandbox, `work`."""
    if missing := unsupported(proc):
        return missing
    found: list[str] = []
    if os.getuid() == 0:
        found.append("uid 0")
    status = dict(line.split(":", 1) for line in (proc / "self/status").read_text().splitlines() if ":" in line)
    if int(status.get("CapEff", "1").strip(), 16) != 0:
        found.append("capabilities")
    if status.get("NoNewPrivs", "0").strip() != "1":
        found.append("no-new-privileges")
    devices = [line.split(":")[0].strip() for line in (proc / "net/dev").read_text().splitlines()[2:]]
    if devices != ["lo"]:
        found.append("network")
    if not os.statvfs("/").f_flag & os.ST_RDONLY:
        found.append("writable root")
    allowed = {"/tmp", "/dev/shm", "/dev/mqueue", socket_folder}  # noqa: S108 - the container's own folders
    if work:
        allowed.add(work)
    for line in (proc / "self/mountinfo").read_text().splitlines():
        fields = line.split()
        point, options = fields[4], fields[5].split(",")
        if "rw" in options and point not in allowed and not point.startswith(("/proc", "/sys", "/dev")):
            found.append(f"writable mount {point}")
    return found


def refusals(socket_folder: str, work: Path, proc: Path = Path("/proc")) -> list[str]:
    """All eight items, for the sandbox role: items 1 to 4 and 7; `work` writable and empty (5); this server is pid 1
    and no other process has its uid (6); no SysV IPC object (8)."""
    if missing := unsupported(proc):
        return missing
    found = failures(socket_folder, proc, str(work))
    if not os.access(work, os.W_OK):
        found.append("work not writable")
    elif any(work.iterdir()):
        found.append("work not empty")
    me, uid = os.getpid(), os.getuid()
    if me != 1:
        found.append("not pid 1")
    for entry in sorted(proc.iterdir(), key=lambda p: p.name):
        if not entry.name.isdigit() or int(entry.name) == me:
            continue
        try:
            fields = dict(line.split(":", 1) for line in (entry / "status").read_text().splitlines() if ":" in line)
        except OSError:  # it ended meanwhile
            continue
        if int(fields.get("Uid", "-1").split()[0]) == uid:
            found.append(f"another process of our uid: {entry.name}")
    for table in ("shm", "msg", "sem"):
        if len((proc / "sysvipc" / table).read_text().splitlines()) > 1:
            found.append(f"sysvipc {table}")
    return found
