import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { InMemoryCacheStore } from '../adapters/cache/in_memory_cache_store';
import { HashingEmbeddingProvider } from '../adapters/embeddings/hashing_embeddings';
import { ScriptedLlmProvider, type ScriptedRule } from '../adapters/llm/scripted_llm';
import { LlmOutputInvalidError, LlmTransportError } from '../errors';
import { silentLogger } from '../logger';
import { messageText, type CompletionRequest, type LlmProvider } from '../ports/llm';
import { CognitiveClient } from './cognitive_client';
import { CostLedger } from './cost_ledger';
import { SemanticCache } from './semantic_cache';

const VerdictSchema = z.object({
    isValid: z.boolean(),
    flaggedViolations: z.array(z.string())
});

function harness(rules: ScriptedRule[], options: { withCache?: boolean; maxRetries?: number; escalateTo?: 'cloud'; provider?: LlmProvider } = {}) {
    const provider = options.provider ?? new ScriptedLlmProvider(rules);
    const costs = new CostLedger({ guard: 0.05, slm: 0.05, llm: 0.4, vision: 0.4, cloud: 3 });
    const cache = options.withCache === false
        ? undefined
        : new SemanticCache(new InMemoryCacheStore(), new HashingEmbeddingProvider(64), { similarityThreshold: 0.95 });
    const client = new CognitiveClient({
        agentId: 'test-agent',
        provider,
        costs,
        cache,
        logger: silentLogger,
        defaultMaxRetries: options.maxRetries ?? 3,
        defaultEscalateTo: options.escalateTo,
        sleep: async () => undefined
    });
    return { provider: provider as ScriptedLlmProvider, costs, cache, client };
}

