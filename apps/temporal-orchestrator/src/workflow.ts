import type { ZodTypeAny } from 'zod';
import type { ApprovalDecision, Awaiting as SharedAwaiting } from '@redbank/shared-core';

/**
 * Minimal durable-workflow model.
 *
 * A workflow is a named, versioned list of steps. Each step invokes an activity
 * by name; an activity either completes with an output, halts the workflow, or
 * *suspends* it while it waits for an external signal (today: a human
 * approval). The runtime persists the state after every transition, so a
 * suspended workflow can be resumed by a different process, hours or days later.
 *
 * This mirrors the Temporal.io programming model (workflow = deterministic
 * orchestration, activity = side effect, signal = external input) closely
 * enough that moving to the Temporal SDK is a change of runtime, not of design.
 *
 * The activity contract (`Activity`, `ActivityResult`, `ActivityContext`) is
 * shared with the agents through `@redbank/shared-core`; it is re-exported here
 * for convenience.
 */
export type { Activity, ActivityContext, ActivityResult, AwaitingApproval, AwaitingChildren } from '@redbank/shared-core';
export { isActivityResult } from '@redbank/shared-core';

export type WorkflowStatus = 'RUNNING' | 'SUSPENDED' | 'COMPLETED' | 'HALTED' | 'FAILED';

export type Awaiting = SharedAwaiting;

export interface StepMeta {
    workflowId: string;
}

export interface StepDefinition {
    name: string;
    /** Activity name, or a function of the input for dynamic routing (e.g. `${input.domain}.designService`). */
    activity: string | ((workflowInput: unknown, outputs: Record<string, unknown>) => string);
    /** Builds the step input from the workflow input and previous outputs. Defaults to the workflow input. */
    input?: (workflowInput: unknown, outputs: Record<string, unknown>, meta: StepMeta) => unknown;
    /**
     * What a denied approval at this step means: `halt` (default) ends the workflow; `continue`
     * records the decision as the step's output and moves on (a "no" that is an answer, not a veto).
     */
    onDenied?: 'halt' | 'continue';
    /** Retry policy for failed activity executions (transport errors, worker crashes); no retries by default. */
    retry?: RetryPolicy;
}

export interface RetryPolicy {
    /** Total attempts including the first (>= 1). */
    maxAttempts: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
    backoffFactor?: number;
}

/** Terminal outcome of a child workflow, delivered to the parent as a signal. */
export interface ChildOutcome {
    workflowId: string;
    workflow: string;
    status: Extract<WorkflowStatus, 'COMPLETED' | 'HALTED' | 'FAILED'>;
    haltReason?: string;
    error?: string;
    /** Output of the child's last completed step (its result), when it completed. */
    result?: unknown;
}

export interface WorkflowDefinition {
    name: string;
    version: number;
    /** Validated (and defaulted) when the workflow starts; invalid input is refused before any activity runs. */
    inputSchema?: ZodTypeAny;
    steps: StepDefinition[];
}

export type WorkflowSignal = { type: 'approval'; decision: ApprovalDecision } | { type: 'child-completed'; child: ChildOutcome };

export interface HistoryEntry {
    at: string;
    step?: string;
    event: 'started' | 'step-started' | 'step-retried' | 'step-completed' | 'suspended' | 'resumed' | 'completed' | 'halted' | 'failed';
    detail?: string;
}

export interface WorkflowState {
    workflowId: string;
    workflow: string;
    /** Definition version this instance was started with. */
    version: number;
    /** Set on child workflows: the parent instance and the step that started them. */
    parent?: { workflowId: string; step: string };
    /** Optimistic-concurrency revision, incremented on every persisted transition. */
    revision: number;
    status: WorkflowStatus;
    input: unknown;
    /** Index of the step to execute next (or the suspended step). */
    currentStep: number;
    outputs: Record<string, unknown>;
    awaiting?: Awaiting;
    haltReason?: string;
    error?: string;
    history: HistoryEntry[];
    createdAt: string;
    updatedAt: string;
}

/** Compact view for listings and API responses. */
export interface WorkflowSummary {
    workflowId: string;
    workflow: string;
    version: number;
    parent?: { workflowId: string; step: string };
    status: WorkflowStatus;
    currentStep: number;
    steps: number;
    awaiting?: Awaiting;
    haltReason?: string;
    error?: string;
    createdAt: string;
    updatedAt: string;
}

export function summarise(state: WorkflowState, definition?: WorkflowDefinition): WorkflowSummary {
    return {
        workflowId: state.workflowId,
        workflow: state.workflow,
        version: state.version,
        parent: state.parent,
        status: state.status,
        currentStep: state.currentStep,
        steps: definition?.steps.length ?? Object.keys(state.outputs).length,
        awaiting: state.awaiting,
        haltReason: state.haltReason,
        error: state.error,
        createdAt: state.createdAt,
        updatedAt: state.updatedAt
    };
}
