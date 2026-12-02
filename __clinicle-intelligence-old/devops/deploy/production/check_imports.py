"""`check_imports.py <src> --pyproject FILE [--extras NAME...]`: imports every module of the compiled package, or fails
the build.

A module is skipped only when what it cannot import is a library of an optional group (pyproject.toml's
optional-dependencies) that this image does not install; `--extras` names the groups it does. Any other failure,
a library missing from an installed group or from the default dependencies included, stops the build.
"""

import importlib
import re
import sys
import tomllib
from pathlib import Path

# What an optional library lets the app import under another name: its own, or one it brings with it. A new one that
# needs a line here stops the build until it has one.
IMPORT_NAMES = {
    "cairosvg": ("cairosvg",),
    "fonttools": ("fontTools",),
    "jinja2": ("jinja2", "markupsafe"),
    "langgraph": ("langgraph", "langchain_core", "langsmith"),
    "langgraph-checkpoint": ("langgraph",),
    "pillow": ("PIL",),
    "psycopg2-binary": ("psycopg2",),
    "python-docx": ("docx",),
    "python-pptx": ("pptx",),
    "sqlalchemy": ("sqlalchemy",),
}


def import_names(requirements: list[str]) -> set[str]:
    out: set[str] = set()
    for requirement in requirements:
        name = re.match(r"[A-Za-z0-9._-]+", requirement).group(0).lower()
        out.update(IMPORT_NAMES.get(name, (name.replace("-", "_"),)))
    return out


def absent_modules(pyproject: Path, extras: list[str]) -> set[str]:
    """The import names an image with these optional groups may be missing."""
    project = tomllib.loads(pyproject.read_text(encoding="utf-8"))["project"]
    optional = project.get("optional-dependencies", {})
    unknown = sorted(set(extras) - set(optional))
    if unknown:
        raise SystemExit(f"no such optional-dependencies group: {unknown}")
    installed = list(project.get("dependencies", []))
    for extra in extras:
        installed += optional[extra]
    others = [r for group, requirements in optional.items() if group not in extras for r in requirements]
    # Never the app itself: a group may name it (`clinicle-app[documents]`), and its own modules must always import.
    return import_names(others) - import_names(installed) - {"clinicle_app"}


def module_names(src: Path) -> list[str]:
    names = set()
    for path in (src / "clinicle_app").rglob("*"):
        if path.suffix not in (".so", ".py"):
            continue
        parts = [*path.parent.relative_to(src).parts, path.name.split(".")[0]]
        if parts[-1] == "__init__":
            parts.pop()
        # Entry points run something when imported.
        if parts[-1] in ("__main__", "sandbox_exec"):
            continue
        names.add(".".join(parts))
    return sorted(names)


def import_all(src: Path, absent: set[str]) -> tuple[list[str], dict[str, str]]:
    """Returns what imported, and what was skipped with the library each one lacks."""
    imported: list[str] = []
    skipped: dict[str, str] = {}
    for name in module_names(src):
        try:
            importlib.import_module(name)
        except ModuleNotFoundError as error:
            missing = (error.name or "").split(".")[0]
            if missing not in absent:
                raise
            skipped[name] = missing
        else:
            imported.append(name)
    return imported, skipped


def main(argv: list[str]) -> None:
    src, flag, pyproject, *rest = argv
    if flag != "--pyproject" or (rest and rest[0] != "--extras"):
        raise SystemExit("usage: check_imports.py <src> --pyproject FILE [--extras NAME...]")
    imported, skipped = import_all(Path(src), absent_modules(Path(pyproject), rest[1:]))
    print(f"imported {len(imported)} modules, skipped {len(skipped)}")
    for name, missing in skipped.items():
        print(f"  skipped {name}: {missing} is not installed in this image")


if __name__ == "__main__":
    main(sys.argv[1:])
