import { ApprovalTimeoutError } from '../../errors';
import type { ApprovalDecision, ApprovalRequest } from '../../ports/approval';

interface Pending {
    request: ApprovalRequest;
    resolve: (decision: ApprovalDecision) => void;
    reject: (error: Error) => void;
    timer?: NodeJS.Timeout;
}

/**
 * In-process registry of approvals waiting for an out-of-band decision.
 *
 * The approval gateway registers a request and awaits it; whoever receives the
 * human's answer (the agent-gateway's `/v1/approvals/:id` callback, a CLI, a
 * test) resolves it. When the orchestrator runs on Temporal this becomes a
 * workflow signal; the shape of `ApprovalDecision` stays the same.
 */
export class PendingApprovalRegistry {
    private readonly pending = new Map<string, Pending>();

    /** Registers `request` and returns a promise that settles when `resolve()` is called. */
    wait(request: ApprovalRequest, timeoutMs?: number): Promise<ApprovalDecision> {
        if (this.pending.has(request.requestId)) {
            return Promise.reject(new Error(`Approval ${request.requestId} is already pending`));
        }
        return new Promise<ApprovalDecision>((resolve, reject) => {
            const entry: Pending = { request, resolve, reject };
            if (timeoutMs && Number.isFinite(timeoutMs)) {
                // Intentionally keeps the event loop alive: an agent awaiting a human
                // decision must not exit before the decision or the timeout arrives.
                entry.timer = setTimeout(() => {
                    this.pending.delete(request.requestId);
                    reject(new ApprovalTimeoutError(request.requestId, timeoutMs));
                }, timeoutMs);
            }
            this.pending.set(request.requestId, entry);
        });
    }

    /** Delivers a decision. Returns false when nothing was waiting for that id. */
    resolve(decision: ApprovalDecision): boolean {
        const entry = this.pending.get(decision.requestId);
        if (!entry) return false;
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(decision.requestId);
        entry.resolve(decision);
        return true;
    }

    get(requestId: string): ApprovalRequest | undefined {
        return this.pending.get(requestId)?.request;
    }

    list(): ApprovalRequest[] {
        return Array.from(this.pending.values()).map((entry) => entry.request);
    }

    /** Rejects everything that is still pending (used on shutdown). */
    abortAll(reason = 'Registry closed'): void {
        for (const [id, entry] of this.pending) {
            if (entry.timer) clearTimeout(entry.timer);
            entry.reject(new Error(`${reason} (approval ${id})`));
        }
        this.pending.clear();
    }
}
