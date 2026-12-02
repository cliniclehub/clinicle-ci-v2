"""Compiles be/app/src into native extensions for the production images: `compile_app.py <src> <out>`.

Each module becomes one .so at the same place in the tree, so module names, `__file__`-relative data and
`python -m clinicle_app...` stay as they are. What Nuitka cannot compile in place stays a small readable file:

- a package's `__init__.py`: empty when it held only a docstring, otherwise a stub over the compiled `_init_impl`;
- an entry point run with `-m` or `runpy.run_module` (ENTRY_POINTS), which cannot run an extension module: a launcher
  over a compiled `_*_impl`, or kept as it is when it already is only a launcher. Nothing else may import an entry
  point, since its launcher holds only `main`.

Every readable .py written is listed in <out>/../launchers.txt, and the build fails on any other.
"""

from __future__ import annotations

import ast
import os
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

PACKAGE = "clinicle_app"
INIT_STUB = """from . import _init_impl as _impl

globals().update({k: v for k, v in vars(_impl).items() if k == "__version__" or not k.startswith("__")})
"""
KB_CHILD_LAUNCHER = 'import sys\n\nfrom ._{}_impl import main\n\nif __name__ == "__main__":\n    main(sys.argv[1:])\n'
# path under the package -> (compiled module name, launcher text); None: already only a launcher, shipped as it is.
ENTRY_POINTS: dict[str, tuple[str, str] | None] = {
    "__main__.py": None,
    "speech/__main__.py": None,
    "documents/__main__.py": (
        "_cli_impl",
        'import sys\n\nfrom ._cli_impl import main\n\nif __name__ == "__main__":\n    sys.exit(main(sys.argv[1:]))\n',
    ),
    "documents/sandbox_exec.py": (
        "_sandbox_exec_impl",
        'import sys\n\nfrom ._sandbox_exec_impl import main\n\nif __name__ == "__main__":\n    main(sys.argv[1:])\n',
    ),
    "knowledgebase/docling_process.py": ("_docling_process_impl", KB_CHILD_LAUNCHER.format("docling_process")),
    "knowledgebase/pdf_text_process.py": ("_pdf_text_process_impl", KB_CHILD_LAUNCHER.format("pdf_text_process")),
}
# The most lines a launcher shipped as it is may hold: one that grew past it needs a compiled module behind it.
AS_IS_MAX_LINES = 10
# What the package holds besides modules is data, and ships only when it is committed: build.sh lists those files in
# TRACKED_DATA (the build context has no .git). An editor's backup or a merge leftover is not on the list and stops the
# build. A name that reads as a copy of a source stops it even when committed, so no readable source rides along.
SOURCE_LIKE = re.compile(r"(\.py[a-z]?|_py)($|[._~-])|~$|(^|\.)env($|\.)"
    r"|\.(orig|rej|bak|swp|c|h|pxd|ipynb|patch|diff|zip|tar|gz|tgz|whl|egg|pem|key)$", re.IGNORECASE)


def unknown_data(work: Path, tracked: set[str]) -> list[str]:
    """The files under `work` that are neither modules nor data allowed to ship."""
    return sorted(
        name for p in work.rglob("*")
        if p.is_file() and p.suffix != ".py"
        and ((name := p.relative_to(work).as_posix()) not in tracked or SOURCE_LIKE.search(p.name))
    )


def docstring_only(source: str) -> bool:
    return all(isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant) for n in ast.parse(source).body)


def prepare(src: Path, work: Path) -> tuple[list[Path], dict[str, str]]:
    """Copy `src` to `work`, renaming what must stay readable. Returns the modules to compile and the readable files."""
    shutil.copytree(src, work, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    unknown = unknown_data(work, set(os.environ.get("TRACKED_DATA", "").splitlines()))
    if unknown:
        raise SystemExit(
            f"files in be/app/src that are neither modules nor committed data: {unknown}\n"
            "(commit the data file, or remove the leftover; build through build.sh, which lists what is committed)"
        )
    package = work / PACKAGE
    readable: dict[str, str] = {}
    for init in sorted(package.rglob("__init__.py")):
        source = init.read_text(encoding="utf-8")
        if docstring_only(source):
            readable[init.relative_to(work).as_posix()] = ""
        else:
            init.with_name("_init_impl.py").write_text(source, encoding="utf-8")
            readable[init.relative_to(work).as_posix()] = INIT_STUB
        init.unlink()
    for name, entry in ENTRY_POINTS.items():
        path = package / name
        source = path.read_text(encoding="utf-8")
        if entry is None:
            if len(source.splitlines()) > AS_IS_MAX_LINES:
                raise SystemExit(f"{name} is no longer only a launcher: give it a compiled module (ENTRY_POINTS)")
            readable[f"{PACKAGE}/{name}"] = source
        else:
            module, launcher = entry
            path.with_name(f"{module}.py").write_text(source, encoding="utf-8")
            readable[f"{PACKAGE}/{name}"] = launcher
        path.unlink()
    return sorted(package.rglob("*.py")), readable


def compile_one(module: Path, work: Path, out: Path) -> str | None:
    target = out / module.parent.relative_to(work)
    with tempfile.TemporaryDirectory() as build:
        run = subprocess.run(
            [sys.executable, "-m", "nuitka", "--module", str(module), "--nofollow-imports", "--no-pyi-file",
             "--remove-output", "--jobs=1", f"--output-dir={build}"],
            capture_output=True, text=True,
        )
        built = list(Path(build).glob("*.so"))
        if run.returncode or len(built) != 1:
            return f"{module.relative_to(work)}:\n{run.stdout[-3000:]}\n{run.stderr[-3000:]}"
        # The loader finds `name.cpython-...so`; symbols are not needed to run it.
        subprocess.run(["strip", "--strip-unneeded", str(built[0])], check=True)
        target.mkdir(parents=True, exist_ok=True)
        shutil.move(str(built[0]), target / built[0].name)
    return None


def main(src: Path, out: Path) -> None:
    with tempfile.TemporaryDirectory() as temporary:
        work = Path(temporary) / "src"
        modules, readable = prepare(src, work)
        out.mkdir(parents=True)
        with ThreadPoolExecutor(max_workers=os.cpu_count()) as pool:
            failures = [f for f in pool.map(lambda m: compile_one(m, work, out), modules) if f]
        if failures:
            raise SystemExit("\n".join(failures[:5]) + f"\n{len(failures)} of {len(modules)} modules failed")
        # Data files (templates, icons, word lists, the .pth) keep their places.
        for path in work.rglob("*"):
            if path.is_file() and path.suffix != ".py":
                target = out / path.relative_to(work)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, target)
        for name, text in readable.items():
            target = out / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
    shipped = sorted(p.relative_to(out).as_posix() for p in out.rglob("*.py"))
    if shipped != sorted(readable):
        raise SystemExit(f"readable files differ from the list: {set(shipped) ^ set(readable)}")
    (out.parent / "launchers.txt").write_text("".join(f"{name}\n" for name in shipped), encoding="utf-8")
    print(f"compiled {len(modules)} modules; {len(shipped)} readable launcher and stub files")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
