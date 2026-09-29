import type { Server } from 'node:http';
import { z } from 'zod';
import type { ApprovalDecision, HttpRequestContext, IntentDispatcher, Logger, RuntimeMode } from '@redbank/shared-core';
import {
    attachmentText,
    base64Bytes,
    createJsonServer,
    errorMessage,
    header,
    HttpError,
    INTENT_ATTACHMENT_TYPES,
    IntentAttachmentSchema,
    isImageAttachment,
    JsonRouter,
    metrics,
    parseSlackInteraction,
    RateLimitedError,
    remoteAddress,
    SignatureInvalidError,
    TokenBucketRateLimiter,
    verifySlackSignature
} from '@redbank/shared-core';
import { type JtiReplayCache, type PromptGuard, verifyDpopProof } from '@redbank/security-lib';
import { buildOpenApiDocument } from './openapi';
import type { ApprovalSink, WorkflowReader } from './ports';

const intents = metrics.counter('gateway_intents_total', 'Intents received at the cognitive perimeter', ['outcome']);
const approvalsDelivered = metrics.counter('gateway_approvals_total', 'Human decisions delivered through the gateway', ['channel', 'outcome']);
const rateLimited = metrics.counter('gateway_rate_limited_total', 'Requests refused by the per-client rate limit', ['scope']);

export interface GatewayAttachmentLimits {
    /** Attachments per intent (default 4). */
    maxCount: number;
    /** Decoded bytes per attachment (default 1.5 MB). */
    maxBytes: number;
}

export interface GatewayRateLimit {
    /** Sustained requests per minute per client (proof key, Slack, or source address for anonymous callers). */
    perMinute: number;
    /** Burst capacity; defaults to `perMinute`. */
    burst?: number;
    /** Use the first `X-Forwarded-For` hop as the source address (only behind an ingress that sets it). */
    trustProxy?: boolean;
}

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
    /** Per-client token bucket; unset = no limit (tests, standalone demos). */
    rateLimit?: GatewayRateLimit;
    /** Multimodal inputs accepted with an intent; unset = defaults. */
    attachments?: Partial<GatewayAttachmentLimits>;
    /** Reported in the OpenAPI document. */
    version?: string;
    now?: () => Date;
}

const IntentBodySchema = z.object({
    intent: z.string().min(1).max(200).regex(/^[A-Za-z0-9_.-]+$/),
    payload: z.unknown(),
    subject: z.string().max(200).optional(),
    /** Diagrams, screenshots, documents: validated against the MIME allow-list and the size limits, inspected, then forwarded. */
    attachments: z.array(IntentAttachmentSchema).max(32).optional()
});

const DEFAULT_ATTACHMENT_LIMITS: GatewayAttachmentLimits = { maxCount: 4, maxBytes: 1_500_000 };

/** Request body size that lets `maxCount` attachments of `maxBytes` through once base64-encoded, plus the JSON around them. */
export function bodyLimitFor(limits: GatewayAttachmentLimits, baseBytes = 1_000_000): number {
    return baseBytes + limits.maxCount * Math.ceil((limits.maxBytes * 4) / 3 + 1_024);
}

const ManualApprovalSchema = z.object({
    approved: z.boolean(),
    comment: z.string().max(2_000).optional()
});

/**
 * The cognitive agent gateway: a plain `node:http` server (no framework).
 *
 *   GET  /healthz                    liveness + adapter summary
 *   GET  /openapi.json               OpenAPI 3.1 description of this API
 *   POST /v1/intents                 DPoP-authenticated ingress; payload passes the prompt guard, then is dispatched
 *   GET  /v1/workflows/:id           DPoP-authenticated read of a workflow's public projection
 *   POST /v1/approvals/:requestId    human decision callback (Slack-signed interaction or DPoP-authenticated JSON)
 *
 * Authentication always precedes anything that could reveal state (including
 * whether an approval id is pending), and the approver identity is derived from
 * the verified channel, never from the request body. The rate limit is charged to
 * the authenticated identity (proof key thumbprint, Slack) and, for callers that
 * fail authentication, to their source address — so a flood of forged proofs is
 * answered with 429s instead of costing a signature check each.
 */
