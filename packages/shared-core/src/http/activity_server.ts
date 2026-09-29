import type { Server } from 'node:http';
import { ZodError } from 'zod';
import { errorMessage } from '../errors';
import type { Logger } from '../logger';
import { metrics } from '../metrics';
import { ActivityCallSchema, ActivityRegistry, toActivityResult, type ActivityCallResponse, type ActivityHandlers } from '../ports/activities';
import { HttpError } from './errors';
import { createJsonServer, JsonRouter } from './server';
import type { ServiceAuth } from './service_auth';

const executions = metrics.counter('activity_executions_total', 'Activities executed by this worker', ['agent', 'activity', 'outcome']);
const executionSeconds = metrics.histogram('activity_duration_seconds', 'Activity execution time', ['agent', 'activity']);

export interface ActivityServerOptions {
    /** Handlers keyed by full activity name (`agent4.assess`). */
    activities: ActivityHandlers | ActivityRegistry;
    logger: Logger;
    auth: ServiceAuth;
    /** Reported in responses and /healthz. */
    agentId: string;
    describe?: () => Record<string, string>;
    /** Extra routes the worker exposes besides its activities (webhooks, callbacks). */
    routes?: (router: JsonRouter) => void;
    maxBodyBytes?: number;
    publicUrl?: string;
    now?: () => number;
}

/**
 * Exposes an agent's activities to the orchestrator over the interim HTTP
 * transport (the target is a Temporal worker; the handlers are unchanged).
 *
 *   GET  /healthz                   liveness + the activity names served
 *   POST /v1/activities/:name       execute one activity (service-token authenticated)
 *   (+ any routes the agent adds, e.g. a webhook receiver)
 *
 * Errors thrown by an activity are reported as 500 `ACTIVITY_FAILED` (retryable
 * by the caller — activities are idempotent by contract) except contract
 * violations on the input, which are 422 `ACTIVITY_INPUT_INVALID` and final.
 */
export function createActivityServer(options: ActivityServerOptions): Server {
    const handlers = options.activities instanceof ActivityRegistry ? options.activities.toHandlers() : { ...options.activities };
    const names = Object.keys(handlers).sort();
    const now = options.now ?? (() => Date.now());
    const router = new JsonRouter();

    router.get('/healthz', async () => ({
        status: 200,
        body: { status: 'ok', agentId: options.agentId, activities: names, ...(options.describe?.() ?? {}) }
    }));

    router.post('/v1/activities/:name', async (ctx) => {
        const caller = options.auth.authenticate(ctx.headers);
        const name = ctx.params.name;
        const activity = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : undefined;
        if (!activity) throw new HttpError(404, 'UNKNOWN_ACTIVITY', `This worker serves: ${names.join(', ') || '(none)'}`);
        const call = await ctx.readJson(ActivityCallSchema);

        options.logger.info(`[Activity] ${name} invoked by ${caller.service} for workflow ${call.workflowId} (step ${call.step})`, { requestId: ctx.requestId });
        const started = now();
        try {
            const result = toActivityResult(await activity({ workflowId: call.workflowId, step: call.step, input: call.input, outputs: call.outputs }));
            const body: ActivityCallResponse = { activity: name, result, durationMs: Math.max(0, now() - started), agentId: options.agentId };
            executions.inc({ agent: options.agentId, activity: name, outcome: result.kind });
            executionSeconds.observe({ agent: options.agentId, activity: name }, body.durationMs / 1_000);
            options.logger.info(`[Activity] ${name} → ${result.kind} in ${body.durationMs} ms`, { requestId: ctx.requestId, workflowId: call.workflowId });
            return { status: 200, body };
        } catch (error) {
            executions.inc({ agent: options.agentId, activity: name, outcome: error instanceof ZodError ? 'invalid-input' : 'failed' });
            executionSeconds.observe({ agent: options.agentId, activity: name }, Math.max(0, now() - started) / 1_000);
            if (error instanceof ZodError) {
                const detail = error.issues.slice(0, 8).map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
                options.logger.warn(`[Activity] ${name} rejected its input: ${detail}`, { requestId: ctx.requestId, workflowId: call.workflowId });
                throw new HttpError(422, 'ACTIVITY_INPUT_INVALID', detail);
            }
            options.logger.error(`[Activity] ${name} failed: ${errorMessage(error)}`, { requestId: ctx.requestId, workflowId: call.workflowId, error });
            throw new HttpError(500, 'ACTIVITY_FAILED', errorMessage(error));
        }
    });

    options.routes?.(router);
    return createJsonServer({ router, logger: options.logger, name: options.agentId, maxBodyBytes: options.maxBodyBytes, publicUrl: options.publicUrl });
}
