import type { ApprovalDecision, RiskLevel } from '@redbank/shared-core';

/**
 * Ports the gateway needs from the orchestration layer, beyond `IntentDispatcher`
 * (which comes from `@redbank/shared-core`).
 */
export type DeliveryResult =
    | { delivered: true; target: string; workflowId?: string; status?: string }
    | { delivered: false; reason: 'unknown' | 'already-decided' };

/** Delivers a verified human decision to whatever is waiting for it (in-process registry, orchestrator workflow, …). */
export interface ApprovalSink {
    readonly name: string;
    deliver(decision: ApprovalDecision): Promise<DeliveryResult>;
}

/** Public projection of a workflow instance (no step outputs: those may hold confidential design material). */
export interface WorkflowView {
    workflowId: string;
    workflow: string;
    status: string;
    currentStep: number;
    steps?: number;
    awaiting?: { type: 'approval'; requestId: string; context: string; riskLevel: RiskLevel } | { type: 'children'; workflowIds: string[]; context: string };
    haltReason?: string;
    error?: string;
    createdAt: string;
    updatedAt: string;
}

export interface WorkflowReader {
    readonly name: string;
    get(workflowId: string): Promise<WorkflowView | null>;
}
