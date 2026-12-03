"""Hosted document ingest helpers (PDF/office text extraction path).

Binary parsing happens client-side (pdfjs) or via pasted extracted text.
This module validates content types and builds hybrid embedding hints (token fingerprints).
Real vectors live in Milvus when INTELLIGENCE_VECTORS=1 (see vectors.py / embeddings.py).
"""

from __future__ import annotations

import hashlib
import re
from typing import Any, Dict, List, Set

ALLOWED_CONTENT_TYPES = frozenset(
    {
        "text/plain",
        "text/markdown",
        "text/csv",
        "application/pdf",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/msword",
        "text/extracted",
    }
)

_TOKEN_RE = re.compile(r"[a-z0-9]{2,}")


def normalize_content_type(value: str) -> str:
    cleaned = (value or "").strip().lower()
    if cleaned not in ALLOWED_CONTENT_TYPES:
        raise ValueError(
            "content_type must be text/plain, text/markdown, text/csv, application/pdf, "
            "office openxml/msword, or text/extracted"
        )
    return cleaned


def tokenize(text: str) -> List[str]:
    return _TOKEN_RE.findall((text or "").lower())


def embedding_hint_for(text: str) -> Dict[str, Any]:
    """Cheap fingerprint used by hybrid search (not a vector store)."""
    tokens = tokenize(text)
    uniq: Set[str] = set(tokens)
    digest = hashlib.sha256(" ".join(sorted(uniq)).encode("utf-8")).hexdigest()[:32]
    # Keep a capped token frequency map for overlap scoring.
    freq: Dict[str, int] = {}
    for token in tokens:
        if len(freq) >= 80 and token not in freq:
            continue
        freq[token] = freq.get(token, 0) + 1
    return {
        "algo": "token-sha256-v1",
        "digest": digest,
        "tokenCount": len(tokens),
        "uniqueTokens": len(uniq),
        "topTokens": dict(sorted(freq.items(), key=lambda kv: (-kv[1], kv[0]))[:40]),
    }


def hybrid_score(query: str, content: str, hint: Dict[str, Any] | None = None) -> int:
    """Blend lexical substring score with token-overlap from embedding_hint."""
    query_lower = (query or "").lower()
    content_lower = (content or "").lower()
    lexical = 0
    if query_lower and query_lower in content_lower:
        lexical = content_lower.count(query_lower) * 10 + len(query_lower)
    q_tokens = set(tokenize(query))
    if not q_tokens:
        return lexical
    c_tokens = set(tokenize(content))
    overlap = len(q_tokens & c_tokens)
    lexical += overlap * 3
    if hint and isinstance(hint.get("topTokens"), dict):
        top = hint["topTokens"]
        for token in q_tokens:
            if token in top:
                lexical += int(top[token])
    return lexical
