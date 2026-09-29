import type { Logger } from '@redbank/shared-core';
import type { DomainInference } from './schemas';

export interface RTMReport {
    jiraTicket: string;
    jamaRequirementId: string;
    domain: string;
    bianServiceDomain: string;
    complianceMatch: string;
    confidence: number;
    status: 'VERIFIED' | 'NEEDS_REVIEW' | 'FAILED_MAPPING';
}

/** Port to Jama Connect. The live adapter (REST `/rest/v1/items`) is not implemented yet. */
export interface JamaApi {
    readonly name: string;
    createRequirement(input: { externalId: string; name: string; description: string }): Promise<{ id: string }>;
}

/** Deterministic in-process stand-in used in mock mode and tests. */
export class SimulatedJamaApi implements JamaApi {
    readonly name = 'simulated-jama';
    readonly created: Array<{ id: string; externalId: string }> = [];
    private sequence = 1000;

    async createRequirement(input: { externalId: string; name: string }): Promise<{ id: string }> {
        this.sequence += 1;
        const id = `REQ-${this.sequence}`;
        this.created.push({ id, externalId: input.externalId });
        return { id };
    }
}

export interface JamaConnectorOptions {
    /** Below this confidence the RTM row is marked NEEDS_REVIEW instead of VERIFIED. */
    reviewThreshold?: number;
}

/**
 * Deterministic post-processing ("bottom bread"): turns a validated domain
 * inference into a traceability record in Jama and an RTM document.
 */
export class JamaConnector {
    private readonly reviewThreshold: number;

    constructor(
        private readonly api: JamaApi,
        private readonly logger: Logger,
        options: JamaConnectorOptions = {}
    ) {
        this.reviewThreshold = options.reviewThreshold ?? 0.85;
    }

    async syncJiraToJama(ticketId: string, summary: string, inference: DomainInference): Promise<RTMReport> {
        this.logger.info(`Syncing Jira ticket ${ticketId} to Jama (${this.api.name})...`);
        const { id } = await this.api.createRequirement({
            externalId: ticketId,
            name: `${ticketId}: ${summary}`,
            description: `Domain: ${inference.inferredDomain} (BIAN ${inference.bianServiceDomain}). ${inference.rationale ?? ''}`.trim()
        });
        this.logger.info(`Generated Jama requirement baseline: ${id}`);
        return {
            jiraTicket: ticketId,
            jamaRequirementId: id,
            domain: inference.inferredDomain,
            bianServiceDomain: inference.bianServiceDomain,
            complianceMatch: inference.pciDssRequirements.length > 0
                ? `PCI-DSS v4 Requirement ${inference.pciDssRequirements.join(', ')}`
                : 'No PCI-DSS requirement identified',
            confidence: inference.confidence,
            status: inference.confidence >= this.reviewThreshold ? 'VERIFIED' : 'NEEDS_REVIEW'
        };
    }

    generateTraceabilityMatrix(reports: RTMReport[]): string {
        this.logger.info(`Generating Requirements Traceability Matrix (RTM) with ${reports.length} row(s)...`);
        return JSON.stringify(reports, null, 2);
    }
}
