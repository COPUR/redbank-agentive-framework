import type { Logger } from '../../logger';
import type { ApprovalDecision, ApprovalGateway, ApprovalRequest } from '../../ports/approval';

export interface AutoApproveOptions {
    /** Simulated human latency. */
    delayMs?: number;
    /** Static decision, or a function of the request (e.g. deny CRITICAL). */
    decide?: boolean | ((request: ApprovalRequest) => boolean);
    approver?: string;
    logger?: Logger;
    now?: () => Date;
}

/**
 * Mock `ApprovalGateway` for demos and tests. It records every request and
 * marks its decisions as unverified evidence, so nothing downstream can mistake
 * a simulated approval for a real one.
 */
export class AutoApproveGateway implements ApprovalGateway {
    readonly name = 'auto-approve (mock)';
    readonly requests: ApprovalRequest[] = [];

    constructor(private readonly options: AutoApproveOptions = {}) {}

    async request(request: ApprovalRequest): Promise<ApprovalDecision> {
        this.requests.push(request);
        const delay = this.options.delayMs ?? 0;
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

        const decide = this.options.decide ?? true;
        const approved = typeof decide === 'function' ? decide(request) : decide;
        const approver = this.options.approver ?? 'mock-lead-architect';
        this.options.logger?.info(
            `[HITL INTERCEPT] Simulated approver '${approver}' clicked [${approved ? 'APPROVED' : 'DENIED'}] (mock gateway, unverified).`
        );
        return {
            requestId: request.requestId,
            approved,
            approver,
            decidedAt: (this.options.now?.() ?? new Date()).toISOString(),
            comment: 'Decision produced by the mock approval gateway.',
            evidence: { type: 'mock', verified: false }
        };
    }
}
