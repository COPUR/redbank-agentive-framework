import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SqlExecutor } from '../adapters/cache/pgvector_cache_store';
import { HashingEmbeddingProvider, fnv1a, tokenize } from '../adapters/embeddings/hashing_embeddings';
import { semanticVocabularyGrounding } from '../cognitive/grounding';
import type { EmbeddingProvider } from '../ports/embeddings';
import { PgVectorVocabularyIndex } from './pgvector_vocabulary_index';
import { renderRelevantVocabulary, VocabularyMatcher } from './prompt_matching';
import { catalogueGlossary, InMemoryUbiquitousLanguage, type GlossaryTerm } from './ubiquitous_language';
import { documentFingerprint, InMemoryVocabularyIndex, lexicalScore, prepareQuery, queryTokens, reciprocalRankFusion, termDocument, wordWeights } from './vocabulary_index';

/**
 * A stand-in for a semantic embedding model: words that mean the same thing
 * map to the same concept, so "card owner" lands next to "card holder" the way
 * a real model would place them. Everything else is feature hashing.
 */
class ConceptEmbeddingProvider implements EmbeddingProvider {
    readonly name = 'concept-embeddings';
    readonly dimensions = 128;
    private static readonly SYNONYMS: Record<string, string> = {
        owner: 'holder',
        holder: 'holder',
        cardholder: 'holder',
        authorize: 'authorise',
        authorization: 'authorise',
        authorise: 'authorise',
        authorisation: 'authorise',
        approve: 'authorise',
        chargeback: 'dispute',
        dispute: 'dispute',
        stolen: 'block',
        block: 'block',
        blocked: 'block',
        possessor: 'holder'
    };

    async embed(text: string): Promise<number[]> {
        const vector = new Array<number>(this.dimensions).fill(0);
        for (const token of tokenize(text)) {
            const concept = ConceptEmbeddingProvider.SYNONYMS[token] ?? token;
            vector[fnv1a(concept) % this.dimensions] += 1;
        }
        const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
        return vector.map((value) => value / norm);
    }
}

const cards = catalogueGlossary('cards');

