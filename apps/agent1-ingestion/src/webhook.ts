import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { HttpRequestContext, JsonRouter, Logger, RuntimeMode } from '@redbank/shared-core';
import { header, HttpError, metrics } from '@redbank/shared-core';
import type { IngestionAgent } from './agent';
import { JiraWebhookSchema, type JiraWebhook } from './schemas';

const received = metrics.counter('jira_webhooks_total', 'Jira webhooks received by Agent 1', ['outcome']);

/**
 * Jira Cloud webhook ingress for Agent 1 (`POST /v1/webhooks/jira` on the worker).
 *
 * Jira signs webhooks configured with a secret: `X-Hub-Signature: sha256=<HMAC-SHA256 of the raw body>`.
 * Live mode refuses to receive unsigned webhooks (503 until `JIRA_WEBHOOK_SECRET` is set); mock
 * mode accepts unsigned payloads so the route can be tried locally. Events that carry no issue
 * (comments, sprints) are acknowledged and ignored; issue events run the ingestion synchronously
 * and answer 202 with the traceability row.
 */
export interface JiraWebhookRouteOptions {
    agent: IngestionAgent;
    logger: Logger;
    mode: RuntimeMode;
    secret?: string;
    /** Jira events that trigger an ingestion (default: issue created/updated). */
    events?: string[];
}

const JiraIssueEventSchema = z.object({
    webhookEvent: z.string().optional(),
    issue_event_type_name: z.string().optional(),
    issue: z
        .object({
            key: z.string().min(1),
            fields: z
                .object({
                    summary: z.string().optional(),
                    description: z.unknown().optional(),
                    reporter: z.object({ displayName: z.string().optional(), emailAddress: z.string().optional() }).nullish(),
                    issuetype: z.object({ name: z.string().optional() }).nullish()
                })
                .passthrough()
        })
        .optional()
});

export function verifyJiraSignature(secret: string, rawBody: string, signatureHeader: string | undefined): boolean {
    if (!signatureHeader) return false;
    const match = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
    if (!match) return false;
    const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest();
    const given = Buffer.from(match[1], 'hex');
    return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Jira Cloud describes issues in the Atlassian Document Format; older instances send plain text. */
export function flattenDescription(description: unknown): string {
    if (typeof description === 'string') return description;
    if (!description || typeof description !== 'object') return '';
    const parts: string[] = [];
    const walk = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;
        const record = node as { type?: string; text?: string; content?: unknown[] };
        if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text);
        if (Array.isArray(record.content)) {
            for (const child of record.content) walk(child);
            if (record.type === 'paragraph' || record.type === 'heading' || record.type === 'listItem') parts.push('\n');
        }
    };
    walk(description);
    return parts.join('').replace(/\n{3,}/g, '\n\n').trim();
}

/** Maps a Jira issue event to Agent 1's webhook contract; `undefined` when the event carries no issue. */
export function toJiraWebhook(payload: unknown): JiraWebhook | undefined {
    const parsed = JiraIssueEventSchema.safeParse(payload);
    if (!parsed.success || !parsed.data.issue) return undefined;
    const { issue } = parsed.data;
    return JiraWebhookSchema.parse({
        ticketId: issue.key,
        summary: issue.fields.summary ?? issue.key,
        description: flattenDescription(issue.fields.description),
        reporter: issue.fields.reporter?.displayName ?? issue.fields.reporter?.emailAddress
    });
}

export function registerJiraWebhook(router: JsonRouter, options: JiraWebhookRouteOptions): void {
    const accepted = new Set(options.events ?? ['jira:issue_created', 'jira:issue_updated']);
    router.post('/v1/webhooks/jira', async (ctx: HttpRequestContext) => {
        const raw = await ctx.readBody();
        if (options.secret) {
            if (!verifyJiraSignature(options.secret, raw, header(ctx.headers, 'x-hub-signature'))) {
                received.inc({ outcome: 'unauthenticated' });
                options.logger.warn('[Webhook] Jira signature missing or invalid', { requestId: ctx.requestId });
                throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', 'X-Hub-Signature does not match JIRA_WEBHOOK_SECRET');
            }
        } else if (options.mode === 'live') {
            received.inc({ outcome: 'not-configured' });
            throw new HttpError(503, 'WEBHOOK_NOT_CONFIGURED', 'Set JIRA_WEBHOOK_SECRET to receive Jira webhooks in live mode');
        }

        let payload: unknown;
        try {
            payload = JSON.parse(raw);
        } catch {
            received.inc({ outcome: 'malformed' });
            throw new HttpError(400, 'MALFORMED_JSON');
        }
        const event = (payload as { webhookEvent?: string } | null)?.webhookEvent ?? 'unknown';
        const webhook = toJiraWebhook(payload);
        if (!webhook || !accepted.has(event)) {
            received.inc({ outcome: 'ignored' });
            return { status: 200, body: { ignored: true, event } };
        }

        const result = await options.agent.run(webhook);
        received.inc({ outcome: 'ingested' });
        options.logger.info(`[Webhook] Jira ${event} for ${webhook.ticketId} ingested → RTM ${result.rtm.jamaRequirementId}`, { requestId: ctx.requestId });
        return { status: 202, body: { ticketId: result.ticketId, event, rtm: result.rtm, inference: result.inference, piiRedacted: result.piiRedacted } };
    });
}
