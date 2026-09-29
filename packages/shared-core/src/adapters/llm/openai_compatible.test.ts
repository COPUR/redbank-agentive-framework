import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { z } from 'zod';
import { CognitiveClient } from '../../cognitive/cognitive_client';
import { CostLedger } from '../../cognitive/cost_ledger';
import { LlmTransportError } from '../../errors';
import { silentLogger } from '../../logger';
import { OpenAiCompatibleLlmProvider } from './openai_compatible';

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

    function provider(structuredOutput: 'none' | 'json_object' | 'json_schema' = 'json_object') {
        return new OpenAiCompatibleLlmProvider({
            baseUrl,
            apiKey: 'test-key',
            models: { guard: 'guard-8b', slm: 'small-8b', llm: 'big-70b' },
            timeoutMs: 5_000,
            structuredOutput,
            logger: silentLogger
        });
    }

    it('posts an OpenAI-style chat completion for the mapped model and parses usage', async () => {
        fake.queue.push({ status: 200, body: completion('{"ok":true}') });

        const result = await provider().complete({
            tier: 'llm',
            messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hello' }],
            responseFormat: { type: 'json_object' },
            metadata: { agentId: 'a', purpose: 'p', attempt: 1 }
        });

        const request = fake.recorded.at(-1)!;
        assert.equal(request.path, '/v1/chat/completions');
        assert.equal(request.headers.authorization, 'Bearer test-key');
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
            costs: new CostLedger({ guard: 0.05, slm: 0.05, llm: 0.4 }),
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
});
