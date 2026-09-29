import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import type { ActivityExecutor, ActivityHandlers, ActivityResult, EventBus, Logger } from '@redbank/shared-core';
import { ActivityExecutionError, ConfigError, errorMessage, LocalActivityExecutor, metrics, Topics, WorkflowInputError, WorkflowNotFoundError, WorkflowStateError } from '@redbank/shared-core';
import type { StateStore } from './state_store';
import { summarise, type ChildOutcome, type RetryPolicy, type WorkflowDefinition, type WorkflowSignal, type WorkflowState, type WorkflowSummary } from './workflow';

const transitions = metrics.counter('workflow_transitions_total', 'Workflow state transitions', ['workflow', 'status']);
const stepSeconds = metrics.histogram('workflow_step_duration_seconds', 'Activity execution time as seen by the orchestrator', ['workflow', 'step', 'outcome']);
const signals = metrics.counter('workflow_signals_total', 'Signals delivered to suspended workflows', ['workflow', 'type']);
const retries = metrics.counter('workflow_step_retries_total', 'Activity executions retried by the orchestrator', ['workflow', 'step']);

export interface DurableRuntimeDeps {
    store: StateStore;
    /** Activity handlers (in-process) or an executor that may route to remote workers. */
    activities: ActivityHandlers | ActivityExecutor;
    logger: Logger;
    events?: EventBus;
    /** Reject approval signals whose evidence is not verified (set in live mode). */
    requireVerifiedApprovals?: boolean;
    /** Retry policy for steps that do not define their own (default: no retries). */
    defaultRetry?: RetryPolicy;
    now?: () => Date;
    idGenerator?: () => string;
    /** Injectable delay for retry backoff (tests). */
    sleep?: (ms: number) => Promise<void>;
}

export interface RunOptions {
    /**
     * Return as soon as the transition is persisted and continue executing steps in the
     * background (the API server mode). Foreground (default) returns the state reached
     * when the workflow next suspends, completes, halts or fails.
     */
    background?: boolean;
    /** Marks the new instance as a child of `parent`; its terminal state is signalled back. */
    parent?: { workflowId: string; step: string };
}

/** Capability handed to local activities that fan out work (child workflows). */
export interface ChildWorkflowStarter {
    startChild(workflowName: string, input: unknown, workflowId: string, parent: { workflowId: string; step: string }): Promise<WorkflowState>;
}

/**
 * Interim durable execution engine.
 *
 *   start()   validates the input, persists the new instance and runs steps until the
 *             workflow completes, halts, fails or suspends
 *   signal()  delivers an external input to a suspended workflow and continues it
 *   recover() re-runs the in-flight step of a workflow left RUNNING by a crash
 *
 * State is persisted after every transition with a compare-and-set on the
 * revision; a new runtime instance (e.g. after a pod restart) can pick any
 * workflow up from the store. Activities receive previous outputs and are
 * executed through an `ActivityExecutor` (in-process, or remote agent workers).
 */
export class DurableWorkflowRuntime {
    private readonly definitions = new Map<string, WorkflowDefinition>();
    private readonly executor: ActivityExecutor;
    private readonly inFlight = new Set<Promise<unknown>>();

    constructor(private readonly deps: DurableRuntimeDeps) {
        this.executor = isExecutor(deps.activities) ? deps.activities : new LocalActivityExecutor(deps.activities);
    }

    register(definition: WorkflowDefinition): this {
        this.definitions.set(definition.name, definition);
        return this;
    }

    /** Names of the registered workflow definitions. */
    workflows(): WorkflowDefinition[] {
        return Array.from(this.definitions.values());
    }

    /** Activity names/namespaces reachable through the executor. */
    describeActivities(): string[] {
        return this.executor.describe();
    }

    /** Names of activities referenced by the registered definitions that no executor serves. */
    missingActivities(): string[] {
        const missing = new Set<string>();
        for (const definition of this.definitions.values()) {
            for (const step of definition.steps) {
                if (typeof step.activity === 'string' && !this.executor.has(step.activity)) missing.add(step.activity);
            }
        }
        return Array.from(missing);
    }

