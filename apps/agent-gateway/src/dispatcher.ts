import { randomUUID } from 'node:crypto';
import type { DispatchResult, IntentDispatcher, IntentEnvelope, Logger } from '@redbank/shared-core';

/**
 * Mock-mode `IntentDispatcher`: records accepted intents and mints a workflow id.
 * The target adapter forwards the envelope to the orchestrator (HTTP or the
 * event backbone); see docs/IMPLEMENTATION_STATUS.md.
 */
export class InMemoryIntentDispatcher implements IntentDispatcher {
    readonly name = 'in-memory-dispatcher';
    readonly dispatched: Array<{ envelope: IntentEnvelope; workflowId: string }> = [];

    constructor(private readonly logger?: Logger) {}

    async dispatch(envelope: IntentEnvelope): Promise<DispatchResult> {
        const workflowId = `wf-${randomUUID()}`;
        this.dispatched.push({ envelope, workflowId });
        this.logger?.info(`[Gateway] Intent '${envelope.intent}' accepted → workflow ${workflowId}`, { jkt: envelope.submittedBy.jkt });
        return { accepted: true, workflowId };
    }
}
