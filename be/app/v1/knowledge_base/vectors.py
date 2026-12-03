"""Milvus REST v2 client for Knowledge Base semantic search.

Enabled when INTELLIGENCE_VECTORS is truthy. Failures are raised as VectorStoreError;
callers catch and fall back to hybrid scoring.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence
from uuid import UUID

import httpx

DEFAULT_MILVUS_URL = "http://127.0.0.1:19530"
CALL_TIMEOUT_S = 15.0
UPSERT_BATCH = 100
TEXT_MAX = 65_000
ID_MAX = 64

_COLLECTION_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,254}$")
_NOT_SLUG = re.compile(r"[^a-z0-9]+")


class VectorStoreError(RuntimeError):
    """Milvus request failed or returned a non-zero code."""


@dataclass(frozen=True)
class VectorRow:
    id: str
    organization_id: str
    knowledge_base_id: str
    document_id: str
    vector: Sequence[float]
    text: str


def vectors_enabled() -> bool:
    raw = (os.getenv("INTELLIGENCE_VECTORS") or "").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def collection_for(model: str) -> str:
    slug = _NOT_SLUG.sub("_", (model or "model").lower()).strip("_")[:120]
    return f"knowledge_{slug or 'model'}"


def milvus_url() -> str:
    return (os.getenv("MILVUS_URL") or DEFAULT_MILVUS_URL).rstrip("/")


class MilvusVectorStore:
    """Thin Milvus REST v2 client with org/kb filter fields for multi-tenant KB."""

    def __init__(
        self,
        url: Optional[str] = None,
        *,
        token: Optional[str] = None,
        timeout_s: float = CALL_TIMEOUT_S,
        send: Optional[Any] = None,
    ) -> None:
        self.url = (url or milvus_url()).rstrip("/")
        self.token = token if token is not None else (os.getenv("MILVUS_TOKEN") or "").strip() or None
        self.timeout_s = timeout_s
        self._send = send or httpx.Client(timeout=timeout_s).post
        self._owns_client = send is None
        self._client: Optional[httpx.Client] = None
        if send is None:
            self._client = httpx.Client(timeout=timeout_s)
            self._send = self._client.post
        self.ready: set[str] = set()

    def close(self) -> None:
        if self._client is not None:
            self._client.close()
            self._client = None

    def __enter__(self) -> "MilvusVectorStore":
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    def _headers(self) -> Dict[str, str]:
        headers = {"content-type": "application/json", "accept": "application/json"}
        if self.token:
            headers["authorization"] = f"Bearer {self.token}"
        return headers

    def _call(self, path: str, body: Dict[str, Any]) -> Any:
        response = self._send(
            f"{self.url}/v2/vectordb/{path}",
            headers=self._headers(),
            json=body,
        )
        try:
            reply = response.json()
        except Exception as exc:
            raise VectorStoreError(
                f"Milvus answered {response.status_code} with something that is not JSON"
            ) from exc
        code = reply.get("code")
        if response.status_code >= 400 or code != 0:
            collection = body.get("collectionName")
            if isinstance(collection, str):
                self.ready.discard(collection)
            message = reply.get("message") or f"HTTP {response.status_code}"
            raise VectorStoreError(f"Milvus {path}: {message}")
        return reply.get("data")

    def _exists(self, collection: str) -> bool:
        if collection in self.ready:
            return True
        data = self._call("collections/has", {"collectionName": collection})
        has = bool(data.get("has")) if isinstance(data, dict) else False
        if has:
            self.ready.add(collection)
        return has

    def _create(self, collection: str, dimension: int) -> None:
        if not _COLLECTION_RE.match(collection):
            raise VectorStoreError("Invalid collection name")
        if self._exists(collection):
            return
        try:
            self._call(
                "collections/create",
                {
                    "collectionName": collection,
                    "params": {"consistencyLevel": "Strong"},
                    "schema": {
                        "autoId": False,
                        "enableDynamicField": False,
                        "fields": [
                            {
                                "fieldName": "id",
                                "dataType": "VarChar",
                                "isPrimary": True,
                                "elementTypeParams": {"max_length": str(ID_MAX)},
                            },
                            {
                                "fieldName": "organization_id",
                                "dataType": "VarChar",
                                "elementTypeParams": {"max_length": str(ID_MAX)},
                            },
                            {
                                "fieldName": "knowledge_base_id",
                                "dataType": "VarChar",
                                "elementTypeParams": {"max_length": str(ID_MAX)},
                            },
                            {
                                "fieldName": "document_id",
                                "dataType": "VarChar",
                                "elementTypeParams": {"max_length": str(ID_MAX)},
                            },
                            {
                                "fieldName": "vector",
                                "dataType": "FloatVector",
                                "elementTypeParams": {"dim": str(dimension)},
                            },
                            {
                                "fieldName": "text",
                                "dataType": "VarChar",
                                "elementTypeParams": {"max_length": "65535"},
                            },
                        ],
                    },
                    "indexParams": [
                        {
                            "fieldName": "vector",
                            "indexName": "vector_idx",
                            "metricType": "IP",
                            "indexType": "AUTOINDEX",
                        }
                    ],
                },
            )
        except VectorStoreError:
            if not self._exists(collection):
                raise
        try:
            self._call("collections/load", {"collectionName": collection})
        except VectorStoreError:
            pass
        self.ready.add(collection)

    def upsert(self, collection: str, rows: Sequence[VectorRow]) -> None:
        if not rows:
            return
        if not _COLLECTION_RE.match(collection):
            raise VectorStoreError("Invalid collection name")
        dimension = len(rows[0].vector)
        if any(len(row.vector) != dimension for row in rows):
            raise VectorStoreError("Vectors of different sizes")
        self._create(collection, dimension)
        for at in range(0, len(rows), UPSERT_BATCH):
            batch = rows[at : at + UPSERT_BATCH]
            data = [
                {
                    "id": row.id[:ID_MAX],
                    "organization_id": row.organization_id[:ID_MAX],
                    "knowledge_base_id": row.knowledge_base_id[:ID_MAX],
                    "document_id": row.document_id[:ID_MAX],
                    "vector": list(row.vector),
                    "text": row.text[:TEXT_MAX],
                }
                for row in batch
            ]
            self._call("entities/upsert", {"collectionName": collection, "data": data})

    def search(
        self,
        collection: str,
        query_vector: Sequence[float],
        *,
        organization_id: UUID | str,
        knowledge_base_id: UUID | str,
        limit: int = 20,
        only_document_ids: Optional[Sequence[UUID | str]] = None,
        except_document_ids: Optional[Sequence[UUID | str]] = None,
    ) -> List[Dict[str, Any]]:
        if not _COLLECTION_RE.match(collection):
            raise VectorStoreError("Invalid collection name")
        if not self._exists(collection):
            return []
        org = str(organization_id)
        kb = str(knowledge_base_id)
        clauses = [
            f'organization_id == "{org}"',
            f'knowledge_base_id == "{kb}"',
        ]
        if only_document_ids:
            ids = ",".join(f'"{str(doc_id)}"' for doc_id in only_document_ids)
            clauses.append(f"document_id in [{ids}]")
        if except_document_ids:
            ids = ",".join(f'"{str(doc_id)}"' for doc_id in except_document_ids)
            clauses.append(f"document_id not in [{ids}]")
        filter_expr = " and ".join(clauses)
        hits = self._call(
            "entities/search",
            {
                "collectionName": collection,
                "data": [list(query_vector)],
                "annsField": "vector",
                "limit": max(1, min(limit, 100)),
                "filter": filter_expr,
                "outputFields": ["id", "organization_id", "knowledge_base_id", "document_id", "text"],
                "searchParams": {"metricType": "IP"},
            },
        )
        if not isinstance(hits, list):
            return []
        out: List[Dict[str, Any]] = []
        for hit in hits:
            if not isinstance(hit, dict):
                continue
            out.append(hit)
        return out

    def delete_ids(self, collection: str, ids: Sequence[str]) -> None:
        if not ids or not _COLLECTION_RE.match(collection):
            return
        if not self._exists(collection):
            return
        quoted = ",".join(f'"{chunk_id[:ID_MAX]}"' for chunk_id in ids)
        self._call(
            "entities/delete",
            {"collectionName": collection, "filter": f"id in [{quoted}]"},
        )

    def delete_by_document(
        self,
        collection: str,
        *,
        organization_id: UUID | str,
        knowledge_base_id: UUID | str,
        document_id: UUID | str,
    ) -> None:
        if not _COLLECTION_RE.match(collection):
            return
        if not self._exists(collection):
            return
        self._call(
            "entities/delete",
            {
                "collectionName": collection,
                "filter": (
                    f'organization_id == "{organization_id}" and '
                    f'knowledge_base_id == "{knowledge_base_id}" and '
                    f'document_id == "{document_id}"'
                ),
            },
        )

    def delete_by_knowledge_base(
        self,
        collection: str,
        *,
        organization_id: UUID | str,
        knowledge_base_id: UUID | str,
    ) -> None:
        if not _COLLECTION_RE.match(collection):
            return
        if not self._exists(collection):
            return
        self._call(
            "entities/delete",
            {
                "collectionName": collection,
                "filter": (
                    f'organization_id == "{organization_id}" and '
                    f'knowledge_base_id == "{knowledge_base_id}"'
                ),
            },
        )

    def ping(self) -> bool:
        try:
            self._call("collections/list", {})
            return True
        except Exception:
            return False


_store: Optional[MilvusVectorStore] = None


def get_vector_store() -> MilvusVectorStore:
    global _store
    if _store is None:
        _store = MilvusVectorStore()
    return _store


def reset_vector_store_for_tests() -> None:
    global _store
    if _store is not None:
        _store.close()
    _store = None