    async start(workflowName: string, input: unknown, workflowId = `wf-${this.deps.idGenerator?.() ?? randomUUID()}`, options: RunOptions = {}): Promise<WorkflowState> {
        const definition = this.definition(workflowName);
        if (!/^[A-Za-z0-9_.-]{1,128}$/.test(workflowId)) throw new WorkflowInputError(`Unsafe workflow id '${workflowId}'`);
        const validatedInput = this.validateInput(definition, input);
        if (await this.deps.store.load(workflowId)) {
            throw new WorkflowStateError(`Workflow ${workflowId} already exists; ids are never reused`);
        }
        const now = this.now();
        const state: WorkflowState = {
            workflowId,
            workflow: definition.name,
            version: definition.version,
            parent: options.parent,
            revision: 0,
            status: 'RUNNING',
            input: validatedInput,
            currentStep: 0,
            outputs: {},
            history: [{ at: now, event: 'started' }],
            createdAt: now,
            updatedAt: now
        };
        this.deps.logger.info(`[Workflow] ${workflowId} '${definition.name}' v${definition.version} started${options.parent ? ` as a child of ${options.parent.workflowId}` : ''}`);
        transitions.inc({ workflow: definition.name, status: 'STARTED' });
        await this.persist(state, undefined);
        await this.publish(state, 'workflow.started');
        return this.continue(definition, state, options);
    }

    /**
     * Continues a workflow that was left RUNNING by a crashed process. The step that
     * was in flight is executed again, so activities must be idempotent (as in Temporal).
     */
    async recover(workflowId: string, options: RunOptions = {}): Promise<WorkflowState> {
        const state = await this.load(workflowId);
        if (state.status !== 'RUNNING') throw new WorkflowStateError(`Workflow ${workflowId} is ${state.status}; only RUNNING workflows can be recovered`);
        const definition = this.definition(state.workflow);
        this.deps.logger.warn(`[Workflow] ${workflowId} recovered from ${this.deps.store.name} at step ${state.currentStep + 1}; re-running the in-flight step`);
        state.history.push({ at: this.now(), event: 'resumed', detail: 'recovery' });
        await this.persist(state, state.revision);
        return this.continue(definition, state, options);
    }

    /** `ChildWorkflowStarter` for local activities: children always run in the background. */
    startChild(workflowName: string, input: unknown, workflowId: string, parent: { workflowId: string; step: string }): Promise<WorkflowState> {
        return this.start(workflowName, input, workflowId, { background: true, parent });
    }

