"""Read documents from explicitly configured Coneshare rooms."""

from __future__ import annotations

import argparse
import json
import re
import ssl
import sys
from http.client import HTTPException, HTTPSConnection
from pathlib import Path, PurePosixPath
from typing import TypedDict, cast
from urllib.error import HTTPError
from urllib.parse import urlsplit, urlunsplit

ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
BIDI = re.compile(r"[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]")
MAX_FILE = 50 * 1024 * 1024
MAX_LISTING = 8 * 1024 * 1024
MAX_FOLDERS = 512
FILE_MIME = {
    ".pdf": "application/pdf",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".bmp": "image/bmp",
    ".webp": "image/webp",
}


class Listing(TypedDict):
    folders: list[str]
    files: list[dict[str, object]]


class FileTooLarge(ValueError):
    pass


class InvalidDownload(ValueError):
    pass


def room_items(payload: object) -> list[object]:
    if not isinstance(payload, dict):
        raise ValueError("unrecognized room listing")
    listing = cast(dict[str, object], payload)
    if listing.get("next"):
        raise ValueError("incomplete room listing")
    rows = listing.get("items")
    if not isinstance(rows, list):
        raise ValueError("unrecognized room items")
    return cast(list[object], rows)


def permitted(row: dict[str, object], *flags: str) -> bool:
    access = row.get("permissions")
    if not isinstance(access, dict):
        return False
    permissions = cast(dict[str, object], access)
    return all(permissions.get(flag) is True for flag in flags)


def origin(value: str) -> str:
    parsed = urlsplit(value)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("expected an HTTPS origin")
    return f"https://{parsed.netloc}"


def identifier(value: object) -> str:
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise ValueError("invalid Coneshare identifier")
    return value


