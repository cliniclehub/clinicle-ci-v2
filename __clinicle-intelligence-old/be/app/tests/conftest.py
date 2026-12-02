"""Options shared by every test folder."""

import os
import shutil
import subprocess

import pytest

import clinicle_app  # noqa: F401  # turns onnxruntime's telemetry off for the whole run


def _follow_the_node_under_test() -> None:
    """The tables of the Node the tests compare with (OMB_CONTRACT_NODE, else node), as the server would name them to
    the app: set before any module of clinicle_app.core is imported, and in os.environ, which child processes inherit.
    A Node of another Unicode version, or none, leaves the default."""
    node = os.environ.get("OMB_CONTRACT_NODE") or shutil.which("node")
    if not node:
        return
    try:
        unicode = subprocess.run(
            [node, "-p", "process.versions.unicode"], capture_output=True, text=True, timeout=30, check=True
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return
    if unicode in ("17.0", "18.0"):  # core/nodetables.py SUPPORTED, which reads this as it is imported
        os.environ.setdefault("CLINICLE_NODE_UNICODE", unicode)


_follow_the_node_under_test()


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption("--record", action="store_true", default=False, help="rewrite contract goldens from the server")


@pytest.hookimpl(trylast=True)
def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    """The documents tests need LibreOffice, Chromium and the documents image: run them there with `-m documents`."""
    if "documents" in (config.getoption("-m") or ""):
        return
    skip = pytest.mark.skip(reason="needs the documents image; run `pytest -m documents` in its test stage")
    for item in items:
        if "documents" in item.keywords:
            item.add_marker(skip)
