import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LlmTransportError } from '../../errors';
import { messageText, type CompletionRequest, type CompletionResult, type LlmProvider } from '../../ports/llm';
import { TieredLlmProvider } from './tiered_provider';

function fakeProvider(name: string, supported?: string[]): LlmProvider & { calls: CompletionRequest[] } {
    const calls: CompletionRequest[] = [];
    return {
        name,
        calls,
        supportsTier: supported ? (tier) => supported.includes(tier) : undefined,
        async complete(request): Promise<CompletionResult> {
            calls.push(request);
            return { text: '{}', model: `${name}-model`, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, estimated: true }, latencyMs: 1 };
        }
    };
}

const request = (tier: CompletionRequest['tier'], content: CompletionRequest['messages'][number]['content'] = 'Contact ops@redbank.local about IBAN AE07 0331 2345 6789 0123 456'): CompletionRequest => ({
    tier,
    messages: [{ role: 'system', content: 'You are a component.' }, { role: 'user', content }],
    metadata: { agentId: 'domain-cards', purpose: 'ServiceDesign', attempt: 4 }
});

describe('TieredLlmProvider', () => {
    it('serves every local tier from the local provider and reports the cloud tier as unsupported when none is configured', async () => {
        const local = fakeProvider('scripted', ['guard', 'slm', 'llm', 'vision']);
        const tiered = new TieredLlmProvider({ local });
        assert.equal(tiered.name, 'tiered(scripted)');
        await tiered.complete(request('llm'));
        assert.equal(local.calls.length, 1);
        assert.equal(tiered.supportsTier('llm'), true);
        assert.equal(tiered.supportsTier('cloud'), false);
        await assert.rejects(tiered.complete(request('cloud')), (error: unknown) => error instanceof LlmTransportError && !error.retryable && /CLOUD_LLM_ALLOWED/.test(error.message));
    });

    it('sends cloud requests through the redactor, never with images, and counts them', async () => {
        const local = fakeProvider('vllm');
        const cloud = fakeProvider('external');
        const tiered = new TieredLlmProvider({ local, cloud, redactor: (text) => text.replace(/[\w.]+@[\w.]+/g, '[EMAIL]').replace(/AE\d{2}(?: ?\d{4}){4} ?\d{3}/g, '[IBAN]') });
        assert.equal(tiered.name, 'tiered(vllm → external)');
        assert.equal(tiered.supportsTier('cloud'), true);

        await tiered.complete(request('cloud'));
        assert.equal(local.calls.length, 0);
        assert.equal(cloud.calls.length, 1);
        const sent = cloud.calls[0].messages.map(messageText).join('\n');
        assert.doesNotMatch(sent, /ops@redbank\.local|AE07 0331/);
        assert.match(sent, /\[EMAIL\].*\[IBAN\]/);
        assert.equal(cloud.calls[0].metadata.attempt, 4, 'the request is otherwise unchanged');

        await assert.rejects(
            tiered.complete(request('cloud', [{ type: 'text', text: 'diagram' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }])),
            (error: unknown) => error instanceof LlmTransportError && !error.retryable && /Images never leave the local tiers/.test(error.message)
        );
        assert.equal(cloud.calls.length, 1, 'the multimodal request never reached the cloud');
    });

    it('refuses to be built with a cloud provider and no redactor', () => {
        assert.throws(() => new TieredLlmProvider({ local: fakeProvider('vllm'), cloud: fakeProvider('external') }), /needs a redactor/);
    });
});
