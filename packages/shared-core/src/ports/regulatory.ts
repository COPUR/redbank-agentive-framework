import { z } from 'zod';

/**
 * Port: the regulatory corpus (CBUAE, PCI-DSS v4) as retrievable rules.
 *
 * Agents ground compliance reasoning on these rows: the rules that apply to a
 * design are retrieved and placed in the prompt (retrieval-augmented), the TRA
 * cites them, and a citation the model makes must resolve here (grounding).
 *
 * Adapters:
 *   - `InMemoryRegulatoryCorpus`  seeded with the same rules as data/seed_regulations.sql (mock mode, tests)
 *   - `PgVectorRegulatoryCorpus`  data/migrations/002_regulatory_corpus.sql through a `SqlExecutor` (live mode)
 */
export const RegulatoryRuleSchema = z.object({
    regulator: z.string().min(1),
    framework: z.string().min(1),
    ruleRef: z.string().min(1),
    title: z.string().min(1),
    body: z.string().min(1),
    /** Agent 3 violation code the rule maps to, when one exists. */
    violationCode: z.string().optional(),
    sourceUrl: z.string().url().optional()
});
export type RegulatoryRule = z.infer<typeof RegulatoryRuleSchema>;

export interface RetrievedRule extends RegulatoryRule {
    /** Similarity of the rule to the query (0–1); rules forced in by violation code score 1. */
    score: number;
}

export interface CorpusQuery {
    /** Maximum number of rules returned (default 6). */
    limit?: number;
    /** Rules mapped to these codes are always included (deterministic findings must be cited). */
    violationCodes?: string[];
    /** Minimum similarity for rules retrieved by meaning (default 0). */
    minScore?: number;
}

export interface RegulatoryCorpus {
    readonly name: string;
    /** Rules relevant to a design or question, most relevant first. */
    search(query: string, options?: CorpusQuery): Promise<RetrievedRule[]>;
    /** Resolves a citation such as `PCI-DSS v4 Req 1.2` or `Req 1.2`; used by grounding. */
    resolve(citation: string): Promise<RegulatoryRule | undefined>;
    /** Every rule, for listings and audits. */
    list(): Promise<RegulatoryRule[]>;
}

/** Stable identifier of a rule as it is cited in prompts and reports: `<framework> <ruleRef>`. */
export function citationOf(rule: Pick<RegulatoryRule, 'framework' | 'ruleRef'>): string {
    return `${rule.framework} ${rule.ruleRef}`;
}

/** Lower-case, collapsed whitespace and punctuation, so `PCI-DSS v4 Req 1.2` == `pci dss v4 req 1.2`. */
export function normaliseCitation(citation: string): string {
    return citation
        .toLowerCase()
        .replace(/[^a-z0-9.()]+/g, ' ')
        .trim();
}

/**
 * The seed corpus (mirrors data/seed_regulations.sql; the SQL file is what the
 * database gets, this constant is what mock mode gets — a test keeps them equal).
 */
export const SEED_REGULATORY_RULES: RegulatoryRule[] = [
    {
        regulator: 'PCI SSC',
        framework: 'PCI-DSS v4',
        ruleRef: 'Req 1.2',
        title: 'Network security controls are configured and maintained',
        body: 'Restrict inbound and outbound traffic to and from the cardholder data environment to only that which is necessary; direct application access to CDE data stores must pass through documented, authenticated boundaries.',
        violationCode: 'CDE_DIRECT_ACCESS_DETECTED',
        sourceUrl: 'https://www.pcisecuritystandards.org/'
    },
    {
        regulator: 'PCI SSC',
        framework: 'PCI-DSS v4',
        ruleRef: 'Req 3.4',
        title: 'Access to displays of full PAN and ability to copy PAN are restricted',
        body: 'PAN is masked when displayed and rendered unreadable anywhere it is stored; tokenisation or strong cryptography is required.',
        violationCode: 'PAN_IN_CLEARTEXT',
        sourceUrl: 'https://www.pcisecuritystandards.org/'
    },
    {
        regulator: 'PCI SSC',
        framework: 'PCI-DSS v4',
        ruleRef: 'Req 4.2',
        title: 'PAN is protected with strong cryptography during transmission',
        body: 'Strong cryptography and security protocols protect PAN during transmission over open, public networks; service-to-service traffic inside the environment uses mutual TLS.',
        violationCode: 'MISSING_MTLS',
        sourceUrl: 'https://www.pcisecuritystandards.org/'
    },
    {
        regulator: 'CBUAE',
        framework: 'Open Finance Framework - API Security Standard',
        ruleRef: 'FAPI 2.0',
        title: 'Sender-constrained access tokens',
        body: 'Participants must implement the FAPI 2.0 security profile; access tokens are sender-constrained (DPoP or mTLS) and bearer-only tokens are rejected at the resource server.',
        violationCode: 'FAPI2_BYPASS',
        sourceUrl: 'https://www.centralbank.ae/'
    },
    {
        regulator: 'CBUAE',
        framework: 'Consumer Protection Regulation / data residency',
        ruleRef: 'Data residency',
        title: 'Customer data remains within the UAE',
        body: 'Licensed financial institutions store and process customer data within the UAE unless the regulator has approved an exception; cross-border replication and processing by foreign-hosted services require prior approval.',
        violationCode: 'DATA_RESIDENCY_EGRESS',
        sourceUrl: 'https://www.centralbank.ae/'
    }
];
