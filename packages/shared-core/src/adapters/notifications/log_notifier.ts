import type { Logger } from '../../logger';
import type { ApprovalRequest } from '../../ports/approval';
import type { ApprovalNotifier, NotifyOptions } from '../../ports/notifications';

/**
 * Development notifier: the approval request is written to the log together
 * with the callback that resolves it. Records every request for tests.
 */
export class LogApprovalNotifier implements ApprovalNotifier {
    readonly name = 'log-notifier';
    readonly requests: ApprovalRequest[] = [];

    constructor(private readonly logger: Logger) {}

    async notify(request: ApprovalRequest, options: NotifyOptions = {}): Promise<void> {
        this.requests.push(request);
        this.logger.warn(
            `[HITL INTERCEPT] Approval ${request.requestId} (${request.riskLevel}) awaits a human decision: ${request.context}` +
                (options.callbackHint ? ` — deliver it via ${options.callbackHint.replace('{requestId}', request.requestId)}` : ''),
            { requestId: request.requestId, agentId: request.agentId }
        );
    }
}