    async signal(workflowId: string, signal: WorkflowSignal, options: RunOptions = {}): Promise<WorkflowState> {
        const state = await this.load(workflowId);
        if (state.status !== 'SUSPENDED' || !state.awaiting) {
            throw new WorkflowStateError(`Workflow ${workflowId} is ${state.status}; only SUSPENDED workflows accept signals`);
        }
        const definition = this.definition(state.workflow);
        const step = definition.steps[state.currentStep];
        const expectedRevision = state.revision;
        signals.inc({ workflow: state.workflow, type: signal.type });

        if (signal.type === 'child-completed') {
            if (state.awaiting.type !== 'children') throw new WorkflowStateError(`Workflow ${workflowId} awaits '${state.awaiting.type}', received 'child-completed'`);
            if (!state.awaiting.workflowIds.includes(signal.child.workflowId)) {
                throw new WorkflowStateError(`Workflow ${workflowId} is not waiting for child ${signal.child.workflowId}`);
            }
            const gathered = (state.outputs[step.name] as { children?: ChildOutcome[] } | undefined)?.children ?? [];
            state.outputs[step.name] = { children: [...gathered.filter((child) => child.workflowId !== signal.child.workflowId), signal.child] };
            const remaining = state.awaiting.workflowIds.filter((id) => id !== signal.child.workflowId);
            if (remaining.length > 0) {
                state.awaiting = { ...state.awaiting, workflowIds: remaining };
                // Two children finishing at once race on the revision; the loser retries (see notifyParent).
                await this.persist(state, expectedRevision);
                this.deps.logger.info(`[Workflow] ${workflowId} child ${signal.child.workflowId} ${signal.child.status}; ${remaining.length} child(ren) still running`);
                return state;
            }
            state.history.push({ at: this.now(), step: step.name, event: 'resumed', detail: 'children:completed' });
            state.awaiting = undefined;
            state.status = 'RUNNING';
            state.currentStep += 1;
            await this.persist(state, expectedRevision);
            this.deps.logger.info(`[Workflow] ${workflowId} child ${signal.child.workflowId} ${signal.child.status}; all children finished, resuming`);
            return this.continue(definition, state, options);
        }

        if (state.awaiting.type !== 'approval') {
            throw new WorkflowStateError(`Workflow ${workflowId} awaits '${state.awaiting.type}', received '${signal.type}'`);
        }
        if (signal.decision.requestId !== state.awaiting.requestId) {
            throw new WorkflowStateError(`Signal for request ${signal.decision.requestId} does not match pending request ${state.awaiting.requestId}`);
        }
        if (this.deps.requireVerifiedApprovals && signal.decision.approved && !signal.decision.evidence.verified) {
            throw new WorkflowStateError(
                `Approval ${signal.decision.requestId} for workflow ${workflowId} carries unverified evidence (${signal.decision.evidence.type}) and is rejected`
            );
        }

        this.deps.logger.info(`[Workflow] ${workflowId} resumed: state hydrated from ${this.deps.store.name}; approval ${signal.decision.approved ? 'GRANTED' : 'DENIED'} by ${signal.decision.approver}`);
        state.history.push({ at: this.now(), step: step.name, event: 'resumed', detail: `${signal.type}:${signal.decision.approved ? 'approved' : 'denied'}` });
        state.outputs[step.name] = { approval: signal.decision };
        state.awaiting = undefined;

        if (!signal.decision.approved && step.onDenied !== 'continue') {
            return this.halt(state, `${step.name}: denied by ${signal.decision.approver}${signal.decision.comment ? ` (${signal.decision.comment})` : ''}`, expectedRevision);
        }
        if (!signal.decision.approved) {
            this.deps.logger.info(`[Workflow] ${workflowId} step '${step.name}' answered "no" by ${signal.decision.approver}; the workflow continues with that answer`);
        }
        state.status = 'RUNNING';
        state.currentStep += 1;
        // The compare-and-set here is what makes two concurrent signals mutually exclusive.
        await this.persist(state, expectedRevision);
        return this.continue(definition, state, options);
    }

    async get(workflowId: string): Promise<WorkflowState | null> {
        return this.deps.store.load(workflowId);
    }

    async list(): Promise<WorkflowSummary[]> {
        const states = await this.deps.store.list();
        return states.map((state) => summarise(state, this.definitions.get(state.workflow))).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    }

    /** The suspended workflow waiting for the given approval request, if any. */
    async findAwaiting(requestId: string): Promise<WorkflowState | null> {
        const states = await this.deps.store.list();
        return states.find((state) => state.status === 'SUSPENDED' && state.awaiting?.type === 'approval' && state.awaiting.requestId === requestId) ?? null;
    }

    /** Resolves once every background run started by this instance has settled. */
    async idle(): Promise<void> {
        while (this.inFlight.size > 0) await Promise.allSettled(Array.from(this.inFlight));
    }

    private continue(definition: WorkflowDefinition, state: WorkflowState, options: RunOptions): Promise<WorkflowState> {
        if (!options.background) return this.advance(definition, state);
        const snapshot = structuredClone(state);
        const run = this.advance(definition, state).catch((error) => {
            this.deps.logger.error(`[Workflow] ${state.workflowId} background run aborted: ${errorMessage(error)}`, { error });
        });
        this.inFlight.add(run);
        void run.finally(() => this.inFlight.delete(run));
        return Promise.resolve(snapshot);
    }

