import pytest

from clinicle_app.dataroom.coneshare import Source, origin


def test_lists_supported_documents_in_nested_folders(monkeypatch):
    source = Source("https://share.example", "cs_live_fixture")
    allowed = {"can_view": True, "can_download": True}

    def file(doc_id, name, permissions=allowed):
        return {
            "type": "document",
            "name": name,
            "document_id": doc_id,
            "updated_at": "rev1",
            "permissions": permissions,
        }

    pages = {
        "datarooms/room1/": {
            "name": "Clinic demo",
            "items": [
                file("p1", "Policy.pdf"),
                file("m1", "Notes.md"),
                file("z1", "Archive.zip"),
                file("r1", "Restricted.csv", {"can_view": True}),
                {"type": "folder", "id": "f1", "name": "Finance", "permissions": allowed},
                {"type": "folder", "id": "private", "permissions": {"can_view": False}},
            ],
        },
        "dataroom-folders/f1/": {
            "dataroom": "room1",
            "items": [
                file("s1", "Costs.XLSX"),
                file("w1", "Policy.docx"),
                file("i1", "Scan.JPG"),
            ],
        },
        "datarooms/room2/": {"items": [file("p1", "Policy.pdf")]},
    }
    monkeypatch.setattr(source, "api", pages.__getitem__)
    result = source.listing(["room1", "room2"])
    records = {x["id"]: x for x in result["files"]}
    assert set(records) == {"p1", "m1", "s1", "w1", "i1"}
    assert records["p1"]["parents"] == ["room1", "room2"]
    assert records["p1"]["link"] == "https://share.example/documents/p1?from_dataroom=room1&from_folder="
    assert records["s1"]["link"] == "https://share.example/documents/s1?from_dataroom=room1&from_folder=f1"
    assert records["s1"]["location"] == "Clinic demo / Finance"
    assert records["s1"]["mimeType"] == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    assert records["w1"]["mimeType"] == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    assert records["i1"]["mimeType"] == "image/jpeg"


def test_rejects_folders_outside_the_configured_room(monkeypatch):
    source = Source("https://share.example", "cs_live_fixture")
    pages = {
        "datarooms/room1/": {"items": [{"type": "folder", "id": "other", "permissions": {"can_view": True}}]},
        "dataroom-folders/other/": {"dataroom": "room2", "items": []},
    }
    monkeypatch.setattr(source, "api", pages.__getitem__)
    with pytest.raises(ValueError, match="approved room"):
        source.listing(["room1"])


def test_rejects_partial_listings_and_cross_origin_downloads(monkeypatch):
    source = Source("https://share.example", "cs_live_fixture")
    monkeypatch.setattr(source, "api", lambda path: {"items": [], "next": "page-two"})
    with pytest.raises(ValueError, match="incomplete"):
        source.listing(["room1"])
    with pytest.raises(ValueError, match="origin differed"):
        source.read("https://outside.example/file.pdf", authenticated=False, limit=100)


@pytest.mark.parametrize("url", ["http://share.example", "https://user@share.example", "https://share.example/path"])
def test_validates_server_origin(url):
    with pytest.raises(ValueError, match="HTTPS origin"):
        origin(url)


def test_signed_download_excludes_the_api_key_and_rejects_redirects(monkeypatch):
    from unittest.mock import MagicMock
    from urllib.error import HTTPError

    from clinicle_app.dataroom import coneshare

    conn = MagicMock()
    monkeypatch.setattr(coneshare, "HTTPSConnection", lambda *args, **kwargs: conn)
    response = conn.getresponse.return_value.__enter__.return_value
    response.status = 200
    response.read.side_effect = [b'{"download_url":"https://share.example/signed?token=fixture"}', b"%PDF-fixture"]
    source = Source("https://share.example", "cs_live_fixture")
    assert source.download("p1") == b"%PDF-fixture"
    assert conn.request.call_args_list[0].kwargs["headers"]["Authorization"] == "Bearer cs_live_fixture"
    assert conn.request.call_args_list[1].kwargs["headers"] == {}
    assert conn.request.call_args_list[1].args == ("GET", "/signed?token=fixture")
    response.status = 302
    with pytest.raises(HTTPError) as error:
        source.download("p1")
    assert error.value.code == 302
    assert conn.request.call_count == 3


def test_lists_only_room_names_and_ids(monkeypatch):
    source = Source("https://share.example", "cs_live_fixture")
    monkeypatch.setattr(
        source, "api", lambda path: {"results": [{"id": "room1", "name": "Demo", "unrelated": "ignored"}]}
    )
    assert source.rooms() == [{"id": "room1", "name": "Demo"}]
