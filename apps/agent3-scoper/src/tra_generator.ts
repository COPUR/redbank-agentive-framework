import type { Logger, RegulatoryRule } from '@redbank/shared-core';
import { citationOf } from '@redbank/shared-core';
import type { ComplianceVerdict, LldSubmission, ViolationCode } from './schemas';

/** A regulatory rule the report cites (retrieved from the corpus, never invented). */
export interface TraReference {
    citation: string;
    regulator: string;
    title: string;
    sourceUrl?: string;
    /** Violation code the rule is attached to, when the corpus maps it. */
    violationCode?: string;
}

export interface TraReport {
    riskIdentifier: string;
    lldId: string;
    service: string;
    description: string;
    violation: string;
    remediation: string;
    severity: ComplianceVerdict['severity'];
    codes: ViolationCode[];
    /** Corpus rules behind the codes plus the grounded citations of the verdict. */
    references: TraReference[];
}

interface Rule {
    code: ViolationCode;
    riskIdentifier: string;
    description: string;
    violation: string;
    remediation: string;
}

const RULES: Record<ViolationCode, Rule> = {
    CDE_DIRECT_ACCESS_DETECTED: {
        code: 'CDE_DIRECT_ACCESS_DETECTED',
        riskIdentifier: 'TRA-PCI-v4-012',
        description: 'Service directly query-accessing the Cardholder Data Environment (CDE) database without multi-factor OIDC validation.',
        violation: 'PCI-DSS v4 Requirement 1.2 and CBUAE Retail Payment Services Regulation.',
        remediation: 'Inject FAPI 2.0 mTLS validation boundaries at the ingress layer and micro-segment the EKS namespace.'
    },
    FAPI2_BYPASS: {
        code: 'FAPI2_BYPASS',
        riskIdentifier: 'TRA-OB-003',
        description: 'API route accepts bearer tokens without FAPI 2.0 security profile (DPoP/mTLS sender constraint).',
        violation: 'CBUAE Open Finance Framework: API Security Standard.',
        remediation: 'Enforce FAPI 2.0 at the gateway; reject non-sender-constrained tokens.'
    },
    PAN_IN_CLEARTEXT: {
        code: 'PAN_IN_CLEARTEXT',
        riskIdentifier: 'TRA-PCI-v4-003',
        description: 'Primary account numbers stored or transmitted without tokenisation or strong encryption.',
        violation: 'PCI-DSS v4 Requirements 3.4 and 3.5.',
        remediation: 'Tokenise at ingress; store only SHA-256 tokens; encrypt any residual PAN with HSM-managed keys.'
    },
    DATA_RESIDENCY_EGRESS: {
        code: 'DATA_RESIDENCY_EGRESS',
        riskIdentifier: 'TRA-CBUAE-001',
        description: 'Customer data leaves the UAE sovereign boundary (cross-region replication or public AI endpoint).',
        violation: 'CBUAE Consumer Protection Regulation and data residency mandates.',
        remediation: 'Pin all storage and inference to in-country VPCs; disable cross-region replication and public egress.'
    },
    MISSING_MTLS: {
        code: 'MISSING_MTLS',
        riskIdentifier: 'TRA-ZT-004',
        description: 'Service-to-service traffic without mutual TLS inside the mesh.',
        violation: 'Zero-Trust baseline; PCI-DSS v4 Requirement 4.2.',
        remediation: 'Enforce STRICT PeerAuthentication in Istio for the namespace.'
    },
    UNAPPROVED_SAAS_DEPENDENCY: {
        code: 'UNAPPROVED_SAAS_DEPENDENCY',
        riskIdentifier: 'TRA-GOV-007',
        description: 'Dependency on a SaaS provider not approved by the Architecture Review Board.',
        violation: 'Enterprise governance: Build vs Buy policy.',
        remediation: 'Route through Agent 4 (Governor) for a Build vs Buy evaluation and ARB approval.'
    }
};

/**
 * Deterministic compliance post-processing. The model's verdict is advisory;
 * the rules below decide what a violation means and how it must be fixed, and
 * they also detect the canonical CDE bypass without any model at all.
 */
export class TraGenerator {
    constructor(private readonly logger: Logger) {}

    /** Structural check that needs no model: a direct CDE query without FAPI 2.0 is always a violation. */
    detectDeterministicViolations(submission: LldSubmission): ViolationCode[] {
        const codes: ViolationCode[] = [];
        if (submission.facts.databaseQuery === 'CDE_DIRECT_ACCESS' && submission.facts.hasFapi2 === false) {
            codes.push('CDE_DIRECT_ACCESS_DETECTED');
        }
        if (submission.facts.hasMtls === false) codes.push('MISSING_MTLS');
        return codes;
    }

    generate(submission: LldSubmission, verdict: ComplianceVerdict, extraCodes: ViolationCode[] = [], rules: RegulatoryRule[] = []): TraReport | null {
        const codes = Array.from(new Set([...verdict.flaggedViolations, ...extraCodes]));
        if (codes.length === 0) {
            this.logger.info(`LLD ${submission.lldId} passed compliance scanning.`);
            return null;
        }
        const primary = RULES[codes[0]];
        this.logger.warn(`CRITICAL: Compliance boundary violation in ${submission.service}: ${codes.join(', ')}`);
        this.logger.warn('CRITICAL: Hard-stop triggered. GitOps deployment halted.');
        return {
            riskIdentifier: primary.riskIdentifier,
            lldId: submission.lldId,
            service: submission.service,
            description: primary.description,
            violation: codes.map((code) => RULES[code].violation).join(' '),
            remediation: codes.map((code) => `${RULES[code].riskIdentifier}: ${RULES[code].remediation}`).join(' '),
            severity: verdict.severity === 'NONE' ? 'HIGH' : verdict.severity,
            codes,
            references: referencesFor(codes, verdict.citations ?? [], rules)
        };
    }
}

/** Rules attached to the flagged codes come first; grounded citations of the verdict follow (deduplicated). */
export function referencesFor(codes: ViolationCode[], citations: string[], rules: RegulatoryRule[]): TraReference[] {
    const references: TraReference[] = [];
    const seen = new Set<string>();
    const push = (rule: RegulatoryRule) => {
        const citation = citationOf(rule);
        if (seen.has(citation)) return;
        seen.add(citation);
        references.push({ citation, regulator: rule.regulator, title: rule.title, sourceUrl: rule.sourceUrl, violationCode: rule.violationCode });
    };
    for (const code of codes) for (const rule of rules) if (rule.violationCode === code) push(rule);
    for (const cited of citations) {
        const rule = rules.find((candidate) => citationOf(candidate).toLowerCase() === cited.trim().toLowerCase() || candidate.ruleRef.toLowerCase() === cited.trim().toLowerCase());
        if (rule) push(rule);
    }
    return references;
}
