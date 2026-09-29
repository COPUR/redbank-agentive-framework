import { z } from 'zod';
import { DomainIdSchema, IMAGE_ATTACHMENT_TYPES } from '@redbank/shared-core';

/** Cheap extraction step (SLM tier): what data stores does the CMDB export mention? */
export const TopologyExtractionSchema = z.object({
    databases: z
        .array(
            z.object({
                name: z.string().min(1),
                engine: z.string().min(1).describe('e.g. Oracle, PostgreSQL, DB2'),
                owningSystem: z.string().min(1),
                holdsCardholderData: z.boolean()
            })
        )
        .min(1),
    services: z.array(z.string()).default([])
});
export type TopologyExtraction = z.infer<typeof TopologyExtractionSchema>;

/** Reasoning step (LLM tier): how should the estate be split into bounded contexts? */
export const TopologySplitSchema = z.object({
    boundedContexts: z
        .array(
            z.object({
                name: z.string().min(1),
                databases: z.array(z.string()).min(1),
                isCde: z.boolean().describe('True when the context stores or processes cardholder data'),
                migrationPattern: z.enum(['STRANGLER_FIG', 'BRANCH_BY_ABSTRACTION', 'LIFT_AND_SHIFT', 'RETIRE']),
                /** Business domain that owns the context; the matching domain agent develops its microservice. */
                domain: DomainIdSchema.optional().describe('Owning domain: accounts | cards | payments | lending | customer | ledger | open-finance')
            })
        )
        .min(1),
    estimatedMonthlyCostUsd: z.number().nonnegative(),
    rationale: z.string().optional()
});
export type TopologySplit = z.infer<typeof TopologySplitSchema>;
export type BoundedContext = TopologySplit['boundedContexts'][number];

/** What the vision tier reads off an architecture diagram (multimodal step, only when diagrams are attached). */
export const DiagramReadingSchema = z.object({
    systems: z.array(z.object({ name: z.string().min(1), kind: z.string().optional().describe('e.g. monolith, channel, batch, gateway') })).default([]),
    dataStores: z.array(z.object({ name: z.string().min(1), engine: z.string().optional(), holdsCardholderData: z.boolean().optional() })).default([]),
    flows: z.array(z.object({ from: z.string().min(1), to: z.string().min(1), label: z.string().optional() })).default([]),
    /** Anything on the diagram the reader could not place (legends, notes). */
    notes: z.array(z.string()).default([])
});
export type DiagramReading = z.infer<typeof DiagramReadingSchema>;

/** An architecture diagram attached to the intent (image, base64), as forwarded by the orchestrator. */
export const DiagramAttachmentSchema = z.object({
    name: z.string().min(1).max(200),
    mimeType: z.enum(IMAGE_ATTACHMENT_TYPES),
    data: z.string().min(1),
    description: z.string().max(500).optional()
});
export type DiagramAttachment = z.infer<typeof DiagramAttachmentSchema>;

/** Input contract of the topology activity (and of `TopographerAgent.run`). */
export const TopographyInputSchema = z.object({
    estateName: z.string().min(1).max(200),
    /** Raw CMDB export (CSV, JSON or prose). PII is masked before it reaches a model. */
    cmdbExport: z.string().min(1).max(200_000),
    /** Architecture diagrams of the estate; read by the vision tier and used as a second source next to the export. */
    diagrams: z.array(DiagramAttachmentSchema).max(8).optional()
});
