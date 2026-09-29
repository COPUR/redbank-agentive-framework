import { z } from 'zod';

/**
 * Universal domain schemas shared by more than one agent. Agent-specific
 * output contracts live next to the agent that owns them (`apps/<agent>/src/schemas.ts`).
 */

export const RiskLevelSchema = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);

/** Ordinal score used by governance matrices: 1 = weak, 3 = strong. */
export const OrdinalScoreSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export type OrdinalScore = z.infer<typeof OrdinalScoreSchema>;

export const TechRadarRingSchema = z.enum(['ADOPT', 'TRIAL', 'ASSESS', 'HOLD']);
export type TechRadarRing = z.infer<typeof TechRadarRingSchema>;

export const AccountSchema = z.object({
    accountId: z.string().min(1),
    /** IBAN, e.g. AE070331234567890123456 */
    accountNumber: z.string().regex(/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/).optional(),
    currency: z.string().length(3).default('AED'),
    balance: z.number()
});
export type Account = z.infer<typeof AccountSchema>;

export const CardAuthorizationSchema = z.object({
    /** Tokenised card reference. Never a PAN. */
    cardToken: z.string().min(16),
    amount: z.number().positive(),
    currency: z.string().length(3).default('AED'),
    merchantId: z.string().optional()
});
export type CardAuthorization = z.infer<typeof CardAuthorizationSchema>;

/** Envelope every agent emits on the audit topic after a run. */
export const AgentRunSummarySchema = z.object({
    agentId: z.string(),
    runId: z.string(),
    startedAt: z.string(),
    finishedAt: z.string(),
    outcome: z.enum(['SUCCESS', 'HALTED', 'FAILED']),
    costUsd: z.number().nonnegative(),
    cacheHits: z.number().int().nonnegative(),
    notes: z.array(z.string()).default([])
});
export type AgentRunSummary = z.infer<typeof AgentRunSummarySchema>;
