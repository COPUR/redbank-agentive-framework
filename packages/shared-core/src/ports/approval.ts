import { z } from 'zod';

/**
 * Port: human-in-the-loop approvals.
 *
 * Adapters:
 *   - `AutoApproveGateway`      mock: decides after a delay, records every request (demo/tests)
 *   - `RegistryApprovalGateway` waits for a decision delivered out-of-band (e.g. gateway callback)
 *   - `SlackApprovalGateway`    posts to Slack, then waits like the registry gateway
 */
export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export const RISK_LEVELS: readonly RiskLevel[] = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

export function riskRank(level: RiskLevel): number {
    return RISK_LEVELS.indexOf(level);
}

export interface ApprovalRequest {
    requestId: string;
    agentId: string;
    /** What is being approved, in one or two sentences. Already sanitised. */
    context: string;
    riskLevel: RiskLevel;
    requestedAt: string;
    /** Free-form, forwarded to the approver (e.g. decision scores). */
    metadata?: Record<string, unknown>;
}

/**
 * How a decision reached the fleet. `verified` is true only for channels that authenticate the
 * human cryptographically or through a trusted identity-aware proxy: Slack's request signature, a
 * DPoP proof from an allow-listed key, or the console behind the ingress SSO (`console-sso`).
 */
export type ApprovalEvidenceType = 'mock' | 'policy' | 'slack-signature' | 'manual-callback' | 'console-sso';

export interface ApprovalDecision {
    requestId: string;
    approved: boolean;
    approver: string;
    decidedAt: string;
    comment?: string;
    evidence: {
        type: ApprovalEvidenceType;
        /** True only when the decision arrived through a cryptographically verified channel. */
        verified: boolean;
    };
}

export interface ApprovalGateway {
    readonly name: string;
    request(request: ApprovalRequest): Promise<ApprovalDecision>;
}

/** Wire schemas (used wherever requests and decisions cross a process boundary). */
export const ApprovalRequestSchema = z.object({
    requestId: z.string().min(1).max(128),
    agentId: z.string().min(1),
    context: z.string(),
    riskLevel: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
    requestedAt: z.string(),
    metadata: z.record(z.unknown()).optional()
});

export const ApprovalDecisionSchema = z.object({
    requestId: z.string().min(1).max(128),
    approved: z.boolean(),
    approver: z.string().min(1),
    decidedAt: z.string(),
    comment: z.string().max(4_000).optional(),
    evidence: z.object({
        type: z.enum(['mock', 'policy', 'slack-signature', 'manual-callback', 'console-sso']),
        verified: z.boolean()
    })
});
