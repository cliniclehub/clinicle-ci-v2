#!/usr/bin/env python3
"""`audit_image.py <archive.tar.gz> <report-dir>`: checks every layer of every image in a `docker save` archive.

Fails on: a Python source of be/app outside the listed launchers (found by path, or by content anywhere), bytecode or
build intermediates of the app, and compiler tools. A file a later layer deletes still counts. Writes
<report-dir>/audit.txt (the verdict and a summary) and readable-first-party.txt (every readable file of this
repository that ships). Run from a checkout of the commit that was built.
"""

from __future__ import annotations

import fnmatch
import hashlib
import json
import re
import subprocess
import sys
import tarfile
from collections import Counter
from pathlib import Path

sys.dont_write_bytecode = True
from compile_app import ENTRY_POINTS, INIT_STUB, PACKAGE, docstring_only  # noqa: E402 - beside this file

ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / "be" / "app" / "src"
# The only places an image may hold the package.
PACKAGE_ROOTS = ("app/be/app/src/", "opt/venv/lib/python3.12/site-packages/", "opt/speech/app/src/")
LAUNCHER_LISTS = ("app/be/app/launchers.txt", "app/launchers.txt", "opt/speech/app/launchers.txt")
# Smaller files (an empty __init__.py, `export {}`) match by chance, so content alone names nothing.
MIN_MATCH = 64
COMPILERS = re.compile(
    r"(^|/)(s?bin|libexec/gcc/.*)/([\w-]+-linux-gnu-)?(gcc|g\+\+|cc|c\+\+|clang|tcc|cc1|cc1plus|collect2|make|cmake|"
    r"ninja|scons|ld|ld\.bfd|ld\.gold|as)(-\d+)?$"
)
INTERMEDIATES = ("*/module.*.c", "*/module.*.o", "*/__constants.c", "*/__helpers.c", "*.build/*", "*/scons-report.txt",
                 "*/site-packages/nuitka/*", "*/site-packages/Nuitka*", "opt/nuitka/*")
# Where this repository's own files are put in the images.
FIRST_PARTY = ("app/dist-server/", "app/dist/", "app/skills/", "app/be/ai/", "app/be/app/src/",
               "opt/venv/lib/python3.12/site-packages/clinicle_app", "opt/speech/app/src/",
               "opt/venv/lib/python3.12/site-packages/clinicle_app_ort_off.pth")
FIRST_PARTY_FILES = ("app/be/app/pyproject.toml", "app/be/app/uv.lock", "app/be/app/README.md",
                     "app/be/app/.python-version", "app/be/app/launchers.txt", "app/launchers.txt",
                     "opt/speech/app/pyproject.toml", "opt/speech/app/uv.lock", "opt/speech/app/README.md",
                     "opt/speech/app/launchers.txt", "usr/local/bin/openmausbot")
CODE = {".py", ".pyi", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".sh", ".html", ".css", ".pth", ".sql"}


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def repository() -> dict[str, str]:
    """content hash -> path, for every tracked file of the checkout big enough to be told by its content."""
    names = subprocess.run(["git", "-C", str(ROOT), "ls-files", "-z"], capture_output=True, check=True).stdout
    out: dict[str, str] = {}
    for name in names.decode().split("\0"):
        path = ROOT / name
        if name and path.is_file() and not path.is_symlink() and path.stat().st_size >= MIN_MATCH:
            out.setdefault(sha(path.read_bytes()), name)
    return out


def expected_readable() -> dict[str, bytes]:
    """path under src -> the exact content of each .py an image may hold. Worked out from the checkout, never from the
    image's own launchers.txt."""
    package = SOURCE / PACKAGE
    out: dict[str, bytes] = {}
    for init in package.rglob("__init__.py"):
        stub = "" if docstring_only(init.read_text(encoding="utf-8")) else INIT_STUB
        out[init.relative_to(SOURCE).as_posix()] = stub.encode()
    for name, entry in ENTRY_POINTS.items():
        out[f"{PACKAGE}/{name}"] = (package / name).read_bytes() if entry is None else entry[1].encode()
    return out


def images(archive: tarfile.TarFile) -> list[tuple[str, list[str]]]:
    manifest = json.load(archive.extractfile("manifest.json"))  # type: ignore[arg-type]
    return [(", ".join(entry["RepoTags"] or ["<untagged>"]), entry["Layers"]) for entry in manifest]


def scan_layer(archive: tarfile.TarFile, name: str, python_sources: dict[str, str], tracked: dict[str, str]):
    """Every regular file of one layer: (path, sha256, size, source match, tracked match, small content)."""
    found = []
    with tarfile.open(fileobj=archive.extractfile(name), mode="r|*") as layer:
        for member in layer:
            if not (member.isfile() or member.islnk() or member.issym()):
                continue
            path = member.name.removeprefix("./").lstrip("/")
            if not member.isfile():
                found.append((path, "", 0, None, None))
                continue
            data = layer.extractfile(member).read()  # type: ignore[union-attr]
            digest = sha(data)
            found.append((path, digest, len(data), python_sources.get(digest), tracked.get(digest)))
    return found


