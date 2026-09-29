import type { Server } from 'node:http';
import { z } from 'zod';
import type { ApprovalDecision, HttpRequestContext, IntentDispatcher, Logger, RuntimeMode } from '@redbank/shared-core';
import { createJsonServer, errorMessage, header, HttpError, JsonRouter, metrics, parseSlackInteraction, SignatureInvalidError, verifySlackSignature } from '@redbank/shared-core';
import { type JtiReplayCache, type PromptGuard, verifyDpopProof } from '@redbank/security-lib';
import type { ApprovalSink, WorkflowReader } from './ports';

const intents = metrics.counter('gateway_intents_total', 'Intents received at the cognitive perimeter', ['outcome']);
const approvalsDelivered = metrics.counter('gateway_approvals_total', 'Human decisions delivered through the gateway', ['channel', 'outcome']);

export interface GatewayServerDeps {
    logger: Logger;
    promptGuard: PromptGuard;
    dispatcher: IntentDispatcher;
    /** Where verified human decisions go (in-process registry, orchestrator, or both). */
    approvals: ApprovalSink;
    /** Lets authenticated clients read the public projection of a workflow (optional). */
    workflows?: WorkflowReader;
    replayCache: JtiReplayCache;
    /** External base URL that DPoP proofs must be bound to (scheme + host [+ port]). */
    publicUrl: string;
    /** `mock` or `live`. Live mode never accepts anonymous or unauthorised callers. */
    mode: RuntimeMode;
    /** Require a DPoP proof on intents. Ignored (always true) in live mode. */
    requireDpop: boolean;
    /**
     * RFC 7638 thumbprints of the client keys allowed to call the gateway. When empty,
     * intents accept any proven key (mock mode only) and manual approvals are refused in
     * live mode — DPoP alone proves possession of *a* key, not an identity.
     */
    allowedJkts?: Iterable<string>;
    slackSigningSecret?: string;
    /** Free-form info returned by /healthz. */
    describe?: () => Record<string, string>;
    maxBodyBytes?: number;
    now?: () => Date;
}

const IntentBodySchema = z.object({
    intent: z.string().min(1).max(200).regex(/^[A-Za-z0-9_.-]+$/),
    payload: z.unknown(),
    subject: z.string().max(200).optional()
});

const ManualApprovalSchema = z.object({
    approved: z.boolean(),
    comment: z.string().max(2_000).optional()
});

/**
 * The cognitive agent gateway: a plain `node:http` server (no framework).
 *
 *   GET  /healthz                    liveness + adapter summary
 *   POST /v1/intents                 DPoP-authenticated ingress; payload passes the prompt guard, then is dispatched
 *   GET  /v1/workflows/:id           DPoP-authenticated read of a workflow's public projection
 *   POST /v1/approvals/:requestId    human decision callback (Slack-signed interaction or DPoP-authenticated JSON)
 *
 * Authentication always precedes anything that could reveal state (including
 * whether an approval id is pending), and the approver identity is derived from
 * the verified channel, never from the request body.
 */
export function createGatewayServer(deps: GatewayServerDeps): Server {
    const allowedJkts = new Set(deps.allowedJkts ?? []);
    const requireDpop = deps.mode === 'live' ? true : deps.requireDpop;
    if (deps.mode === 'live' && allowedJkts.size === 0) {
        deps.logger.warn('[Gateway] Live mode without GATEWAY_ALLOWED_JKTS: any proven key may submit intents; manual approvals are disabled (Slack-signed only).');
    }
    const ctx: RouteContext = { deps, allowedJkts, requireDpop };
    const router = new JsonRouter();

    router.get('/healthz', async () => ({ status: 200, body: { status: 'ok', ...(deps.describe?.() ?? {}) } }));
    router.post('/v1/intents', (request) => handleIntent(request, ctx));
    router.get('/v1/workflows/:id', (request) => handleWorkflowRead(request, ctx));
    router.post('/v1/approvals/:requestId', (request) => handleApproval(request, ctx));

    return createJsonServer({ router, logger: deps.logger, publicUrl: deps.publicUrl, maxBodyBytes: deps.maxBodyBytes, name: 'gateway' });
}

