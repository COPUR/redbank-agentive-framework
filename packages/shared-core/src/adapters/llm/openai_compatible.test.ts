import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { z } from 'zod';
import { CognitiveClient } from '../../cognitive/cognitive_client';
import { CostLedger } from '../../cognitive/cost_ledger';
import { LlmTransportError } from '../../errors';
import { silentLogger } from '../../logger';
import { OpenAiCompatibleLlmProvider, type OpenAiCompatibleOptions } from './openai_compatible';

interface Recorded {
    path: string;
    headers: Record<string, string | string[] | undefined>;
    body: Record<string, unknown>;
}

/**
 * A tiny fake of the OpenAI-compatible API. Script a queue of responses per test;
 * every request is recorded so the tests can assert on what the adapter sent.
 */
function fakeInferenceServer() {
    const recorded: Recorded[] = [];
    const queue: Array<{ status: number; body: unknown }> = [];
    const server: Server = createServer((req, res) => {
        let raw = '';
        req.on('data', (chunk) => (raw += chunk));
        req.on('end', () => {
            recorded.push({ path: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : {} });
            const next = queue.shift() ?? { status: 500, body: { error: 'queue empty' } };
            res.writeHead(next.status, { 'content-type': 'application/json' });
            res.end(typeof next.body === 'string' ? next.body : JSON.stringify(next.body));
        });
    });
    return {
        recorded,
        queue,
        server,
        async start(): Promise<string> {
            await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
            const address = server.address();
            if (!address || typeof address === 'string') throw new Error('no address');
            return `http://127.0.0.1:${address.port}/v1`;
        },
        async stop(): Promise<void> {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    };
}

function completion(content: string, usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 }) {
    return { model: 'meta-llama/Llama-3.3-70B-Instruct', choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage };
}