describe('vocabulary index (hybrid search)', () => {
    it('embeds one document per term, reuses unchanged embeddings and drops departed terms', async () => {
        const index = new InMemoryVocabularyIndex(new HashingEmbeddingProvider());
        const first = await index.index('cards', cards);
        assert.equal(first.embedded, cards.length);
        assert.equal(first.reused, 0);
        assert.equal(await index.size('cards'), cards.length);

        const second = await index.index('cards', cards);
        assert.deepEqual(second, { embedded: 0, reused: cards.length, removed: 0 }, 'nothing changed, nothing re-embedded');

        const changed = cards.map((term) => (term.term === 'Dispute' ? { ...term, definition: 'A cardholder chargeback case, including representment.' } : term)).filter((term) => term.term !== 'PIN');
        const third = await index.index('cards', changed);
        assert.deepEqual(third, { embedded: 1, reused: cards.length - 2, removed: 1 });
        assert.equal(await index.size('cards'), cards.length - 1);
        assert.match(termDocument(cards.find((term) => term.term === 'PAN')!), /^PAN \(field\): Primary account number.*Also called: card number/);
    });

    it('ranks the terms a prompt is about first, fusing lexical and semantic evidence', async () => {
        const index = new InMemoryVocabularyIndex(new ConceptEmbeddingProvider());
        await index.index('cards', cards);
        const matches = await index.search('cards', 'Authorise a card transaction in real time and decline it when the spending limit is exceeded', { k: 6 });
        const names = matches.map((match) => match.term.term);
        assert.ok(names.includes('Authorisation'), `Authorisation in ${names.join(', ')}`);
        assert.ok(names.includes('authoriseTransaction'), `authoriseTransaction in ${names.join(', ')}`);
        assert.ok(names.includes('SpendingLimit'), `SpendingLimit in ${names.join(', ')}`);
        assert.ok(matches.every((match) => Math.max(match.lexical, match.semantic) >= 0.35));
        assert.ok(matches[0].matchedBy.includes('lexical') && matches[0].matchedBy.includes('semantic'), 'the best match is supported by both rankings');
        assert.equal(matches.length, 6);
        for (let i = 1; i < matches.length; i += 1) assert.ok(matches[i - 1].score >= matches[i].score, 'ordered by fused score');

        const none = await index.search('cards', 'weather forecast for tomorrow afternoon');
        assert.deepEqual(none, [], 'unrelated prompts match nothing above the threshold');
    });

    it('scopes to a bounded context and honours the strategy switch', async () => {
        const index = new InMemoryVocabularyIndex(new ConceptEmbeddingProvider());
        const scoped: GlossaryTerm = { term: 'RewardPoints', definition: 'Loyalty points earned per authorised purchase.', domain: 'cards', boundedContext: 'Loyalty', kind: 'value', aliases: ['points'], source: 'learned', confidence: 0.7, learnedAt: '2026-09-29T00:00:00.000Z' };
        await index.index('cards', [...cards, scoped]);
        const inLoyalty = await index.search('cards', 'points earned by the cardholder', { boundedContext: 'Loyalty', k: 3 });
        assert.ok(inLoyalty.some((match) => match.term.term === 'RewardPoints'));
        const elsewhere = await index.search('cards', 'points earned by the cardholder', { boundedContext: 'Card Service (CDE)', k: 3 });
        assert.ok(!elsewhere.some((match) => match.term.term === 'RewardPoints'), 'a term of another bounded context is out of scope');

        const lexicalOnly = await index.search('cards', 'chargeback on a transaction', { strategy: 'lexical', k: 3 });
        assert.ok(lexicalOnly.every((match) => match.matchedBy.length === 1 && match.matchedBy[0] === 'lexical' && match.semantic === 0));
        assert.equal(lexicalOnly[0].term.term, 'Dispute', 'the alias "chargeback" names the term');
        assert.equal(lexicalOnly[0].lexical, 1);
    });

    it('scores lexical matches by whole terms, aliases and word overlap, and fuses rankings with RRF', () => {
        const dispute = cards.find((term) => term.term === 'Dispute')!;
        assert.equal(lexicalScore(queryTokens('raise a chargeback'), dispute), 1);
        assert.equal(lexicalScore(queryTokens('open a Dispute'), dispute), 1);
        const cardholder = cards.find((term) => term.term === 'Cardholder')!;
        assert.equal(lexicalScore(queryTokens('the card owner'), cardholder), 1 / 4, 'one of four words (cardholder, card, holder, name)');
        assert.equal(lexicalScore(queryTokens('nothing here'), cardholder), 0);
        const pan = cards.find((term) => term.term === 'PAN')!;
        assert.equal(lexicalScore(prepareQuery('the primary account number of the card'), pan), 1, 'a multi-word alias phrase names the term');
        assert.equal(lexicalScore(prepareQuery('the primary number'), pan), 2 / 7, 'otherwise word coverage: primary and number, of seven words');
        // Identifier mode: overlap of the two word sets, so the common word "card" alone does not win.
        assert.equal(lexicalScore(queryTokens('cardOwner'), cardholder, 'identifier'), 1 / 6, 'card ∩ {cardowner, card, owner, cardholder, holder, name}');
        assert.equal(lexicalScore(queryTokens('cardholderName'), cardholder, 'identifier'), 1, 'an alias, as a whole');
        assert.deepEqual([...queryTokens('cardOwner reports it')], ['cardowner', 'card', 'owner', 'reports', 'it']);

        const weights = wordWeights(cards);
        assert.equal(weights.get('chargeback'), 1, 'a word one term uses');
        assert.ok(weights.get('card')! < 0.3, `"card" is common in the cards glossary: ${weights.get('card')}`);
        assert.ok(lexicalScore(prepareQuery('a chargeback on the card'), dispute, 'prompt', weights) === 1);
        const cardAccount = cards.find((term) => term.term === 'CardAccount')!;
        assert.ok(lexicalScore(prepareQuery('the card'), cardAccount, 'prompt', weights) === 1, 'an alias, whole');
        const blockCard = cards.find((term) => term.term === 'blockCard')!;
        assert.ok(lexicalScore(prepareQuery('the card'), blockCard, 'prompt', weights) < 0.3, 'only the common word matched');
        assert.ok(lexicalScore(prepareQuery('block it'), blockCard, 'prompt', weights) > 0.7, 'the distinctive word matched');

        const fused = reciprocalRankFusion([['a', 'b', 'c'], ['b', 'a']], 60);
        assert.ok(fused.get('a')! > fused.get('c')!);
        assert.ok(Math.abs(fused.get('a')! - (1 / 61 + 1 / 62)) < 1e-12);
        assert.ok(Math.abs(fused.get('b')! - (1 / 62 + 1 / 61)) < 1e-12);
        assert.ok(Math.abs(fused.get('c')! - 1 / 63) < 1e-12);
    });
});

