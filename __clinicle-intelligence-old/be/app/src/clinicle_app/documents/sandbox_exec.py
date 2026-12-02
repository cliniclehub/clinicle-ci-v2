"""`python -I -m clinicle_app.documents.sandbox_exec <limits-json>`: set the job's rlimits, then become the model's
program (`main.py` in the working folder). The server spawns this, so no `preexec_fn` runs in its threads."""

import json
import os
import resource
import sys
from pathlib import Path


def main(argv: list[str]) -> None:
    limits = json.loads(argv[0])
    cpu, memory, file_size = limits["cpuSeconds"], limits["memoryMb"] * 1024 * 1024, limits["maxFileBytes"]
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu + 1))
    resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
    resource.setrlimit(resource.RLIMIT_FSIZE, (file_size, file_size))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    main_py = str(Path.cwd() / "main.py")
    os.execve(sys.executable, [sys.executable, "-I", main_py], dict(os.environ))  # noqa: S606 - a fixed argv


if __name__ == "__main__":
    main(sys.argv[1:])
