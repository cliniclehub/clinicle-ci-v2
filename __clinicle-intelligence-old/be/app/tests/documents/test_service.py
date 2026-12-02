"""The service end to end over the real worker: a render, a design with an uploaded image, and a check each make the
file and its preview."""

import base64
import io
from pathlib import Path

import docx
import openpyxl
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from pptx import Presentation

from clinicle_app.documents import service

from .conftest import DESIGN_LIMITS, LIMITS

ASSET = "0123456789abcdef0123456789abcdef"


@pytest.fixture
def client(tmp_path: Path):
    with TestClient(service.create_documents_app({"DOCUMENTS_JOBS_DIR": str(tmp_path / "jobs")})) as client:
        yield client


def encoded(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def decoded(file: dict[str, str]) -> bytes:
    return base64.b64decode(file["base64"])


def test_a_render_returns_the_file_and_its_preview(client: TestClient):
    spec = {"title": "Opening hours", "blocks": [{"type": "paragraph", "text": "8 to 4."}]}

    response = client.post("/v1/render", json={"kind": "document", "spec": spec, "limits": LIMITS})

    body = response.json()
    assert response.status_code == 200 and body["ok"], body
    assert (body["kind"], body["file"]["name"], body["pages"]) == ("document", "opening-hours.docx", 1)
    assert docx.Document(io.BytesIO(decoded(body["file"]))).paragraphs[0].text == "8 to 4."
    assert decoded(body["preview"]).startswith(b"%PDF")
    pdf = client.post("/v1/render", json={"kind": "pdf", "spec": spec, "limits": LIMITS}).json()
    assert decoded(pdf["file"]).startswith(b"%PDF") and pdf["preview"] is None


def test_a_design_uses_an_uploaded_image_given_as_an_asset(client: TestClient):
    picture = io.BytesIO()
    Image.new("RGB", (400, 200), "#2563eb").save(picture, "PNG")
    html = f'<img src="upload:{ASSET}" style="position:absolute;left:64px;top:64px;width:400px;height:200px">'
    deck = {"title": "Pictures", "slides": [{"html": html}]}
    asset = {"id": ASSET, "name": "blue.png", "mime": "image/png", "base64": encoded(picture.getvalue())}
    plan = [{"title": "Pictures", "points": ["a quarterly picture of waiting rooms"]}]

    response = client.post("/v1/design", json={"deck": deck, "plan": plan, "assets": [asset], "limits": DESIGN_LIMITS})

    body = response.json()
    assert response.status_code == 200, body
    assert body["problems"] == [] and body["pages"] == 1
    assert body["missing"] == [{"slide": 1, "point": "a quarterly picture of waiting rooms"}] and not body["ok"]
    (slide,) = Presentation(io.BytesIO(decoded(body["file"]))).slides
    assert [shape.shape_type for shape in slide.shapes] == [13]  # the picture
    assert len(body["review"]) == 1 and decoded(body["review"][0]).startswith(b"\x89PNG")


def test_a_check_makes_the_preview_of_a_file_made_by_code(client: TestClient):
    book = io.BytesIO()
    made = openpyxl.Workbook()
    made.active["A1"] = "=1/0"  # pyright: ignore[reportOptionalSubscript]
    made.save(book)
    file = {"name": "sums.xlsx", "mime": service.MIMES["xlsx"], "base64": encoded(book.getvalue())}

    response = client.post("/v1/check", json={"file": file, "limits": LIMITS})

    body = response.json()
    assert response.status_code == 200 and not body["ok"], body
    assert (body["kind"], body["pages"]) == ("workbook", 1)
    assert [p["code"] for p in body["problems"]] == ["check.formula"]
    assert decoded(body["preview"]).startswith(b"%PDF")


def test_health_finds_the_chromium_the_image_installed(client: TestClient):
    checks = client.get("/v1/health").json()["checks"]

    assert checks["chromium"] and checks["libreoffice"]
