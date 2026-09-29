-- 004: ubiquitous language per domain.
--
-- One row per term of a domain's glossary (DDD ubiquitous language). The
-- catalogue vocabulary is inserted by the framework on first use; learning
-- skills add terms extracted from requirements and CMDB exports, and every
-- CAB-approved design contributes its aggregates, commands and events.
-- SqlUbiquitousLanguage in @redbank/shared-core reads and writes it; the domain
-- agents build their prompt prefill from it and ground designs against it.

CREATE TABLE IF NOT EXISTS domain_glossary (
    id                  UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    domain              TEXT         NOT NULL,             -- accounts, cards, payments, ...
    term_key            TEXT         NOT NULL,             -- normalised term (lower-case, alphanumeric)
    bounded_context     TEXT,                              -- NULL = whole domain
    bounded_context_key TEXT         GENERATED ALWAYS AS (coalesce(lower(bounded_context), '')) STORED,
    term                TEXT         NOT NULL,
    definition          TEXT         NOT NULL,
    kind                TEXT         NOT NULL,             -- aggregate | entity | value | command | event | policy | role | concept | field
    aliases             JSONB        NOT NULL DEFAULT '[]'::jsonb,
    source              TEXT         NOT NULL,             -- catalogue | learned | approved-design | human
    confidence          NUMERIC(4,3) NOT NULL DEFAULT 1,
    learned_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
    UNIQUE (domain, term_key, bounded_context_key)
);

CREATE INDEX IF NOT EXISTS domain_glossary_domain_idx ON domain_glossary (domain, bounded_context_key);

COMMENT ON TABLE domain_glossary IS 'Ubiquitous language of each business domain: catalogue vocabulary plus terms learned from inputs and approved designs.';
