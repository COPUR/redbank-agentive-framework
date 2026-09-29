import type { CognitiveClient, EventBus, Logger } from '@redbank/shared-core';
import { Topics } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { JamaConnector, type RTMReport } from './jama_connector';
import { DomainInferenceSchema, JiraWebhookSchema, type DomainInference, type JiraWebhook } from './schemas';

export interface IngestionResult {
    ticketId: string;
    inference: DomainInference;
    rtm: RTMReport;
    matrixJson: string;
    /** Whether PII had to be removed from the webhook before it reached the model. */
    piiRedacted: boolean;
    costUsd: number;
    cached: boolean;
}

export interface IngestionAgentDeps {
    cognitive: CognitiveClient;
    jama: JamaConnector;
    events: EventBus;
    logger: Logger;
}

/**
 * Agent 1: AI-native ingestion of product requirements.
 *
 *   top bread    validate the webhook (Zod) and mask PII
 *   meat         infer the owning domain on the LLM tier (cached, self-healing)
 *   bottom bread deterministic Jama sync and RTM generation, audit event
 */
export class IngestionAgent {
    constructor(private readonly deps: IngestionAgentDeps) {}

    async run(rawWebhook: unknown): Promise<IngestionResult> {
        const webhook: JiraWebhook = JiraWebhookSchema.parse(rawWebhook);
        const redaction = Sanitizer.redact(`${webhook.summary}\n${webhook.description}`);
        if (redaction.redacted) {
            this.deps.logger.warn(`[Pre-Process] PII removed from ${webhook.ticketId} before inference`, {
                findings: redaction.findings.map((finding) => `${finding.type}x${finding.count}`).join(',')
            });
        }

        const prompt =
            `Jira ticket ${webhook.ticketId}.\n` +
            `Requirement text (PII already masked):\n${redaction.text}\n\n` +
            'Classify the owning business domain and the closest BIAN service domain, estimate your confidence, ' +
            'and list the PCI-DSS v4 requirement ids that the implementation must satisfy.';

        const inference = await this.deps.cognitive.askLlm(prompt, {
            schema: DomainInferenceSchema,
            schemaName: 'DomainInference',
            instructions: 'You are a core-banking enterprise architect aligned with BIAN and PCI-DSS v4.'
        });

        const rtm = await this.deps.jama.syncJiraToJama(webhook.ticketId, webhook.summary, inference.data);
        const matrixJson = this.deps.jama.generateTraceabilityMatrix([rtm]);
        this.deps.logger.info(`[Post-Process] RTM row ${rtm.jamaRequirementId} → ${rtm.status} (${rtm.complianceMatch}).`);

        await this.deps.events.publish(Topics.AGENT_AUDIT, 'requirements.rtm.generated', rtm, { key: webhook.ticketId });

        return {
            ticketId: webhook.ticketId,
            inference: inference.data,
            rtm,
            matrixJson,
            piiRedacted: redaction.redacted,
            costUsd: inference.costUsd,
            cached: inference.cached
        };
    }
}
