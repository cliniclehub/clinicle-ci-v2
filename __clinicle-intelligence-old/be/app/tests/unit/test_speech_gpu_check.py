"""The stt image's entrypoint, with a fake nvidia-smi and a fake vllm that print what they were given."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).parents[4] / "devops/deploy/stt/gpu-check.sh"


def run(tmp_path: Path, smi: str, **env: str) -> subprocess.CompletedProcess[str]:
    for name, body in (("nvidia-smi", smi), ("vllm", 'echo "vllm $*"')):
        tool = tmp_path / name
        tool.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
        tool.chmod(0o755)
    path = f"{tmp_path}:{os.environ['PATH']}"
    return subprocess.run(
        ["/bin/sh", str(SCRIPT), "/model", "--port=8000"],
        env={"PATH": path, **env},
        capture_output=True,
        text=True,
        check=False,
    )


def test_it_serves_when_the_card_has_room(tmp_path: Path) -> None:
    done = run(tmp_path, "echo '60000, 97887'")  # 60000 + 7168 is under 83% of 97887 (81246)
    assert done.returncode == 0 and done.stdout == "vllm serve /model --port=8000\n"


def test_it_refuses_when_the_card_is_too_full(tmp_path: Path) -> None:
    done = run(tmp_path, "echo '75000, 97887'")  # 75000 + 7168 is over 81246
    assert done.returncode == 1 and done.stdout == "" and "75000" in done.stderr


def test_the_need_and_the_percentage_are_settings(tmp_path: Path) -> None:
    assert run(tmp_path, "echo '75000, 97887'", OMB_STT_GPU_NEED_MIB="1000").returncode == 0
    assert run(tmp_path, "echo '60000, 97887'", OMB_STT_GPU_MAX_USED_PERCENT="50").returncode == 1


def test_it_refuses_when_nvidia_smi_fails(tmp_path: Path) -> None:
    assert run(tmp_path, "exit 9").returncode == 1


@pytest.mark.parametrize(("key", "tail"), [("", ""), ("k3y", " --api-key k3y")])
def test_the_api_key_is_passed_only_when_set(tmp_path: Path, key: str, tail: str) -> None:
    done = run(tmp_path, "echo '1000, 97887'", OMB_STT_KEY=key)
    assert done.stdout == f"vllm serve /model --port=8000{tail}\n"