describe('VocabularyMatcher', () => {
    const language = new InMemoryUbiquitousLanguage(cards);

    it('matches a request to its vocabulary and renders the block the model receives', async () => {
        const matcher = new VocabularyMatcher({ language, index: new InMemoryVocabularyIndex(new ConceptEmbeddingProvider()) });
        const match = await matcher.matchPrompt('cards', 'Block a card the cardholder reports stolen and raise a chargeback for the last transaction', { k: 5 });
        assert.equal(match.domain, 'cards');
        assert.equal(match.indexed.embedded, cards.length, 'the index is built on first use');
        const names = match.matches.map((entry) => entry.term.term);
        assert.ok(names.includes('blockCard'), names.join(', '));
        assert.ok(names.includes('Dispute'), names.join(', '));
        assert.ok(names.includes('Cardholder'), names.join(', '));
        assert.match(match.rendered, /^## Vocabulary relevant to this request\n/);
        assert.match(match.rendered, /- Dispute \(aggregate\): A cardholder chargeback or dispute case on a transaction\. Also called: chargeback, case\./);
        assert.equal(renderRelevantVocabulary([]), '');

        const again = await matcher.matchPrompt('cards', 'Block a card', { k: 2 });
        assert.equal(again.indexed.embedded, 0, 'the second call re-embeds nothing');
    });

    it('proposes the nearest canonical term for an identifier outside the language, and nothing for a true unknown', async () => {
        const matcher = new VocabularyMatcher({ language, index: new InMemoryVocabularyIndex(new ConceptEmbeddingProvider()) });
        const owner = await matcher.canonical('cards', 'cardOwner');
        assert.equal(owner?.term.term, 'Cardholder');
        assert.ok((owner?.semantic ?? 0) >= 0.55, `semantic ${owner?.semantic}`);
        const authorization = await matcher.canonical('cards', 'authorizationDecision');
        assert.ok(['Authorisation', 'Decision', 'authoriseTransaction'].includes(authorization?.term.term ?? ''), authorization?.term.term);
        assert.equal(await matcher.canonical('cards', 'weatherForecast'), undefined);
    });

    it('turns near misses into corrections inside the grounding check and leaves true unknowns as issues', async () => {
        const matcher = new VocabularyMatcher({ language, index: new InMemoryVocabularyIndex(new ConceptEmbeddingProvider()) });
        const check = semanticVocabularyGrounding<{ fields: string[] }>({
            name: 'design-vocabulary',
            vocabulary: () => ['card', 'transaction', 'status'],
            select: (data) => data.fields.map((value, index) => ({ path: `fields.${index}`, value })),
            describeVocabulary: 'the requirement nor the cards language',
            canonical: async (identifier) => {
                const match = await matcher.canonical('cards', identifier);
                return match ? { term: match.term.term, kind: match.term.kind, similarity: Math.max(match.lexical, match.semantic) } : undefined;
            }
        });
        // "owner" is a generic word, so cardOwner passes the lexical check; cardPossessor does not and is corrected.
        const issues = await check.run({ fields: ['cardOwner', 'cardPossessor', 'transactionStatus', 'weatherForecast'] }, { attempt: 1, prompt: '' });
        assert.equal(issues.length, 2);
        assert.equal(issues[0].term, 'cardPossessor');
        assert.equal(issues[0].suggestion, 'Cardholder');
        assert.match(issues[0].message, /closest established term is 'Cardholder' \(role\) \(similarity 0\.\d+\) — use it instead/);
        assert.equal(issues[1].term, 'weatherForecast');
        assert.equal(issues[1].suggestion, undefined);
        assert.match(issues[1].message, /appears in neither the requirement nor the cards language/);
    });
});

describe('PgVectorVocabularyIndex', () => {
    function fakeSql(rows: Record<string, unknown[]> = {}) {
        const calls: Array<{ sql: string; params: unknown[] }> = [];
        const sql: SqlExecutor = (async (text: string, params: unknown[] = []) => {
            calls.push({ sql: text.replace(/\s+/g, ' ').trim(), params });
            if (/SELECT count\(\*\)/.test(text)) return { rows: [{ count: String(rows.select?.length ?? 0) }] };
            if (/ORDER BY embedding <=>/.test(text)) return { rows: rows.search ?? [] };
            if (/^\s*SELECT/.test(text)) return { rows: rows.select ?? [] };
            return { rows: [] };
        }) as SqlExecutor;
        return { sql, calls };
    }

    it('upserts changed documents with vector literals, deletes departed terms and searches with the cosine operator', async () => {
        const embeddings = new HashingEmbeddingProvider(32);
        const pan = cards.find((term) => term.term === 'PAN')!;
        const dispute = cards.find((term) => term.term === 'Dispute')!;
        const gone = { term_key: 'cards|loyaltytier|', text_hash: 'stale', document: 'LoyaltyTier (value): gone', payload: { ...dispute, term: 'LoyaltyTier' } };
        const unchanged = { term_key: 'cards|pan|', text_hash: documentFingerprint(termDocument(pan)), document: termDocument(pan), payload: pan };
        const fake = fakeSql({ select: [gone, unchanged] });
        const index = new PgVectorVocabularyIndex(fake.sql, embeddings, { dimensions: 32 });

        const report = await index.index('cards', [pan, dispute]);
        assert.deepEqual(report, { embedded: 1, reused: 1, removed: 1 });
        const upsert = fake.calls.find((call) => call.sql.startsWith('INSERT INTO domain_vocabulary_embeddings'));
        assert.ok(upsert, 'one upsert for the new term');
        assert.equal(upsert!.params[1], 'cards|dispute|');
        assert.match(String(upsert!.params[5]), /^\[[-0-9.,e]+\]$/, 'embedding as a pgvector literal');
        assert.match(upsert!.sql, /ON CONFLICT \(domain, term_key\)/);
        const del = fake.calls.find((call) => call.sql.startsWith('DELETE FROM domain_vocabulary_embeddings'));
        assert.deepEqual(del?.params, ['cards', ['cards|loyaltytier|']]);

        fake.calls.length = 0;
        const searchFake = fakeSql({ select: [unchanged], search: [{ ...unchanged, similarity: '0.91' }] });
        const searching = new PgVectorVocabularyIndex(searchFake.sql, embeddings, { dimensions: 32 });
        const matches = await searching.search('cards', 'the primary account number of the card', { k: 3 });
        assert.equal(matches[0].term.term, 'PAN');
        assert.equal(matches[0].semantic, 0.91);
        assert.equal(matches[0].lexical, 1, '"card number" and "primary account number" are aliases');
        const query = searchFake.calls.find((call) => /ORDER BY embedding <=>/.test(call.sql));
        assert.ok(query, 'semantic candidates come from the cosine operator');
        assert.equal(query!.params[0], 'cards');
        assert.equal(query!.params[2], 24, 'over-fetched candidates');
        assert.match(searching.ddl(), /USING hnsw \(embedding vector_cosine_ops\)/);
    });

    it('refuses an embedding provider whose width does not match the column', () => {
        assert.throws(() => new PgVectorVocabularyIndex(fakeSql().sql, new HashingEmbeddingProvider(64), { dimensions: 1024 }), /64 dimensions but the vocabulary index column is vector\(1024\)/);
    });
});
