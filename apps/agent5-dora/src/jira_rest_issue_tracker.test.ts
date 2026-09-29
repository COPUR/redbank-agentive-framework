import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRuntime, loadConfig } from '@redbank/shared-core';
import { selectIssueTracker } from './activities';
import { JiraRestIssueTracker } from './jira_rest_issue_tracker';

describe('JiraRestIssueTracker', () => {
    it('creates an epic through /rest/api/3/issue with ADF description and normalised labels', async () => {
        const calls: Array<{ url: string; headers: Record<string, string>; body: { fields: Record<string, unknown> } }> = [];
        const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
            calls.push({ url: String(input), headers: (init?.headers as Record<string, string>) ?? {}, body: JSON.parse(String(init?.body)) });
            return new Response(JSON.stringify({ id: '10001', key: 'TECH-DEBT-77', self: 'https://jira/rest/api/3/issue/10001' }), { status: 201, headers: { 'content-type': 'application/json' } });
        };
        const tracker = new JiraRestIssueTracker({ baseUrl: 'https://redbank.atlassian.net/', token: 'bot@redbank.ae:api-token', fetchImpl });
        const epic = await tracker.createEpic({ project: 'TECH-DEBT', summary: 'Refactor Cards_Domain_Oracle_DB', description: 'Strangler Fig decoupling.', labels: ['TECH-DEBT-REFACTOR', 'radar hold'] });
        assert.deepEqual(epic, { key: 'TECH-DEBT-77', url: 'https://redbank.atlassian.net/browse/TECH-DEBT-77' });
        assert.equal(calls[0].url, 'https://redbank.atlassian.net/rest/api/3/issue');
        assert.equal(calls[0].headers.authorization, `Basic ${Buffer.from('bot@redbank.ae:api-token').toString('base64')}`);
        assert.deepEqual(calls[0].body.fields.project, { key: 'TECH-DEBT' });
        assert.deepEqual(calls[0].body.fields.issuetype, { name: 'Epic' });
        assert.deepEqual(calls[0].body.fields.labels, ['TECH-DEBT-REFACTOR', 'radar-hold']);
        assert.equal((calls[0].body.fields.description as { type: string }).type, 'doc');
    });

    it('is selected in live mode only when configured', () => {
        const live = createRuntime(loadConfig({ REDBANK_MODE: 'live', LOG_LEVEL: 'silent', INTERNAL_SERVICE_TOKEN: 'live-service-token-0123456789', JIRA_BASE_URL: 'https://jira', JIRA_API_TOKEN: 't' }));
        assert.equal(selectIssueTracker(live).name, 'jira-rest');
        const mock = createRuntime(loadConfig({ LOG_LEVEL: 'silent', JIRA_BASE_URL: 'https://jira', JIRA_API_TOKEN: 't' }));
        assert.equal(selectIssueTracker(mock).name, 'simulated-jira', 'mock mode never calls Jira');
    });
});
