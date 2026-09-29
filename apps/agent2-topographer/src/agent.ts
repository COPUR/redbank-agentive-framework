import type { CognitiveClient, EventBus, Logger } from '@redbank/shared-core';
import { Topics } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { SchemaGenerator } from './schema_generator';
import { TopologyExtractionSchema, TopologySplitSchema, type TopologyExtraction, type TopologySplit } from './schemas';

export interface TopographyInput {
    /** Raw CMDB export (CSV, JSON or prose). PII is masked before it reaches a model. */
    cmdbExport: string;
    estateName: string;
}

export interface TopographyResult {
    extraction: TopologyExtraction;
    split: TopologySplit;
    /** Generated DDL per bounded context. */
    ddl: Record<string, string>;
    costUsd: number;
    tiersUsed: Array<'slm' | 'llm'>;
}

export interface TopographerAgentDeps {
    cognitive: CognitiveClient;
    schemas: SchemaGenerator;
    events: EventBus;
    logger: Logger;
}

/**
 * Agent 2: data topographer with compute-aware routing.
 *
 * Extraction is cheap and structured, so it goes to the SLM tier; deciding how
 * to split an estate into bounded contexts is reasoning, so it goes to the LLM
 * tier. Both steps are cached and self-healing through `CognitiveClient`.
 */
export class TopographerAgent {
    constructor(private readonly deps: TopographerAgentDeps) {}

    async run(input: TopographyInput): Promise<TopographyResult> {
        const sanitised = Sanitizer.redact(input.cmdbExport);
        if (sanitised.redacted) {
            this.deps.logger.warn('[Pre-Process] PII removed from CMDB export before inference', { findings: sanitised.findings });
        }

        const extraction = await this.deps.cognitive.askSlm(
            `CMDB export for estate "${input.estateName}":\n${sanitised.text}\n\nList every database (name, engine, owning system, whether it holds cardholder data) and the services mentioned.`,
            { schema: TopologyExtractionSchema, schemaName: 'TopologyExtraction', instructions: 'Extract only what the text states; do not infer new systems.' }
        );
        this.deps.logger.info(`[SLM Extraction] ${extraction.data.databases.length} database(s) extracted: ${extraction.data.databases.map((db) => db.name).join(', ')}`);

        const split = await this.deps.cognitive.askLlm(
            `Estate "${input.estateName}" contains these databases:\n${JSON.stringify(extraction.data.databases, null, 2)}\n\n` +
                'Propose bounded contexts for a database-per-service target architecture. Cardholder data must be isolated in CDE contexts. ' +
                'Choose a migration pattern per context and estimate the monthly run cost in USD.',
            { schema: TopologySplitSchema, schemaName: 'TopologySplit', instructions: 'You are a domain-driven design expert for PCI-DSS v4 regulated banks.' }
        );
        this.deps.logger.info(`[LLM Reasoning] ${split.data.boundedContexts.length} bounded context(s) proposed; est. $${split.data.estimatedMonthlyCostUsd}/month.`);

        const ddl: Record<string, string> = {};
        for (const context of split.data.boundedContexts) {
            ddl[context.name] = this.deps.schemas.generateForContext(context);
        }
        this.deps.logger.info(`[Post-Process] DDL generated for ${Object.keys(ddl).length} context(s).`);

        await this.deps.events.publish(Topics.AGENT_AUDIT, 'topology.split.proposed', { estate: input.estateName, contexts: split.data.boundedContexts }, { key: input.estateName });

        return {
            extraction: extraction.data,
            split: split.data,
            ddl,
            costUsd: extraction.costUsd + split.costUsd,
            tiersUsed: ['slm', 'llm']
        };
    }
}