interface RouteContext {
    deps: GatewayServerDeps;
    allowedJkts: Set<string>;
    requireDpop: boolean;
}

async function handleIntent(request: HttpRequestContext, ctx: RouteContext) {
    const { deps } = ctx;

    // 1. Zero-Trust: who is calling? (DPoP proof of possession, RFC 9449, then the key allow-list)
    const caller = await authenticate(request, ctx, `${deps.publicUrl}/v1/intents`, ctx.requireDpop).catch((error: unknown) => {
        intents.inc({ outcome: 'unauthenticated' });
        throw error;
    });

    // 2. Parse and validate the envelope
    const body = await request.readJson(IntentBodySchema).catch((error: unknown) => {
        intents.inc({ outcome: 'invalid' });
        if (error instanceof HttpError && error.code === 'VALIDATION_FAILED') throw new HttpError(400, 'INVALID_INTENT', error.detail);
        throw error;
    });

    // 3. Cognitive security: prompt firewall on the payload text
    const payloadText = typeof body.payload === 'string' ? body.payload : JSON.stringify(body.payload ?? '');
    const verdict = await deps.promptGuard.inspect(payloadText);
    if (!verdict.safe) {
        intents.inc({ outcome: 'rejected-by-guard' });
        deps.logger.error(`[Gateway] Payload dropped: ${verdict.category} (${verdict.reason}) by ${verdict.detector}`, { requestId: request.requestId, jkt: caller.jkt });
        throw new HttpError(403, 'PAYLOAD_REJECTED', verdict.reason, { category: verdict.category });
    }

    // 4. Hand over to orchestration
    const result = await deps.dispatcher.dispatch({
        intentId: request.requestId,
        intent: body.intent,
        payload: body.payload,
        submittedBy: { jkt: caller.jkt === 'anonymous' ? undefined : caller.jkt, subject: body.subject },
        receivedAt: (deps.now?.() ?? new Date()).toISOString()
    });
    if (!result.accepted) {
        intents.inc({ outcome: 'not-accepted' });
        throw new HttpError(409, 'NOT_ACCEPTED', result.reason);
    }
    intents.inc({ outcome: 'accepted' });
    deps.logger.info('[Gateway] Request is authenticated and semantically safe. Routed to the agent fleet.', { requestId: request.requestId, workflowId: result.workflowId });
    return { status: 202, body: { intentId: request.requestId, workflowId: result.workflowId, guard: verdict.detector } };
}

async function handleWorkflowRead(request: HttpRequestContext, ctx: RouteContext) {
    const { deps } = ctx;
    const workflowId = request.params.id;
    // Reads are always authenticated (the projection reveals what the fleet is doing).
    await authenticate(request, ctx, `${deps.publicUrl}/v1/workflows/${workflowId}`, true, 'GET');
    if (!deps.workflows) throw new HttpError(404, 'WORKFLOW_NOT_FOUND', 'No orchestrator is connected to this gateway.');
    const view = await deps.workflows.get(workflowId);
    if (!view) throw new HttpError(404, 'WORKFLOW_NOT_FOUND');
    return { status: 200, body: view };
}

