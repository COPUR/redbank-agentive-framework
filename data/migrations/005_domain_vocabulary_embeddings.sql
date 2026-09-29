-- 005: vocabulary vector index (PostgreSQL + pgvector).
--
-- One embedding per glossary term of a domain (see 004_domain_glossary.sql):
-- the document "term (kind): definition. Also called: aliases." embedded with the
-- local embedding model. PgVectorVocabularyIndex in @redbank/shared-core keeps
-- the rows in line with the glossary (upsert by fingerprint, delete departed
-- terms) and answers similarity searches: prompt matching (which terms is this
-- request about?) and semantic grounding (which canonical term is this
-- unknown identifier closest to?). Mirrors PgVectorVocabularyIndex.ddl().
-- The vector width must equal VLLM_EMBEDDING_DIMENSIONS (default 1024).

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS domain_vocabulary_embeddings (
    domain      TEXT         NOT NULL,             -- accounts, cards, payments, ...
    term_key    TEXT         NOT NULL,             -- domain|normalised term|bounded context (termKey())
    text_hash   TEXT         NOT NULL,             -- fingerprint of the embedded document; unchanged = not re-embedded
    document    TEXT         NOT NULL,             -- the text that was embedded
    payload     JSONB        NOT NULL,             -- the GlossaryTerm
    embedding   vector(1024) NOT NULL,
    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
    PRIMARY KEY (domain, term_key)
);

-- Cosine HNSW: recall-oriented approximate search; a domain glossary is small, so
-- the index mainly pays off once learned terms and approved designs accumulate.
CREATE INDEX IF NOT EXISTS domain_vocabulary_embeddings_embedding_idx ON domain_vocabulary_embeddings USING hnsw (embedding vector_cosine_ops);

COMMENT ON TABLE domain_vocabulary_embeddings IS 'Embedded ubiquitous language per domain for prompt matching and semantic grounding (RedBank Agentive Framework).';
