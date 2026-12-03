"""KB ingest + hybrid scoring helpers (no DB)."""

from app.v1.knowledge_base.ingest import embedding_hint_for, hybrid_score, normalize_content_type


def test_normalize_allows_pdf_and_office():
    assert normalize_content_type("application/pdf") == "application/pdf"
    assert (
        normalize_content_type(
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        )
        == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    )


def test_embedding_hint_has_digest_and_tokens():
    hint = embedding_hint_for("Patient intake checklist for clinic billing")
    assert hint["algo"] == "token-sha256-v1"
    assert hint["digest"]
    assert hint["tokenCount"] > 0
    assert "clinic" in hint["topTokens"]


def test_hybrid_score_beats_partial_lexical():
    content = "Clinic billing intake checklist and handoff notes"
    hint = embedding_hint_for(content)
    hybrid = hybrid_score("billing handoff", content, hint)
    assert hybrid > 0
    assert hybrid >= hybrid_score("billing handoff", content, None)
