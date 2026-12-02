"""Helpers for the compose tests (SPEC.md A-4.23 to A-4.26 and C-31): they look at the containers of a compose project
that is already up, and talk to its services the way `omb` does, from a container of their own. Opt-in by env:

    OMB_TEST_COMPOSE_PROJECT=ds-test

and skipped unless that project has the service a test needs. Nothing here starts, stops or changes a container but the
throwaway clients it runs with `docker run --rm`.
"""

import json
import os
import shutil
import subprocess
import time
from typing import Any

import pytest

PROJECT = os.environ.get("OMB_TEST_COMPOSE_PROJECT") or ""


def docker(*args: str, stdin: bytes = b"", timeout: float = 300) -> subprocess.CompletedProcess[bytes]:
    docker_cli = shutil.which("docker") or "docker"
    return subprocess.run([docker_cli, *args], input=stdin, capture_output=True, timeout=timeout, check=False)


def container(service: str) -> str:
    """The id of the project's running container for `service`, or "" when there is none."""
    if not PROJECT or shutil.which("docker") is None:
        return ""
    found = docker(
        "ps",
        "-q",
        "--filter",
        f"label=com.docker.compose.project={PROJECT}",
        "--filter",
        f"label=com.docker.compose.service={service}",
    )
    return found.stdout.decode().split()[0] if found.returncode == 0 and found.stdout.split() else ""


def inspect(container_id: str) -> dict[str, Any]:
    return json.loads(docker("inspect", container_id).stdout)[0]


def wait_for(service: str, seconds: float = 60) -> str:
    """The service's container once it runs again, for example after compose restarted it."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        found = container(service)
        if found and inspect(found)["State"]["Running"]:
            return found
        time.sleep(0.5)
    raise AssertionError(f"{service} is not running after {seconds} s")


def needs(service: str) -> pytest.MarkDecorator:
    return pytest.mark.skipif(
        not container(service), reason=f"needs OMB_TEST_COMPOSE_PROJECT and a running {service} service"
    )
