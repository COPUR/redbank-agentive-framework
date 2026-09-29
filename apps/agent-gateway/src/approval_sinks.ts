import type { ApprovalDecision, PendingApprovalRegistry } from '@redbank/shared-core';
import type { ApprovalSink, DeliveryResult } from './ports';

/** Resolves approvals awaited in-process (agents running their own HITL through the registry gateway). */
export class RegistryApprovalSink implements ApprovalSink {
    readonly name = 'pending-approvals';

    constructor(private readonly registry: PendingApprovalRegistry) {}

    async deliver(decision: ApprovalDecision): Promise<DeliveryResult> {
        if (!this.registry.get(decision.requestId)) return { delivered: false, reason: 'unknown' };
        return this.registry.resolve(decision) ? { delivered: true, target: this.name } : { delivered: false, reason: 'already-decided' };
    }
}

/** Tries each sink in turn; the first one that knows the request wins. */
export class CompositeApprovalSink implements ApprovalSink {
    readonly name: string;

    constructor(private readonly sinks: ApprovalSink[]) {
        this.name = sinks.map((sink) => sink.name).join('+');
    }

    async deliver(decision: ApprovalDecision): Promise<DeliveryResult> {
        let last: DeliveryResult = { delivered: false, reason: 'unknown' };
        for (const sink of this.sinks) {
            const result = await sink.deliver(decision);
            if (result.delivered || result.reason === 'already-decided') return result;
            last = result;
        }
        return last;
    }
}
