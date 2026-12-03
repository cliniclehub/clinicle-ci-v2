"""OpenAI-compatible embeddings for Knowledge Base vectors.

Uses INTELLIGENCE_EMBEDDING_* with fallback to INTELLIGENCE_MODEL_* / OPENAI_API_KEY.
When no API key is configured, embed_batch returns None so callers can skip upsert
or fall back from semantic search.
"""

from __future__ import annotations

import math
import os
from typing import Any, List, Optional, Sequence

import httpx

DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small"
DEFAULT_BASE_URL = "https://api.openai.com/v1"
VECTOR_MAX = 4096
BATCH_SIZE = 24


class EmbeddingError(RuntimeError):
    """Embedding request failed or returned invalid vectors."""


def embedding_model() -> str:
    return (
        (os.getenv("INTELLIGENCE_EMBEDDING_MODEL") or "").strip()
        or (os.getenv("INTELLIGENCE_MODEL_NAME") or "").strip()
        or DEFAULT_EMBEDDING_MODEL
    )


def _api_key() -> Optional[str]:
    return (
        (os.getenv("INTELLIGENCE_EMBEDDING_API_KEY") or "").strip()
        or (os.getenv("INTELLIGENCE_MODEL_API_KEY") or "").strip()
        or (os.getenv("OPENAI_API_KEY") or "").strip()
        or None
    )


def _base_url() -> str:
    return (
        (os.getenv("INTELLIGENCE_EMBEDDING_BASE_URL") or "").strip()
        or (os.getenv("INTELLIGENCE_MODEL_BASE_URL") or "").strip()
        or DEFAULT_BASE_URL
    ).rstrip("/")


def unit_vector(values: Sequence[float]) -> List[float]:
    if not values or len(values) > VECTOR_MAX:
        raise EmbeddingError("Invalid embedding vector")
    numbers = [float(v) for v in values]
    if not all(math.isfinite(n) for n in numbers):
        raise EmbeddingError("Invalid embedding vector")
    total = sum(n * n for n in numbers)
    length = math.sqrt(total)
    if not length or not math.isfinite(length):
        raise EmbeddingError("Invalid embedding vector length")
    return [n / length for n in numbers]


def embed_batch(
    texts: Sequence[str],
    *,
    model: Optional[str] = None,
    send: Optional[Any] = None,
) -> Optional[List[List[float]]]:
    """Embed texts; returns None when no API key is configured (stub/no-op)."""
    if not texts:
        return []
    api_key = _api_key()
    if not api_key:
        return None
    chosen = model or embedding_model()
    url = f"{_base_url()}/embeddings"
    headers = {
        "authorization": f"Bearer {api_key}",
        "content-type": "application/json",
    }
    poster = send or httpx.post
    out: List[List[float]] = []
    for at in range(0, len(texts), BATCH_SIZE):
        batch = list(texts[at : at + BATCH_SIZE])
        response = poster(
            url,
            headers=headers,
            json={"model": chosen, "input": batch},
            timeout=30.0,
        )
        if response.status_code >= 400:
            raise EmbeddingError(f"Embeddings HTTP {response.status_code}")
        try:
            payload = response.json()
        except Exception as exc:
            raise EmbeddingError("Embeddings response is not JSON") from exc
        data = payload.get("data")
        if not isinstance(data, list) or len(data) != len(batch):
            raise EmbeddingError("Invalid embedding batch")
        # OpenAI returns objects with index; sort to preserve input order.
        ordered = sorted(data, key=lambda row: int(row.get("index", 0)))
        for row in ordered:
            embedding = row.get("embedding")
            if not isinstance(embedding, list):
                raise EmbeddingError("Invalid embedding vector")
            out.append(unit_vector(embedding))
    return out


def embed_one(text: str, *, model: Optional[str] = None, send: Optional[Any] = None) -> Optional[List[float]]:
    batch = embed_batch([text], model=model, send=send)
    if batch is None:
        return None
    return batch[0] if batch else None
