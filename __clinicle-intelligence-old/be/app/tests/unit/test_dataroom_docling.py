import io
import json
import sys
from types import SimpleNamespace

from clinicle_app.dataroom import docling_extract


def test_docling_warnings_do_not_corrupt_worker_output(monkeypatch, tmp_path, capsys):
    def convert(_data, _suffix, _artifacts):
        print("Table model warning")
        return ["A searchable page."]

    monkeypatch.setattr(docling_extract, "extract", convert)
    monkeypatch.setattr(sys, "argv", ["docling_extract.py", "pdf", str(tmp_path)])
    monkeypatch.setattr(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(b"%PDF-fixture")))
    assert docling_extract.main() == 0
    captured = capsys.readouterr()
    assert json.loads(captured.out) == ["A searchable page."]
    assert "Table model warning" in captured.err