describe('OpenAiCompatibleLlmProvider', () => {
    const fake = fakeInferenceServer();
    let baseUrl = '';

    before(async () => {
        baseUrl = await fake.start();
    });
    after(async () => {
        await fake.stop();
    });

    function provider(structuredOutput: 'none' | 'json_object' | 'json_schema' = 'json_object', extra: Partial<OpenAiCompatibleOptions> = {}) {
        return new OpenAiCompatibleLlmProvider({
            baseUrl,
            apiKey: 'test-key',
            models: { guard: 'guard-8b', slm: 'small-8b', llm: 'big-70b', vision: 'vision-11b' },
            timeoutMs: 5_000,
            structuredOutput,
            logger: silentLogger,
            ...extra
        });
    }

    it('posts an OpenAI-style chat completion for the mapped model and parses usage', async () => {
        fake.queue.push({ status: 200, body: completion('{"ok":true}') });

        const result = await provider().complete({
            tier: 'llm',
            messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hello' }],
            responseFormat: { type: 'json_object' },
            metadata: { agentId: 'a', purpose: 'p', attempt: 1, prefixKey: 'abc123def456' }
        });

        const request = fake.recorded.at(-1)!;
        assert.equal(request.path, '/v1/chat/completions');
        assert.equal(request.headers.authorization, 'Bearer test-key');
        assert.equal(request.headers['x-redbank-prefix-key'], 'abc123def456', 'cache-aware routing hint travels as a header');
        assert.equal(request.body.model, 'big-70b');
        assert.deepEqual(request.body.response_format, { type: 'json_object' });
        assert.equal((request.body.messages as unknown[]).length, 2);
        assert.equal(result.text, '{"ok":true}');
        assert.equal(result.usage.totalTokens, 150);
        assert.equal(result.usage.estimated, false);
        assert.equal(result.model, 'meta-llama/Llama-3.3-70B-Instruct');
    });

    it('sends a strict json_schema response_format only when the server mode allows it', async () => {
        fake.queue.push({ status: 200, body: completion('{}') }, { status: 200, body: completion('{}') });
        const schema = { type: 'object', properties: {} };

        await provider('json_schema').complete({ tier: 'slm', messages: [], responseFormat: { type: 'json_schema', name: 'X', schema }, metadata: { agentId: 'a', purpose: 'p', attempt: 1 } });
        assert.deepEqual(fake.recorded.at(-1)!.body.response_format, { type: 'json_schema', json_schema: { name: 'X', schema, strict: true } });
        assert.equal(fake.recorded.at(-1)!.body.model, 'small-8b');

        await provider('json_object').complete({ tier: 'slm', messages: [], responseFormat: { type: 'json_schema', name: 'X', schema }, metadata: { agentId: 'a', purpose: 'p', attempt: 1 } });
        assert.deepEqual(fake.recorded.at(-1)!.body.response_format, { type: 'json_object' });
    });

    it('maps HTTP failures to LlmTransportError with retryability', async () => {
        fake.queue.push({ status: 503, body: { error: 'overloaded' } });
        await assert.rejects(
            provider().complete({ tier: 'llm', messages: [], metadata: { agentId: 'a', purpose: 'p', attempt: 1 } }),
            (error: unknown) => error instanceof LlmTransportError && error.status === 503 && error.retryable
        );
        fake.queue.push({ status: 400, body: { error: 'bad request' } });
        await assert.rejects(
            provider().complete({ tier: 'llm', messages: [], metadata: { agentId: 'a', purpose: 'p', attempt: 1 } }),
            (error: unknown) => error instanceof LlmTransportError && error.status === 400 && !error.retryable
        );
    });

    it('drives the real self-healing loop end to end against the fake server', async () => {
        fake.queue.push(
            { status: 200, body: completion('Sure! Here is the JSON: {"isValid": "yes", "flaggedViolations": []}') },
            { status: 200, body: completion('```json\n{"isValid": true, "flaggedViolations": []}\n```') }
        );
        const client = new CognitiveClient({
            agentId: 'agent3',
            provider: provider(),
            costs: new CostLedger({ guard: 0.05, slm: 0.05, llm: 0.4, vision: 0.4, cloud: 3 }),
            logger: silentLogger
        });

        const result = await client.askLlm('Assess the LLD', {
            schema: z.object({ isValid: z.boolean(), flaggedViolations: z.array(z.string()) }),
            schemaName: 'ComplianceVerdict'
        });

        assert.equal(result.attempts, 2);
        assert.deepEqual(result.data, { isValid: true, flaggedViolations: [] });
        const secondRequest = fake.recorded.at(-1)!;
        const messages = secondRequest.body.messages as Array<{ role: string; content: string }>;
        assert.equal(messages.length, 4, 'system, user, rejected assistant output, correction');
        assert.match(messages[3].content, /isValid: Expected boolean, received string/);
        // Real usage numbers were used for FinOps, not estimates.
        assert.equal(result.usage.totalTokens, 300);
        assert.equal(result.usage.estimated, false);
    });

    it('applies the engine profile: vLLM carries a priority and strict schemas, SGLang neither', async () => {
        const schema = { type: 'object', properties: {} };
        const request = { tier: 'llm' as const, messages: [], priority: 'interactive' as const, responseFormat: { type: 'json_schema' as const, name: 'X', schema }, metadata: { agentId: 'a', purpose: 'p', attempt: 1 } };

        fake.queue.push({ status: 200, body: completion('{}') });
        const vllm = provider('json_schema', { engine: 'vllm' });
        assert.equal(vllm.name, 'openai-compatible/vllm');
        await vllm.complete(request);
        assert.equal(fake.recorded.at(-1)!.body.priority, 0);
        assert.deepEqual(fake.recorded.at(-1)!.body.response_format, { type: 'json_schema', json_schema: { name: 'X', schema, strict: true } });

        fake.queue.push({ status: 200, body: completion('{}') });
        await provider('json_schema', { engine: 'vllm' }).complete({ ...request, priority: 'batch' });
        assert.equal(fake.recorded.at(-1)!.body.priority, 10);

        fake.queue.push({ status: 200, body: completion('{}') });
        const sglang = provider('json_schema', { engine: 'sglang' });
        assert.equal(sglang.name, 'openai-compatible/sglang');
        await sglang.complete(request);
        assert.equal('priority' in fake.recorded.at(-1)!.body, false);
        assert.deepEqual(fake.recorded.at(-1)!.body.response_format, { type: 'json_schema', json_schema: { name: 'X', schema } });
    });

    it('passes multimodal content parts through and reports prefix-cache hits', async () => {
        fake.queue.push({ status: 200, body: completion('{"components":3}', { prompt_tokens: 900, completion_tokens: 12, total_tokens: 912, prompt_tokens_details: { cached_tokens: 700 } } as never) });
        const result = await provider().complete({
            tier: 'vision',
            messages: [
                { role: 'system', content: 'sys' },
                { role: 'user', content: [{ type: 'text', text: 'What is on this diagram?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }
            ],
            metadata: { agentId: 'a', purpose: 'p', attempt: 1 }
        });
        const sent = fake.recorded.at(-1)!;
        assert.equal(sent.body.model, 'vision-11b');
        const user = (sent.body.messages as Array<{ content: unknown }>)[1];
        assert.deepEqual(user.content, [{ type: 'text', text: 'What is on this diagram?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]);
        assert.equal(result.usage.cachedPromptTokens, 700);
        assert.equal(result.usage.promptTokens, 900);
    });

    it('opens the circuit after consecutive failures, fails fast, and closes again after a healthy trial', async () => {
        let now = 1_000_000;
        const breaker = provider('json_object', { circuitBreaker: { failures: 2, resetMs: 5_000 }, now: () => now });
        const request = { tier: 'llm' as const, messages: [], metadata: { agentId: 'a', purpose: 'p', attempt: 1 } };

        fake.queue.push({ status: 503, body: {} }, { status: 503, body: {} });
        await assert.rejects(breaker.complete(request), (error: unknown) => error instanceof LlmTransportError && error.retryable);
        assert.equal(breaker.circuitState, 'closed');
        await assert.rejects(breaker.complete(request), (error: unknown) => error instanceof LlmTransportError && error.retryable);
        assert.equal(breaker.circuitState, 'open');

        // Open: rejected locally, no request reaches the server, and the caller is told not to retry blindly.
        const before = fake.recorded.length;
        await assert.rejects(breaker.complete(request), (error: unknown) => error instanceof LlmTransportError && !error.retryable && /circuit is open/.test(error.message));
        assert.equal(fake.recorded.length, before);

        now += 5_000;
        assert.equal(breaker.circuitState, 'half-open');
        fake.queue.push({ status: 200, body: completion('{}') });
        await breaker.complete(request);
        assert.equal(breaker.circuitState, 'closed');

        // A 4xx is the caller's fault and never trips the breaker.
        fake.queue.push({ status: 400, body: {} }, { status: 400, body: {} }, { status: 400, body: {} });
        for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(breaker.complete(request));
        assert.equal(breaker.circuitState, 'closed');
    });
});
