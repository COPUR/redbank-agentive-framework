-- Seed: regulatory rules referenced by Agent 3 (Scoper) TRA reports.
-- Apply after data/migrations/002_regulatory_corpus.sql. Embeddings are
-- back-filled by the ingestion job; text is what auditors read.
--
-- These summaries are paraphrases for engineering use; the authoritative text
-- is the regulator's publication linked in source_url.

INSERT INTO regulatory_rules (regulator, framework, rule_ref, title, body, violation_code, source_url)
VALUES
    ('PCI SSC', 'PCI-DSS v4', 'Req 1.2',
     'Network security controls are configured and maintained',
     'Restrict inbound and outbound traffic to and from the cardholder data environment to only that which is necessary; direct application access to CDE data stores must pass through documented, authenticated boundaries.',
     'CDE_DIRECT_ACCESS_DETECTED', 'https://www.pcisecuritystandards.org/'),
    ('PCI SSC', 'PCI-DSS v4', 'Req 3.4',
     'Access to displays of full PAN and ability to copy PAN are restricted',
     'PAN is masked when displayed and rendered unreadable anywhere it is stored; tokenisation or strong cryptography is required.',
     'PAN_IN_CLEARTEXT', 'https://www.pcisecuritystandards.org/'),
    ('PCI SSC', 'PCI-DSS v4', 'Req 4.2',
     'PAN is protected with strong cryptography during transmission',
     'Strong cryptography and security protocols protect PAN during transmission over open, public networks; service-to-service traffic inside the environment uses mutual TLS.',
     'MISSING_MTLS', 'https://www.pcisecuritystandards.org/'),
    ('CBUAE', 'Open Finance Framework - API Security Standard', 'FAPI 2.0',
     'Sender-constrained access tokens',
     'Participants must implement the FAPI 2.0 security profile; access tokens are sender-constrained (DPoP or mTLS) and bearer-only tokens are rejected at the resource server.',
     'FAPI2_BYPASS', 'https://www.centralbank.ae/'),
    ('CBUAE', 'Consumer Protection Regulation / data residency', 'Data residency',
     'Customer data remains within the UAE',
     'Licensed financial institutions store and process customer data within the UAE unless the regulator has approved an exception; cross-border replication and processing by foreign-hosted services require prior approval.',
     'DATA_RESIDENCY_EGRESS', 'https://www.centralbank.ae/')
ON CONFLICT (regulator, framework, rule_ref) DO UPDATE
    SET title = EXCLUDED.title, body = EXCLUDED.body, violation_code = EXCLUDED.violation_code, source_url = EXCLUDED.source_url;
