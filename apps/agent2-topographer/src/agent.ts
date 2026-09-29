import type { CognitiveClient, EventBus, Logger } from '@redbank/shared-core';
import { citationGrounding, Topics, vocabularyFromText, vocabularyGrounding } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { renderContextMap } from './diagram';
import { SchemaGenerator } from './schema_generator';
import { DiagramReadingSchema, TopologyExtractionSchema, TopologySplitSchema, type DiagramAttachment, type DiagramReading, type TopologyExtraction, type TopologySplit } from './schemas';

export interface TopographyInput {
    /** Raw CMDB export (CSV, JSON or prose). PII is masked before it reaches a model. */
    cmdbExport: string;
    estateName: string;
    /** Architecture diagrams attached to the intent (images); read by the vision tier when present. */
    diagrams?: DiagramAttachment[];
}

export interface TopographyResult {
    extraction: TopologyExtraction;
    split: TopologySplit;
    /** Generated DDL per bounded context. */
    ddl: Record<string, string>;
    /** Context map of the proposed topology as Mermaid (diagram-as-code; reviewable in the pull request and the storyboard). */
    contextMap: string;
    /** What the vision tier read off the attached diagrams (absent when none were attached). */
    diagrams?: DiagramReading[];
    costUsd: number;
    tiersUsed: Array<'slm' | 'llm' | 'vision'>;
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
 * tier; an attached architecture diagram is read by the vision tier first and
 * becomes a second source next to the CMDB export. Every step is cached,
 * self-healing and grounded through `CognitiveClient`; the DDL and the context
 * map are generated deterministically from the accepted split.
 */
export class TopographerAgent {
    constructor(private readonly deps: TopographerAgentDeps) {}