def package_path(path: str) -> str | None:
    """`clinicle_app/...` for a file inside the installed package, else None."""
    parts = path.split("/")
    return "/".join(parts[parts.index(PACKAGE):]) if PACKAGE in parts[:-1] else None


def main(archive_path: Path, report: Path) -> int:
    tracked = repository()
    python_sources = {d: n for d, n in tracked.items() if n.startswith("be/app/") and n.endswith(".py")}
    if len(python_sources) < 100:
        raise SystemExit("run this from the checkout that was built: be/app's sources were not found")
    allowed = expected_readable()
    violations: list[str] = []
    readable: list[str] = []
    lines: list[str] = [f"archive: {archive_path.name}", f"python sources compared by content: {len(python_sources)}"]
    cache: dict[str, list] = {}
    with tarfile.open(archive_path, mode="r:*") as archive:
        listed = images(archive)
        for tag, layers in listed:
            files = []
            for layer in layers:
                if layer not in cache:
                    cache[layer] = scan_layer(archive, layer, python_sources, tracked)
                files += cache[layer]
            if not any(path in LAUNCHER_LISTS for path, *_ in files):
                violations.append(f"{tag}: no launchers.txt, so this is not a production image")
            launchers: set[str] = set()
            compiled = 0
            counted: Counter[str] = Counter()
            shipped: dict[str, str] = {}
            for path, digest, size, source, repo_name in files:
                where = f"{tag}: {path}"
                inside = package_path(path)
                name = path.rsplit("/", 1)[-1]
                if name.startswith(".wh."):
                    continue
                if COMPILERS.search(path):
                    violations.append(f"{where}: compiler tool")
                if any(fnmatch.fnmatch(path, pattern) for pattern in INTERMEDIATES):
                    violations.append(f"{where}: build tool or intermediate")
                if path.startswith(("app/dist-server/be/", "app/dist-server/fe/", "app/dist-server/devops/")) or (
                    path.startswith(("app/dist", "app/skills/")) and name.endswith(".map")
                ):
                    violations.append(f"{where}: unbundled Node output or a source map")
                # Exactly its expected content, at a place the package may be: a launcher or a stub.
                expected = False
                if inside:
                    if path.removesuffix(inside) not in PACKAGE_ROOTS:
                        violations.append(f"{where}: the app's package outside the places it may be")
                    if name.endswith((".pyc", ".pyo", ".c", ".h", ".o", ".pyi")) or "__pycache__" in path:
                        violations.append(f"{where}: bytecode or intermediate of the app")
                    elif name.endswith(".py"):
                        expected = inside in allowed and digest == sha(allowed[inside])
                        if expected:
                            launchers.add(inside)
                        else:
                            violations.append(f"{where}: not the launcher or stub expected there")
                    elif name.endswith(".so"):
                        compiled += 1
                    # Anything else is data, and only as the checkout has it: not a backup or a leftover of a source.
                    elif digest and not ((SOURCE / inside).is_file() and digest == sha((SOURCE / inside).read_bytes())):
                        violations.append(f"{where}: a file of the app that the checkout does not have")
                if source and not expected:
                    violations.append(f"{where}: holds the source {source}")
                first_party = path.startswith(FIRST_PARTY) or path in FIRST_PARTY_FILES
                if first_party and name.endswith(".so"):
                    continue
                if first_party or repo_name:
                    suffix = Path(name).suffix.lower()
                    kind = "code" if suffix in CODE or path == "usr/local/bin/openmausbot" else "data or asset"
                    if not first_party and kind != "code":
                        continue
                    shipped[path] = f"{kind}\t{size}\t/{path}" + (f"\t(= {repo_name})" if repo_name else "")
            for entry in shipped.values():
                counted[entry.split("\t")[0]] += 1
            readable += [f"# {tag}"] + [shipped[p] for p in sorted(shipped)] + [""]
            lines += [
                "", f"image: {tag}", f"  layers: {len(layers)}, files across them: {len(files)}",
                f"  compiled app extensions: {compiled}", f"  readable launchers and stubs: {len(launchers)}",
                *[f"    {name}" for name in sorted(launchers)],
                f"  readable first-party files: {counted['code']} code, {counted['data or asset']} data or asset",
            ]
            if not compiled:
                violations.append(f"{tag}: no compiled module of the app")
    verdict = "PASS" if not violations else f"FAIL ({len(violations)})"
    lines[1:1] = [f"images: {len(listed)}", f"verdict: {verdict}"]
    report.mkdir(parents=True, exist_ok=True)
    (report / "audit.txt").write_text("\n".join(lines + [""] + violations) + "\n", encoding="utf-8")
    (report / "readable-first-party.txt").write_text("\n".join(readable) + "\n", encoding="utf-8")
    print("\n".join(lines))
    print("\n".join(violations[:60]))
    return 1 if violations else 0


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()))
