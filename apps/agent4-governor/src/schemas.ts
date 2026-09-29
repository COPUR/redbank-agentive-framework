import { z } from 'zod';
import { OrdinalScoreSchema } from '@redbank/shared-core';

/** Scores on the four governance dimensions (1 = weak, 3 = strong). */
export const DecisionScoresSchema = z.object({
    sovereignty: OrdinalScoreSchema.describe('Data residency and control over the stack'),
    apiCustomization: OrdinalScoreSchema.describe('Ability to shape APIs and domain logic'),
    sla: OrdinalScoreSchema.describe('Achievable availability and support commitments'),
    tco: OrdinalScoreSchema.describe('Total cost of ownership over 5 years (3 = cheapest)')
});
export type DecisionScores = z.infer<typeof DecisionScoresSchema>;

/** What the model is asked for: an assessment of the custom-build option. */
export const BuildAssessmentSchema = z.object({
    customBuild: DecisionScoresSchema,
    estimatedBuildCostUsd: z.number().nonnegative(),
    rationale: z.string().min(1)
});
export type BuildAssessment = z.infer<typeof BuildAssessmentSchema>;

export const GovernanceRequestSchema = z.object({
    initiative: z.string().min(1),
    requirements: z.string().min(1),
    /** Vendor option scored by procurement / vendor assessment. */
    buySaaS: DecisionScoresSchema,
    saasVendor: z.string().optional()
});
export type GovernanceRequest = z.infer<typeof GovernanceRequestSchema>;
