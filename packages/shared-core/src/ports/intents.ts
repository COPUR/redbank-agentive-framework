/**
 * Port: hand an accepted intent from the agent gateway to the orchestration layer.
 *
 * Adapters:
 *   - `InMemoryIntentDispatcher` (agent-gateway, mock mode) records the envelope and returns a workflow id
 *   - Orchestrator client         target adapter (HTTP/Kafka to temporal-orchestrator), see docs
 */
export interface IntentEnvelope {
    intentId: string;
    /** Intent name, e.g. `Provision_Sovereign_Ledger`. */
    intent: string;
    payload: unknown;
    submittedBy: {
        /** JWK thumbprint of the DPoP key that signed the request, when present. */
        jkt?: string;
        subject?: string;
    };
    receivedAt: string;
}

export interface DispatchResult {
    accepted: boolean;
    workflowId?: string;
    reason?: string;
}

export interface IntentDispatcher {
    readonly name: string;
    dispatch(envelope: IntentEnvelope): Promise<DispatchResult>;
}
