import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { InMemoryCacheStore } from '../adapters/cache/in_memory_cache_store';
import { HashingEmbeddingProvider } from '../adapters/embeddings/hashing_embeddings';
import { ScriptedLlmProvider, type ScriptedRule } from '../adapters/llm/scripted_llm';
import { LlmOutputInvalidError } from '../errors';
import { catalogueGlossary, vocabularyOf } from '../knowledge/ubiquitous_language';
import { silentLogger } from '../logger';
import { messageText, type CompletionRequest } from '../ports/llm';
import { CognitiveClient } from './cognitive_client';
import { CostLedger } from './cost_ledger';
import { citationGrounding, consistency, normaliseToken, numericBounds, vocabularyFromText, vocabularyGrounding, type GroundingCheck } from './grounding';
import { SemanticCache } from './semantic_cache';

const DesignSchema = z.object({
    serviceName: z.string(),
    fields: z.array(z.string()),
    citations: z.array(z.string()).default([]),
    estimatedMonthlyCostUsd: z.number().optional()
});
type Design = z.infer<typeof DesignSchema>;

const requirement = 'Carve the Card Service out of the monolith. Cards are authorised in real time against the daily limit; merchants are identified by merchant id.';
const cardsVocabulary = () => new Set([...vocabularyOf(catalogueGlossary('cards')), ...vocabularyFromText(requirement)]);

function fieldCheck(): GroundingCheck<Design> {
    return vocabularyGrounding<Design>({
        vocabulary: cardsVocabulary,
        select: (design) => [{ path: 'serviceName', value: design.serviceName }, ...design.fields.map((field, index) => ({ path: `fields.${index}`, value: field }))],
        describeVocabulary: 'the requirement nor the cards ubiquitous language'
    });
}

function client(rules: ScriptedRule[], withCache = false) {
    const provider = new ScriptedLlmProvider(rules);
    const cache = withCache ? new SemanticCache(new InMemoryCacheStore(), new HashingEmbeddingProvider(64), { similarityThreshold: 0.95, logger: silentLogger }) : undefined;
    const cognitive = new CognitiveClient({ agentId: 'domain-cards', provider, costs: new CostLedger({ guard: 0, slm: 0, llm: 0.4, vision: 0.4, cloud: 3 }), logger: silentLogger, cache, sleep: async () => undefined });
    return { provider, cognitive, cache };
}

describe('grounding checks', () => {
    it('normalises tokens across spelling, plural and tense', () => {
        assert.equal(normaliseToken('authorisation'), normaliseToken('authorization'));
        assert.equal(normaliseToken('authorised'), normaliseToken('authorise'));
        assert.equal(normaliseToken('merchants'), normaliseToken('merchant'));
        assert.equal(normaliseToken('Transactions'), normaliseToken('transaction'));
        assert.ok(vocabularyFromText('Cards are authorised against the dailyLimit').has(normaliseToken('daily')));
    });

    it('accepts identifiers made of grounded or generic words and flags foreign ones', async () => {
        const check = fieldCheck();
        assert.deepEqual(await check.run({ serviceName: 'card-authorisation', fields: ['cardId', 'merchantId', 'dailyLimit', 'authorisedAt', 'reasonCode', 'panToken'], citations: [] }, { attempt: 1, prompt: '' }), []);
        const issues = await check.run({ serviceName: 'card-authorisation', fields: ['loyaltyTier', 'weatherForecast', 'cardId'], citations: [] }, { attempt: 1, prompt: '' });
        assert.deepEqual(
            issues.map((issue) => [issue.path, issue.term]),
            [
                ['fields.0', 'loyaltyTier'],
                ['fields.1', 'weatherForecast']
            ]
        );
        assert.match(issues[0].message, /"loyalty", "tier"/);
        assert.match(issues[0].message, /cards ubiquitous language/);
    });

    it('grounds citations against a source of truth and figures against bounds', async () => {
        const known = new Set(['PCI-DSS v4 Req 1.2', 'PCI-DSS v4 Req 3.4']);
        const citations = citationGrounding<Design>({ select: (design) => design.citations.map((value, index) => ({ path: `citations.${index}`, value })), resolve: (value) => known.has(value), describe: 'the regulatory corpus' });
        const bounds = numericBounds<Design>({ select: (design) => (design.estimatedMonthlyCostUsd === undefined ? [] : [{ path: 'estimatedMonthlyCostUsd', value: design.estimatedMonthlyCostUsd }]), min: 100, max: 1_000_000, unit: 'USD' });
        const design: Design = { serviceName: 's', fields: [], citations: ['PCI-DSS v4 Req 1.2', 'PCI-DSS v4 Req 99.9'], estimatedMonthlyCostUsd: 5 };
        const citationIssues = await citations.run(design, { attempt: 1, prompt: '' });
        assert.equal(citationIssues.length, 1);
        assert.equal(citationIssues[0].term, 'PCI-DSS v4 Req 99.9');
        assert.match(citationIssues[0].message, /does not exist in the regulatory corpus/);
        const boundIssues = await bounds.run(design, { attempt: 1, prompt: '' });
        assert.match(boundIssues[0].message, /5 USD is outside the plausible range \(>= 100 and <= 1000000\)/);
        const rule = consistency<Design>('one-identifier', (data) => (data.fields.includes('cardId') ? [] : [{ check: 'one-identifier', path: 'fields', message: 'cardId missing' }]));
        assert.equal((await rule.run(design, { attempt: 1, prompt: '' }))[0].message, 'cardId missing');
    });
});

