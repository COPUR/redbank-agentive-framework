-- 001: semantic cache backing store (PostgreSQL + pgvector).
--
-- Mirrors PgVectorCacheStore.ddl() in @redbank/shared-core. The vector width
-- must equal VLLM_EMBEDDING_DIMENSIONS (default 1024). Change both together.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS semantic_cache (
    id           UUID PRIMARY KEY,
    -- `${agentId}:${schemaName}:${tier}`; a hit never crosses namespaces
    namespace    TEXT          NOT NULL,
    -- SHA-256 of namespace + normalised prompt (exact-match fast path)
    prompt_hash  TEXT          NOT NULL,
    embedding    vector(1024)  NOT NULL,
    -- the Zod-validated response object that was produced for the prompt
    response     JSONB         NOT NULL,
    model        TEXT          NOT NULL,
    -- what the original inference cost, so cache hits can report savings
    cost_usd     NUMERIC(12,6) NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
    UNIQUE (namespace, prompt_hash)
);

CREATE INDEX IF NOT EXISTS semantic_cache_embedding_idx ON semantic_cache USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS semantic_cache_namespace_idx ON semantic_cache (namespace);

COMMENT ON TABLE semantic_cache IS 'Semantic intent cache in front of the inference engine (RedBank Agentive Framework).';
