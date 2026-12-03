-- Knowledge bases, documents, and lexical chunks (intelligence slice 1).
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh from APP_SCHEMA / DB_SCHEMA).
-- Local default is ci; Render/prod may use app. Keep ORM DB_SCHEMA aligned.

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.knowledge_bases (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_knowledge_bases_org_name UNIQUE (organization_id, name)
);

CREATE INDEX IF NOT EXISTS ix_knowledge_bases_organization_id
    ON __APP_SCHEMA__.knowledge_bases (organization_id);

-- Named knowledge_base_documents to avoid colliding with legacy ci.knowledge_documents
-- (policy doc registry: doc_key/category/allowed_roles + knowledge_versions).
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.knowledge_base_documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    knowledge_base_id UUID NOT NULL REFERENCES __APP_SCHEMA__.knowledge_bases(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    filename VARCHAR(255) NOT NULL,
    content_type VARCHAR(64) NOT NULL,
    content_text TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_knowledge_base_documents_organization_id
    ON __APP_SCHEMA__.knowledge_base_documents (organization_id);

CREATE INDEX IF NOT EXISTS ix_knowledge_base_documents_knowledge_base_id
    ON __APP_SCHEMA__.knowledge_base_documents (knowledge_base_id);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.knowledge_chunks (
    id BIGSERIAL PRIMARY KEY,
    document_id UUID NOT NULL REFERENCES __APP_SCHEMA__.knowledge_base_documents(id) ON DELETE CASCADE,
    knowledge_base_id UUID NOT NULL REFERENCES __APP_SCHEMA__.knowledge_bases(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_knowledge_chunks_document_index UNIQUE (document_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS ix_knowledge_chunks_organization_id
    ON __APP_SCHEMA__.knowledge_chunks (organization_id);

CREATE INDEX IF NOT EXISTS ix_knowledge_chunks_knowledge_base_id
    ON __APP_SCHEMA__.knowledge_chunks (knowledge_base_id);

CREATE INDEX IF NOT EXISTS ix_knowledge_chunks_document_id
    ON __APP_SCHEMA__.knowledge_chunks (document_id);
