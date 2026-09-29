import type { Logger } from '../../logger';
import type { ApprovalDecision, ApprovalGateway, ApprovalRequest } from '../../ports/approval';
import type { PendingApprovalRegistry } from './pending_approvals';

export interface RegistryGatewayOptions {
    registry: PendingApprovalRegistry;
    /** How long to wait for a human before failing with `ApprovalTimeoutError`. */
    decisionTimeoutMs: number;
    /** Where the decision has to be posted, for the log line. */
    callbackHint?: string;
    logger?: Logger;
}

/**
 * `ApprovalGateway` that blocks until a decision is delivered through the
 * `PendingApprovalRegistry` (e.g. by the agent-gateway's approval callback).
 *
 * This is the safe default in live mode when no Slack integration is
 * configured: nothing is ever approved automatically.
 */
export class RegistryApprovalGateway implements ApprovalGateway {
    readonly name = 'registry-callback';

    constructor(private readonly options: RegistryGatewayOptions) {}

    async request(request: ApprovalRequest): Promise<ApprovalDecision> {
        this.options.logger?.warn(
            `[HITL INTERCEPT] Approval ${request.requestId} is pending a human decision` +
                (this.options.callbackHint ? ` (deliver it via ${this.options.callbackHint})` : '') +
                `. Timeout in ${this.options.decisionTimeoutMs} ms.`
        );
        return this.options.registry.wait(request, this.options.decisionTimeoutMs);
    }
}
