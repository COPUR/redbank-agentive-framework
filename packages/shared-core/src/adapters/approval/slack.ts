import { createHmac, timingSafeEqual } from 'node:crypto';
import { SignatureInvalidError } from '../../errors';
import type { Logger } from '../../logger';
import type { ApprovalDecision, ApprovalGateway, ApprovalRequest } from '../../ports/approval';
import type { FetchLike } from '../llm/openai_compatible';
import type { PendingApprovalRegistry } from './pending_approvals';

/**
 * Verifies a Slack request signature (https://api.slack.com/authentication/verifying-requests-from-slack).
 *
 *   signature = "v0=" + HMAC_SHA256(signingSecret, "v0:" + timestamp + ":" + rawBody)
 *
 * Throws `SignatureInvalidError` on any mismatch or on stale timestamps (replay protection).
 */
export function verifySlackSignature(input: {
    signingSecret: string;
    timestamp: string | undefined;
    signature: string | undefined;
    rawBody: string;
    nowSeconds?: number;
    toleranceSeconds?: number;
}): void {
    const { signingSecret, timestamp, signature, rawBody } = input;
    if (!timestamp || !signature) throw new SignatureInvalidError('Missing X-Slack-Request-Timestamp or X-Slack-Signature');
    if (!/^\d+$/.test(timestamp)) throw new SignatureInvalidError('Malformed Slack timestamp');

    const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
    const tolerance = input.toleranceSeconds ?? 300;
    if (Math.abs(now - Number(timestamp)) > tolerance) {
        throw new SignatureInvalidError('Slack request timestamp outside the accepted window (possible replay)');
    }

    const expected = `v0=${createHmac('sha256', signingSecret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
    const expectedBuffer = Buffer.from(expected, 'utf8');
    const actualBuffer = Buffer.from(signature, 'utf8');
    if (expectedBuffer.length !== actualBuffer.length || !timingSafeEqual(expectedBuffer, actualBuffer)) {
        throw new SignatureInvalidError('Slack signature mismatch');
    }
}

export function signSlackRequest(signingSecret: string, timestamp: string, rawBody: string): string {
    return `v0=${createHmac('sha256', signingSecret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
}

export interface SlackInteraction {
    requestId: string;
    approved: boolean;
    approver: string;
    comment?: string;
}

/**
 * Extracts the approval decision from a Slack interactive payload
 * (`application/x-www-form-urlencoded` body with a `payload` JSON field, or the
 * raw JSON). Buttons are expected to carry `action_id` `approve` / `deny` and
 * the approval request id as `value`.
 */
export function parseSlackInteraction(rawBody: string): SlackInteraction {
    let json: string = rawBody;
    if (!rawBody.trim().startsWith('{')) {
        const params = new URLSearchParams(rawBody);
        json = params.get('payload') ?? '';
    }
    let payload: {
        actions?: Array<{ action_id?: string; value?: string }>;
        user?: { username?: string; id?: string; name?: string };
        state?: { values?: Record<string, Record<string, { value?: string }>> };
    };
    try {
        payload = JSON.parse(json);
    } catch (error) {
        throw new SignatureInvalidError('Slack interaction payload is not valid JSON', error);
    }
    const action = payload.actions?.[0];
    if (!action?.action_id || !action.value) throw new SignatureInvalidError('Slack interaction has no approve/deny action');
    const approved = action.action_id === 'approve';
    if (!approved && action.action_id !== 'deny') {
        throw new SignatureInvalidError(`Unexpected Slack action '${action.action_id}'`);
    }
    const comment = Object.values(payload.state?.values ?? {})
        .flatMap((block) => Object.values(block))
        .map((field) => field.value)
        .find((value) => typeof value === 'string' && value.trim() !== '');
    return {
        requestId: action.value,
        approved,
        approver: payload.user?.username ?? payload.user?.name ?? payload.user?.id ?? 'unknown-slack-user',
        comment
    };
}

export interface SlackApprovalOptions {
    webhookUrl: string;
    registry: PendingApprovalRegistry;
    decisionTimeoutMs: number;
    channelLabel?: string;
    fetchImpl?: FetchLike;
    logger?: Logger;
}

/**
 * `ApprovalGateway` that notifies Slack (incoming webhook, Block Kit message
 * with Approve / Deny buttons) and then waits for the signed interaction to be
 * delivered through the registry by the agent-gateway callback.
 */
export class SlackApprovalGateway implements ApprovalGateway {
    readonly name = 'slack';

    private readonly fetchImpl: FetchLike;

    constructor(private readonly options: SlackApprovalOptions) {
        this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    }

    async request(request: ApprovalRequest): Promise<ApprovalDecision> {
        const message = buildSlackMessage(request, this.options.channelLabel);
        const response = await this.fetchImpl(this.options.webhookUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(message),
            signal: AbortSignal.timeout(15_000)
        });
        if (!response.ok) {
            throw new Error(`Slack webhook answered HTTP ${response.status}`);
        }
        this.options.logger?.info(
            `[HITL INTERCEPT] Approval request ${request.requestId} posted to Slack${this.options.channelLabel ? ` ${this.options.channelLabel}` : ''}; waiting for a signed decision.`
        );
        return this.options.registry.wait(request, this.options.decisionTimeoutMs);
    }
}

/** Escapes Slack mrkdwn control characters so external text cannot inject mentions or break out of code blocks. */
export function escapeMrkdwn(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/`/g, '\u02cb');
}

export function buildSlackMessage(request: ApprovalRequest, channelLabel?: string): Record<string, unknown> {
    const metadata = request.metadata ? '```' + escapeMrkdwn(JSON.stringify(request.metadata, null, 2)).slice(0, 2_000) + '```' : undefined;
    return {
        text: `Human-in-the-loop approval required (${request.riskLevel}) from ${escapeMrkdwn(request.agentId)}`,
        blocks: [
            {
                type: 'header',
                text: { type: 'plain_text', text: `HITL approval required: ${request.riskLevel}` }
            },
            {
                type: 'section',
                text: {
                    type: 'mrkdwn',
                    text: `*Agent:* ${escapeMrkdwn(request.agentId)}\n*Request:* ${request.requestId}\n*Context:* ${escapeMrkdwn(request.context)}` +
                        (channelLabel ? `\n*Channel:* ${channelLabel}` : '')
                }
            },
            ...(metadata ? [{ type: 'section', text: { type: 'mrkdwn', text: metadata } }] : []),
            {
                type: 'actions',
                elements: [
                    { type: 'button', style: 'primary', action_id: 'approve', value: request.requestId, text: { type: 'plain_text', text: 'Approve' } },
                    { type: 'button', style: 'danger', action_id: 'deny', value: request.requestId, text: { type: 'plain_text', text: 'Deny' } }
                ]
            }
        ]
    };
}