async function handleApproval(request: HttpRequestContext, ctx: RouteContext) {
    const { deps } = ctx;
    const approvalId = request.params.requestId;
    const raw = await request.readBody();
    const now = (deps.now?.() ?? new Date()).toISOString();

    // Authenticate first; only then look at pending state.
    let decision: ApprovalDecision;
    const slackSignature = header(request.headers, 'x-slack-signature');
    if (slackSignature) {
        if (!deps.slackSigningSecret) throw new HttpError(401, 'SLACK_NOT_CONFIGURED');
        try {
            verifySlackSignature({
                signingSecret: deps.slackSigningSecret,
                timestamp: header(request.headers, 'x-slack-request-timestamp'),
                signature: slackSignature,
                rawBody: raw,
                nowSeconds: deps.now ? Math.floor(deps.now().getTime() / 1000) : undefined
            });
            const interaction = parseSlackInteraction(raw);
            if (interaction.requestId !== approvalId) throw new HttpError(400, 'APPROVAL_MISMATCH');
            decision = {
                requestId: approvalId,
                approved: interaction.approved,
                approver: `slack:${interaction.approver}`,
                decidedAt: now,
                comment: interaction.comment,
                evidence: { type: 'slack-signature', verified: true }
            };
        } catch (error) {
            if (error instanceof HttpError) throw error;
            deps.logger.warn(`[Gateway] Slack callback rejected: ${errorMessage(error)}`, { requestId: request.requestId });
            throw new HttpError(401, 'SLACK_SIGNATURE_INVALID', errorMessage(error));
        }
    } else {
        // Manual decisions always need a proof (the intent-side switch does not apply here),
        // and in live mode the key must be on the allow-list.
        const caller = await authenticate(request, ctx, `${deps.publicUrl}/v1/approvals/${approvalId}`, true);
        if (deps.mode === 'live' && ctx.allowedJkts.size === 0) {
            throw new HttpError(403, 'MANUAL_APPROVAL_NOT_AUTHORIZED', 'Manual approvals require a key registered in GATEWAY_ALLOWED_JKTS.');
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            throw new HttpError(400, 'INVALID_DECISION');
        }
        const body = ManualApprovalSchema.safeParse(parsed);
        if (!body.success) throw new HttpError(400, 'INVALID_DECISION');
        decision = {
            requestId: approvalId,
            approved: body.data.approved,
            approver: `jkt:${caller.jkt}`,
            decidedAt: now,
            comment: body.data.comment,
            evidence: { type: 'manual-callback', verified: true }
        };
    }

    const delivery = await deps.approvals.deliver(decision);
    const channel = decision.evidence.type;
    if (!delivery.delivered) {
        approvalsDelivered.inc({ channel, outcome: delivery.reason });
        if (delivery.reason === 'already-decided') throw new HttpError(409, 'ALREADY_DECIDED');
        throw new HttpError(404, 'UNKNOWN_APPROVAL', `No approval ${approvalId} is pending.`);
    }
    approvalsDelivered.inc({ channel, outcome: decision.approved ? 'approved' : 'denied' });
    deps.logger.info(
        `[Gateway] Approval ${approvalId} ${decision.approved ? 'APPROVED' : 'DENIED'} by ${decision.approver} (${decision.evidence.type}) → ${delivery.target}${delivery.workflowId ? ` workflow ${delivery.workflowId}` : ''}.`,
        { requestId: request.requestId }
    );
    return { status: 200, body: { requestId: approvalId, approved: decision.approved, evidence: decision.evidence, workflowId: delivery.workflowId, status: delivery.status } };
}

interface Caller {
    jkt: string;
}

/**
 * DPoP verification followed by the allow-list. Throws the HTTP error the caller
 * should see; `required=false` (mock mode only) admits anonymous callers.
 */
async function authenticate(request: HttpRequestContext, ctx: RouteContext, htu: string, required: boolean, method?: string): Promise<Caller> {
    const proof = header(request.headers, 'dpop');
    if (!proof) {
        if (required) throw new HttpError(401, 'DPOP_REQUIRED', 'A valid DPoP proof header is required.');
        return { jkt: 'anonymous' };
    }
    let jkt: string;
    try {
        const verification = await verifyDpopProof({
            proof,
            htm: method ?? request.method,
            htu,
            replayCache: ctx.deps.replayCache,
            nowSeconds: Math.floor((ctx.deps.now?.() ?? new Date()).getTime() / 1000)
        });
        jkt = verification.jkt;
    } catch (error) {
        // Only SignatureInvalidError messages are safe to echo; anything else is an internal detail.
        const detail = error instanceof SignatureInvalidError ? error.message : 'DPoP proof could not be verified';
        ctx.deps.logger.warn(`[Gateway] DPoP rejected: ${detail}`, { requestId: request.requestId });
        throw new HttpError(401, 'DPOP_INVALID', detail);
    }
    if (ctx.allowedJkts.size > 0 && !ctx.allowedJkts.has(jkt)) {
        ctx.deps.logger.warn('[Gateway] Key not in the allow-list', { requestId: request.requestId, jkt });
        throw new HttpError(403, 'KEY_NOT_AUTHORIZED', 'The proof key is not registered with this gateway.');
    }
    return { jkt };
}

export { listen } from '@redbank/shared-core';
