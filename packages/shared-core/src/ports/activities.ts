import { z } from 'zod';
import { RiskLevelSchema } from '../schema/domain';

/**
 * Activity contract shared by the orchestrator (caller) and the agents (workers).
 *
 * Mirrors the Temporal model: a workflow is a deterministic sequence of steps,
 * each step invokes an activity by name, and an activity either completes with
 * an output, halts the workflow, or suspends it while an external signal (today:
 * a human approval) is awaited. Activities may run in-process or behind the
 * interim HTTP transport (`POST /v1/activities/:name`); the contract is the same.
 *
 * Activity names are namespaced: `<worker>.<operation>`, e.g. `agent4.assess`.
 * The namespace selects the worker (process) that executes the activity.
 */
export const AwaitingApprovalSchema = z.object({
    type: z.literal('approval'),
    requestId: z.string().min(1),
    context: z.string(),
    riskLevel: RiskLevelSchema,
    /** Who asked, and when (the workflow's own clock). */
    agentId: z.string().optional(),
    requestedAt: z.string().optional(),
    /** Structured detail for whoever decides (kind, subject, unmapped contexts, ungrounded terms, …). */
    metadata: z.record(z.unknown()).optional()
});
export type AwaitingApproval = z.infer<typeof AwaitingApprovalSchema>;

/** The step started child workflows and waits for all of them to reach a terminal state. */
export const AwaitingChildrenSchema = z.object({
    type: z.literal('children'),
    workflowIds: z.array(z.string().min(1)).min(1),
    context: z.string()
});
export type AwaitingChildren = z.infer<typeof AwaitingChildrenSchema>;

export const AwaitingSchema = z.discriminatedUnion('type', [AwaitingApprovalSchema, AwaitingChildrenSchema]);
export type Awaiting = z.infer<typeof AwaitingSchema>;

export const ActivityResultSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('completed'), output: z.unknown() }),
    z.object({ kind: z.literal('suspended'), awaiting: AwaitingSchema }),
    z.object({ kind: z.literal('halted'), reason: z.string().min(1) })
]);
export type ActivityResult = z.infer<typeof ActivityResultSchema>;

export interface ActivityContext {
    workflowId: string;
    step: string;
    input: unknown;
    /** Outputs of previous steps, keyed by step name. */
    outputs: Record<string, unknown>;
}

/** An activity implementation. Returning a plain value is shorthand for `{ kind: 'completed', output }`. */
export type Activity = (ctx: ActivityContext) => Promise<ActivityResult | unknown>;

export type ActivityHandlers = Record<string, Activity>;

export const ACTIVITY_NAME_PATTERN = /^[a-z][a-z0-9-]*(\.[A-Za-z][A-Za-z0-9_-]*)+$/;

export function activityNamespace(activityName: string): string {
    return activityName.split('.')[0];
}

export function isActivityResult(value: unknown): value is ActivityResult {
    return ActivityResultSchema.safeParse(value).success;
}

/** Normalises what an activity returned into an `ActivityResult`. */
export function toActivityResult(raw: unknown): ActivityResult {
    return isActivityResult(raw) ? raw : { kind: 'completed', output: raw };
}

export function completed(output: unknown): ActivityResult {
    return { kind: 'completed', output };
}

export function halted(reason: string): ActivityResult {
    return { kind: 'halted', reason };
}

export function suspended(awaiting: Awaiting): ActivityResult {
    return { kind: 'suspended', awaiting };
}

/**
 * Port: executes activities on behalf of the workflow runtime. Implementations
 * run them in-process (`LocalActivityExecutor`), over HTTP (`HttpActivityInvoker`)
 * or route by namespace (`CompositeActivityExecutor`). The target implementation
 * is a Temporal worker; the workflow definitions do not change.
 */
export interface ActivityExecutor {
    readonly name: string;
    has(activityName: string): boolean;
    execute(activityName: string, ctx: ActivityContext): Promise<ActivityResult>;
    /** Names (or namespaces, for remote executors) this executor can serve. */
    describe(): string[];
}

/** Builds a namespaced set of activity handlers and rejects duplicates or malformed names. */
export class ActivityRegistry {
    private readonly handlers: ActivityHandlers = {};

    constructor(private readonly namespace?: string) {}

    add(name: string, activity: Activity): this {
        const fullName = this.namespace && !name.includes('.') ? `${this.namespace}.${name}` : name;
        if (!ACTIVITY_NAME_PATTERN.test(fullName)) {
            throw new Error(`Invalid activity name '${fullName}' (expected <namespace>.<operation>)`);
        }
        if (this.handlers[fullName]) throw new Error(`Activity '${fullName}' is already registered`);
        this.handlers[fullName] = activity;
        return this;
    }

    merge(handlers: ActivityHandlers): this {
        for (const [name, activity] of Object.entries(handlers)) this.add(name, activity);
        return this;
    }

    names(): string[] {
        return Object.keys(this.handlers);
    }

    toHandlers(): ActivityHandlers {
        return { ...this.handlers };
    }
}

export class LocalActivityExecutor implements ActivityExecutor {
    readonly name = 'local-activities';
    private readonly handlers: ActivityHandlers;

    /** A plain record is held by reference (handlers may be swapped, e.g. in tests); a registry is snapshotted. */
    constructor(handlers: ActivityHandlers | ActivityRegistry) {
        this.handlers = handlers instanceof ActivityRegistry ? handlers.toHandlers() : handlers;
    }

    has(activityName: string): boolean {
        return Object.prototype.hasOwnProperty.call(this.handlers, activityName);
    }

    async execute(activityName: string, ctx: ActivityContext): Promise<ActivityResult> {
        const activity = this.handlers[activityName];
        if (!activity) throw new Error(`No local activity registered for '${activityName}'`);
        return toActivityResult(await activity(ctx));
    }

    describe(): string[] {
        return Object.keys(this.handlers);
    }
}

/** Routes each activity to the first executor that serves it (local handlers first, then remote workers). */
export class CompositeActivityExecutor implements ActivityExecutor {
    readonly name = 'composite-activities';

    constructor(private readonly executors: ActivityExecutor[]) {}

    has(activityName: string): boolean {
        return this.executors.some((executor) => executor.has(activityName));
    }

    execute(activityName: string, ctx: ActivityContext): Promise<ActivityResult> {
        const executor = this.executors.find((candidate) => candidate.has(activityName));
        if (!executor) return Promise.reject(new Error(`No executor serves activity '${activityName}'`));
        return executor.execute(activityName, ctx);
    }

    describe(): string[] {
        return this.executors.flatMap((executor) => executor.describe().map((entry) => `${entry} (${executor.name})`));
    }
}

/** Wire format of the interim HTTP activity transport. */
export const ActivityCallSchema = z.object({
    workflowId: z.string().min(1).max(128),
    step: z.string().min(1).max(128),
    input: z.unknown(),
    outputs: z.record(z.unknown()).default({})
});
export type ActivityCall = z.infer<typeof ActivityCallSchema>;

export const ActivityCallResponseSchema = z.object({
    activity: z.string(),
    result: ActivityResultSchema,
    durationMs: z.number().nonnegative(),
    agentId: z.string().optional()
});
export type ActivityCallResponse = z.infer<typeof ActivityCallResponseSchema>;
