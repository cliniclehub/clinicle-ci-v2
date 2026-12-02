"""Production build rules that grow with the app: which data may ship, which imports may be skipped, and which modules
must stay runnable."""

import ast
import importlib.util
import os
import py_compile
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[4]
PRODUCTION = ROOT / "devops/deploy/production"


def load(name: str):
    spec = importlib.util.spec_from_file_location(name, PRODUCTION / f"{name}.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


compile_app = load("compile_app")
check_imports = load("check_imports")
PYPROJECT = ROOT / "be/app/pyproject.toml"
SOURCE = ROOT / "be/app/src"


def tree(tmp_path: Path, *names: str) -> Path:
    for name in names:
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_text("x", encoding="utf-8")
    return tmp_path


def test_a_committed_data_file_of_any_kind_ships(tmp_path):
    names = ["clinicle_app/documents/logos/a.png", "clinicle_app/kernel/migrations/1.sql", "clinicle_app/x.woff2"]
    assert compile_app.unknown_data(tree(tmp_path, *names), set(names)) == []


def test_an_uncommitted_file_stops_the_build(tmp_path):
    work = tree(tmp_path, "clinicle_app/a.txt", "clinicle_app/leftover.txt")
    assert compile_app.unknown_data(work, {"clinicle_app/a.txt"}) == ["clinicle_app/leftover.txt"]


@pytest.mark.parametrize(
    "name",
    [
        "a.py.bak",
        "a.py.orig",
        "a.py~",
        "a.py.txt",
        "a.pyi",
        "a_py.rej",
        "a.bak",
        "a.orig",
        "a.c",
        "a.h",
        "a.swp",
        "a.ipynb",
        "a.patch",
        "a.diff",
        "a.zip",
        "a.tar.gz",
        "a.whl",
        "a.egg",
        "a.pxd",
        ".env",
        "x.env",
        "a.pem",
        "a.key",
    ],
)
def test_a_copy_of_a_source_stops_the_build_even_when_committed(tmp_path, name):
    path = f"clinicle_app/{name}"
    assert compile_app.unknown_data(tree(tmp_path, path), {path}) == [path]


def test_modules_are_not_data(tmp_path):
    assert compile_app.unknown_data(tree(tmp_path, "clinicle_app/a.py"), set()) == []


def test_an_image_without_extras_may_miss_every_optional_library():
    absent = check_imports.absent_modules(PYPROJECT, [])
    assert {"docx", "pptx", "PIL", "psycopg2", "sqlalchemy", "onnxruntime", "numpy", "langgraph"} <= absent


def test_what_an_image_installs_must_import():
    documents = check_imports.absent_modules(PYPROJECT, ["documents"])
    assert not {"docx", "pptx", "PIL", "onnxruntime", "numpy", "fontTools", "cairosvg", "jinja2"} & documents
    assert {"psycopg2", "langgraph"} <= documents
    speech = check_imports.absent_modules(PYPROJECT, ["speech"])
    assert not {"numpy", "onnxruntime"} & speech
    assert "docx" in speech


def test_a_core_library_is_never_allowed_to_be_missing():
    assert not {"fastapi", "httpx", "uvicorn", "ada_url"} & check_imports.absent_modules(PYPROJECT, [])


def test_the_app_itself_is_never_optional(tmp_path):
    pyproject = tmp_path / "pyproject.toml"
    pyproject.write_text(
        '[project]\n[project.optional-dependencies]\nall = ["clinicle-app[documents]", "python-docx"]\n'
    )
    assert check_imports.absent_modules(pyproject, []) == {"docx"}


def test_every_library_the_app_imports_is_a_default_one_or_known_optional():
    """A new library with another import name fails here in a second, not in the middle of a production build."""
    # The default dependencies, and what fastapi and httpx bring with them.
    default = {"ada_url", "anyio", "fastapi", "httpx", "pydantic", "starlette", "uvicorn"}
    imported: set[str] = set()
    for path in (ROOT / "be/app/src/clinicle_app").rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Import):
                imported |= {alias.name.split(".")[0] for alias in node.names}
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                imported.add(node.module.split(".")[0])
    third_party = imported - sys.stdlib_module_names - {"clinicle_app"}
    assert third_party - default - check_imports.absent_modules(PYPROJECT, []) == set()


def test_an_unknown_extra_stops_the_build():
    with pytest.raises(SystemExit):
        check_imports.absent_modules(PYPROJECT, ["document"])


