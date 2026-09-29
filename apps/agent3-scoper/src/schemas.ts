import { z } from 'zod';
import { RiskLevelSchema } from '@redbank/shared-core';

export const ViolationCodeSchema = z.enum([
    'CDE_DIRECT_ACCESS_DETECTED',
    'FAPI2_BYPASS',
    'PAN_IN_CLEARTEXT',
    'DATA_RESIDENCY_EGRESS',
    'MISSING_MTLS',
    'UNAPPROVED_SAAS_DEPENDENCY'
]);
export type ViolationCode = z.infer<typeof ViolationCodeSchema>;

/** Compliance verdict returned by the model for one LLD. */
export const ComplianceVerdictSchema = z.object({
    isValid: z.boolean(),
    flaggedViolations: z.array(ViolationCodeSchema),
    severity: z.enum(['NONE', ...RiskLevelSchema.options]),
    /** Which agent or author produced the offending design, if the LLD says so. */
    originAgentId: z.string().optional(),
    /** Rules from the applicable regulations that support the verdict, cited as "<framework> <ruleRef>". */
    citations: z.array(z.string().min(1).max(160)).max(12).default([]),
    rationale: z.string().optional()
});
export type ComplianceVerdict = z.infer<typeof ComplianceVerdictSchema>;

export const LldSubmissionSchema = z.object({
    lldId: z.string().min(1),
    service: z.string().min(1),
    content: z.string().min(1),
    /** Structured facts extracted upstream (or by the author) used by deterministic checks. */
    facts: z
        .object({
            databaseQuery: z.string().optional(),
            hasFapi2: z.boolean().optional(),
            hasMtls: z.boolean().optional()
        })
        .default({}),
    /** Workload identity of the agent that produced this design (needed to contain it). */
    origin: z
        .object({
            agentId: z.string(),
            workload: z.string(),
            namespace: z.string().optional(),
            spiffeId: z.string()
        })
        .optional()
});
export type LldSubmission = z.infer<typeof LldSubmissionSchema>;