class Source:
    def __init__(self, base: str, key: str) -> None:
        self.base = origin(base)
        if not re.fullmatch(r"cs_live_[A-Za-z0-9_-]+", key):
            raise ValueError("invalid Coneshare key")
        self.key = key
        ca = Path("/etc/ssl/cert.pem")
        self.context = ssl.create_default_context(cafile=str(ca) if ca.is_file() else None)

    def read(self, url: str, *, authenticated: bool, limit: int) -> bytes:
        parsed = urlsplit(url)
        if origin(f"{parsed.scheme}://{parsed.netloc}") != self.base or parsed.fragment:
            raise ValueError("download origin differed from Coneshare")
        headers = {"Accept": "application/json"} if authenticated else {}
        if authenticated:
            headers["Authorization"] = f"Bearer {self.key}"
        conn = HTTPSConnection(parsed.netloc, context=self.context, timeout=15)
        try:
            target = urlunsplit(("", "", parsed.path or "/", parsed.query, ""))
            conn.request("GET", target, headers=headers)
            with conn.getresponse() as response:
                if response.status != 200:
                    raise HTTPError(url, response.status, "", response.headers, None)
                if not authenticated and response.headers.get_content_type() == "text/html":
                    raise InvalidDownload("invalid original response")
                data = response.read(limit + 1)
        finally:
            conn.close()
        if len(data) > limit:
            raise FileTooLarge("response exceeds size limit")
        return data

    def api(self, path: str) -> object:
        return json.loads(self.read(self.base + "/api/v1/" + path, authenticated=True, limit=MAX_LISTING))

    def rooms(self) -> list[dict[str, str]]:
        result = self.api("datarooms/")
        if isinstance(result, dict):
            page = cast(dict[str, object], result)
            if page.get("next"):
                raise ValueError("incomplete room listing")
            result = page.get("results")
        if not isinstance(result, list):
            raise ValueError("unrecognized room listing")
        rooms: dict[str, str] = {}
        for item in cast(list[object], result):
            if not isinstance(item, dict):
                raise ValueError("unrecognized room")
            room = cast(dict[str, object], item)
            room_id = identifier(room.get("id"))
            name = room.get("name")
            if not isinstance(name, str) or not name:
                raise ValueError("unrecognized room name")
            rooms[room_id] = BIDI.sub("", name)[:256]
        return [{"id": room_id, "name": name} for room_id, name in rooms.items()]

    def listing(self, rooms: list[str]) -> Listing:
        files: dict[str, dict[str, object]] = {}
        folders_seen: set[str] = set()
        for room in rooms:
            identifier(room)
            payload = self.api(f"datarooms/{room}/")
            room_name = cast(dict[str, object], payload).get("name") if isinstance(payload, dict) else None
            path: tuple[str, ...] = ()
            if isinstance(room_name, str) and room_name.strip():
                path = (BIDI.sub("", room_name),)
            pending: list[tuple[object, str, tuple[str, ...]]] = [(item, "", path) for item in room_items(payload)]
            while pending:
                item, containing_folder, parent_names = pending.pop()
                if not isinstance(item, dict):
                    raise ValueError("unrecognized room item")
                row = cast(dict[str, object], item)
                if row.get("type") == "folder":
                    if not permitted(row, "can_view"):
                        continue
                    folder = identifier(row.get("id"))
                    if folder in folders_seen:
                        continue
                    if len(folders_seen) >= MAX_FOLDERS:
                        raise ValueError("room folder limit exceeded")
                    payload = self.api(f"dataroom-folders/{folder}/")
                    if not isinstance(payload, dict) or cast(dict[str, object], payload).get("dataroom") != room:
                        raise ValueError("folder does not belong to an approved room")
                    folders_seen.add(folder)
                    folder_name = row.get("name")
                    if isinstance(folder_name, str) and folder_name.strip():
                        parent_names = (*parent_names, BIDI.sub("", folder_name))
                    pending.extend((child, folder, parent_names) for child in room_items(payload))
                elif row.get("type") == "document" and permitted(row, "can_view", "can_download"):
                    name = row.get("name")
                    if not isinstance(name, str):
                        raise ValueError("unrecognized file name")
                    name = BIDI.sub("", name)
                    mime = FILE_MIME.get(PurePosixPath(name).suffix.lower())
                    if not mime:
                        continue
                    doc = identifier(row.get("document_id"))
                    changed = row.get("updated_at")
                    if not isinstance(changed, str) or not changed:
                        raise ValueError("missing document revision timestamp")
                    size = row.get("file_size")
                    if doc in files:
                        parents = cast(list[str], files[doc]["parents"])
                        if room not in parents:
                            parents.append(room)
                        continue
                    files[doc] = {
                        "id": doc,
                        "name": name,
                        "mimeType": mime,
                        "modifiedTime": changed,
                        "parents": [room],
                        "link": f"{self.base}/documents/{doc}?from_dataroom={room}&from_folder={containing_folder}",
                        **({"location": " / ".join(parent_names)[:512]} if parent_names else {}),
                        **({"size": size} if type(size) is int and size >= 0 else {}),
                    }
        return {"folders": rooms, "files": list(files.values())}

    def download(self, doc: str) -> bytes:
        result = self.api(f"documents/{identifier(doc)}/download/")
        if not isinstance(result, dict):
            raise ValueError("invalid download response")
        url = cast(dict[str, object], result).get("download_url")
        if not isinstance(url, str):
            raise ValueError("invalid download URL")
        return self.read(url, authenticated=False, limit=MAX_FILE)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["rooms", "list", "download"])
    parser.add_argument("base")
    parser.add_argument("key_file", type=Path)
    parser.add_argument("ids", nargs="*")
    args = parser.parse_args()
    try:
        key = sys.stdin.read(1024) if args.key_file == Path("-") else args.key_file.read_text()
        source = Source(args.base, key.strip())
        if args.command == "rooms":
            sys.stdout.write(json.dumps(source.rooms()))
        elif args.command == "list":
            sys.stdout.write(json.dumps(source.listing(args.ids)))
        else:
            sys.stdout.buffer.write(source.download(args.ids[0]))
        return 0
    except HTTPError as error:
        return 3 if error.code in (401, 403, 404) else 2
    except FileTooLarge:
        return 4 if args.command == "download" else 2
    except InvalidDownload:
        return 5
    except (OSError, HTTPException, ValueError, KeyError, TypeError):
        return 2


if __name__ == "__main__":
    sys.exit(main())
