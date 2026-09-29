-- 002: regulatory corpus (CBUAE, PCI-DSS v4) as retrievable chunks.
--
-- Agents ground compliance verdicts on these rows (retrieval-augmented prompts);
-- embeddings are produced by the same embedding model as the semantic cache.
-- Seed content lives in data/seed_regulations.sql; embeddings are back-filled by
-- an ingestion job, which is why the column is nullable.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS regulatory_rules (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    regulator     TEXT         NOT NULL,             -- e.g. CBUAE, PCI SSC
    framework     TEXT         NOT NULL,             -- e.g. "Retail Payment Services Regulation", "PCI-DSS v4"
    rule_ref      TEXT         NOT NULL,             -- e.g. "Req 1.2", "Art. 12(3)"
    title         TEXT         NOT NULL,
    body          TEXT         NOT NULL,
    violation_code TEXT,                             -- maps to Agent 3 ViolationCode where applicable
    embedding     vector(1024),
    effective_from DATE,
    source_url    TEXT,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
    UNIQUE (regulator, framework, rule_ref)
);

CREATE INDEX IF NOT EXISTS regulatory_rules_embedding_idx ON regulatory_rules USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS regulatory_rules_violation_idx ON regulatory_rules (violation_code);
