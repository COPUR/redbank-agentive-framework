import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRuntime, loadConfig, silentLogger } from '@redbank/shared-core';
import { selectJamaApi } from './activities';
import { JamaConnector } from './jama_connector';
import { JamaRestApi } from './jama_rest_api';

describe('JamaRestApi', () => {
    it('creates requirement items through /rest/v1/items and returns the Jama id', async () => {
        const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
        const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
            calls.push({ url: String(input), headers: (init?.headers as Record<string, string>) ?? {}, body: JSON.parse(String(init?.body)) });
            return new Response(JSON.stringify({ meta: { status: 'Created', id: 8123, location: 'https://jama/rest/v1/items/8123' } }), { status: 201, headers: { 'content-type': 'application/json' } });
        };
        const api = new JamaRestApi({ baseUrl: 'https://jama.redbank.local/rest/v1/', token: 'pat-token', projectId: 42, itemTypeId: 7, externalIdField: 'jiraKey', fetchImpl });
        const connector = new JamaConnector(api, silentLogger);
        const rtm = await connector.syncJiraToJama('JIRA-1', 'Expose balances', { inferredDomain: 'Accounts', bianServiceDomain: 'Current Account', confidence: 0.9, pciDssRequirements: ['1.2'] });
        assert.equal(rtm.jamaRequirementId, '8123');
        assert.equal(rtm.status, 'VERIFIED');
        assert.equal(calls[0].url, 'https://jama.redbank.local/rest/v1/items');
        assert.equal(calls[0].headers.authorization, 'Bearer pat-token');
        assert.deepEqual(calls[0].body, { project: 42, itemType: 7, fields: { name: 'JIRA-1: Expose balances', description: 'Domain: Accounts (BIAN Current Account).', jiraKey: 'JIRA-1' } });

        const basic = new JamaRestApi({ baseUrl: 'https://jama', token: 'svc:pw', projectId: 1, itemTypeId: 1, fetchImpl });
        await basic.createRequirement({ externalId: 'X', name: 'n', description: 'd' });
        assert.equal(calls[1].headers.authorization, `Basic ${Buffer.from('svc:pw').toString('base64')}`);
    });

    it('is selected in live mode only when configured', () => {
        const live = createRuntime(loadConfig({ REDBANK_MODE: 'live', LOG_LEVEL: 'silent', INTERNAL_SERVICE_TOKEN: 'live-service-token-0123456789', JAMA_BASE_URL: 'https://jama', JAMA_API_TOKEN: 't', JAMA_PROJECT_ID: '1', JAMA_ITEM_TYPE_ID: '2' }));
        assert.equal(selectJamaApi(live).name, 'jama-rest');
        const bare = createRuntime(loadConfig({ REDBANK_MODE: 'live', LOG_LEVEL: 'silent', INTERNAL_SERVICE_TOKEN: 'live-service-token-0123456789' }));
        assert.equal(selectJamaApi(bare).name, 'simulated-jama');
        assert.throws(() => loadConfig({ JAMA_BASE_URL: 'https://jama' }), /Jama needs/);
    });
});
