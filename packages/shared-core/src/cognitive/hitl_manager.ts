import { randomUUID } from 'node:crypto';
import type { Logger } from '../logger';
import { riskRank, type ApprovalDecision, type ApprovalGateway, type ApprovalRequest, type RiskLevel } from '../ports/approval';
import type { EventBus } from '../ports/events';
import { Topics } from '../ports/events';

export interface HitlPolicy {
    /** Requests at or above this level need a human. Default: HIGH. */
    humanRequiredFrom: RiskLevel;
    /**
     * When true, an *approval* whose evidence is not cryptographically verified is
     * converted into a denial. `createRuntime()` sets this in live mode so that a mock
     * or anonymous approval can never unblock a high-risk action in production.
     */
    requireVerifiedEvidence: boolean;
}

export interface HitlManagerDeps {
    agentId: string;
    gateway: ApprovalGateway;
    logger: Logger;
    policy?: Partial<HitlPolicy>;
    /** When present, every decision is published to `Topics.HITL_DECISIONS`. */
    events?: EventBus;
    now?: () => Date;
    idGenerator?: () => string;
}

/**
 * Human-in-the-loop coordinator.
 *
 * Decides *whether* a human is needed (policy), hands the request to the
 * configured `ApprovalGateway` (mock, registry callback or Slack), and returns
 * the decision together with its evidence so that callers can distinguish a
 * verified sign-off from a simulated one.
 */
export class HitlManager {
    private readonly policy: HitlPolicy;

    constructor(private readonly deps: HitlManagerDeps) {
        this.policy = {
            humanRequiredFrom: deps.policy?.humanRequiredFrom ?? 'HIGH',
            requireVerifiedEvidence: deps.policy?.requireVerifiedEvidence ?? false
        };
    }

    requiresHuman(riskLevel: RiskLevel): boolean {
        return riskRank(riskLevel) >= riskRank(this.policy.humanRequiredFrom);
    }

    async requestHumanApproval(context: string, riskLevel: RiskLevel, metadata?: Record<string, unknown>): Promise<ApprovalDecision> {
        const now = this.deps.now?.() ?? new Date();
        const request: ApprovalRequest = {
            requestId: this.deps.idGenerator?.() ?? randomUUID(),
            agentId: this.deps.agentId,
            context,
            riskLevel,
            requestedAt: now.toISOString(),
            metadata
        };

        if (!this.requiresHuman(riskLevel)) {
            const decision: ApprovalDecision = {
                requestId: request.requestId,
                approved: true,
                approver: `policy:${this.deps.agentId}`,
                decidedAt: now.toISOString(),
                comment: `Risk ${riskLevel} is below the human-approval threshold (${this.policy.humanRequiredFrom}).`,
                // Not a human channel: the flag stays false so it can never pass a verified-evidence check.
                evidence: { type: 'policy', verified: false }
            };
            this.deps.logger.info(`[HITL] ${riskLevel} risk approved by policy; no human intervention required.`, { requestId: request.requestId });
            await this.publish(decision);
            return decision;
        }

        const log = this.deps.logger;
        log.info('=======================================================');
        log.warn('[HITL INTERCEPT] HUMAN-IN-THE-LOOP AUTHORIZATION REQUIRED');
        log.warn(`Risk Level: ${riskLevel}`);
        log.warn(`Context: ${context}`);
        log.info(`Action: suspending execution and dispatching approval request ${request.requestId} via '${this.deps.gateway.name}'.`);
        log.info('=======================================================');

        let decision = await this.deps.gateway.request(request);
        if (decision.approved && this.policy.requireVerifiedEvidence && !decision.evidence.verified) {
            log.error(
                `[HITL INTERCEPT] Approval ${request.requestId} by ${decision.approver} arrived with unverified evidence (${decision.evidence.type}); policy converts it into a DENIAL.`
            );
            decision = {
                ...decision,
                approved: false,
                comment: `Rejected by policy: approval evidence '${decision.evidence.type}' is not verified.${decision.comment ? ` (${decision.comment})` : ''}`
            };
        }
        log.info(
            `[HITL INTERCEPT] Decision received: ${decision.approved ? 'APPROVED' : 'DENIED'} by ${decision.approver}` +
                ` (${decision.evidence.type}${decision.evidence.verified ? ', verified' : ', unverified'}). Execution resumed.`,
            { requestId: request.requestId }
        );
        await this.publish(decision);
        return decision;
    }

    private async publish(decision: ApprovalDecision): Promise<void> {
        if (!this.deps.events) return;
        try {
            await this.deps.events.publish(Topics.HITL_DECISIONS, 'hitl.decision', decision, { key: decision.requestId });
        } catch (error) {
            this.deps.logger.warn('[HITL] Failed to publish decision event', { error });
        }
    }
}