    private async advance(definition: WorkflowDefinition, state: WorkflowState): Promise<WorkflowState> {
        while (state.currentStep < definition.steps.length) {
            const step = definition.steps[state.currentStep];
            let activityName: string;
            try {
                activityName = typeof step.activity === 'string' ? step.activity : step.activity(state.input, state.outputs);
            } catch (error) {
                return this.fail(state, `${step.name}: cannot resolve activity: ${errorMessage(error)}`);
            }
            if (!this.executor.has(activityName)) return this.fail(state, `No activity registered for '${activityName}' (step ${step.name})`);

            this.deps.logger.info(`[Workflow] ${state.workflowId} step ${state.currentStep + 1}/${definition.steps.length}: ${step.name} (${activityName})`);
            state.history.push({ at: this.now(), step: step.name, event: 'step-started' });
            const stepStarted = Date.now();
            let result: ActivityResult;
            try {
                result = await this.executeWithRetry(activityName, step.retry ?? this.deps.defaultRetry, state, step.name, {
                    workflowId: state.workflowId,
                    step: step.name,
                    input: step.input ? step.input(state.input, state.outputs, { workflowId: state.workflowId }) : state.input,
                    outputs: state.outputs
                });
            } catch (error) {
                stepSeconds.observe({ workflow: state.workflow, step: step.name, outcome: 'failed' }, (Date.now() - stepStarted) / 1_000);
                return this.fail(state, `${step.name}: ${errorMessage(error)}`);
            }
            stepSeconds.observe({ workflow: state.workflow, step: step.name, outcome: result.kind }, (Date.now() - stepStarted) / 1_000);

            if (result.kind === 'suspended') {
                state.status = 'SUSPENDED';
                state.awaiting = result.awaiting;
                const awaitingWhat = result.awaiting.type === 'approval' ? result.awaiting.requestId : result.awaiting.workflowIds.join(',');
                state.history.push({ at: this.now(), step: step.name, event: 'suspended', detail: `${result.awaiting.type}:${awaitingWhat}` });
                await this.persist(state, state.revision);
                this.deps.logger.warn(`[Workflow] ${state.workflowId} SUSPENDED at '${step.name}' awaiting ${result.awaiting.type} ${awaitingWhat}. State persisted to ${this.deps.store.name}; no memory is held while waiting.`);
                await this.publish(state, 'workflow.suspended');
                transitions.inc({ workflow: state.workflow, status: 'SUSPENDED' });
                return state;
            }
            if (result.kind === 'halted') {
                return this.halt(state, `${step.name}: ${result.reason}`);
            }

            state.outputs[step.name] = result.output;
            state.history.push({ at: this.now(), step: step.name, event: 'step-completed' });
            state.currentStep += 1;
            await this.persist(state, state.revision);
        }

        state.status = 'COMPLETED';
        state.history.push({ at: this.now(), event: 'completed' });
        await this.persist(state, state.revision);
        this.deps.logger.info(`[Workflow] ${state.workflowId} '${state.workflow}' COMPLETED successfully.`);
        transitions.inc({ workflow: state.workflow, status: 'COMPLETED' });
        await this.publish(state, 'workflow.completed');
        await this.notifyParent(state, definition);
        return state;
    }

