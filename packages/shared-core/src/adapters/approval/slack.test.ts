import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SignatureInvalidError } from '../../errors';
import type { ApprovalRequest } from '../../ports/approval';
import { PendingApprovalRegistry } from './pending_approvals';
import { buildSlackMessage, parseSlackInteraction, signSlackRequest, SlackApprovalGateway, verifySlackSignature } from './slack';

const secret = 'test-signing-secret';
const body = 'payload=%7B%22type%22%3A%22block_actions%22%7D';

describe('Slack signature verification', () => {
    it('accepts a correctly signed, fresh request', () => {
        const timestamp = '1700000000';
        const signature = signSlackRequest(secret, timestamp, body);
        assert.doesNotThrow(() => verifySlackSignature({ signingSecret: secret, timestamp, signature, rawBody: body, nowSeconds: 1700000010 }));
    });

    it('rejects tampered bodies, wrong secrets and stale timestamps', () => {
        const timestamp = '1700000000';
        const signature = signSlackRequest(secret, timestamp, body);
        assert.throws(() => verifySlackSignature({ signingSecret: secret, timestamp, signature, rawBody: body + 'x', nowSeconds: 1700000010 }), SignatureInvalidError);
        assert.throws(() => verifySlackSignature({ signingSecret: 'other', timestamp, signature, rawBody: body, nowSeconds: 1700000010 }), SignatureInvalidError);
        assert.throws(() => verifySlackSignature({ signingSecret: secret, timestamp, signature, rawBody: body, nowSeconds: 1700000000 + 600 }), /replay/);
        assert.throws(() => verifySlackSignature({ signingSecret: secret, timestamp: undefined, signature, rawBody: body }), SignatureInvalidError);
    });
});

describe('Slack interaction parsing', () => {
    it('extracts approve/deny, the request id and the approver from a form-encoded payload', () => {
        const payload = {
            type: 'block_actions',
            user: { id: 'U1', username: 'lead.architect' },
            actions: [{ action_id: 'approve', value: 'req-123' }],
            state: { values: { comment_block: { comment: { value: 'Looks good' } } } }
        };
        const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
        assert.deepEqual(parseSlackInteraction(raw), { requestId: 'req-123', approved: true, approver: 'lead.architect', comment: 'Looks good' });

        const deny = parseSlackInteraction(JSON.stringify({ user: { id: 'U2' }, actions: [{ action_id: 'deny', value: 'req-9' }] }));
        assert.equal(deny.approved, false);
        assert.equal(deny.approver, 'U2');
    });

    it('rejects payloads without a recognised action', () => {
        assert.throws(() => parseSlackInteraction(JSON.stringify({ actions: [{ action_id: 'snooze', value: 'x' }] })), SignatureInvalidError);
        assert.throws(() => parseSlackInteraction('not json'), SignatureInvalidError);
    });
});

describe('SlackApprovalGateway', () => {
    const request: ApprovalRequest = {
        requestId: 'req-42',
        agentId: 'agent4-governor',
        context: 'Custom sovereign ledger build',
        riskLevel: 'HIGH',
        requestedAt: '2026-09-28T10:00:00.000Z',
        metadata: { buildScore: 2.75 }
    };

    it('posts a Block Kit message whose buttons carry the request id, then waits for the registry', async () => {
        const posted: Array<{ url: string; body: string }> = [];
        const registry = new PendingApprovalRegistry();
        const gateway = new SlackApprovalGateway({
            webhookUrl: 'https://hooks.slack.example/T/B/X',
            registry,
            decisionTimeoutMs: 5_000,
            fetchImpl: async (url, init) => {
                posted.push({ url, body: String(init.body) });
                return new Response('ok', { status: 200 });
            }
        });

        const pending = gateway.request(request);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(posted.length, 1);
        const message = JSON.parse(posted[0].body) as { blocks: Array<{ type: string; elements?: Array<{ action_id: string; value: string }> }> };
        const actions = message.blocks.find((block) => block.type === 'actions');
        assert.deepEqual(actions?.elements?.map((element) => [element.action_id, element.value]), [['approve', 'req-42'], ['deny', 'req-42']]);
        assert.ok(registry.get('req-42'));

        registry.resolve({ requestId: 'req-42', approved: true, approver: 'lead.architect', decidedAt: 'now', evidence: { type: 'slack-signature', verified: true } });
        const decision = await pending;
        assert.equal(decision.approved, true);
        assert.equal(decision.evidence.verified, true);
    });

    it('fails fast when the webhook is rejected', async () => {
        const gateway = new SlackApprovalGateway({
            webhookUrl: 'https://hooks.slack.example/T/B/X',
            registry: new PendingApprovalRegistry(),
            decisionTimeoutMs: 1_000,
            fetchImpl: async () => new Response('no', { status: 403 })
        });
        await assert.rejects(gateway.request(request), /HTTP 403/);
    });

    it('builds a message that names the agent, risk and context', () => {
        const message = buildSlackMessage(request, '#architecture-cab') as { text: string; blocks: Array<{ text?: { text: string } }> };
        assert.match(message.text, /HIGH/);
        assert.ok(message.blocks.some((block) => block.text?.text.includes('agent4-governor')));
        assert.ok(message.blocks.some((block) => block.text?.text.includes('buildScore')));
    });
});