    async run(input: TopographyInput): Promise<TopographyResult> {
        const sanitised = Sanitizer.redact(input.cmdbExport);
        if (sanitised.redacted) {
            this.deps.logger.warn('[Pre-Process] PII removed from CMDB export before inference', { findings: sanitised.findings });
        }
        const tiersUsed: TopographyResult['tiersUsed'] = [];
        let costUsd = 0;

        // Multimodal: diagrams are read once each; what they show joins the export as evidence.
        const readings: DiagramReading[] = [];
        for (const diagram of input.diagrams ?? []) {
            const reading = await this.deps.cognitive.askVision(
                `Architecture diagram "${diagram.name}" of estate "${input.estateName}"${diagram.description ? ` (${Sanitizer.maskPii(diagram.description)})` : ''}. ` +
                    'List the systems, the data stores (with engine and whether they hold cardholder data when the diagram says so) and the data flows between them. Read only what is drawn or written.',
                {
                    schema: DiagramReadingSchema,
                    schemaName: 'DiagramReading',
                    instructions: 'You read architecture diagrams for a bank. Report labels exactly as written; never invent components that are not on the diagram.',
                    attachments: [{ kind: 'image', mimeType: diagram.mimeType, data: diagram.data, name: diagram.name, detail: 'high' }],
                    priority: 'batch'
                }
            );
            readings.push(reading.data);
            costUsd += reading.costUsd;
            if (!tiersUsed.includes('vision')) tiersUsed.push('vision');
            this.deps.logger.info(`[Vision] "${diagram.name}": ${reading.data.systems.length} system(s), ${reading.data.dataStores.length} data store(s), ${reading.data.flows.length} flow(s) read.`);
        }
        const diagramEvidence = readings.length > 0 ? describeReadings(readings) : '';

        // Grounding: an extracted database or system must be named in the export or on a diagram (an extractor records, it does not infer).
        const exportVocabulary = () => vocabularyFromText(`${sanitised.text}\n${diagramEvidence}`, input.estateName);
        const extraction = await this.deps.cognitive.askSlm(
            `CMDB export for estate "${input.estateName}":\n${sanitised.text}\n\n` +
                (diagramEvidence ? `Architecture diagrams attached to the request show:\n${diagramEvidence}\n\n` : '') +
                'List every database (name, engine, owning system, whether it holds cardholder data) and the services mentioned.',
            {
                schema: TopologyExtractionSchema,
                schemaName: 'TopologyExtraction',
                instructions: 'Extract only what the text states; do not infer new systems.',
                priority: 'batch',
                grounding: {
                    checks: [
                        vocabularyGrounding<TopologyExtraction>({
                            name: 'export-vocabulary',
                            vocabulary: exportVocabulary,
                            select: (data) => data.databases.flatMap((db, index) => [{ path: `databases.${index}.name`, value: db.name }, { path: `databases.${index}.owningSystem`, value: db.owningSystem }]),
                            describeVocabulary: readings.length > 0 ? 'the CMDB export or the attached diagrams' : 'the CMDB export'
                        })
                    ]
                }
            }
        );
        costUsd += extraction.costUsd;
        tiersUsed.push('slm');
        this.deps.logger.info(`[SLM Extraction] ${extraction.data.databases.length} database(s) extracted: ${extraction.data.databases.map((db) => db.name).join(', ')}`);

        // Grounding: a bounded context may only claim databases the export contains (a made-up database is a hallucination).
        const knownDatabases = new Set(extraction.data.databases.map((db) => db.name.toLowerCase()));
        const split = await this.deps.cognitive.askLlm(
            `Estate "${input.estateName}" contains these databases:\n${JSON.stringify(extraction.data.databases, null, 2)}\n\n` +
                (diagramEvidence ? `Data flows on the attached diagrams:\n${describeFlows(readings)}\n\n` : '') +
                'Propose bounded contexts for a database-per-service target architecture. Cardholder data must be isolated in CDE contexts. ' +
                'Choose a migration pattern per context and estimate the monthly run cost in USD.',
            {
                schema: TopologySplitSchema,
                schemaName: 'TopologySplit',
                instructions: 'You are a domain-driven design expert for PCI-DSS v4 regulated banks.',
                priority: 'batch',
                grounding: {
                    checks: [
                        citationGrounding<TopologySplit>({
                            name: 'database-inventory',
                            select: (data) => data.boundedContexts.flatMap((context, index) => context.databases.map((db, dbIndex) => ({ path: `boundedContexts.${index}.databases.${dbIndex}`, value: db }))),
                            resolve: (value) => knownDatabases.has(value.toLowerCase()),
                            describe: 'the extracted database inventory'
                        })
                    ]
                }
            }
        );
        costUsd += split.costUsd;
        tiersUsed.push('llm');
        this.deps.logger.info(`[LLM Reasoning] ${split.data.boundedContexts.length} bounded context(s) proposed; est. $${split.data.estimatedMonthlyCostUsd}/month.`);
        if ((extraction.grounding?.rejectedAttempts ?? 0) + (split.grounding?.rejectedAttempts ?? 0) > 0) {
            this.deps.logger.warn(`[Grounding] the model named systems or databases absent from the export ${(extraction.grounding?.rejectedAttempts ?? 0) + (split.grounding?.rejectedAttempts ?? 0)} time(s) before a grounded topology was accepted.`);
        }

        const ddl: Record<string, string> = {};
        for (const context of split.data.boundedContexts) {
            ddl[context.name] = this.deps.schemas.generateForContext(context);
        }
        const contextMap = renderContextMap(input.estateName, split.data, extraction.data);
        this.deps.logger.info(`[Post-Process] DDL generated for ${Object.keys(ddl).length} context(s); context map rendered (${contextMap.split('\n').length} lines of Mermaid).`);

        await this.deps.events.publish(Topics.AGENT_AUDIT, 'topology.split.proposed', { estate: input.estateName, contexts: split.data.boundedContexts, diagramsRead: readings.length }, { key: input.estateName });

        return {
            extraction: extraction.data,
            split: split.data,
            ddl,
            contextMap,
            diagrams: readings.length > 0 ? readings : undefined,
            costUsd,
            tiersUsed
        };
    }
}

function describeReadings(readings: DiagramReading[]): string {
    return readings
        .map((reading, index) => {
            const systems = reading.systems.map((system) => (system.kind ? `${system.name} (${system.kind})` : system.name)).join(', ') || 'none';
            const stores = reading.dataStores.map((store) => `${store.name}${store.engine ? ` [${store.engine}]` : ''}${store.holdsCardholderData ? ' (cardholder data)' : ''}`).join(', ') || 'none';
            return `Diagram ${index + 1}: systems: ${systems}. Data stores: ${stores}.${reading.notes.length > 0 ? ` Notes: ${reading.notes.join('; ')}` : ''}`;
        })
        .join('\n');
}

function describeFlows(readings: DiagramReading[]): string {
    const flows = readings.flatMap((reading) => reading.flows.map((flow) => `${flow.from} → ${flow.to}${flow.label ? ` (${flow.label})` : ''}`));
    return flows.length > 0 ? flows.join('\n') : 'none drawn';
}
