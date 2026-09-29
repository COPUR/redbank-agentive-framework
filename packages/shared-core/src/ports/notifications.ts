import type { ApprovalRequest } from './approval';

/**
 * Port: tell humans that a decision is needed, without waiting for it.
 *
 * The `ApprovalGateway` port couples "ask" and "wait" (an agent blocks on the
 * answer). A durable workflow cannot block: it persists, suspends and later
 * receives the decision as a signal. The notifier is the "ask" half on its own.
 *
 * Adapters:
 *   - `LogApprovalNotifier`   writes the request and the callback hint to the log (mock, dev)
 *   - `SlackApprovalNotifier` posts the Block Kit approval message to an incoming webhook
 */
export interface ApprovalNotifier {
    readonly name: string;
    notify(request: ApprovalRequest, options?: NotifyOptions): Promise<void>;
}

export interface NotifyOptions {
    /** Where the decision has to be delivered, e.g. `https://gateway/v1/approvals/{requestId}`. */
    callbackHint?: string;
}