export function createGatewayServer(deps: GatewayServerDeps): Server {
    const allowedJkts = new Set(deps.allowedJkts ?? []);
    const requireDpop = deps.mode === 'live' ? true : deps.requireDpop;
    if (deps.mode === 'live' && allowedJkts.size === 0) {
        deps.logger.warn('[Gateway] Live mode without GATEWAY_ALLOWED_JKTS: any proven key may submit intents; manual approvals are disabled (Slack-signed only).');
    }
    const limiter = deps.rateLimit ? new TokenBucketRateLimiter({ perMinute: deps.rateLimit.perMinute, burst: deps.rateLimit.burst, now: deps.now ? () => deps.now!().getTime() : undefined }) : undefined;
    const attachments: GatewayAttachmentLimits = { ...DEFAULT_ATTACHMENT_LIMITS, ...deps.attachments };
    const ctx: RouteContext = { deps, allowedJkts, requireDpop, limiter, attachments };
    const router = new JsonRouter();
    const openApi = buildOpenApiDocument({
        publicUrl: deps.publicUrl,
        version: deps.version ?? 'unversioned',
        rateLimitPerMinute: deps.rateLimit?.perMinute,
        attachmentTypes: INTENT_ATTACHMENT_TYPES,
        maxAttachments: attachments.maxCount,
        maxAttachmentBytes: attachments.maxBytes
    });

    router.get('/healthz', async () => ({ status: 200, body: { status: 'ok', ...(deps.describe?.() ?? {}) } }));
    router.get('/openapi.json', async () => ({ status: 200, body: openApi, headers: { 'cache-control': 'public, max-age=300' } }));
    router.post('/v1/intents', (request) => handleIntent(request, ctx));
    router.get('/v1/workflows/:id', (request) => handleWorkflowRead(request, ctx));
    router.post('/v1/approvals/:requestId', (request) => handleApproval(request, ctx));

    const documented = new Set(Object.entries(openApi.paths as Record<string, Record<string, unknown>>).flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ':$1')}`)));
    for (const route of router.list()) {
        if (!documented.has(`${route.method} ${route.path}`)) deps.logger.warn(`[Gateway] ${route.method} ${route.path} is served but missing from the OpenAPI document`);
    }

    return createJsonServer({ router, logger: deps.logger, publicUrl: deps.publicUrl, maxBodyBytes: deps.maxBodyBytes ?? bodyLimitFor(attachments), name: 'gateway' });
}

interface RouteContext {
    deps: GatewayServerDeps;
    allowedJkts: Set<string>;
    requireDpop: boolean;
    limiter?: TokenBucketRateLimiter;
    attachments: GatewayAttachmentLimits;
}

/** Charges one request to `key`; 429 when the bucket is empty. */
function charge(ctx: RouteContext, key: string, scope: string, request: HttpRequestContext): void {
    if (!ctx.limiter) return;
    const decision = ctx.limiter.take(key);
    if (decision.allowed) return;
    rateLimited.inc({ scope });
    ctx.deps.logger.warn(`[Gateway] Rate limit exceeded for ${scope}; retry in ${decision.retryAfterSeconds}s`, { requestId: request.requestId });
    throw new RateLimitedError(decision, scope);
}

function sourceKey(request: HttpRequestContext, ctx: RouteContext): string {
    return `addr:${remoteAddress(request, ctx.deps.rateLimit?.trustProxy ?? false)}`;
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

    // 3. Attachments: allow-listed types and bounded sizes; they ride with a structured payload only
    const attachments = body.attachments ?? [];
    if (attachments.length > 0) {
        if (attachments.length > ctx.attachments.maxCount) {
            intents.inc({ outcome: 'invalid' });
            throw new HttpError(400, 'INVALID_ATTACHMENT', `At most ${ctx.attachments.maxCount} attachment(s) per intent.`);
        }
        if (typeof body.payload !== 'object' || body.payload === null || Array.isArray(body.payload)) {
            intents.inc({ outcome: 'invalid' });
            throw new HttpError(400, 'INVALID_ATTACHMENT', 'Attachments require a structured (object) payload they can be added to.');
        }
        for (const attachment of attachments) {
            const bytes = base64Bytes(attachment.data);
            if (bytes > ctx.attachments.maxBytes) {
                intents.inc({ outcome: 'invalid' });
                throw new HttpError(400, 'INVALID_ATTACHMENT', `Attachment '${attachment.name}' is ${bytes} bytes; the limit is ${ctx.attachments.maxBytes}.`);
            }
        }
    }

    // 4. Cognitive security: prompt firewall on everything a model could read as text
    //    (payload, attachment descriptions, text attachments). Images are inspected by
    //    the vision-capable agent's own grounding, never fetched or executed here.
    const payloadText = typeof body.payload === 'string' ? body.payload : JSON.stringify(body.payload ?? '');
    const texts: Array<{ what: string; text: string }> = [{ what: 'payload', text: payloadText }];
    for (const attachment of attachments) {
        if (attachment.description) texts.push({ what: `attachment '${attachment.name}' description`, text: attachment.description });
        const text = attachmentText(attachment);
        if (text !== undefined) texts.push({ what: `attachment '${attachment.name}'`, text });
    }
    let detector = 'none';
    for (const { what, text } of texts) {
        const verdict = await deps.promptGuard.inspect(text);
        detector = verdict.detector;
        if (!verdict.safe) {
            intents.inc({ outcome: 'rejected-by-guard' });
            deps.logger.error(`[Gateway] ${what} dropped: ${verdict.category} (${verdict.reason}) by ${verdict.detector}`, { requestId: request.requestId, jkt: caller.jkt });
            throw new HttpError(403, 'PAYLOAD_REJECTED', `${what}: ${verdict.reason}`, { category: verdict.category });
        }
    }

    // 5. Hand over to orchestration
    const result = await deps.dispatcher.dispatch({
        intentId: request.requestId,
        intent: body.intent,
        payload: body.payload,
        attachments: attachments.length > 0 ? attachments : undefined,
        submittedBy: { jkt: caller.jkt === 'anonymous' ? undefined : caller.jkt, subject: body.subject },
        receivedAt: (deps.now?.() ?? new Date()).toISOString()
    });
    if (!result.accepted) {
        intents.inc({ outcome: 'not-accepted' });
        throw new HttpError(409, 'NOT_ACCEPTED', result.reason);
    }
    intents.inc({ outcome: 'accepted' });
    deps.logger.info(
        `[Gateway] Request is authenticated and semantically safe. Routed to the agent fleet${attachments.length > 0 ? ` with ${attachments.length} attachment(s) (${attachments.filter(isImageAttachment).length} image(s))` : ''}.`,
        { requestId: request.requestId, workflowId: result.workflowId }
    );
    return { status: 202, body: { intentId: request.requestId, workflowId: result.workflowId, guard: detector, attachments: attachments.length } };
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
        } catch (error) {
            charge(ctx, sourceKey(request, ctx), 'unauthenticated callers from this address', request);
            deps.logger.warn(`[Gateway] Slack callback rejected: ${errorMessage(error)}`, { requestId: request.requestId });
            throw new HttpError(401, 'SLACK_SIGNATURE_INVALID', errorMessage(error));
        }
        charge(ctx, 'slack', 'the Slack channel', request);
        let interaction: ReturnType<typeof parseSlackInteraction>;
        try {
            interaction = parseSlackInteraction(raw);
        } catch (error) {
            deps.logger.warn(`[Gateway] Slack interaction unreadable: ${errorMessage(error)}`, { requestId: request.requestId });
            throw new HttpError(400, 'INVALID_DECISION', errorMessage(error));
        }
        if (interaction.requestId !== approvalId) throw new HttpError(400, 'APPROVAL_MISMATCH');
        decision = {
            requestId: approvalId,
            approved: interaction.approved,
            approver: `slack:${interaction.approver}`,
            decidedAt: now,
            comment: interaction.comment,
            evidence: { type: 'slack-signature', verified: true }
        };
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
    const unauthenticated = () => charge(ctx, sourceKey(request, ctx), 'unauthenticated callers from this address', request);
    if (!proof) {
        unauthenticated();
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
        unauthenticated();
        // Only SignatureInvalidError messages are safe to echo; anything else is an internal detail.
        const detail = error instanceof SignatureInvalidError ? error.message : 'DPoP proof could not be verified';
        ctx.deps.logger.warn(`[Gateway] DPoP rejected: ${detail}`, { requestId: request.requestId });
        throw new HttpError(401, 'DPOP_INVALID', detail);
    }
    if (ctx.allowedJkts.size > 0 && !ctx.allowedJkts.has(jkt)) {
        unauthenticated();
        ctx.deps.logger.warn('[Gateway] Key not in the allow-list', { requestId: request.requestId, jkt });
        throw new HttpError(403, 'KEY_NOT_AUTHORIZED', 'The proof key is not registered with this gateway.');
    }
    charge(ctx, `jkt:${jkt}`, `key ${jkt.slice(0, 8)}…`, request);
    return { jkt };
}

export { listen } from '@redbank/shared-core';