describe('CognitiveClient grounding', () => {
    const hallucinateThenCorrect: ScriptedRule = {
        name: 'design',
        when: 'Design the card service',
        respond: (_text: string, request: CompletionRequest) =>
            request.metadata.attempt === 1
                ? { serviceName: 'card-authorisation', fields: ['cardId', 'loyaltyTier', 'merchantId'] }
                : { serviceName: 'card-authorisation', fields: ['cardId', 'merchantId'] }
    };
    const alwaysHallucinates: ScriptedRule = { name: 'stubborn', when: 'Design the card service', respond: { serviceName: 'card-authorisation', fields: ['weatherForecast'] } };

    it('feeds ungrounded terms back into the self-healing loop and reports the repair', async () => {
        const { cognitive, provider } = client([hallucinateThenCorrect]);
        const result = await cognitive.askLlm('Design the card service', { schema: DesignSchema, schemaName: 'Design', grounding: { checks: [fieldCheck()] } });
        assert.equal(result.attempts, 2);
        assert.deepEqual(result.data.fields, ['cardId', 'merchantId']);
        assert.deepEqual(result.grounding, { checks: ['vocabulary'], issues: [], rejectedAttempts: 1, grounded: true });
        const correction = provider.calls[1].messages.at(-1)!;
        assert.match(messageText(correction), /fields\.1: 'loyaltyTier' uses "loyalty", "tier"/);
    });

    it('rejects an answer that stays ungrounded, or hands it to a human when asked to', async () => {
        const rejecting = client([alwaysHallucinates]);
        await assert.rejects(
            rejecting.cognitive.askLlm('Design the card service', { schema: DesignSchema, schemaName: 'Design', maxRetries: 2, grounding: { checks: [fieldCheck()] } }),
            (error: unknown) => error instanceof LlmOutputInvalidError && error.attempts === 2 && /weatherForecast/.test(error.message)
        );

        const reporting = client([alwaysHallucinates], true);
        const result = await reporting.cognitive.askLlm('Design the card service', { schema: DesignSchema, schemaName: 'Design', maxRetries: 2, grounding: { checks: [fieldCheck()], onFailure: 'report' } });
        assert.equal(result.grounding?.grounded, false);
        assert.equal(result.grounding?.issues[0].term, 'weatherForecast');
        assert.equal(result.grounding?.rejectedAttempts, 1);
        // An ungrounded answer is never remembered: the next identical call asks the model again.
        const again = await reporting.cognitive.askLlm('Design the card service', { schema: DesignSchema, schemaName: 'Design', maxRetries: 2, grounding: { checks: [fieldCheck()], onFailure: 'report' } });
        assert.equal(again.cached, false);
        assert.equal(reporting.provider.calls.length, 4);
    });

    it('re-checks cache hits against the current vocabulary', async () => {
        const { cognitive, provider } = client([{ name: 'ok', when: 'Design the card service', respond: { serviceName: 'card-authorisation', fields: ['cardId', 'merchantId'] } }], true);
        const first = await cognitive.askLlm('Design the card service', { schema: DesignSchema, schemaName: 'Design', grounding: { checks: [fieldCheck()] } });
        assert.equal(first.cached, false);
        const second = await cognitive.askLlm('Design the card service', { schema: DesignSchema, schemaName: 'Design', grounding: { checks: [fieldCheck()] } });
        assert.equal(second.cached, true);
        assert.deepEqual(second.grounding, { checks: ['vocabulary'], issues: [], rejectedAttempts: 0, grounded: true });
        // Same prompt, a vocabulary that no longer knows "merchant": the hit is not trusted.
        const narrow = vocabularyGrounding<Design>({ vocabulary: ['card'], select: (design) => design.fields.map((field, index) => ({ path: `fields.${index}`, value: field })) });
        const third = await cognitive.askLlm('Design the card service', { schema: DesignSchema, schemaName: 'Design', maxRetries: 1, grounding: { checks: [narrow], onFailure: 'report' } });
        assert.equal(third.cached, false);
        assert.equal(third.grounding?.grounded, false);
        assert.equal(provider.calls.length, 2);
    });

    it('places the prefill first in the system prompt and makes it part of the cache namespace', async () => {
        const { cognitive, provider } = client([{ name: 'ok', when: 'Design the card service', respond: { serviceName: 'card-authorisation', fields: ['cardId'] } }], true);
        await cognitive.askLlm('Design the card service', { schema: DesignSchema, schemaName: 'Design', prefill: '# Domain knowledge: Cards', instructions: 'Be strict.' });
        const system = messageText(provider.calls[0].messages[0]);
        assert.ok(system.startsWith('# Domain knowledge: Cards\n\n---\n\n'), 'prefill is the stable prefix');
        assert.ok(system.indexOf('# Domain knowledge') < system.indexOf('Be strict.'));
        const changed = await cognitive.askLlm('Design the card service', { schema: DesignSchema, schemaName: 'Design', prefill: '# Domain knowledge: Cards (v2)', instructions: 'Be strict.' });
        assert.equal(changed.cached, false, 'a different vocabulary is a different intent space');
        assert.equal(provider.calls.length, 2);
    });
});
