import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { loadConfig, mockConfig } from './config';
import { createRuntime } from './runtime';

describe('createRuntime', () => {
    it('wires in-process adapters in mock mode and runs an agent-style request end to end', async () => {
        const runtime = createRuntime(mockConfig({ agentId: 'agent-test' }), {
            mockRules: [{ name: 'domain', when: 'JIRA', respond: { inferredDomain: 'Consumer Account Service', confidence: 0.98 } }]
        });

        assert.deepEqual(runtime.describe(), {
            mode: 'mock',
            llm: 'scripted-llm',
            escalation: 'none',
            embeddings: 'hashing-embeddings',
            cacheStore: 'in-memory-cache',
            language: 'in-memory-language',
            regulatory: 'in-memory-corpus',
            vocabularyIndex: 'in-memory-vocabulary-index',
            events: 'in-memory-bus',
            approvals: 'auto-approve (mock)',
            notifier: 'log-notifier'
        });
        assert.equal(runtime.serviceToken, 'redbank-dev-internal-token', 'mock mode uses the development service token');

        const result = await runtime.cognitive.askLlm('JIRA-COR-401: expose API securely', {
            schema: z.object({ inferredDomain: z.string(), confidence: z.number() }),
            schemaName: 'DomainInference'
        });
        assert.equal(result.data.inferredDomain, 'Consumer Account Service');

        const decision = await runtime.hitl.requestHumanApproval('x', 'HIGH');
        assert.equal(decision.approved, true);
        assert.equal(decision.evidence.type, 'mock');
        await runtime.close();
    });

    it('never auto-approves in live mode: without Slack it waits for a callback', async () => {
        assert.throws(() => createRuntime(loadConfig({ REDBANK_MODE: 'live', LOG_LEVEL: 'silent' })), /INTERNAL_SERVICE_TOKEN is required in live mode/);
        const config = loadConfig({ REDBANK_MODE: 'live', LOG_LEVEL: 'silent', HITL_DECISION_TIMEOUT_MS: '20', INTERNAL_SERVICE_TOKEN: 'live-service-token-0123456789' }, { defaultAgentId: 'live-agent' });
        const runtime = createRuntime(config);
        const described = runtime.describe();
        assert.equal(described.llm, 'openai-compatible/vllm');
        assert.equal(described.approvals, 'registry-callback');
        assert.equal(described.notifier, 'log-notifier');
        assert.equal(runtime.serviceToken, 'live-service-token-0123456789');
        await assert.rejects(runtime.hitl.requestHumanApproval('deploy', 'HIGH'), /not decided within/);
        await runtime.close();
    });

    it('selects Slack and pgvector adapters when configured', () => {
        const config = loadConfig({
            REDBANK_MODE: 'live',
            LOG_LEVEL: 'silent',
            SLACK_WEBHOOK_URL: 'https://hooks.slack.example/x',
            DATABASE_URL: 'postgres://x',
            INTERNAL_SERVICE_TOKEN: 'live-service-token-0123456789'
        });
        const runtime = createRuntime(config, { sqlExecutor: async () => ({ rows: [] }) });
        assert.equal(runtime.describe().approvals, 'slack');
        assert.equal(runtime.describe().notifier, 'slack-notifier');
        assert.equal(runtime.describe().cacheStore, 'pgvector-cache');
        assert.equal(runtime.describe().language, 'sql-language');
        assert.equal(runtime.describe().vocabularyIndex, 'pgvector-vocabulary-index');
        assert.equal(runtime.describe().regulatory, 'pgvector-corpus');
        assert.equal(runtime.describe().escalation, 'none');
    });

    it('puts the cloud escalation tier behind the local provider and a redactor in live mode', () => {
        const config = loadConfig({
            REDBANK_MODE: 'live',
            LOG_LEVEL: 'silent',
            INTERNAL_SERVICE_TOKEN: 'live-service-token-0123456789',
            CLOUD_LLM_ALLOWED: 'true',
            CLOUD_LLM_BASE_URL: 'https://api.example.com/v1',
            CLOUD_LLM_MODEL: 'frontier-1'
        });
        assert.throws(() => createRuntime(config), /needs a redactor/);
        const runtime = createRuntime(config, { redactor: (text) => text });
        assert.equal(runtime.describe().llm, 'tiered(openai-compatible/vllm → openai-compatible/generic)');
        assert.equal(runtime.describe().escalation, 'cloud (frontier-1)');
        assert.equal(runtime.provider.supportsTier?.('cloud'), true);
        assert.equal(runtime.provider.supportsTier?.('llm'), true);
    });
});
