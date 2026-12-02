"""onnxruntime's telemetry stays off (DECISIONS 104). Without ORT_DISABLE_TELEMETRY=1 (its packaged Privacy.md),
importing it writes a device id and a telemetry database under the home folder and tries the network. Every run here
has a home of its own; on macOS it also has no network and cannot write to the real home."""

import importlib.util
import json
import os
import pwd
import re
import subprocess
import sys
import sysconfig
from pathlib import Path

import pytest

import clinicle_app
from clinicle_app.documents import sandbox

ROOT = Path(__file__).parents[4]
SANDBOX_EXEC = Path("/usr/bin/sandbox-exec")
installed = pytest.mark.skipif(importlib.util.find_spec("onnxruntime") is None, reason="needs the speech extra")

# The .pth of the installed project would hide a way in that leaves telemetry on, so every way in below starts with -S
# (no site files) and adds the libraries and the app to its path itself.
FOUND = [sysconfig.get_path("purelib"), str(Path(clinicle_app.__file__).parents[1])]
PATHS = f"import sys; sys.path += {FOUND!r}\n"
# ends at once without a token, after importing onnxruntime
SPEECH = ["-S", "-c", PATHS + "import runpy; runpy.run_module('clinicle_app.speech', run_name='__main__')"]
CUTOUT = [
    "-S",
    "-I",
    "-c",
    PATHS
    + """
import sys
from pathlib import Path
from clinicle_app.documents import html_deck
html_deck.MODEL = Path("missing.onnx")
try:
    html_deck.cutout_session()
except Exception:
    pass
print("onnxruntime" in sys.modules)
""",
]
# The real launcher of run_python's program, which gets only `sandbox.environment`. macOS refuses its memory limit.
# The program it becomes gets -S too, so it has only what the launcher hands it.
LAUNCHER = [
    "-S",
    "-I",
    "-c",
    PATHS
    + """
import json, os, resource
resource.setrlimit = lambda *_: None
execve = os.execve
os.execve = lambda path, argv, env: execve(path, [argv[0], "-S", *argv[1:]], env)
from clinicle_app.documents import sandbox_exec
sandbox_exec.main([json.dumps({"cpuSeconds": 60, "memoryMb": 1024, "maxFileBytes": 1048576})])
""",
]
PROGRAM = "import os, onnxruntime\nprint(os.environ['ORT_DISABLE_TELEMETRY'])\n"


def run(argv: list[str], home: Path, setting: str | None) -> subprocess.CompletedProcess[str]:
    env = {**sandbox.environment(home), "PYTHONDONTWRITEBYTECODE": "1"}
    if setting is not None:
        env["ORT_DISABLE_TELEMETRY"] = setting
    command = [sys.executable, *argv]
    if SANDBOX_EXEC.exists():
        real = Path(pwd.getpwuid(os.getuid()).pw_dir).resolve()
        profile = (
            "(version 1)(allow default)(deny network*)"
            f"(deny file-write* (subpath {json.dumps(str(real))}))"
            f"(allow file-write* (subpath {json.dumps(str(home.resolve()))}))"
        )
        command = [str(SANDBOX_EXEC), "-p", profile, *command]
    return subprocess.run(command, cwd=home, env=env, capture_output=True, text=True, timeout=120, check=False)


def traces(home: Path) -> list[str]:
    names = (str(path.relative_to(home)) for path in home.rglob("*"))
    return sorted(name for name in names if "onnxruntime" in name or "deviceid" in name)


@installed
@pytest.mark.skipif(not SANDBOX_EXEC.exists(), reason="run only where the network can be blocked (macOS sandbox-exec)")
def test_the_bare_library_leaves_files_so_the_checks_below_can_fail(tmp_path: Path) -> None:
    done = run(["-S", "-I", "-c", PATHS + "import onnxruntime"], tmp_path, None)
    assert done.returncode == 0, done.stderr
    assert any(name.endswith("deviceid") for name in traces(tmp_path))
    assert any(name.endswith("onnxruntime.db") for name in traces(tmp_path))


@installed
@pytest.mark.parametrize("setting", [None, "0"], ids=["unset", "operator-sets-0"])
@pytest.mark.parametrize(
    ("argv", "code", "said"),
    [(SPEECH, 2, "OMB_SPEECH_TOKEN is required"), (CUTOUT, 0, "True"), (LAUNCHER, 0, "1")],
    ids=["speech-service", "documents-cutout", "run-python-program"],
)
def test_no_way_into_onnxruntime_leaves_telemetry_on(
    tmp_path: Path, argv: list[str], code: int, said: str, setting: str | None
) -> None:
    # The launcher's program: it checks that it skipped site files too, or the .pth would answer for the launcher.
    (tmp_path / "main.py").write_text(PATHS + "assert sys.flags.no_site\n" + PROGRAM, encoding="utf-8")
    done = run(argv, tmp_path, setting)
    assert done.returncode == code, done.stderr
    assert (done.stderr if code else done.stdout).strip().endswith(said), done.stdout + done.stderr
    assert traces(tmp_path) == []


@installed
@pytest.mark.parametrize("setting", [None, "0"], ids=["unset", "operator-sets-0"])
def test_an_import_that_does_not_go_through_the_app_has_telemetry_off_too(tmp_path: Path, setting: str | None) -> None:
    done = run(["-I", "-c", PROGRAM], tmp_path, setting)
    assert done.returncode == 0, done.stderr
    assert done.stdout.strip() == "1"
    assert traces(tmp_path) == []


def test_the_package_sets_it_itself_in_an_interpreter_that_skips_site_files(tmp_path: Path) -> None:
    """The ways in above see the setting only through what the library writes: here it is read back."""
    program = PATHS + "import os, clinicle_app; print(os.environ['ORT_DISABLE_TELEMETRY'])"
    done = run(["-S", "-I", "-c", program], tmp_path, "0")
    assert done.returncode == 0, done.stderr
    assert done.stdout.strip() == "1"


def test_every_image_that_may_hold_onnxruntime_turns_telemetry_off_before_it_installs_anything() -> None:
    images = [("documents", "uv sync "), ("speech", "uv sync "), ("stt", "pip install "), ("python-test", "uv sync ")]
    for name, installs in images:
        text = (ROOT / "devops/deploy" / name / "Dockerfile").read_text(encoding="utf-8")
        before = text[: text.index(f"{installs}-")]
        stage = before[before.rindex("\nFROM ") :]
        assert re.search(r"^ENV ORT_DISABLE_TELEMETRY=1$", stage, re.MULTILINE), name


def test_only_the_app_and_its_tests_import_onnxruntime() -> None:
    """The app's package sets the variable on import, and tests/conftest.py imports the package: a script that imports
    the library by itself would rely on the .pth of an installed project alone."""
    app = ROOT / "be/app"
    importing = re.compile(r"^\s*(import|from) onnxruntime\b|importorskip\(.onnxruntime", re.MULTILINE)
    outside = [str(p) for p in (app / "scripts").rglob("*.py") if importing.search(p.read_text(encoding="utf-8"))]
    assert outside == []
    assert "\nimport clinicle_app" in (app / "tests/conftest.py").read_text(encoding="utf-8")