    /**
     * Runs an activity under the step's retry policy. Only retryable failures are retried
     * (worker 5xx, timeouts, dropped connections); an input the worker rejected, an unknown
     * activity or a configuration error fails at once. Activities are idempotent by contract.
     */
    private async executeWithRetry(activityName: string, policy: RetryPolicy | undefined, state: WorkflowState, stepName: string, ctx: Parameters<ActivityExecutor['execute']>[1]): Promise<ActivityResult> {
        const maxAttempts = Math.max(1, policy?.maxAttempts ?? 1);
        const initial = policy?.initialDelayMs ?? 500;
        const factor = policy?.backoffFactor ?? 2;
        const cap = policy?.maxDelayMs ?? 30_000;
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await this.executor.execute(activityName, ctx);
            } catch (error) {
                if (attempt >= maxAttempts || !isRetryable(error)) throw error;
                const delay = Math.min(cap, initial * factor ** (attempt - 1));
                retries.inc({ workflow: state.workflow, step: stepName });
                state.history.push({ at: this.now(), step: stepName, event: 'step-retried', detail: `attempt ${attempt}/${maxAttempts} failed: ${errorMessage(error)}` });
                this.deps.logger.warn(`[Workflow] ${state.workflowId} step '${stepName}' attempt ${attempt}/${maxAttempts} failed (${errorMessage(error)}); retrying in ${delay} ms`);
                await (this.deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms))))(delay);
            }
        }
    }

    private async halt(state: WorkflowState, reason: string, expectedRevision = state.revision): Promise<WorkflowState> {
        state.status = 'HALTED';
        state.haltReason = reason;
        state.history.push({ at: this.now(), event: 'halted', detail: reason });
        await this.persist(state, expectedRevision);
        this.deps.logger.warn(`[Workflow] ${state.workflowId} HALTED: ${reason}`);
        transitions.inc({ workflow: state.workflow, status: 'HALTED' });
        await this.publish(state, 'workflow.halted');
        await this.notifyParent(state);
        return state;
    }

    private async fail(state: WorkflowState, error: string): Promise<WorkflowState> {
        state.status = 'FAILED';
        state.error = error;
        state.history.push({ at: this.now(), event: 'failed', detail: error });
        await this.persist(state, state.revision);
        this.deps.logger.error(`[Workflow] ${state.workflowId} FAILED: ${error}`);
        transitions.inc({ workflow: state.workflow, status: 'FAILED' });
        await this.publish(state, 'workflow.failed');
        await this.notifyParent(state);
        return state;
    }

    /**
     * Delivers a child's terminal outcome to its parent. Several children may finish at
     * once, so a compare-and-set conflict is retried; a parent that is not (or no longer)
     * waiting is logged, never an error for the child.
     */
    private async notifyParent(state: WorkflowState, definition?: WorkflowDefinition): Promise<void> {
        if (!state.parent || state.status === 'RUNNING' || state.status === 'SUSPENDED') return;
        const lastStep = definition?.steps.at(-1)?.name;
        const child: ChildOutcome = {
            workflowId: state.workflowId,
            workflow: state.workflow,
            status: state.status,
            haltReason: state.haltReason,
            error: state.error,
            result: state.status === 'COMPLETED' && lastStep ? state.outputs[lastStep] : undefined
        };
        for (let attempt = 1; attempt <= 5; attempt += 1) {
            try {
                await this.signal(state.parent.workflowId, { type: 'child-completed', child }, { background: true });
                return;
            } catch (error) {
                if (error instanceof WorkflowStateError && /Concurrent modification/.test(error.message) && attempt < 5) {
                    await new Promise((resolve) => setTimeout(resolve, 5 * attempt));
                    continue;
                }
                this.deps.logger.warn(`[Workflow] ${state.workflowId}: parent ${state.parent.workflowId} did not accept the child outcome: ${errorMessage(error)}`);
                return;
            }
        }
    }

    /** Persists with optimistic concurrency: the store must still hold `expectedRevision`. */
    private async persist(state: WorkflowState, expectedRevision: number | undefined): Promise<void> {
        state.updatedAt = this.now();
        state.revision = (expectedRevision ?? -1) + 1;
        await this.deps.store.save(state, expectedRevision);
    }

    private async publish(state: WorkflowState, type: string): Promise<void> {
        if (!this.deps.events) return;
        try {
            await this.deps.events.publish(Topics.WORKFLOW_EVENTS, type, { workflowId: state.workflowId, workflow: state.workflow, status: state.status, awaiting: state.awaiting }, { key: state.workflowId });
        } catch (error) {
            this.deps.logger.warn('[Workflow] Failed to publish workflow event', { error });
        }
    }

    private async load(workflowId: string): Promise<WorkflowState> {
        const state = await this.deps.store.load(workflowId);
        if (!state) throw new WorkflowNotFoundError(workflowId);
        return state;
    }

    private validateInput(definition: WorkflowDefinition, input: unknown): unknown {
        if (!definition.inputSchema) return input;
        const result = definition.inputSchema.safeParse(input);
        if (result.success) return result.data;
        const detail = result.error.issues
            .slice(0, 8)
            .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
            .join('; ');
        throw new WorkflowInputError(`Input for '${definition.name}' is invalid: ${detail}`, result.error);
    }

    private definition(name: string): WorkflowDefinition {
        const definition = this.definitions.get(name);
        if (!definition) throw new WorkflowStateError(`Unknown workflow '${name}'`);
        return definition;
    }

    private now(): string {
        return (this.deps.now?.() ?? new Date()).toISOString();
    }
}

/** What a retry can fix: remote worker failures and unknown errors; not invalid input, unknown activities or configuration. */
export function isRetryable(error: unknown): boolean {
    if (error instanceof ActivityExecutionError) return error.retryable;
    if (error instanceof ZodError || error instanceof ConfigError || error instanceof WorkflowInputError || error instanceof WorkflowStateError) return false;
    return true;
}

function isExecutor(value: ActivityHandlers | ActivityExecutor): value is ActivityExecutor {
    return typeof (value as ActivityExecutor).execute === 'function' && typeof (value as ActivityExecutor).has === 'function';
}