def test_only_a_missing_optional_library_is_skipped(tmp_path, monkeypatch):
    package = tmp_path / "clinicle_app"
    package.mkdir()
    (package / "__init__.py").write_text("")
    (package / "fine.py").write_text("")
    (package / "optional.py").write_text("import docx_for_this_test\n")
    monkeypatch.syspath_prepend(str(tmp_path))
    for name in [n for n in sys.modules if n == "clinicle_app" or n.startswith("clinicle_app.")]:
        monkeypatch.delitem(sys.modules, name)
    imported, skipped = check_imports.import_all(tmp_path, {"docx_for_this_test"})
    assert skipped == {"clinicle_app.optional": "docx_for_this_test"}
    assert "clinicle_app.fine" in imported
    with pytest.raises(ModuleNotFoundError):
        check_imports.import_all(tmp_path, set())
    for name in [n for n in sys.modules if n == "clinicle_app" or n.startswith("clinicle_app.")]:
        del sys.modules[name]


def _entry_modules():
    return {
        "clinicle_app." + name.removesuffix(".py").replace("/", ".")
        for name in compile_app.ENTRY_POINTS
        if not name.endswith("__main__.py")
    }


def test_compile_entry_points_name_files_that_exist():
    for name in compile_app.ENTRY_POINTS:
        assert (SOURCE / compile_app.PACKAGE / name).is_file(), name


def test_compile_keeps_the_knowledge_base_children_runnable():
    from clinicle_app.knowledgebase import docling_read, pdf_text

    children = {docling_read._MODULE, pdf_text._MODULE}  # pyright: ignore[reportPrivateUsage]
    assert children <= _entry_modules()


def _imported_modules(path: Path, tree: ast.Module):
    package = ".".join(path.relative_to(SOURCE).parent.parts)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            yield from (alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            base = package.rsplit(".", node.level - 1)[0] if node.level > 1 else package if node.level else ""
            module = ".".join(part for part in (base, node.module or "") if part)
            yield module
            yield from (f"{module}.{alias.name}" for alias in node.names)


def test_compile_no_module_imports_an_entry_point_whose_launcher_holds_only_main():
    entries = _entry_modules()
    importers = []
    for path in (SOURCE / compile_app.PACKAGE).rglob("*.py"):
        for module in _imported_modules(path, ast.parse(path.read_text(encoding="utf-8"))):
            if module in entries:
                importers.append(f"{path.relative_to(SOURCE)} imports {module}")
    assert importers == []


def _compiled_layout(tmp_path, monkeypatch):
    """The tree compile_app.py ships, with each module still a .py, and each entry point's code only importable: its
    `_*_impl` as bytecode with no source."""
    monkeypatch.setattr(compile_app, "unknown_data", lambda work, tracked: [])
    work = tmp_path / "src"
    _, readable = compile_app.prepare(SOURCE, work)
    for name, text in readable.items():
        (work / name).write_text(text, encoding="utf-8")
    for entry in compile_app.ENTRY_POINTS.values():
        if entry is None:
            continue
        for impl in (work / compile_app.PACKAGE).rglob(f"{entry[0]}.py"):
            py_compile.compile(str(impl), cfile=str(impl.with_suffix(".pyc")), doraise=True)
            impl.unlink()
    return work


def _check_children(work):
    environment = {**os.environ, "PYTHONPATH": str(work), "PYTHONDONTWRITEBYTECODE": "1"}
    return subprocess.run(
        [sys.executable, str(PRODUCTION / "check_children.py")],
        env=environment,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )


def test_compile_layout_starts_the_knowledge_base_children_through_their_launchers(tmp_path, monkeypatch):
    work = _compiled_layout(tmp_path, monkeypatch)
    launcher = work / "clinicle_app/knowledgebase/docling_process.py"
    assert "from ._docling_process_impl import main" in launcher.read_text(encoding="utf-8")
    run = _check_children(work)
    assert run.returncode == 0, run.stdout + run.stderr
    assert "children start" in run.stdout


def test_compile_check_fails_when_a_child_cannot_start(tmp_path, monkeypatch):
    work = _compiled_layout(tmp_path, monkeypatch)
    (work / "clinicle_app/knowledgebase/_pdf_text_process_impl.pyc").unlink()
    run = _check_children(work)
    assert run.returncode != 0
    assert "pdf_text_process" in run.stderr
