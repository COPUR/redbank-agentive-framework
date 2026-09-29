import { z } from 'zod';
import { DomainIdSchema } from '@redbank/shared-core';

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

/** Input contract of the topology activity (and of `TopographerAgent.run`). */
export const TopographyInputSchema = z.object({
    estateName: z.string().min(1).max(200),
    /** Raw CMDB export (CSV, JSON or prose). PII is masked before it reaches a model. */
    cmdbExport: z.string().min(1).max(200_000)
});
