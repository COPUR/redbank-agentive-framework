import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { closeServer, createActivityServer, createRuntime, listen, mockConfig, ScriptedLlmProvider, ServiceAuth, type ScriptedRule } from '@redbank/shared-core';
import { createActivities, selectJamaApi } from './activities';
import { IngestionAgent } from './agent';
import { mockRules } from './fixtures';
import { JamaConnector } from './jama_connector';
import { flattenDescription, registerJiraWebhook, toJiraWebhook, verifyJiraSignature } from './webhook';

const SECRET = 'jira-webhook-secret-0123456789';

const issueEvent = {
    webhookEvent: 'jira:issue_created',
    issue_event_type_name: 'issue_created',
    issue: {
        key: 'COR-401',
        fields: {
            summary: 'Expose account balances to the mobile channel',
            description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Customers can see their balance. ' }, { type: 'text', text: 'Contact: ali@redbank.local' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'Must follow FAPI 2.0.' }] }] },
            reporter: { displayName: 'Product Owner', emailAddress: 'po@redbank.local' },
            issuetype: { name: 'PRD' }
        }
    }
};

function sign(body: string, secret = SECRET): string {
    return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

const rules: ScriptedRule[] = [{ ...mockRules[0], name: 'domain-inference-webhook', when: 'COR-401', failFirst: undefined }];

async function worker(mode: 'mock' | 'live', secret?: string) {
    const provider = new ScriptedLlmProvider(rules);
    const config = mockConfig({ agentId: 'agent1-ingestion', mode });
    config.services = { ...config.services, internalToken: 'test-internal-token-0123456789' };
    const runtime = createRuntime(config, { provider });
    const agent = new IngestionAgent({ cognitive: runtime.cognitive, jama: new JamaConnector(selectJamaApi(runtime), runtime.logger), events: runtime.events, logger: runtime.logger });
    const server = createActivityServer({
        activities: createActivities(runtime),
        logger: runtime.logger,
        auth: new ServiceAuth({ token: runtime.serviceToken }),
        agentId: 'agent1-ingestion',
        routes: (router) => registerJiraWebhook(router, { agent, logger: runtime.logger, mode, secret })
    });
    const port = await listen(server, 0);
    return {
        post: (body: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}/v1/webhooks/jira`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }),
        stop: async () => {
            await closeServer(server);
            await runtime.close();
        }
    };
}

describe('Jira webhook', () => {
    it('verifies the X-Hub-Signature with a constant-time comparison', () => {
        const body = JSON.stringify(issueEvent);
        assert.equal(verifyJiraSignature(SECRET, body, sign(body)), true);
        assert.equal(verifyJiraSignature(SECRET, body, sign(body, 'other-secret')), false);
        assert.equal(verifyJiraSignature(SECRET, body, undefined), false);
        assert.equal(verifyJiraSignature(SECRET, body, 'md5=abc'), false);
        assert.equal(verifyJiraSignature(SECRET, body + ' ', sign(body)), false);
    });

    it('flattens Atlassian Document Format descriptions and maps the issue to the ingestion contract', () => {
        assert.equal(flattenDescription(issueEvent.issue.fields.description), 'Customers can see their balance. Contact: ali@redbank.local\nMust follow FAPI 2.0.');
        assert.equal(flattenDescription('plain text'), 'plain text');
        assert.equal(flattenDescription(null), '');
        const webhook = toJiraWebhook(issueEvent)!;
        assert.equal(webhook.ticketId, 'COR-401');
        assert.equal(webhook.reporter, 'Product Owner');
        assert.equal(toJiraWebhook({ webhookEvent: 'comment_created', comment: {} }), undefined);
        assert.equal(toJiraWebhook('garbage'), undefined);
    });

    it('accepts signed issue events, ignores others and rejects bad signatures', async () => {
        const w = await worker('live', SECRET);
        try {
            const body = JSON.stringify(issueEvent);
            const ok = await w.post(body, { 'x-hub-signature': sign(body) });
            assert.equal(ok.status, 202);
            const accepted = (await ok.json()) as { ticketId: string; rtm: { jamaRequirementId: string }; piiRedacted: boolean };
            assert.equal(accepted.ticketId, 'COR-401');
            assert.match(accepted.rtm.jamaRequirementId, /^REQ-/);
            assert.equal(accepted.piiRedacted, true, 'the e-mail in the description was masked before inference');

            const bad = await w.post(body, { 'x-hub-signature': sign(body, 'wrong') });
            assert.equal(bad.status, 401);
            const unsigned = await w.post(body);
            assert.equal(unsigned.status, 401);

            const comment = JSON.stringify({ webhookEvent: 'comment_created', comment: { body: 'hi' } });
            const ignored = await w.post(comment, { 'x-hub-signature': sign(comment) });
            assert.equal(ignored.status, 200);
            assert.deepEqual(await ignored.json(), { ignored: true, event: 'comment_created' });

            const malformed = await w.post('{not json', { 'x-hub-signature': sign('{not json') });
            assert.equal(malformed.status, 400);
        } finally {
            await w.stop();
        }
    });

    it('refuses to run unsigned in live mode and tolerates it in mock mode', async () => {
        const live = await worker('live');
        try {
            const response = await live.post(JSON.stringify(issueEvent));
            assert.equal(response.status, 503);
            assert.equal(((await response.json()) as { error: string }).error, 'WEBHOOK_NOT_CONFIGURED');
        } finally {
            await live.stop();
        }
        const mock = await worker('mock');
        try {
            const response = await mock.post(JSON.stringify(issueEvent));
            assert.equal(response.status, 202);
        } finally {
            await mock.stop();
        }
    });
});
