import type { Server } from 'node:http';
import { z } from 'zod';
import type { HttpRequestContext, HttpResponse, Logger, RouteHandler, ServiceAuth } from '@redbank/shared-core';
import { ApprovalDecisionSchema, createJsonServer, HttpError, JsonRouter, RedBankError, WorkflowInputError, WorkflowNotFoundError, WorkflowStateError } from '@redbank/shared-core';
import type { DurableWorkflowRuntime } from './runtime';
import { summarise, type WorkflowState } from './workflow';

export interface OrchestratorServerDeps {
    logger: Logger;
    runtime: DurableWorkflowRuntime;
    /** Every `/v1/*` route requires the internal service token. */
    auth: ServiceAuth;
    /** Free-form info returned by /healthz. */
    describe?: () => Record<string, string>;
    publicUrl?: string;
    maxBodyBytes?: number;
}

const StartWorkflowSchema = z.object({
    workflow: z.string().min(1).max(200).regex(/^[A-Za-z0-9_.-]+$/),
    input: z.unknown(),
    workflowId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/).optional(),
    /** Run to the next stable state before answering (default: answer once the start is persisted). */
    wait: z.boolean().default(false)
});

const SignalSchema = z.object({
    type: z.literal('approval'),
    decision: ApprovalDecisionSchema,
    wait: z.boolean().default(false)
});

const RunSchema = z.object({ wait: z.boolean().default(false) });

/**
 * Orchestrator API (interim; Temporal's own gRPC front end is the target).
 *
 *   GET  /healthz                         liveness, registered workflows, executor summary
 *   POST /v1/workflows                    start a workflow instance          → 202 (or 200 with wait=true)
 *   GET  /v1/workflows                    list instances (summaries)
 *   GET  /v1/workflows/:id                full state incl. history
 *   POST /v1/workflows/:id/signals        deliver a signal to a SUSPENDED instance
 *   POST /v1/workflows/:id/recover        re-run the in-flight step of a RUNNING instance
 *   POST /v1/approvals/:requestId         deliver an approval decision by request id (finds the waiting instance)
 *
 * Every `/v1` route is authenticated with the internal service token; the
 * gateway (which has verified the human's channel) is the only expected caller
 * of `/v1/approvals`. Long-running work happens in the background: the API
 * answers as soon as the transition is durably persisted, which keeps callbacks
 * such as Slack's three-second window safe.
 */
export function createOrchestratorServer(deps: OrchestratorServerDeps): Server {
    const router = new JsonRouter();
    const authenticated =
        (handler: (ctx: HttpRequestContext, caller: string) => Promise<HttpResponse>): RouteHandler =>
        (ctx) =>
            handler(ctx, deps.auth.authenticate(ctx.headers).service);

    router.get('/healthz', async () => ({
        status: 200,
        body: {
            status: 'ok',
            workflows: deps.runtime.workflows().map((definition) => `${definition.name}@v${definition.version}`),
            activities: deps.runtime.describeActivities(),
            missingActivities: deps.runtime.missingActivities(),
            ...(deps.describe?.() ?? {})
        }
    }));

    router.post(
        '/v1/workflows',
        authenticated(async (ctx, caller) => {
            const body = await ctx.readJson(StartWorkflowSchema);
            deps.logger.info(`[API] ${caller} starts '${body.workflow}'${body.workflowId ? ` as ${body.workflowId}` : ''}`, { requestId: ctx.requestId });
            const state = await translate(() => deps.runtime.start(body.workflow, body.input, body.workflowId, { background: !body.wait }));
            return { status: body.wait ? 200 : 202, body: { workflowId: state.workflowId, state } };
        })
    );

    router.get(
        '/v1/workflows',
        authenticated(async () => ({ status: 200, body: { workflows: await deps.runtime.list() } }))
    );

    router.get(
        '/v1/workflows/:id',
        authenticated(async (ctx) => {
            const state = await deps.runtime.get(ctx.params.id);
            if (!state) throw new HttpError(404, 'WORKFLOW_NOT_FOUND');
            return { status: 200, body: { workflowId: state.workflowId, summary: summarise(state), state } };
        })
    );

    router.post(
        '/v1/workflows/:id/signals',
        authenticated(async (ctx, caller) => {
            const body = await ctx.readJson(SignalSchema);
            deps.logger.info(`[API] ${caller} signals ${ctx.params.id} (${body.type}:${body.decision.approved ? 'approved' : 'denied'} by ${body.decision.approver})`, { requestId: ctx.requestId });
            const state = await translate(() => deps.runtime.signal(ctx.params.id, { type: body.type, decision: body.decision }, { background: !body.wait }));
            return { status: 200, body: { workflowId: state.workflowId, state } };
        })
    );

    router.post(
        '/v1/workflows/:id/recover',
        authenticated(async (ctx, caller) => {
            const body = await ctx.readJson(RunSchema.optional());
            deps.logger.warn(`[API] ${caller} recovers ${ctx.params.id}`, { requestId: ctx.requestId });
            const state = await translate(() => deps.runtime.recover(ctx.params.id, { background: !body?.wait }));
            return { status: 200, body: { workflowId: state.workflowId, state } };
        })
    );

    router.post(
        '/v1/approvals/:requestId',
        authenticated(async (ctx, caller) => {
            const body = await ctx.readJson(z.object({ decision: ApprovalDecisionSchema, wait: z.boolean().default(false) }));
            if (body.decision.requestId !== ctx.params.requestId) throw new HttpError(400, 'APPROVAL_MISMATCH', 'The decision is for a different request id.');
            const waiting = await deps.runtime.findAwaiting(ctx.params.requestId);
            if (!waiting) throw new HttpError(404, 'UNKNOWN_APPROVAL', `No workflow is waiting for approval ${ctx.params.requestId}.`);
            deps.logger.info(`[API] ${caller} delivers approval ${ctx.params.requestId} → workflow ${waiting.workflowId} (${body.decision.approved ? 'approved' : 'denied'} by ${body.decision.approver}, ${body.decision.evidence.type})`, { requestId: ctx.requestId });
            const state = await translate(() => deps.runtime.signal(waiting.workflowId, { type: 'approval', decision: body.decision }, { background: !body.wait }));
            return { status: 200, body: { workflowId: state.workflowId, requestId: ctx.params.requestId, status: state.status, state } };
        })
    );

    return createJsonServer({ router, logger: deps.logger, name: 'orchestrator', publicUrl: deps.publicUrl, maxBodyBytes: deps.maxBodyBytes ?? 4_000_000 });
}

/** Maps runtime errors to HTTP statuses without leaking anything but the typed message. */
async function translate(action: () => Promise<WorkflowState>): Promise<WorkflowState> {
    try {
        return await action();
    } catch (error) {
        if (error instanceof WorkflowNotFoundError) throw new HttpError(404, 'WORKFLOW_NOT_FOUND', error.message);
        if (error instanceof WorkflowInputError) throw new HttpError(422, 'WORKFLOW_INPUT_INVALID', error.message);
        if (error instanceof WorkflowStateError) {
            const status = /Unknown workflow/.test(error.message) ? 404 : 409;
            throw new HttpError(status, status === 404 ? 'UNKNOWN_WORKFLOW' : 'WORKFLOW_CONFLICT', error.message);
        }
        if (error instanceof RedBankError) throw new HttpError(500, error.code, error.message);
        throw error;
    }
}
