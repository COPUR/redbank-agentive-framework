import { z } from 'zod';
import { TechRadarRingSchema } from '@redbank/shared-core';

/** A CMDB change-data-capture event as published on `redbank.cmdb.cdc`. */
export const CmdbCdcEventSchema = z.object({
    component: z.string().min(1),
    changeType: z.enum(['DISCOVERED', 'UPDATED', 'DEPLOYED_OUT_OF_BAND', 'DECOMMISSIONED']),
    attributes: z.record(z.union([z.string(), z.number(), z.boolean()])).default({}),
    description: z.string().default('')
});
export type CmdbCdcEvent = z.infer<typeof CmdbCdcEventSchema>;

/** What the model is asked for: an architectural assessment of the changed component. */
export const TechRadarAssessmentSchema = z.object({
    techRadar: TechRadarRingSchema,
    complexityScore: z.number().int().min(0).max(100),
    isMonolith: z.boolean(),
    hasDirectDbCoupling: z.boolean(),
    bypassedCiCd: z.boolean().describe('True when the change reached production outside the pipeline'),
    rationale: z.string().optional()
});
export type TechRadarAssessment = z.infer<typeof TechRadarAssessmentSchema>;