describe('CognitiveClient', () => {
    it('returns Zod-validated data on the first attempt and prices the call', async () => {
        const { client, costs, provider } = harness([
            { name: 'verdict', when: 'CDE', respond: { isValid: false, flaggedViolations: ['CDE_DIRECT_ACCESS_DETECTED'] } }
        ]);

        const result = await client.askLlm('LLD payload: CDE direct access', { schema: VerdictSchema, schemaName: 'ComplianceVerdict' });

        assert.equal(result.attempts, 1);
        assert.equal(result.cached, false);
        assert.deepEqual(result.data, { isValid: false, flaggedViolations: ['CDE_DIRECT_ACCESS_DETECTED'] });
        assert.ok(result.costUsd > 0);
        assert.equal(costs.totals().calls, 1);
        // The contract travels in the system prompt as JSON Schema.
        const system = provider.calls[0].messages[0];
        assert.equal(system.role, 'system');
        assert.match(messageText(system), /"flaggedViolations"/);
        assert.match(messageText(system), /"required"/);
        assert.deepEqual(provider.calls[0].responseFormat, { type: 'json_object' });
    });

    it('self-heals malformed JSON by feeding the parser error back into the conversation', async () => {
        const { client, provider, costs } = harness([
            {
                name: 'verdict',
                when: 'CDE',
                respond: { isValid: true, flaggedViolations: [] },
                failFirst: { attempts: 1, mode: 'malformed_json' }
            }
        ]);

        const result = await client.askLlm('LLD payload: CDE access with FAPI2', { schema: VerdictSchema, schemaName: 'ComplianceVerdict' });

        assert.equal(result.attempts, 2);
        assert.equal(provider.calls.length, 2);
        const secondAttempt: CompletionRequest = provider.calls[1];
        assert.equal(secondAttempt.metadata.attempt, 2);
        // The rejected output and the reason for rejection are appended, not silently retried.
        const assistantEcho = secondAttempt.messages.find((m) => m.role === 'assistant');
        assert.ok(assistantEcho && messageText(assistantEcho).includes('unterminated string'));
        const correction = secondAttempt.messages[secondAttempt.messages.length - 1];
        assert.equal(correction.role, 'user');
        assert.match(messageText(correction), /rejected by the validator/);
        assert.match(messageText(correction), /Not valid JSON/);
        // Both attempts cost money and both are attributed.
        assert.equal(costs.totals().calls, 2);
    });

    it('self-heals schema violations with the exact Zod issues', async () => {
        const { client, provider } = harness([
            {
                name: 'verdict',
                when: 'CDE',
                respond: { isValid: false, flaggedViolations: ['X'] },
                failFirst: { attempts: 1, mode: 'schema_violation', payload: { isValid: 'nope' } }
            }
        ]);

        const result = await client.askLlm('CDE check', { schema: VerdictSchema, schemaName: 'ComplianceVerdict' });

        assert.equal(result.attempts, 2);
        const correction = provider.calls[1].messages.at(-1)!;
        assert.match(messageText(correction), /isValid: Expected boolean, received string/);
        assert.match(messageText(correction), /flaggedViolations: Required/);
    });

    it('gives up with LlmOutputInvalidError after maxRetries and reports the last issues', async () => {
        const { client, provider } = harness(
            [{ name: 'always-bad', when: 'CDE', respond: { isValid: true }, failFirst: { attempts: 99, mode: 'schema_violation', payload: { wrong: 1 } } }],
            { maxRetries: 2 }
        );

        await assert.rejects(
            client.askLlm('CDE', { schema: VerdictSchema, schemaName: 'ComplianceVerdict' }),
            (error: unknown) => {
                assert.ok(error instanceof LlmOutputInvalidError);
                assert.equal(error.attempts, 2);
                assert.equal(error.code, 'LLM_OUTPUT_INVALID');
                assert.ok(error.issues.some((issue) => issue.path === 'isValid'));
                return true;
            }
        );
        assert.equal(provider.calls.length, 2);
    });

    it('serves the second identical intent from the semantic cache without touching the model', async () => {
        const { client, provider, costs } = harness([
            { name: 'verdict', when: 'CDE', respond: { isValid: true, flaggedViolations: [] } }
        ]);

        const first = await client.askLlm('Evaluate CDE access path', { schema: VerdictSchema, schemaName: 'ComplianceVerdict' });
        const second = await client.askLlm('Evaluate  CDE access   path', { schema: VerdictSchema, schemaName: 'ComplianceVerdict' });

        assert.equal(first.cached, false);
        assert.equal(second.cached, true);
        assert.equal(second.attempts, 0);
        assert.equal(second.similarity, 1);
        assert.equal(provider.calls.length, 1);
        assert.equal(costs.totals().cacheHits, 1);
        assert.ok(costs.totals().savedUsd > 0);
    });

    it('never serves a cached answer across schema namespaces', async () => {
        const OtherSchema = z.object({ isValid: z.boolean(), flaggedViolations: z.array(z.string()), severity: z.string() });
        const { client, provider } = harness([
            { name: 'verdict', when: 'CDE', respond: { isValid: true, flaggedViolations: [], severity: 'NONE' } }
        ]);

        await client.askLlm('Evaluate CDE access path', { schema: VerdictSchema, schemaName: 'ComplianceVerdict' });
        await client.askLlm('Evaluate CDE access path', { schema: OtherSchema, schemaName: 'ComplianceVerdictV2' });

        assert.equal(provider.calls.length, 2, 'a different schema name must be a cache miss');
    });

    it('evicts a stale semantic hit and stores the new answer under the current prompt, never the matched one', async () => {
        const store = new InMemoryCacheStore();
        const cache = new SemanticCache(store, new HashingEmbeddingProvider(256), { similarityThreshold: 0.8 });
        const provider = new ScriptedLlmProvider([{ name: 'v', when: /.*/, respond: { isValid: true, flaggedViolations: [] } }]);
        const costs = new CostLedger({ guard: 0, slm: 0, llm: 0.4, vision: 0.4, cloud: 3 });
        const client = new CognitiveClient({ agentId: 'a', provider, costs, cache, logger: silentLogger, sleep: async () => undefined });

        const promptA = 'Evaluate the CDE access path for the card service and list the violations found';
        const promptB = 'Evaluate the CDE access path for the card service and list all the violations found';
        await client.askLlm(promptA, { schema: VerdictSchema, schemaName: 'Verdict' });
        // Corrupt the only cached entry so it no longer satisfies the contract (as after a data migration).
        const [entryA] = [...(store as unknown as { byNamespace: Map<string, Array<{ response: unknown; promptHash: string; namespace: string }>> }).byNamespace.values()].flat();
        entryA.response = { isValid: 'yes' };

        const second = await client.askLlm(promptB, { schema: VerdictSchema, schemaName: 'Verdict' });
        assert.equal(second.cached, false, 'the stale semantic hit is not served');
        assert.equal(provider.calls.length, 2);
        const remaining = store.entries(entryA.namespace);
        assert.equal(remaining.length, 1, 'stale entry evicted, fresh one stored');
        assert.notEqual(remaining[0].promptHash, entryA.promptHash, 'stored under prompt B\'s own hash, not A\'s');

        const third = await client.askLlm(promptB, { schema: VerdictSchema, schemaName: 'Verdict' });
        assert.equal(third.cached, true);
        assert.equal(third.similarity, 1, 'exact hit on prompt B');
    });

    it('treats a failing cache as a miss instead of failing the request', async () => {
        const broken = {
            name: 'broken',
            async getExact() { throw new Error('db down'); },
            async findSimilar() { throw new Error('db down'); },
            async put() { throw new Error('db down'); },
            async remove() { throw new Error('db down'); },
            async clear() { throw new Error('db down'); }
        };
        const cache = new SemanticCache(broken, new HashingEmbeddingProvider(64), { similarityThreshold: 0.9 });
        const provider = new ScriptedLlmProvider([{ name: 'v', when: /.*/, respond: { isValid: true, flaggedViolations: [] } }]);
        const client = new CognitiveClient({ agentId: 'a', provider, costs: new CostLedger({ guard: 0, slm: 0, llm: 0, vision: 0, cloud: 3 }), cache, logger: silentLogger, sleep: async () => undefined });
        const result = await client.askLlm('x', { schema: VerdictSchema, schemaName: 'V' });
        assert.equal(result.cached, false);
        assert.equal(result.attempts, 1);
    });

    it('retries retryable transport errors with backoff and surfaces non-retryable ones', async () => {
        let calls = 0;
        const flaky: LlmProvider = {
            name: 'flaky',
            async complete(request) {
                calls += 1;
                if (calls === 1) throw new LlmTransportError('503', { status: 503, retryable: true });
                return {
                    text: JSON.stringify({ isValid: true, flaggedViolations: [] }),
                    model: 'flaky-model',
                    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, estimated: false },
                    latencyMs: 1,
                    finishReason: request.metadata.purpose
                };
            }
        };
        const costs = new CostLedger({ guard: 0.05, slm: 0.05, llm: 0.4, vision: 0.4, cloud: 3 });
        const client = new CognitiveClient({ agentId: 'a', provider: flaky, costs, logger: silentLogger, sleep: async () => undefined });

        const result = await client.askLlm('x', { schema: VerdictSchema, schemaName: 'V' });
        assert.equal(result.attempts, 2);
        assert.equal(result.usage.estimated, false);

        const fatal: LlmProvider = {
            name: 'fatal',
            async complete() {
                throw new LlmTransportError('401 unauthorised', { status: 401, retryable: false });
            }
        };
        const client2 = new CognitiveClient({ agentId: 'a', provider: fatal, costs, logger: silentLogger, sleep: async () => undefined });
        await assert.rejects(client2.askLlm('x', { schema: VerdictSchema, schemaName: 'V' }), LlmTransportError);
    });

    it('escalates once to the cloud tier with the correction history when the local tier keeps failing, and prices it as cloud', async () => {
        const rules: ScriptedRule[] = [
            { name: 'local-bad', tier: 'llm', when: 'CDE', respond: { isValid: true }, failFirst: { attempts: 99, mode: 'schema_violation', payload: { wrong: 1 } } },
            { name: 'cloud-good', tier: 'cloud', when: 'CDE', respond: { isValid: false, flaggedViolations: ['CDE_DIRECT_ACCESS_DETECTED'] } }
        ];
        const { client, provider, costs } = harness(rules, { maxRetries: 2, escalateTo: 'cloud', withCache: false });

        const result = await client.askLlm('CDE', { schema: VerdictSchema, schemaName: 'ComplianceVerdict' });

        assert.equal(result.attempts, 3, 'two local attempts, one cloud attempt');
        assert.equal(result.tier, 'cloud');
        assert.deepEqual(result.escalated, { from: 'llm', to: 'cloud', reason: 'invalid' });
        assert.deepEqual(provider.calls.map((call) => call.tier), ['llm', 'llm', 'cloud']);
        const cloudCall = provider.calls[2];
        assert.equal(cloudCall.messages.length, 6, 'system + prompt + two rejected outputs with their corrections');
        assert.match(messageText(cloudCall.messages.at(-1)!), /was rejected by the validator/);
        assert.ok(costs.totals().byTier.cloud > costs.totals().byTier.llm, 'the cloud attempt is priced at the cloud rate');

        // The cascade is opt-out per call and off when no tier is configured.
        await assert.rejects(client.askLlm('CDE', { schema: VerdictSchema, schemaName: 'ComplianceVerdict', escalateTo: false }), LlmOutputInvalidError);
        const local = harness(rules, { maxRetries: 2, withCache: false });
        await assert.rejects(local.client.askLlm('CDE', { schema: VerdictSchema, schemaName: 'ComplianceVerdict' }), LlmOutputInvalidError);
        assert.deepEqual(local.provider.calls.map((call) => call.tier), ['llm', 'llm']);
    });

    it('does not escalate when the provider does not serve the escalation tier, and reports escalated answers that stay ungrounded', async () => {
        const unsupported = new ScriptedLlmProvider([{ name: 'bad', tier: 'llm', when: /.*/, respond: { isValid: true }, failFirst: { attempts: 99, mode: 'schema_violation', payload: { wrong: 1 } } }]);
        (unsupported as unknown as { supportsTier: (tier: string) => boolean }).supportsTier = (tier) => tier !== 'cloud';
        const { client, provider } = harness([], { maxRetries: 1, escalateTo: 'cloud', withCache: false, provider: unsupported });
        await assert.rejects(client.askLlm('x', { schema: VerdictSchema, schemaName: 'V' }), LlmOutputInvalidError);
        assert.deepEqual(provider.calls.map((call) => call.tier), ['llm']);

        const stillUngrounded = harness(
            [
                { name: 'local', tier: 'llm', when: /.*/, respond: { isValid: true, flaggedViolations: ['PHANTOM_RULE'] } },
                { name: 'cloud', tier: 'cloud', when: /.*/, respond: { isValid: true, flaggedViolations: ['ANOTHER_PHANTOM'] } }
            ],
            { maxRetries: 1, escalateTo: 'cloud', withCache: false }
        );
        const reported = await stillUngrounded.client.askLlm('x', {
            schema: VerdictSchema,
            schemaName: 'V',
            grounding: { checks: [{ name: 'rules', run: (data: z.infer<typeof VerdictSchema>) => data.flaggedViolations.map((rule, index) => ({ check: 'rules', path: `flaggedViolations.${index}`, message: `${rule} is not in the corpus`, term: rule })) }], onFailure: 'report' }
        });
        assert.equal(reported.grounding?.grounded, false);
        assert.deepEqual(reported.escalated, { from: 'llm', to: 'cloud', reason: 'ungrounded' });
        assert.deepEqual(reported.data.flaggedViolations, ['ANOTHER_PHANTOM'], 'the last (cloud) answer is what a human reviews');
        assert.equal(reported.grounding?.rejectedAttempts, 1);
    });

    it('routes to the requested tier and asks for schema-constrained decoding when enabled', async () => {
        const provider = new ScriptedLlmProvider([{ name: 'slm', tier: 'slm', when: /.*/, respond: { isValid: true, flaggedViolations: [] } }]);
        const client = new CognitiveClient({
            agentId: 'a',
            provider,
            costs: new CostLedger({ guard: 0, slm: 0, llm: 0, vision: 0, cloud: 3 }),
            logger: silentLogger,
            structuredOutput: 'json_schema'
        });

        const result = await client.askSlm('extract', { schema: VerdictSchema, schemaName: 'V' });

        assert.equal(result.tier, 'slm');
        assert.equal(provider.calls[0].tier, 'slm');
        assert.equal(provider.calls[0].responseFormat?.type, 'json_schema');
    });
});
