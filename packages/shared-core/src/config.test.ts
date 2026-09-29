import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig, mockConfig } from './config';
import { ConfigError } from './errors';

describe('loadConfig', () => {
    it('applies documented defaults for an empty environment', () => {
        const config = loadConfig({}, { defaultAgentId: 'agent1-ingestion' });
        assert.equal(config.mode, 'mock');
        assert.equal(config.agentId, 'agent1-ingestion');
        assert.equal(config.inference.baseUrl, 'http://vllm.redbank.local:8000/v1');
        assert.equal(config.inference.maxRetries, 3);
        assert.equal(config.inference.structuredOutput, 'json_object');
        assert.equal(config.pricingPer1kUsd.llm, 0.4);
        assert.equal(config.cache.similarityThreshold, 0.95);
        assert.equal(config.gateway.port, 8080);
        assert.equal(config.gateway.publicUrl, 'http://localhost:8080');
        assert.equal(config.gateway.requireDpop, true);
        assert.equal(config.hitl.autoApproveDelayMs, 3000);
        assert.equal(config.agent.mode, 'demo');
        assert.equal(config.agent.port, 8081);
        assert.equal(config.orchestrator.port, 8082);
        assert.deepEqual(config.services, { internalToken: undefined, orchestratorUrl: undefined, agentEndpoints: {}, activityTimeoutMs: 120_000 });
    });

    it('parses the service wiring for serve mode', () => {
        const config = loadConfig({
            AGENT_MODE: 'serve',
            AGENT_PORT: '9001',
            ORCHESTRATOR_PORT: '9002',
            ORCHESTRATOR_URL: 'http://orchestrator:8082/',
            AGENT_ENDPOINTS: 'agent1=http://agent1:8081, agent4=http://agent4:8081/',
            INTERNAL_SERVICE_TOKEN: 'a-token-with-enough-length',
            ACTIVITY_TIMEOUT_MS: '5000'
        });
        assert.equal(config.agent.mode, 'serve');
        assert.equal(config.agent.port, 9001);
        assert.equal(config.orchestrator.port, 9002);
        assert.deepEqual(config.services, {
            internalToken: 'a-token-with-enough-length',
            orchestratorUrl: 'http://orchestrator:8082',
            agentEndpoints: { agent1: 'http://agent1:8081', agent4: 'http://agent4:8081' },
            activityTimeoutMs: 5000
        });
        assert.equal(loadConfig({ GATEWAY_KEEP_ALIVE: 'true' }).agent.mode, 'serve', 'legacy alias');
        assert.throws(() => loadConfig({ INTERNAL_SERVICE_TOKEN: 'short' }), ConfigError);
        assert.throws(() => loadConfig({ AGENT_ENDPOINTS: 'agent1' }), ConfigError);
        assert.throws(() => loadConfig({ AGENT_MODE: 'daemon' }), ConfigError);
    });

    it('coerces numbers and booleans, treats empty strings as unset and strips trailing slashes', () => {
        const config = loadConfig({
            REDBANK_MODE: 'live',
            REDBANK_AGENT_ID: 'custom-agent',
            VLLM_BASE_URL: 'https://inference.redbank.local/v1/',
            VLLM_TIMEOUT_MS: '1500',
            LLM_MAX_RETRIES: '',
            GATEWAY_REQUIRE_DPOP: 'false',
            GATEWAY_PORT: '0',
            GATEWAY_PUBLIC_URL: 'https://gateway.redbank.local/',
            PRICE_PER_1K_LLM: '0.25',
            SLACK_WEBHOOK_URL: ''
        });
        assert.equal(config.mode, 'live');
        assert.equal(config.agentId, 'custom-agent');
        assert.equal(config.inference.baseUrl, 'https://inference.redbank.local/v1');
        assert.equal(config.inference.timeoutMs, 1500);
        assert.equal(config.inference.maxRetries, 3);
        assert.equal(config.gateway.requireDpop, true, 'live mode ignores GATEWAY_REQUIRE_DPOP=false');
        assert.equal(config.gateway.port, 0);
        assert.equal(config.gateway.publicUrl, 'https://gateway.redbank.local');
        assert.equal(config.pricingPer1kUsd.llm, 0.25);
        assert.equal(config.hitl.slackWebhookUrl, undefined);
    });

    it('forces DPoP in live mode, parses the key allow-list and bounds the decision timeout', () => {
        const live = loadConfig({ REDBANK_MODE: 'live', GATEWAY_REQUIRE_DPOP: 'false', GATEWAY_ALLOWED_JKTS: ' abc , def,, ' });
        assert.equal(live.gateway.requireDpop, true);
        assert.deepEqual(live.gateway.allowedJkts, ['abc', 'def']);
        assert.equal(loadConfig({ GATEWAY_REQUIRE_DPOP: 'false' }).gateway.requireDpop, false, 'mock mode may relax it');
        assert.throws(() => loadConfig({ HITL_DECISION_TIMEOUT_MS: '9999999999' }), ConfigError);
        assert.equal(loadConfig({}).cache.ttlMs, 7 * 24 * 60 * 60 * 1000);
    });

    it('lists every invalid variable in one ConfigError', () => {
        assert.throws(
            () => loadConfig({ REDBANK_MODE: 'staging', VLLM_TIMEOUT_MS: 'soon', SEMANTIC_CACHE_THRESHOLD: '2' }),
            (error: unknown) => {
                assert.ok(error instanceof ConfigError);
                assert.match(error.message, /REDBANK_MODE/);
                assert.match(error.message, /VLLM_TIMEOUT_MS/);
                assert.match(error.message, /SEMANTIC_CACHE_THRESHOLD/);
                return true;
            }
        );
    });

    it('enables the cloud escalation tier only with an endpoint and a model, and prices it separately', () => {
        assert.equal(loadConfig({}).inference.cloud, undefined);
        assert.throws(() => loadConfig({ CLOUD_LLM_ALLOWED: 'true' }), /CLOUD_LLM_ALLOWED=true needs CLOUD_LLM_BASE_URL and CLOUD_LLM_MODEL/);
        assert.equal(loadConfig({ CLOUD_LLM_BASE_URL: 'https://api.example.com/v1', CLOUD_LLM_MODEL: 'frontier-1' }).inference.cloud, undefined, 'never on without the explicit switch');
        const config = loadConfig({ CLOUD_LLM_ALLOWED: 'true', CLOUD_LLM_BASE_URL: 'https://api.example.com/v1/', CLOUD_LLM_MODEL: 'frontier-1', CLOUD_LLM_API_KEY: 'sk-test', PRICE_PER_1K_CLOUD: '6' });
        assert.deepEqual(config.inference.cloud, { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', model: 'frontier-1' });
        assert.equal(config.pricingPer1kUsd.cloud, 6);
        assert.equal(loadConfig({}).pricingPer1kUsd.cloud, 3);
    });

    it('provides a silent mock configuration for tests', () => {
        const config = mockConfig({ agentId: 'x' });
        assert.equal(config.mode, 'mock');
        assert.equal(config.logLevel, 'silent');
        assert.equal(config.hitl.autoApproveDelayMs, 0);
        assert.equal(config.agentId, 'x');
    });
});
