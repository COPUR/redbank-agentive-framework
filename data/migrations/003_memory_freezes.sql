-- 003: kill-switch memory freezes.
--
-- A row here means the agent's semantic-cache / memory namespace is read-only
-- for audit. PgVectorCacheStore refuses writes for frozen agents; the freeze is
-- lifted by deleting the row after the incident review.

CREATE TABLE IF NOT EXISTS memory_freezes (
    agent_id   TEXT        PRIMARY KEY,
    frozen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    reason     TEXT        NOT NULL
);

COMMENT ON TABLE memory_freezes IS 'Agents whose long-term memory is frozen (audit-only) by the kill switch.';
